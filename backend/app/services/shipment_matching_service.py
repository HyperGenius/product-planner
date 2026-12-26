# backend/app/services/shipment_matching_service.py
"""弥生の売上明細の名寄せ・突合の DB 入出力 (Issue #667)。

照合・突合のロジック本体は `shipment_matcher`（純粋関数）。ここではマスタ・受注・辞書と明細を
読み込み、送品の消し込み（受注ごとの弥生の送品数量）と名寄せの画面（得意先・商品の一覧）の形にする。

ルーター（ユーザー JWT）から呼ばれる。RLS に加えて、クエリはすべて `.eq("tenant_id", tenant_id)` で絞る。
"""

from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from typing import Any

from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services.daily_report_allocation_service import (
    fetch_last_computed_at,
    load_routings,
    load_untracked_process_names,
)
from app.services.daily_report_name_matching_service import fetch_all_rows
from app.services.shipment_matcher import (
    UNMATCHED_ENTRY_STATUSES,
    CustomerInfo,
    EntryMatch,
    OrderInfo,
    OrderShipment,
    ProductInfo,
    ShipmentMatcher,
    ShipmentSnapshot,
    group_unmatched_entries,
    normalize_code,
    summarize_by_order,
)
from app.services.shipment_review import (
    REVIEW_CAUSES,
    REVIEW_ORDER_STATUSES,
    REVIEW_UNALLOCATED_REASONS,
    ReviewOrder,
    ReviewShipment,
    ReviewUnallocated,
    review_orders,
)
from app.utils.calendar import JST
from supabase import Client  # type: ignore

_ENTRY_COLUMNS = (
    "id, sales_date, slip_no, customer_code, customer_name, product_code, "
    "product_name, quantity, unit, note"
)


def _select_all(
    db: Client,
    table: SupabaseTableName,
    columns: str,
    tenant_id: str,
    extra: Callable[[Any], Any] = lambda q: q,
) -> list[dict[str, Any]]:
    return fetch_all_rows(
        lambda: extra(
            db.table(table.value).select(columns).eq("tenant_id", tenant_id)
        ).order("id")
    )


def _to_date(value: Any) -> date | None:
    if not value:
        return None
    return date.fromisoformat(str(value)[:10])


def _jst_date(value: Any) -> date | None:
    """`orders.order_date` / `orders.shipped_at`（timestamptz）の JST の暦日。"""
    if not value:
        return None
    text = str(value)
    try:
        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return _to_date(text)
    if moment.tzinfo is None:
        return moment.date()
    return moment.astimezone(JST).date()


def load_snapshot(db: Client, tenant_id: str) -> ShipmentSnapshot:
    customers = _select_all(
        db, SupabaseTableName.CUSTOMERS, "id, name, alias, status", tenant_id
    )
    products = _select_all(db, SupabaseTableName.PRODUCTS, "id, name, code", tenant_id)
    aliases = _select_all(
        db,
        SupabaseTableName.PRODUCT_NAME_ALIASES,
        "id, raw_text, product_id",
        tenant_id,
    )
    orders = _select_all(
        db,
        SupabaseTableName.ORDERS,
        "id, customer_id, product_id, quantity, status, deadline_date, order_date, "
        "customer_order_no, shipped_at",
        tenant_id,
        lambda q: q.eq("order_type", "production").not_.is_("product_id", "null"),
    )
    customer_links = _select_all(
        db,
        SupabaseTableName.SHIPMENT_CUSTOMER_LINKS,
        "id, customer_code, customer_id",
        tenant_id,
    )
    product_links = _select_all(
        db,
        SupabaseTableName.SHIPMENT_PRODUCT_LINKS,
        "id, customer_code, product_code, product_id",
        tenant_id,
    )
    ignored = _select_all(
        db,
        SupabaseTableName.SHIPMENT_IGNORED_CODES,
        "id, kind, customer_code, product_code",
        tenant_id,
    )

    aliases_by_product: dict[int, list[str]] = {}
    for alias in aliases:
        aliases_by_product.setdefault(int(alias["product_id"]), []).append(
            alias["raw_text"]
        )

    snapshot = ShipmentSnapshot(
        customers=[
            CustomerInfo(
                id=int(c["id"]),
                name=c["name"],
                alias=c.get("alias"),
                status=c.get("status"),
            )
            for c in customers
        ],
        products=[
            ProductInfo(
                id=int(p["id"]),
                name=p["name"],
                code=p.get("code"),
                aliases=tuple(aliases_by_product.get(int(p["id"]), [])),
            )
            for p in products
        ],
        orders=[
            OrderInfo(
                id=int(o["id"]),
                customer_id=o.get("customer_id"),
                product_id=o.get("product_id"),
                quantity=o.get("quantity"),
                status=o["status"],
                deadline_date=_to_date(o.get("deadline_date")),
                order_date=_jst_date(o.get("order_date")),
                customer_order_no=o.get("customer_order_no"),
                shipped_on=_jst_date(o.get("shipped_at")),
            )
            for o in orders
        ],
    )
    for link in customer_links:
        snapshot.customer_links.setdefault(link["customer_code"], set()).add(
            int(link["customer_id"])
        )
    for link in product_links:
        snapshot.product_links[(link["customer_code"], link["product_code"])] = int(
            link["product_id"]
        )
    for row in ignored:
        if row["kind"] == "customer":
            snapshot.ignored_customers.add(row["customer_code"])
        else:
            snapshot.ignored_products.add((row["customer_code"], row["product_code"]))
    return snapshot


def fetch_entries(db: Client, tenant_id: str) -> list[dict[str, Any]]:
    return _select_all(
        db, SupabaseTableName.SHIPMENT_ENTRIES, _ENTRY_COLUMNS, tenant_id
    )


# ---------------------------------------------------------------------------
# 送品の消し込み: 受注ごとの弥生の送品
# ---------------------------------------------------------------------------


def _entry_ref(match: EntryMatch) -> dict[str, Any]:
    entry = match.entry
    return {
        "id": entry["id"],
        "sales_date": str(entry["sales_date"])[:10],
        "slip_no": entry.get("slip_no"),
        "quantity": entry.get("quantity"),
        "note": entry.get("note"),
        "product_name": entry.get("product_name"),
        "method": match.method,
        "candidate_order_ids": list(match.candidate_order_ids),
    }


def _is_fully_shipped(shipment: OrderShipment, order_quantity: int | None) -> bool:
    return (
        bool(shipment.entries)
        and order_quantity is not None
        and shipment.shipped_qty >= order_quantity
    )


@dataclass(frozen=True)
class FullShipment:
    """弥生で受注数量の送品を確かめられた受注の売上日。"""

    # 最新の売上日（日報の割り付けで使う。Issue #823）
    last_on: date
    # 受注数量がそろった売上日（実績の日数で使う。Issue #824）
    reached_on: date


def quantity_reached_on(shipment: OrderShipment, order_quantity: int) -> date | None:
    """分納の合計が受注数量に達した売上日。赤伝で下回ったら、もう一度達した日にする。"""
    by_date: dict[date, int] = {}
    for match in shipment.entries:
        day = date.fromisoformat(str(match.entry["sales_date"])[:10])
        by_date[day] = by_date.get(day, 0) + (match.entry.get("quantity") or 0)
    total = 0
    reached: date | None = None
    for day in sorted(by_date):
        total += by_date[day]
        if total < order_quantity:
            reached = None
        elif reached is None:
            reached = day
    return reached


def fetch_full_shipments(db: Client, tenant_id: str) -> dict[int, FullShipment]:
    """弥生で受注数量の送品を確かめられた受注 → その売上日。"""
    entries = fetch_entries(db, tenant_id)
    if not entries:
        return {}
    snapshot = load_snapshot(db, tenant_id)
    matcher = ShipmentMatcher(snapshot)
    quantities = {o.id: o.quantity for o in snapshot.orders}
    result: dict[int, FullShipment] = {}
    for order_id, shipment in summarize_by_order(
        matcher.match_entry(e) for e in entries
    ).items():
        quantity = quantities.get(order_id)
        if quantity is None or not _is_fully_shipped(shipment, quantity):
            continue
        reached_on = quantity_reached_on(shipment, quantity)
        if shipment.last_sales_date is not None and reached_on is not None:
            result[order_id] = FullShipment(shipment.last_sales_date, reached_on)
    return result


def get_order_shipments(
    db: Client, tenant_id: str, order_ids: list[int] | None
) -> dict[str, Any]:
    """受注ごとの弥生の送品（分納を合算）。`order_ids` が None なら当たった受注すべて。

    突合は候補が他の受注と重なるか（複数の受注に当たるか）を見るため、明細・受注は全件で行い、
    返すときだけ絞る。
    """
    snapshot = load_snapshot(db, tenant_id)
    matcher = ShipmentMatcher(snapshot)
    entries = fetch_entries(db, tenant_id)
    shipments = summarize_by_order(matcher.match_entry(e) for e in entries)
    quantities = {o.id: o.quantity for o in snapshot.orders}

    wanted = set(order_ids) if order_ids is not None else None
    items = []
    for order_id, shipment in sorted(shipments.items()):
        if wanted is not None and order_id not in wanted:
            continue
        order_quantity = quantities.get(order_id)
        items.append(
            {
                "order_id": order_id,
                "shipped_qty": shipment.shipped_qty,
                "order_quantity": order_quantity,
                "is_fully_shipped": _is_fully_shipped(shipment, order_quantity),
                "last_sales_date": (
                    shipment.last_sales_date.isoformat()
                    if shipment.last_sales_date
                    else None
                ),
                "entries": [_entry_ref(m) for m in shipment.entries],
                "ambiguous_entries": [
                    _entry_ref(m) for m in shipment.ambiguous_entries
                ],
            }
        )
    latest = max((str(e["sales_date"])[:10] for e in entries), default=None)
    return {"latest_sales_date": latest, "items": items}


# ---------------------------------------------------------------------------
# 送品の消し込みの「要確認」: 受注に当たらない明細 (Issue #682)
# ---------------------------------------------------------------------------


def list_unmatched_entries(
    db: Client, tenant_id: str, days: int, limit: int
) -> dict[str, Any]:
    """受注に当たらない弥生の明細を、原因（突合の状態）ごとに (得意先, 商品コード) でまとめる。

    対象の期間は取り込んだ明細の最新の売上日から `days` 日分（古い明細の起票漏れは対応しない前提）。
    突合は他の受注と候補が重なるかを見るため全件で行い、まとめるときだけ期間で絞る。
    `limit` は原因ごとの上限で、`counts` は上限で切る前の件数。受注の起票・送品済みにする操作はしない
    """
    snapshot = load_snapshot(db, tenant_id)
    matcher = ShipmentMatcher(snapshot)
    entries = fetch_entries(db, tenant_id)
    latest = max(
        (date.fromisoformat(str(e["sales_date"])[:10]) for e in entries),
        default=None,
    )
    since = latest - timedelta(days=days - 1) if latest is not None else None
    groups = group_unmatched_entries(
        (matcher.match_entry(e) for e in entries), since=since
    )

    counts = {status: 0 for status in UNMATCHED_ENTRY_STATUSES}
    items = []
    for group in groups:
        counts[group.status] += 1
        if counts[group.status] > limit:
            continue
        entry = group.latest
        items.append(
            {
                "status": group.status,
                "customer_code": entry["customer_code"],
                "customer_code_key": group.customer_code_key,
                "customer_name": entry.get("customer_name"),
                "product_code": entry["product_code"],
                "product_code_key": group.product_code_key,
                "product_name": entry.get("product_name"),
                "latest_note": entry.get("note"),
                "entry_count": group.entry_count,
                "total_qty": group.total_qty,
                "last_sales_date": (
                    group.last_sales_date.isoformat() if group.last_sales_date else None
                ),
                "customer_ids": sorted(group.customer_ids),
                "product_ids": sorted(group.product_ids),
                "note_deadlines": [d.isoformat() for d in sorted(group.note_deadlines)],
                "candidate_order_ids": sorted(group.candidate_order_ids),
            }
        )
    return {
        "latest_sales_date": latest.isoformat() if latest else None,
        "since": since.isoformat() if since else None,
        "counts": counts,
        "truncated": any(n > limit for n in counts.values()),
        "items": items,
    }


# ---------------------------------------------------------------------------
# 送品の消し込みの「要確認」: 日報の進捗が追いついていない受注 (Issue #683)
# ---------------------------------------------------------------------------


def fetch_progress_good_qty(db: Client, tenant_id: str) -> dict[tuple[int, int], int]:
    """(受注 ID, 工程ルート ID) → 割り付けた良品数（`order_process_progress`）。"""
    # 主キーは (order_id, process_routing_id) で `id` 列が無いので、`_select_all()` を使わない
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.ORDER_PROCESS_PROGRESS.value)
            .select("order_id, process_routing_id, good_qty")
            .eq("tenant_id", tenant_id)
            .order("order_id")
            .order("process_routing_id")
        )
    )
    return {
        (int(r["order_id"]), int(r["process_routing_id"])): int(r.get("good_qty") or 0)
        for r in rows
    }


def fetch_review_unallocated(db: Client, tenant_id: str) -> list[ReviewUnallocated]:
    """原因の判定に使う理由の未割当の実績（テナント単位で1回。受注ごとに問い合わせない）。"""
    rows = _select_all(
        db,
        SupabaseTableName.DAILY_REPORT_UNALLOCATED_ACTUALS,
        "id, product_id, process_name, reason, work_date, qty",
        tenant_id,
        lambda q: q.in_("reason", sorted(REVIEW_UNALLOCATED_REASONS)),
    )
    return [
        ReviewUnallocated(
            product_id=int(r["product_id"]),
            process_name=str(r.get("process_name") or ""),
            reason=r["reason"],
            work_date=_to_date(r.get("work_date")),
            qty=int(r.get("qty") or 0),
        )
        for r in rows
        if r.get("product_id") is not None
    ]


def list_order_reviews(db: Client, tenant_id: str) -> dict[str, Any]:
    """弥生で送品済みなのに日報の進捗が追いついていない受注と原因（`shipment_review`）。

    弥生の突合は他の受注と候補が重なるかを見るため全件で行う。結果は保存しない
    """
    snapshot = load_snapshot(db, tenant_id)
    matcher = ShipmentMatcher(snapshot)
    entries = fetch_entries(db, tenant_id)
    shipments = {
        order_id: ReviewShipment(
            shipped_qty=s.shipped_qty, last_sales_date=s.last_sales_date
        )
        for order_id, s in summarize_by_order(
            matcher.match_entry(e) for e in entries
        ).items()
        if s.entries
    }
    orders = [
        ReviewOrder(
            id=o.id,
            product_id=int(o.product_id),
            status=o.status,
            order_date=o.order_date,
        )
        for o in snapshot.orders
        if o.product_id is not None
        and o.status in REVIEW_ORDER_STATUSES
        and o.id in shipments
    ]
    reviews = (
        review_orders(
            orders,
            shipments,
            fetch_progress_good_qty(db, tenant_id),
            load_routings(db, tenant_id),
            load_untracked_process_names(db, tenant_id),
            fetch_review_unallocated(db, tenant_id),
        )
        if orders
        else []
    )
    counts = {cause: 0 for cause in REVIEW_CAUSES}
    for review in reviews:
        counts[review.cause] += 1
    return {
        "computed_at": fetch_last_computed_at(db, tenant_id),
        "counts": counts,
        "items": [
            {
                "order_id": r.order_id,
                "product_id": r.product_id,
                "cause": r.cause,
                "shipped_qty": r.shipped_qty,
                "last_sales_date": (
                    r.last_sales_date.isoformat() if r.last_sales_date else None
                ),
                "final_process_name": r.final_process_name,
                "final_good_qty": r.final_good_qty,
                "unallocated_qty": r.unallocated_qty,
                "process_names": list(r.process_names),
            }
            for r in reviews
        ],
    }


# ---------------------------------------------------------------------------
# 名寄せの画面: 得意先・商品の一覧
# ---------------------------------------------------------------------------


@dataclass
class _Group:
    """同じキーの明細のまとめ。表示する弥生の表記は売上日が最も新しい行の値を採る。"""

    latest: dict[str, Any]
    entry_count: int = 0
    entries: list[dict[str, Any]] = field(default_factory=list)

    def add(self, entry: dict[str, Any]) -> None:
        self.entry_count += 1
        self.entries.append(entry)
        if str(entry["sales_date"]) >= str(self.latest["sales_date"]):
            self.latest = entry


def _group_by(
    entries: list[dict[str, Any]], key: Callable[[dict[str, Any]], Any]
) -> dict[Any, _Group]:
    groups: dict[Any, _Group] = {}
    for entry in entries:
        k = key(entry)
        if k not in groups:
            groups[k] = _Group(latest=entry)
        groups[k].add(entry)
    return groups


def _ids_by_key(
    rows: list[dict[str, Any]], key: Callable[[dict[str, Any]], Any]
) -> dict[Any, str]:
    return {key(r): r["id"] for r in rows}


def list_customer_items(db: Client, tenant_id: str) -> list[dict[str, Any]]:
    """得意先ごとの照合状況と候補（名寄せの画面）。"""
    snapshot = load_snapshot(db, tenant_id)
    matcher = ShipmentMatcher(snapshot)
    entries = fetch_entries(db, tenant_id)
    links = _select_all(
        db,
        SupabaseTableName.SHIPMENT_CUSTOMER_LINKS,
        "id, customer_code, customer_id",
        tenant_id,
    )
    ignored = _ids_by_key(
        _select_all(
            db,
            SupabaseTableName.SHIPMENT_IGNORED_CODES,
            "id, kind, customer_code, product_code",
            tenant_id,
            lambda q: q.eq("kind", "customer"),
        ),
        lambda r: r["customer_code"],
    )

    items = []
    for code_key, group in _group_by(
        entries, lambda e: normalize_code(e["customer_code"])
    ).items():
        latest = group.latest
        resolution = matcher.resolve_customer(
            latest["customer_code"], latest.get("customer_name")
        )
        # 商流の推定: 製品が決まらない行の品名が、別の顧客の受注の製品に当たるか
        flow_counts: dict[int, int] = {}
        unmatched_products = 0
        for entry in group.entries:
            match = matcher.match_entry(entry)
            if match.status not in ("unmatched_product", "unmatched_customer"):
                continue
            unmatched_products += 1
            for candidate in matcher.cross_customer_candidates(
                entry.get("product_name"), resolution.customer_ids
            ):
                for customer_id in candidate.customer_ids:
                    flow_counts[customer_id] = flow_counts.get(customer_id, 0) + 1
        items.append(
            {
                "customer_code": latest["customer_code"],
                "code_key": code_key,
                "customer_name": latest.get("customer_name"),
                "entry_count": group.entry_count,
                "last_sales_date": str(latest["sales_date"])[:10],
                "links": [
                    {"id": r["id"], "customer_id": int(r["customer_id"])}
                    for r in links
                    if r["customer_code"] == code_key
                ],
                "auto_customer_id": (
                    next(iter(resolution.customer_ids))
                    if resolution.method == "name"
                    else None
                ),
                "ignored_id": ignored.get(code_key),
                "name_candidate_ids": matcher.suggest_customers_by_name(
                    latest.get("customer_name")
                ),
                "flow_candidates": [
                    {"customer_id": customer_id, "entry_count": count}
                    for customer_id, count in sorted(
                        flow_counts.items(), key=lambda kv: (-kv[1], kv[0])
                    )
                ],
                "unmatched_entry_count": unmatched_products,
            }
        )
    items.sort(key=lambda i: i["last_sales_date"], reverse=True)
    items.sort(key=lambda i: i["entry_count"], reverse=True)
    return items


def list_product_items(db: Client, tenant_id: str) -> list[dict[str, Any]]:
    """(得意先, 商品コード) ごとの照合状況と候補（名寄せの画面）。"""
    snapshot = load_snapshot(db, tenant_id)
    matcher = ShipmentMatcher(snapshot)
    entries = fetch_entries(db, tenant_id)
    links = _select_all(
        db,
        SupabaseTableName.SHIPMENT_PRODUCT_LINKS,
        "id, customer_code, product_code, product_id",
        tenant_id,
    )
    link_by_key = {(r["customer_code"], r["product_code"]): r for r in links}
    ignored_rows = _select_all(
        db,
        SupabaseTableName.SHIPMENT_IGNORED_CODES,
        "id, kind, customer_code, product_code",
        tenant_id,
    )
    ignored_products = _ids_by_key(
        [r for r in ignored_rows if r["kind"] == "product"],
        lambda r: (r["customer_code"], r["product_code"]),
    )
    ignored_customers = {
        r["customer_code"] for r in ignored_rows if r["kind"] == "customer"
    }

    items = []
    for key, group in _group_by(
        entries,
        lambda e: (
            normalize_code(e["customer_code"]),
            normalize_code(e["product_code"]),
        ),
    ).items():
        customer_key, product_key = key
        latest = group.latest
        customer = matcher.resolve_customer(
            latest["customer_code"], latest.get("customer_name")
        )
        resolution = matcher.resolve_product(
            latest["customer_code"],
            latest["product_code"],
            latest.get("product_name"),
            customer.customer_ids,
        )
        link = link_by_key.get(key)
        cross = (
            matcher.cross_customer_candidates(
                latest.get("product_name"), customer.customer_ids
            )
            if resolution.product_id is None
            else []
        )
        items.append(
            {
                "customer_code": latest["customer_code"],
                "customer_code_key": customer_key,
                "customer_name": latest.get("customer_name"),
                "product_code": latest["product_code"],
                "product_code_key": product_key,
                "product_name": latest.get("product_name"),
                "entry_count": group.entry_count,
                "last_sales_date": str(latest["sales_date"])[:10],
                "customer_ids": sorted(customer.customer_ids),
                "link": (
                    {"id": link["id"], "product_id": int(link["product_id"])}
                    if link
                    else None
                ),
                "auto_product_id": (
                    resolution.product_id if resolution.method != "link" else None
                ),
                "auto_method": (
                    resolution.method if resolution.method != "link" else None
                ),
                "ignored_id": ignored_products.get(key),
                "customer_ignored": customer_key in ignored_customers,
                "candidate_product_ids": list(resolution.candidate_ids),
                "cross_customer_candidates": [
                    {"product_id": c.product_id, "customer_ids": list(c.customer_ids)}
                    for c in cross
                ],
            }
        )
    items.sort(key=lambda i: i["last_sales_date"], reverse=True)
    items.sort(key=lambda i: i["entry_count"], reverse=True)
    return items

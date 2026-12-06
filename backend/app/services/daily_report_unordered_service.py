"""日報の実績の③「受注の無い製造を確かめる」の行き先の参照 (Issue #740, Epic #739)。

判定は `daily_report_unordered`（純粋関数）。ここではルーターからユーザー JWT（RLS）で呼ばれ、cron が保存した
割り付けの結果（未割当・受注×工程の進捗・作り置きの推定）と受注を読んで、(製品, 日報の顧客先, 行き先) の
まとまりを返す。行き先は保存しない（割り付けは cron がテナント単位で全量を置き換える。Issue #490）。
"""

from datetime import date, datetime
from typing import Any

from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services.daily_report_allocation_service import (
    _parse_date,
    _to_jst_date,
    fetch_last_computed_at,
)
from app.services.daily_report_coverage import (
    CLOSED_ORDER_STATUSES,
    OPEN_ORDER_STATUSES,
    UNAPPROVED_ORDER_STATUSES,
    period_start,
)
from app.services.daily_report_coverage_service import fetch_stocked_product_ids
from app.services.daily_report_name_matching_service import fetch_all_rows
from app.services.daily_report_unordered import (
    ALLOCATE_DESTINATIONS,
    UNORDERED_REASONS,
    OrderInfo,
    OrderProcessProgress,
    UnorderedActual,
    UnorderedGroup,
    group_unordered,
)
from app.services.forecast_mark_service import load_product_forecast_marks
from app.services.forecast_service import marks_for_customers
from app.utils.calendar import JST
from supabase import Client  # type: ignore

_ORDER_STATUSES = (
    *OPEN_ORDER_STATUSES,
    *UNAPPROVED_ORDER_STATUSES,
    *CLOSED_ORDER_STATUSES,
)


def _fetch_unordered_actuals(db: Client, tenant_id: str) -> list[UnorderedActual]:
    """③で扱う理由の未割当の実績（すべての期間。行き先の判定に期間外の実績も使う）。"""
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.DAILY_REPORT_UNALLOCATED_ACTUALS.value)
            .select(
                "id, product_id, customer_id, process_name, work_date, qty, reason, "
                "daily_report_entries(product_raw, customer_raw)"
            )
            .eq("tenant_id", tenant_id)
            .in_("reason", list(UNORDERED_REASONS))
            .order("id")
        )
    )
    actuals: list[UnorderedActual] = []
    for row in rows:
        entry = row.get("daily_report_entries") or {}
        customer_id = row.get("customer_id")
        actuals.append(
            UnorderedActual(
                id=int(row["id"]),
                product_id=int(row["product_id"]),
                customer_id=int(customer_id) if customer_id is not None else None,
                process_name=row["process_name"],
                work_date=_parse_date(row.get("work_date")),
                qty=int(row["qty"]),
                reason=row["reason"],
                product_raw=entry.get("product_raw"),
                customer_raw=entry.get("customer_raw"),
            )
        )
    return actuals


def _fetch_orders(db: Client, tenant_id: str) -> list[dict[str, Any]]:
    return fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.ORDERS.value)
            .select(
                "id, order_number, product_id, customer_id, status, quantity, "
                "order_date, deadline_date, confirmed_deadline, shipped_at"
            )
            .eq("tenant_id", tenant_id)
            .in_("status", list(_ORDER_STATUSES))
            .not_.is_("product_id", "null")
            .order("id")
        )
    )


def _order_info(row: dict[str, Any]) -> OrderInfo:
    customer_id = row.get("customer_id")
    shipped_on = None
    if row["status"] in CLOSED_ORDER_STATUSES:
        # 送品日時の列（#591）を足す前に出荷した受注は記録が無いので納期で代用する（作り置きの推定と同じ）
        shipped_on = (
            _to_jst_date(row.get("shipped_at"))
            or _parse_date(row.get("deadline_date"))
            or _parse_date(row.get("confirmed_deadline"))
        )
    return OrderInfo(
        id=int(row["id"]),
        product_id=int(row["product_id"]),
        customer_id=int(customer_id) if customer_id is not None else None,
        status=row["status"],
        quantity=int(row.get("quantity") or 0),
        order_date=_to_jst_date(row.get("order_date")),
        desired_deadline=_parse_date(row.get("deadline_date")),
        shipped_on=shipped_on,
    )


def _fetch_progress(db: Client, tenant_id: str) -> list[OrderProcessProgress]:
    """受注×工程の割り付いた良品数（割り付けの候補の受注の、日報で追う工程だけに行がある）。"""
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.ORDER_PROCESS_PROGRESS.value)
            .select(
                "order_id, process_routing_id, good_qty, "
                "process_routings(sequence_order, process_name)"
            )
            .eq("tenant_id", tenant_id)
            # 主キーは (order_id, process_routing_id)。id 列は無い
            .order("order_id")
            .order("process_routing_id")
        )
    )
    progress: list[OrderProcessProgress] = []
    for row in rows:
        routing = row.get("process_routings") or {}
        name = (routing.get("process_name") or "").strip()
        if not name:
            continue
        progress.append(
            OrderProcessProgress(
                order_id=int(row["order_id"]),
                process_name=name,
                sequence_order=int(routing.get("sequence_order") or 0),
                good_qty=int(row.get("good_qty") or 0),
            )
        )
    return progress


def _fetch_by_id(db: Client, table: str, columns: str, tenant_id: str) -> list[dict]:
    return fetch_all_rows(
        lambda: db.table(table).select(columns).eq("tenant_id", tenant_id).order("id")
    )


def _process_sequence(db: Client, tenant_id: str) -> dict[tuple[int, str], int]:
    """(製品, 工程名) → 工程ルートの順（同じ工程名の行は最小の sequence_order）。"""
    sequence: dict[tuple[int, str], int] = {}
    for row in _fetch_by_id(
        db,
        SupabaseTableName.PROCESS_ROUTINGS.value,
        "id, product_id, sequence_order, process_name",
        tenant_id,
    ):
        name = (row.get("process_name") or "").strip()
        if row.get("product_id") is None or not name:
            continue
        key = (int(row["product_id"]), name)
        order = int(row.get("sequence_order") or 0)
        if key not in sequence or order < sequence[key]:
            sequence[key] = order
    return sequence


def _iso(value: date | None) -> str | None:
    return value.isoformat() if value else None


def get_unordered(
    db: Client,
    tenant_id: str,
    months: int | None,
    today: date | None = None,
) -> dict[str, Any]:
    """未割当の実績の (製品, 日報の顧客先, 行き先) ごとのまとまり（数量の多い順）。

    `months` は直近何か月（今月を含む、JST）の加工日で絞り込むか。None ならすべての期間。
    加工日の無い実績は常に含める（照合状況と同じ）。
    """
    today = today or datetime.now(JST).date()
    since = period_start(today, months)
    actuals = _fetch_unordered_actuals(db, tenant_id)
    order_rows = _fetch_orders(db, tenant_id)
    orders = [_order_info(row) for row in order_rows]
    progress = _fetch_progress(db, tenant_id)
    sequence = _process_sequence(db, tenant_id)
    groups = group_unordered(
        actuals,
        orders,
        progress,
        fetch_stocked_product_ids(db, tenant_id),
        since=since,
        process_sequence=sequence,
    )

    customer_labels = {
        int(c["id"]): c.get("alias") or c["name"]
        for c in _fetch_by_id(
            db, SupabaseTableName.CUSTOMERS.value, "id, name, alias", tenant_id
        )
    }
    products = {
        int(p["id"]): p
        for p in _fetch_by_id(
            db, SupabaseTableName.PRODUCTS.value, "id, name, code", tenant_id
        )
    }
    # 受注を起票するまとまりに、その製品のまだ受注になっていない内示を並べる（Issue #732）
    forecast_marks = (
        load_product_forecast_marks(db, tenant_id, today)
        if any(g.destination == "register" for g in groups)
        else {}
    )
    order_numbers = {int(r["id"]): r.get("order_number") for r in order_rows}
    order_by_id = {o.id: o for o in orders}
    # 受注ごとの工程（工程ルートの順）。同じ工程名の行は最小の sequence_order の行だけ（割り付けが計上する行）
    progress_by_order: dict[int, dict[str, OrderProcessProgress]] = {}
    for p in sorted(progress, key=lambda p: (p.order_id, p.sequence_order)):
        progress_by_order.setdefault(p.order_id, {}).setdefault(p.process_name, p)

    def candidate(order_id: int) -> dict[str, Any]:
        order = order_by_id[order_id]
        product = products.get(order.product_id) or {}
        return {
            "id": order.id,
            "order_number": order_numbers.get(order.id),
            "product_name": product.get("name"),
            "product_code": product.get("code"),
            "customer_id": order.customer_id,
            "customer_name": customer_labels.get(order.customer_id)
            if order.customer_id is not None
            else None,
            "order_date": _iso(order.order_date),
            "desired_deadline": _iso(order.desired_deadline),
            "quantity": order.quantity,
            "processes": [
                {
                    "process_name": p.process_name,
                    "good_qty": p.good_qty,
                    "remaining": max(order.quantity - p.good_qty, 0),
                }
                for p in progress_by_order.get(order.id, {}).values()
            ],
        }

    def item(g: UnorderedGroup) -> dict[str, Any]:
        product = products.get(g.product_id) or {}
        return {
            "product_id": g.product_id,
            "product_name": product.get("name"),
            "product_code": product.get("code"),
            "customer_id": g.customer_id,
            "customer_name": customer_labels.get(g.customer_id)
            if g.customer_id is not None
            else None,
            "destination": g.destination,
            "row_count": g.row_count,
            "qty": g.qty,
            "first_work_date": _iso(g.first_work_date),
            "last_work_date": _iso(g.last_work_date),
            "processes": [
                {"process_name": p.process_name, "row_count": p.row_count, "qty": p.qty}
                for p in g.processes
            ],
            "product_raws": g.product_raws,
            "customer_raws": g.customer_raws,
            "open_order_count": g.open_order_count,
            "open_order_quantity": g.open_order_quantity,
            "last_shipped_on": _iso(g.last_shipped_on),
            "candidate_orders": [
                candidate(order_id)
                for order_id in g.candidate_order_ids
                if order_id in order_by_id
            ]
            if g.destination in ALLOCATE_DESTINATIONS
            else [],
            "forecasts": marks_for_customers(
                forecast_marks.get(g.product_id, []),
                [g.customer_id] if g.customer_id is not None else [],
            )
            if g.destination == "register"
            else [],
        }

    return {
        "computed_at": fetch_last_computed_at(db, tenant_id),
        "since": since,
        "items": [item(g) for g in groups],
    }

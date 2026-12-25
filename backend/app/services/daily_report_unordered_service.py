"""日報の実績の③「受注の無い製造を確かめる」の行き先の参照 (Issue #740, Epic #739)。

判定は `daily_report_unordered`（純粋関数）。ここではルーターからユーザー JWT（RLS）で呼ばれ、cron が保存した
割り付けの結果（未割当・受注×工程の進捗・作り置きの推定）と受注を読んで、(製品, 日報の顧客先, 行き先) の
まとまりを返す。行き先は保存しない（割り付けは cron がテナント単位で全量を置き換える。Issue #490）。

③の行から受注への引き当て（Issue #742）: 引き当ては受注詳細の作り置きの引き当て（#624）と同じ記録に RPC
`add_daily_report_unordered_assignment` で加算し、③からの1回の引き当てを `daily_report_unordered_assignments` に残す。
引き当てる数は画面から受け取らず、ここで反映待ちの引き当てを差し引いた割り付けの結果から求め直す（二重に引き当てさせない）。

確かめた結果（Issue #745）: 「受注を起票する」の行で予備として残す・見込みで作ったを記録すると、記録した数量（ここで
すべての期間の実績から求める）以下のあいだは `items` から外して `reviewed` に並べる。
"""

from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any, cast

from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services.daily_report_allocation_service import (
    _parse_date,
    _to_jst_date,
    fetch_last_computed_at,
    load_trade_flows,
    load_untracked_process_names,
)
from app.services.daily_report_allocator import TradeFlow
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
    PendingAssignment,
    RoutingProcess,
    UnorderedActual,
    UnorderedGroup,
    UnorderedReview,
    UnorderedReviewKind,
    apply_pending_assignments,
    assignable_quantities,
    fill_uncomputed_progress,
    group_unordered,
    review_states,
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
                "id, entry_id, product_id, customer_id, process_name, work_date, qty, "
                "reason, daily_report_entries(product_raw, customer_raw)"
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
                entry_id=int(row.get("entry_id") or 0),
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


def _fetch_routings(db: Client, tenant_id: str) -> list[RoutingProcess]:
    """製品の工程ルート（工程名の前後の空白を除く。製品・工程名の無い行は除く）。"""
    routings: list[RoutingProcess] = []
    for row in _fetch_by_id(
        db,
        SupabaseTableName.PROCESS_ROUTINGS.value,
        "id, product_id, sequence_order, process_name",
        tenant_id,
    ):
        name = (row.get("process_name") or "").strip()
        if row.get("product_id") is None or not name:
            continue
        routings.append(
            RoutingProcess(
                product_id=int(row["product_id"]),
                process_name=name,
                sequence_order=int(row.get("sequence_order") or 0),
            )
        )
    return routings


def _process_sequence(routings: list[RoutingProcess]) -> dict[tuple[int, str], int]:
    """(製品, 工程名) → 工程ルートの順（同じ工程名の行は最小の sequence_order）。"""
    sequence: dict[tuple[int, str], int] = {}
    for routing in routings:
        key = (routing.product_id, routing.process_name)
        if key not in sequence or routing.sequence_order < sequence[key]:
            sequence[key] = routing.sequence_order
    return sequence


def _iso(value: date | None) -> str | None:
    return value.isoformat() if value else None


def _parse_timestamp(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=UTC)


def _is_after(value: Any, computed_at: datetime | None) -> bool:
    """割り付けの最終計算より後か（一度も計算していなければ常に後）。`isAssignmentPending()` と同じ。"""
    at = _parse_timestamp(value)
    return computed_at is None or (at is not None and at > computed_at)


def _fetch_pending_assignments(
    db: Client, tenant_id: str, computed_at: datetime | None
) -> list[PendingAssignment]:
    """反映待ちの引き当て（受注詳細・③のどちらから登録したものも）の、前回の割り付けの後に増えた数。

    前回の割り付けで充当した数は引き当て元（`daily_report_stock_assignment_sources`）の合計。
    減らした（取り消した）分は、次の割り付けまで未割当に戻らない。
    """
    assignments = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.DAILY_REPORT_STOCK_ASSIGNMENTS.value)
            .select("id, order_id, process_name, qty, assigned_on, updated_at")
            .eq("tenant_id", tenant_id)
            .order("id")
        )
    )
    changed = [a for a in assignments if _is_after(a.get("updated_at"), computed_at)]
    if not changed:
        return []
    applied: dict[tuple[int, str], int] = {}
    for row in fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.DAILY_REPORT_STOCK_ASSIGNMENT_SOURCES.value)
            .select("order_id, process_name, entry_id, qty")
            .eq("tenant_id", tenant_id)
            .order("order_id")
            .order("process_name")
            .order("entry_id")
        )
    ):
        key = (int(row["order_id"]), row["process_name"])
        applied[key] = applied.get(key, 0) + int(row["qty"])
    pending: list[PendingAssignment] = []
    for a in changed:
        key = (int(a["order_id"]), a["process_name"])
        qty = int(a["qty"]) - applied.get(key, 0)
        assigned_on = _parse_date(a.get("assigned_on"))
        if qty > 0 and assigned_on is not None:
            pending.append(
                PendingAssignment(
                    order_id=key[0],
                    process_name=key[1],
                    qty=qty,
                    assigned_on=assigned_on,
                )
            )
    return pending


@dataclass
class UnorderedState:
    """③の判定に使う割り付けの結果（反映待ちの引き当てを差し引いた後）。"""

    computed_at: str | None
    actuals: list[UnorderedActual]
    order_rows: list[dict[str, Any]]
    orders: list[OrderInfo]
    progress: list[OrderProcessProgress]
    stocked_product_ids: set[int]
    sequence: dict[tuple[int, str], int]
    # ①の「受注以外の生産」で登録した製品（Issue #794）
    non_order_product_ids: set[int] = field(default_factory=set)
    # 商流（日報の顧客先と受注の顧客が違う製品。Issue #744）
    trade_flows: frozenset[TradeFlow] = frozenset()

    def groups(self, since: date | None = None) -> list[UnorderedGroup]:
        return group_unordered(
            self.actuals,
            self.orders,
            self.progress,
            self.stocked_product_ids,
            since=since,
            process_sequence=self.sequence,
            non_order_product_ids=self.non_order_product_ids,
            trade_flows=self.trade_flows,
        )

    @property
    def order_by_id(self) -> dict[int, OrderInfo]:
        return {o.id: o for o in self.orders}


def _fetch_non_order_marks(db: Client, tenant_id: str) -> list[dict[str, Any]]:
    return _fetch_by_id(
        db,
        SupabaseTableName.DAILY_REPORT_NON_ORDER_PRODUCTS.value,
        "id, product_id",
        tenant_id,
    )


def load_state(db: Client, tenant_id: str) -> UnorderedState:
    computed_at = fetch_last_computed_at(db, tenant_id)
    order_rows = _fetch_orders(db, tenant_id)
    orders = [_order_info(row) for row in order_rows]
    routings = _fetch_routings(db, tenant_id)
    # 再計算の前に確定した受注（③から起票した受注など）も引き当ての候補にする（Issue #743）
    progress = fill_uncomputed_progress(
        orders,
        _fetch_progress(db, tenant_id),
        routings,
        load_untracked_process_names(db, tenant_id),
    )
    actuals, progress = apply_pending_assignments(
        _fetch_unordered_actuals(db, tenant_id),
        orders,
        progress,
        _fetch_pending_assignments(db, tenant_id, _parse_timestamp(computed_at)),
    )
    return UnorderedState(
        computed_at=computed_at,
        actuals=actuals,
        order_rows=order_rows,
        orders=orders,
        progress=progress,
        stocked_product_ids=set(fetch_stocked_product_ids(db, tenant_id)),
        sequence=_process_sequence(routings),
        non_order_product_ids={
            int(r["product_id"]) for r in _fetch_non_order_marks(db, tenant_id)
        },
        trade_flows=load_trade_flows(db, tenant_id),
    )


# 「引き当てた・確かめた実績」に並べる③からの引き当ての期間（反映待ちのものは期間にかかわらず並べる）
RECENT_ASSIGNMENT_DAYS = 7

_UNORDERED_ASSIGNMENT_COLUMNS = (
    "id, order_id, customer_id, destination, processes, product_raws, customer_raws, "
    "first_work_date, last_work_date, row_count, created_at, canceled_at, replaced_by"
)


def _fetch_recent_assignments(
    db: Client, tenant_id: str, computed_at: datetime | None, now: datetime
) -> list[dict[str, Any]]:
    cutoff = now - timedelta(days=RECENT_ASSIGNMENT_DAYS)
    if computed_at is not None and computed_at < cutoff:
        cutoff = computed_at
    return fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.DAILY_REPORT_UNORDERED_ASSIGNMENTS.value)
            .select(_UNORDERED_ASSIGNMENT_COLUMNS)
            .eq("tenant_id", tenant_id)
            .gte("created_at", cutoff.isoformat())
            .order("created_at", desc=True)
            .order("id")
        )
    )


def _fetch_assigned_keys(db: Client, tenant_id: str) -> set[tuple[int, str]]:
    """今ある引き当ての (受注, 工程名)。受注詳細で取り消した引き当ては③の記録だけが残る。"""
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.DAILY_REPORT_STOCK_ASSIGNMENTS.value)
            .select("id, order_id, process_name")
            .eq("tenant_id", tenant_id)
            .order("id")
        )
    )
    return {(int(r["order_id"]), r["process_name"]) for r in rows}


def assignment_status(
    row: dict[str, Any],
    computed_at: datetime | None,
    assigned_keys: set[tuple[int, str]],
) -> str | None:
    """③からの引き当ての状態。「引き当てた・確かめた実績」に並べないものは None。

    - `pending`: 引き当てた後、まだ割り付けに反映されていない
    - `applied`: 反映済み
    - `cancel_pending`: 反映済みの引き当てを取り消し、まだ割り付けに反映されていない（実績は次の集計で③に戻る）

    反映前に取り消した（元に戻した）もの・引き当て先を変えた元のもの・受注詳細で工程ごと取り消したものは並べない。
    """
    order_id = int(row["order_id"])
    if row.get("canceled_at"):
        if row.get("replaced_by"):
            return None
        applied = not _is_after(row.get("created_at"), computed_at)
        return (
            "cancel_pending"
            if applied and _is_after(row.get("canceled_at"), computed_at)
            else None
        )
    processes = cast(list[dict[str, Any]], row.get("processes") or [])
    if not any((order_id, p.get("process_name")) in assigned_keys for p in processes):
        return None
    return "pending" if _is_after(row.get("created_at"), computed_at) else "applied"


def _assignment_source(row: dict[str, Any]) -> dict[str, int]:
    return {
        p["process_name"]: int(p["qty"])
        for p in cast(list[dict[str, Any]], row.get("processes") or [])
    }


def retarget_orders(state: UnorderedState, row: dict[str, Any]) -> list[OrderInfo]:
    """引き当て先を変えられる受注: 同じ製品の確定済み・生産中の、今の受注でない受注のうち、引き当てられる工程があるもの。"""
    current = state.order_by_id.get(int(row["order_id"]))
    if current is None:
        return []
    source = _assignment_source(row)
    candidates = [
        o
        for o in state.orders
        if o.product_id == current.product_id
        and o.id != current.id
        and o.status in OPEN_ORDER_STATUSES
        and assignable_quantities(source, o, state.progress)
    ]
    return sorted(
        candidates,
        key=lambda o: (
            o.desired_deadline is None,
            o.desired_deadline or date.min,
            o.id,
        ),
    )


_REVIEW_COLUMNS = "id, product_id, customer_id, kind, qty, recorded_at"


def _fetch_reviews(db: Client, tenant_id: str) -> list[dict[str, Any]]:
    return _fetch_by_id(
        db,
        SupabaseTableName.DAILY_REPORT_UNORDERED_REVIEWS.value,
        _REVIEW_COLUMNS,
        tenant_id,
    )


def _review(row: dict[str, Any]) -> UnorderedReview:
    customer_id = row.get("customer_id")
    return UnorderedReview(
        id=str(row["id"]),
        product_id=int(row["product_id"]),
        customer_id=int(customer_id) if customer_id is not None else None,
        kind=row["kind"],
        qty=int(row["qty"]),
    )


def _review_record(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "kind": row["kind"],
        "qty": int(row["qty"]),
        "recorded_at": row["recorded_at"],
    }


def get_unordered(
    db: Client,
    tenant_id: str,
    months: int | None,
    today: date | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """未割当の実績の (製品, 日報の顧客先, 行き先) ごとのまとまり（数量の多い順）と、③からの最近の引き当て。

    `months` は直近何か月（今月を含む、JST）の加工日で絞り込むか。None ならすべての期間。
    加工日の無い実績は常に含める（照合状況と同じ）。反映待ちの引き当ての分は実績から差し引く（Issue #742）。
    """
    now = now or datetime.now(UTC)
    today = today or now.astimezone(JST).date()
    since = period_start(today, months)
    state = load_state(db, tenant_id)
    all_groups = state.groups()
    groups = all_groups if since is None else state.groups(since)
    # 確かめた結果（Issue #745）。閉じたかはすべての期間の実績の数量で決める
    review_rows = {str(r["id"]): r for r in _fetch_reviews(db, tenant_id)}
    reviews = review_states(all_groups, (_review(r) for r in review_rows.values()))
    computed_at = _parse_timestamp(state.computed_at)
    recent = _fetch_recent_assignments(db, tenant_id, computed_at, now)
    assigned_keys = _fetch_assigned_keys(db, tenant_id) if recent else set()
    assignment_rows = [
        (row, status_)
        for row in recent
        if (status_ := assignment_status(row, computed_at, assigned_keys)) is not None
    ]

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
    order_numbers = {int(r["id"]): r.get("order_number") for r in state.order_rows}
    order_by_id = state.order_by_id
    # 受注ごとの工程（工程ルートの順）。同じ工程名の行は最小の sequence_order の行だけ（割り付けが計上する行）
    progress_by_order: dict[int, dict[str, OrderProcessProgress]] = {}
    for p in sorted(state.progress, key=lambda p: (p.order_id, p.sequence_order)):
        progress_by_order.setdefault(p.order_id, {}).setdefault(p.process_name, p)

    def customer_label(customer_id: int | None) -> str | None:
        return customer_labels.get(customer_id) if customer_id is not None else None

    def candidate(order: OrderInfo) -> dict[str, Any]:
        product = products.get(order.product_id) or {}
        return {
            "id": order.id,
            "order_number": order_numbers.get(order.id),
            "product_name": product.get("name"),
            "product_code": product.get("code"),
            "customer_id": order.customer_id,
            "customer_name": customer_label(order.customer_id),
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
        review = (
            reviews.get((g.product_id, g.customer_id))
            if g.destination == "register"
            else None
        )
        return {
            "product_id": g.product_id,
            "product_name": product.get("name"),
            "product_code": product.get("code"),
            "customer_id": g.customer_id,
            "customer_name": customer_label(g.customer_id),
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
                candidate(order_by_id[order_id])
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
            "review": _review_record(review_rows[review[0].id]) if review else None,
        }

    def is_closed(g: UnorderedGroup) -> bool:
        if g.destination != "register":
            return False
        review = reviews.get((g.product_id, g.customer_id))
        return review is not None and review[1]

    def assignment(row: dict[str, Any], status_: str) -> dict[str, Any]:
        order = order_by_id.get(int(row["order_id"]))
        product = (products.get(order.product_id) if order else None) or {}
        customer_id = row.get("customer_id")
        processes = cast(list[dict[str, Any]], row.get("processes") or [])
        return {
            "id": row["id"],
            "order_id": int(row["order_id"]),
            "order": candidate(order) if order else None,
            "product_id": order.product_id if order else None,
            "product_name": product.get("name"),
            "product_code": product.get("code"),
            "customer_id": customer_id,
            "customer_name": customer_label(customer_id),
            "destination": row["destination"],
            "product_raws": row.get("product_raws") or [],
            "customer_raws": row.get("customer_raws") or [],
            "first_work_date": row.get("first_work_date"),
            "last_work_date": row.get("last_work_date"),
            "row_count": int(row.get("row_count") or 0),
            "processes": [
                {
                    "process_name": p["process_name"],
                    "qty": int(p["qty"]),
                    "previous_qty": int(p.get("previous_qty") or 0),
                }
                for p in processes
            ],
            "qty": max((int(p["qty"]) for p in processes), default=0),
            "status": status_,
            "created_at": row["created_at"],
            "canceled_at": row.get("canceled_at"),
            "retarget_orders": [candidate(o) for o in retarget_orders(state, row)]
            if status_ != "cancel_pending"
            else [],
        }

    return {
        "computed_at": state.computed_at,
        "since": since,
        "items": [item(g) for g in groups if not is_closed(g)],
        "reviewed": [item(g) for g in groups if is_closed(g)],
        "assignments": [assignment(row, s) for row, s in assignment_rows],
        "non_order_marks": [
            {"id": str(r["id"]), "product_id": int(r["product_id"])}
            for r in _fetch_non_order_marks(db, tenant_id)
        ],
    }


class UnorderedAssignmentError(Exception):
    """③からの引き当てができない。`status_code` は API で返す HTTP ステータス。"""

    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


# 画面が古い（引き当て済み・行き先が変わった・受注の残りが無くなった）ときの文言
STALE_MESSAGE = "この実績はもう引き当てられません。画面を更新してください"


def _rpc_add(
    db: Client,
    tenant_id: str,
    *,
    order_id: int,
    customer_id: int | None,
    destination: str,
    quantities: list[tuple[str, int]],
    product_raws: list[str],
    customer_raws: list[str],
    first_work_date: date | str | None,
    last_work_date: date | str | None,
    row_count: int,
    replaces: str | None = None,
) -> dict[str, Any]:
    def iso(value: date | str | None) -> str | None:
        return value.isoformat() if isinstance(value, date) else value

    result = db.rpc(
        "add_daily_report_unordered_assignment",
        {
            "p_tenant_id": tenant_id,
            "p_order_id": order_id,
            "p_customer_id": customer_id,
            "p_destination": destination,
            "p_processes": [{"process_name": n, "qty": q} for n, q in quantities],
            "p_product_raws": product_raws,
            "p_customer_raws": customer_raws,
            "p_first_work_date": iso(first_work_date),
            "p_last_work_date": iso(last_work_date),
            "p_row_count": row_count,
            "p_replaces": replaces,
        },
    ).execute()
    data = result.data
    row = data[0] if isinstance(data, list) else data
    return cast(dict[str, Any], row)


def _result(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "order_id": int(row["order_id"]),
        "processes": [
            {
                "process_name": p["process_name"],
                "qty": int(p["qty"]),
                "previous_qty": int(p.get("previous_qty") or 0),
            }
            for p in cast(list[dict[str, Any]], row.get("processes") or [])
        ],
    }


def add_assignment(
    db: Client,
    tenant_id: str,
    *,
    order_id: int,
    product_id: int,
    customer_id: int | None,
    destination: str,
) -> dict[str, Any]:
    """③の行（製品, 日報の顧客先, 行き先）の実績を受注に引き当てる。工程ごとの数は min(実績の数, 受注の残り)。"""
    state = load_state(db, tenant_id)
    group = next(
        (
            g
            for g in state.groups()
            if g.product_id == product_id
            and g.customer_id == customer_id
            and g.destination == destination
        ),
        None,
    )
    if group is None or destination not in ALLOCATE_DESTINATIONS:
        raise UnorderedAssignmentError(409, STALE_MESSAGE)
    order = state.order_by_id.get(order_id)
    if order is None or order_id not in group.candidate_order_ids:
        raise UnorderedAssignmentError(409, STALE_MESSAGE)
    quantities = assignable_quantities(
        {p.process_name: p.qty for p in group.processes}, order, state.progress
    )
    if not quantities:
        raise UnorderedAssignmentError(409, STALE_MESSAGE)
    row = _rpc_add(
        db,
        tenant_id,
        order_id=order_id,
        customer_id=customer_id,
        destination=destination,
        quantities=quantities,
        product_raws=group.product_raws,
        customer_raws=group.customer_raws,
        first_work_date=group.first_work_date,
        last_work_date=group.last_work_date,
        row_count=group.row_count,
    )
    return _result(row)


def _fetch_assignment(db: Client, tenant_id: str, assignment_id: str) -> dict[str, Any]:
    result = (
        db.table(SupabaseTableName.DAILY_REPORT_UNORDERED_ASSIGNMENTS.value)
        .select(_UNORDERED_ASSIGNMENT_COLUMNS)
        .eq("tenant_id", tenant_id)
        .eq("id", assignment_id)
        .limit(1)
        .execute()
    )
    rows = cast(list[dict[str, Any]], result.data or [])
    if not rows:
        raise UnorderedAssignmentError(404, "引き当てが見つかりません")
    return rows[0]


def retarget_assignment(
    db: Client, tenant_id: str, assignment_id: str, order_id: int
) -> dict[str, Any]:
    """③からの引き当ての引き当て先を変える（取り消して別の受注に引き当てる）。工程ごとの数は min(引き当てた数, 受注の残り)。"""
    row = _fetch_assignment(db, tenant_id, assignment_id)
    if row.get("canceled_at"):
        raise UnorderedAssignmentError(409, "この引き当ては取り消し済みです")
    state = load_state(db, tenant_id)
    order = next((o for o in retarget_orders(state, row) if o.id == order_id), None)
    if order is None:
        raise UnorderedAssignmentError(409, "この受注には引き当てられません")
    quantities = assignable_quantities(_assignment_source(row), order, state.progress)
    new_row = _rpc_add(
        db,
        tenant_id,
        order_id=order_id,
        customer_id=row.get("customer_id"),
        # 日報の顧客先と受注の顧客が違えば別の顧客の受注への引き当て
        destination="allocate_other"
        if row.get("customer_id") is not None
        and order.customer_id != row.get("customer_id")
        else "allocate_later",
        quantities=quantities,
        product_raws=row.get("product_raws") or [],
        customer_raws=row.get("customer_raws") or [],
        first_work_date=row.get("first_work_date"),
        last_work_date=row.get("last_work_date"),
        row_count=int(row.get("row_count") or 0),
        replaces=assignment_id,
    )
    return _result(new_row)


def cancel_assignment(db: Client, tenant_id: str, assignment_id: str) -> dict[str, Any]:
    """③からの引き当てを取り消す（足した分を減らす。他に変更が無ければ引き当てる前の数に戻る）。"""
    result = db.rpc(
        "cancel_daily_report_unordered_assignment",
        {"p_tenant_id": tenant_id, "p_id": assignment_id},
    ).execute()
    data = result.data
    return _result(cast(dict[str, Any], data[0] if isinstance(data, list) else data))


# 確かめる行が無くなった（引き当てた・起票した・取り直しで行き先が変わった）ときの文言
STALE_REVIEW_MESSAGE = (
    "この実績はもう受注を起票する行にありません。画面を更新してください"
)


def add_review(
    db: Client,
    tenant_id: str,
    *,
    product_id: int,
    customer_id: int | None,
    kind: UnorderedReviewKind,
) -> dict[str, Any]:
    """「受注を起票する」の行（製品, 日報の顧客先）で確かめた結果を記録する (Issue #745)。

    数量は画面から受け取らず、すべての期間の実績での今の行の数量を記録する（期間の絞り込みで閉じたり開いたりしない）。
    同じ行の記録があれば書き換える。
    """
    state = load_state(db, tenant_id)
    group = next(
        (
            g
            for g in state.groups()
            if g.product_id == product_id
            and g.customer_id == customer_id
            and g.destination == "register"
        ),
        None,
    )
    if group is None or group.qty <= 0:
        raise UnorderedAssignmentError(409, STALE_REVIEW_MESSAGE)
    result = db.rpc(
        "record_daily_report_unordered_review",
        {
            "p_tenant_id": tenant_id,
            "p_product_id": product_id,
            "p_customer_id": customer_id,
            "p_kind": kind,
            "p_qty": group.qty,
        },
    ).execute()
    data = result.data
    return _review_record(
        cast(dict[str, Any], data[0] if isinstance(data, list) else data)
    )


def add_non_order_mark(
    db: Client, tenant_id: str, user_id: str, product_id: int
) -> dict[str, Any]:
    """①の「受注以外の生産」で登録した製品の印を付ける（Issue #794）。付けてあれば同じ印を返す。"""
    table = SupabaseTableName.DAILY_REPORT_NON_ORDER_PRODUCTS.value
    existing = (
        db.table(table)
        .select("id, product_id")
        .eq("tenant_id", tenant_id)
        .eq("product_id", product_id)
        .execute()
    )
    if existing.data:
        row = cast(list[dict[str, Any]], existing.data)[0]
    else:
        inserted = (
            db.table(table)
            .insert(
                {
                    "tenant_id": tenant_id,
                    "product_id": product_id,
                    "created_by": user_id,
                }
            )
            .execute()
        )
        row = cast(list[dict[str, Any]], inserted.data)[0]
    return {"id": str(row["id"]), "product_id": int(row["product_id"])}


def delete_non_order_mark(db: Client, tenant_id: str, mark_id: str) -> None:
    """受注以外の生産の印を外す。製品の行は「受注を起票する」に戻る。"""
    result = (
        db.table(SupabaseTableName.DAILY_REPORT_NON_ORDER_PRODUCTS.value)
        .delete()
        .eq("tenant_id", tenant_id)
        .eq("id", mark_id)
        .execute()
    )
    if not result.data:
        raise UnorderedAssignmentError(404, "受注以外の生産の印が見つかりません")


def delete_review(db: Client, tenant_id: str, review_id: str) -> None:
    """確かめた結果を取り消す（元に戻す）。行は③の「受注を起票する」に戻る。"""
    result = (
        db.table(SupabaseTableName.DAILY_REPORT_UNORDERED_REVIEWS.value)
        .delete()
        .eq("tenant_id", tenant_id)
        .eq("id", review_id)
        .execute()
    )
    if not result.data:
        raise UnorderedAssignmentError(404, "確かめた結果が見つかりません")

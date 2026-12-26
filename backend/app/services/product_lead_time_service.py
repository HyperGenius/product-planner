"""受注から完了までの実績の日数の DB 入出力 (Issue #824)。

計算本体は `product_lead_times`（純粋関数）。`replace_lead_times()` は日報の割り付けの再計算
（`daily_report_allocation_service.recompute_tenant_allocation()`、cron の service role）の最後に呼ばれ、
テナント単位ですべて求め直して置き換える。弥生の取り込みと人の修正も、次の再計算で反映される。

参照と人の修正（`list_product_lead_times()` 以降）は、ルーターからユーザー JWT で呼ぶ。
"""

from datetime import UTC, date, datetime
from typing import Any

from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services.daily_report_allocation_service import (
    CANDIDATE_ORDER_STATUSES,
    _iso,
    _parse_date,
    _to_jst_date,
)
from app.services.daily_report_allocator import (
    ActualEntry,
    ProcessProgress,
    RoutingRef,
)
from app.services.daily_report_name_matching_service import fetch_all_rows
from app.services.product_lead_times import (
    OrderInput,
    OrderLeadTime,
    ProductLeadTime,
    ProductStat,
    ReportDates,
    RoutingEstimate,
    assembly_to_inspection_samples,
    compute_order_lead_time,
    compute_samples,
    compute_stats,
    estimate_from_routing,
    report_dates_by_order,
    summarize_products,
)
from supabase import Client  # type: ignore


def _load_orders(db: Client, tenant_id: str) -> list[dict[str, Any]]:
    """製品のある生産の受注（取り消しを除く）。修理等は製品を持たないので入らない。"""
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.ORDERS.value)
            .select("id, product_id, quantity, status, order_date, manufactured_on")
            .eq("tenant_id", tenant_id)
            .not_.is_("product_id", "null")
            .order("id")
        )
    )
    return [row for row in rows if row["status"] != "canceled"]


def _load_by_order(
    db: Client, table: SupabaseTableName, columns: str, tenant_id: str
) -> dict[int, dict[str, Any]]:
    rows = fetch_all_rows(
        lambda: (
            db.table(table.value)
            .select(columns)
            .eq("tenant_id", tenant_id)
            .order("order_id")
        )
    )
    return {int(row["order_id"]): row for row in rows}


def _load_routing_estimates(
    db: Client, tenant_id: str, orders: list[dict[str, Any]]
) -> dict[int, RoutingEstimate]:
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.PROCESS_ROUTINGS.value)
            .select("id, product_id, setup_time_seconds, unit_time_seconds")
            .eq("tenant_id", tenant_id)
            .not_.is_("product_id", "null")
            .order("id")
        )
    )
    totals: dict[int, tuple[float, float]] = {}
    for row in rows:
        setup, unit = totals.get(int(row["product_id"]), (0.0, 0.0))
        totals[int(row["product_id"])] = (
            setup + float(row.get("setup_time_seconds") or 0),
            unit + float(row.get("unit_time_seconds") or 0),
        )
    quantities: dict[int, list[int]] = {}
    for order in orders:
        quantities.setdefault(int(order["product_id"]), []).append(
            int(order.get("quantity") or 0)
        )
    estimates: dict[int, RoutingEstimate] = {}
    for product_id, (setup, unit) in totals.items():
        estimate = estimate_from_routing(setup, unit, quantities.get(product_id, []))
        if estimate is not None:
            estimates[product_id] = estimate
    return estimates


def _report_dates(
    order: dict[str, Any],
    current: dict[int, ReportDates],
    previous: dict[int, dict[str, Any]],
) -> ReportDates:
    """割り付けの候補でなくなった（送品済みにした）注文は、前回の結果の日付を引き継ぐ。

    再計算は候補の受注の進捗だけを作り直すので、送品済みにすると工程の日付が分からなくなる。
    """
    order_id = int(order["id"])
    if order["status"] in CANDIDATE_ORDER_STATUSES:
        return current.get(order_id, ReportDates())
    row = previous.get(order_id)
    if row is None:
        return ReportDates()
    return ReportDates(
        first_process_on=_parse_date(row.get("first_process_on")),
        next_process_on=_parse_date(row.get("next_process_on")),
        next_process_name=row.get("next_process_name"),
    )


def _order_payload(o: OrderLeadTime) -> dict[str, Any]:
    return {
        "order_id": o.order_id,
        "source": o.source,
        "completed_on": _iso(o.completed_on),
        "first_process_on": _iso(o.report.first_process_on),
        "next_process_on": _iso(o.report.next_process_on),
        "next_process_name": o.report.next_process_name,
        "lead_days": o.lead_days,
        "process_days": o.process_days,
        "next_process_days": o.next_process_days,
        "is_stock": o.is_stock,
        "excluded": o.excluded,
        "corrected_completed_on": _iso(o.corrected_completed_on),
    }


def _product_payload(p: ProductLeadTime) -> dict[str, Any]:
    return {
        "product_id": p.product_id,
        "includes_stock": p.includes_stock,
        "basis": p.basis,
        "days": p.days,
        "p80_days": p.p80_days,
        "order_count": p.order_count,
        "shipped_count": p.shipped_count,
        "manufactured_count": p.manufactured_count,
        "corrected_count": p.corrected_count,
        "stock_order_count": p.stock_order_count,
        "routing_days": p.routing.days if p.routing else None,
        "routing_quantity": p.routing.quantity if p.routing else None,
    }


def _stat_payload(s: ProductStat) -> dict[str, Any]:
    d = s.distribution
    return {
        "product_id": s.product_id,
        "includes_stock": s.includes_stock,
        "segment": s.segment,
        "month": _iso(s.month),
        "sample_count": d.sample_count,
        "median_days": d.median_days,
        "p80_days": d.p80_days,
        "min_days": d.min_days,
        "max_days": d.max_days,
        "stddev_days": d.stddev_days,
    }


def replace_lead_times(
    db: Client,
    tenant_id: str,
    computed_at: datetime,
    *,
    entries: list[ActualEntry],
    routings: list[RoutingRef],
    untracked_process_names: frozenset[str],
    progress: list[ProcessProgress],
    shipped_on: dict[int, date],
) -> str:
    """`computed_at` は割り付けの再計算と同じ時刻。より新しい再計算があれば置き換えない（`stale`）。"""
    orders = _load_orders(db, tenant_id)
    overrides = _load_by_order(
        db,
        SupabaseTableName.ORDER_LEAD_TIME_OVERRIDES,
        "order_id, excluded, completed_on",
        tenant_id,
    )
    previous = _load_by_order(
        db,
        SupabaseTableName.ORDER_LEAD_TIMES,
        "order_id, first_process_on, next_process_on, next_process_name",
        tenant_id,
    )
    current = report_dates_by_order(progress, routings)

    lead_times: list[OrderLeadTime] = []
    for order in orders:
        order_id = int(order["id"])
        override = overrides.get(order_id, {})
        lead_time = compute_order_lead_time(
            OrderInput(
                order_id=order_id,
                product_id=int(order["product_id"]),
                ordered_on=_to_jst_date(order.get("order_date")),
                shipped_on=shipped_on.get(order_id),
                manufactured_on=_parse_date(order.get("manufactured_on")),
                report=_report_dates(order, current, previous),
                excluded=bool(override.get("excluded")),
                corrected_completed_on=_parse_date(override.get("completed_on")),
            )
        )
        if lead_time is not None:
            lead_times.append(lead_time)

    stats = compute_stats(
        compute_samples(
            lead_times,
            assembly_to_inspection_samples(entries, routings, untracked_process_names),
        )
    )
    products = summarize_products(
        lead_times, stats, _load_routing_estimates(db, tenant_id, orders)
    )
    status = (
        db.rpc(
            "replace_product_lead_times",
            {
                "p_tenant_id": tenant_id,
                "p_computed_at": computed_at.isoformat(),
                "p_orders": [_order_payload(o) for o in lead_times],
                "p_products": [_product_payload(p) for p in products],
                "p_stats": [_stat_payload(s) for s in stats],
            },
        )
        .execute()
        .data
    )
    return str(status)


# ---------------------------------------------------------------------------
# 参照・人の修正（ルーターからユーザー JWT で呼ぶ）
# ---------------------------------------------------------------------------

_PRODUCT_COLUMNS = (
    "product_id, includes_stock, basis, days, p80_days, order_count, shipped_count, "
    "manufactured_count, corrected_count, stock_order_count, routing_days, "
    "routing_quantity, computed_at"
)


def list_product_lead_times(
    db: Client, tenant_id: str, includes_stock: bool
) -> list[dict[str, Any]]:
    return fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.PRODUCT_LEAD_TIMES.value)
            .select(_PRODUCT_COLUMNS)
            .eq("tenant_id", tenant_id)
            .eq("includes_stock", includes_stock)
            .order("product_id")
        )
    )


def _order_items(db: Client, tenant_id: str, product_id: int) -> list[dict[str, Any]]:
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.ORDERS.value)
            .select(
                "id, order_number, quantity, status, order_date, "
                "order_lead_times(source, completed_on, first_process_on, "
                "next_process_on, next_process_name, lead_days, process_days, "
                "next_process_days, is_stock, excluded, corrected_completed_on), "
                "order_lead_time_overrides(excluded, completed_on)"
            )
            .eq("tenant_id", tenant_id)
            .eq("product_id", product_id)
            .order("id")
        )
    )
    items = []
    for row in rows:
        lead_time = row.get("order_lead_times")
        override = row.get("order_lead_time_overrides") or {}
        if lead_time is None or row["status"] == "canceled":
            continue
        excluded = bool(override.get("excluded"))
        corrected = override.get("completed_on")
        items.append(
            {
                **lead_time,
                "order_id": row["id"],
                "order_no": row.get("order_number"),
                "quantity": row.get("quantity"),
                "ordered_on": _to_jst_date(row.get("order_date")),
                # 画面には今の修正を出し、集計に入った修正と違えば反映待ちとする
                "excluded": excluded,
                "corrected_completed_on": corrected,
                "is_pending": excluded != lead_time["excluded"]
                or corrected != lead_time["corrected_completed_on"],
            }
        )
    items.sort(
        key=lambda i: (i["completed_on"] or "", i["order_id"]),
        reverse=True,
    )
    return items


def get_product_lead_time(
    db: Client, tenant_id: str, product_id: int
) -> dict[str, Any]:
    products = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.PRODUCT_LEAD_TIMES.value)
            .select(_PRODUCT_COLUMNS)
            .eq("tenant_id", tenant_id)
            .eq("product_id", product_id)
            .order("includes_stock")
        )
    )
    stats = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.PRODUCT_LEAD_TIME_STATS.value)
            .select(
                "includes_stock, segment, month, sample_count, median_days, p80_days, "
                "min_days, max_days, stddev_days"
            )
            .eq("tenant_id", tenant_id)
            .eq("product_id", product_id)
            .order("id")
        )
    )
    return {
        "product_id": product_id,
        "summaries": products,
        "stats": stats,
        "orders": _order_items(db, tenant_id, product_id),
    }


def save_order_override(
    db: Client,
    tenant_id: str,
    user_id: str,
    order_id: int,
    excluded: bool,
    completed_on: date | None,
) -> None:
    """人の修正を残す。どちらも指定が無ければ、修正そのものを消して計算の値に戻す。"""
    table = db.table(SupabaseTableName.ORDER_LEAD_TIME_OVERRIDES.value)
    if not excluded and completed_on is None:
        table.delete().eq("tenant_id", tenant_id).eq("order_id", order_id).execute()
        return
    table.upsert(
        {
            "order_id": order_id,
            "tenant_id": tenant_id,
            "excluded": excluded,
            "completed_on": _iso(completed_on),
            "updated_by": user_id,
            "updated_at": datetime.now(UTC).isoformat(),
        },
        on_conflict="order_id",
    ).execute()

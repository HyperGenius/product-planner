"""日報の照合状況と未割当の実績の参照 (Issue #542, 親Issue #485)。

集計は `daily_report_coverage`（純粋関数）。ここではルーターからユーザー JWT（RLS）で呼ばれ、
cron が保存した割り付けの結果（`daily_report_allocation_runs.coverage` と
`daily_report_unallocated_actuals`）を読んで、照合状況のサマリと未割当のまとめを返す。
再計算はしない（割り付けは cron がテナント単位で全量を置き換える。Issue #490）。
"""

from datetime import date, datetime
from typing import Any, cast

from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services.daily_report_coverage import (
    CLOSED_ORDER_STATUSES,
    OPEN_ORDER_STATUSES,
    UNAPPROVED_ORDER_STATUSES,
    MonthlyCoverage,
    OpenOrder,
    UnallocatedRow,
    build_summary,
    group_unallocated,
    in_period,
    period_start,
)
from app.services.daily_report_name_matching_service import fetch_all_rows
from app.services.forecast_mark_service import load_product_forecast_marks
from app.services.forecast_service import marks_for_customers
from app.utils.calendar import JST
from supabase import Client  # type: ignore


def _fetch_run(db: Client, tenant_id: str) -> tuple[str | None, list[MonthlyCoverage]]:
    result = (
        db.table(SupabaseTableName.DAILY_REPORT_ALLOCATION_RUNS.value)
        .select("computed_at, coverage")
        .eq("tenant_id", tenant_id)
        .limit(1)
        .execute()
    )
    rows = cast(list[dict[str, Any]], result.data or [])
    if not rows:
        return None, []
    coverage = rows[0].get("coverage") or []
    return rows[0]["computed_at"], [MonthlyCoverage.from_json(m) for m in coverage]


def _fetch_unallocated_rows(
    db: Client, tenant_id: str, since: date | None
) -> list[UnallocatedRow]:
    def build_query():
        query = (
            db.table(SupabaseTableName.DAILY_REPORT_UNALLOCATED_ACTUALS.value)
            .select("id, product_id, customer_id, process_name, work_date, qty, reason")
            .eq("tenant_id", tenant_id)
        )
        if since is not None:
            query = query.or_(f"work_date.gte.{since.isoformat()},work_date.is.null")
        return query.order("id")

    return [
        UnallocatedRow(
            product_id=int(row["product_id"]),
            customer_id=row.get("customer_id"),
            process_name=row["process_name"],
            work_date=date.fromisoformat(row["work_date"])
            if row.get("work_date")
            else None,
            qty=int(row["qty"]),
            reason=row["reason"],
        )
        for row in fetch_all_rows(build_query)
    ]


def _fetch_other_order_statuses(db: Client, tenant_id: str) -> dict[int, set[str]]:
    """製品ごとの、割り付けの候補にならない受注（下書き〜承認待ち・出荷済み・完了）のステータス。"""
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.ORDERS.value)
            .select("id, product_id, status")
            .eq("tenant_id", tenant_id)
            .in_("status", [*UNAPPROVED_ORDER_STATUSES, *CLOSED_ORDER_STATUSES])
            .not_.is_("product_id", "null")
            .order("id")
        )
    )
    statuses: dict[int, set[str]] = {}
    for row in rows:
        statuses.setdefault(int(row["product_id"]), set()).add(row["status"])
    return statuses


def _fetch_open_orders_by_product(
    db: Client, tenant_id: str, customer_names: dict[int, str]
) -> dict[int, list[OpenOrder]]:
    """製品ごとの確定済み・生産中の受注（顧客は通称、無ければ名称）。"""
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.ORDERS.value)
            .select("id, product_id, order_number, customer_id")
            .eq("tenant_id", tenant_id)
            .in_("status", list(OPEN_ORDER_STATUSES))
            .not_.is_("product_id", "null")
            .order("id")
        )
    )
    orders: dict[int, list[OpenOrder]] = {}
    for row in rows:
        customer_id = row.get("customer_id")
        orders.setdefault(int(row["product_id"]), []).append(
            OpenOrder(
                id=int(row["id"]),
                order_number=row.get("order_number"),
                customer_name=customer_names.get(int(customer_id))
                if customer_id is not None
                else None,
            )
        )
    return orders


def _fetch_stocked_product_ids(db: Client, tenant_id: str) -> set[int]:
    """作り置きの推定（#591）が出ている製品。割り付けと同じ再計算で保存されるので時点がそろう。"""
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.DAILY_REPORT_STOCK_ESTIMATES.value)
            .select("product_id, process_name")
            .eq("tenant_id", tenant_id)
            .order("product_id")
            .order("process_name")
        )
    )
    return {int(r["product_id"]) for r in rows}


def _fetch_by_id(db: Client, table: str, columns: str, tenant_id: str) -> list[dict]:
    return fetch_all_rows(
        lambda: db.table(table).select(columns).eq("tenant_id", tenant_id).order("id")
    )


def _fetch_routed_product_ids(db: Client, tenant_id: str) -> set[int]:
    rows = _fetch_by_id(
        db, SupabaseTableName.PROCESS_ROUTINGS.value, "id, product_id", tenant_id
    )
    return {int(r["product_id"]) for r in rows if r.get("product_id") is not None}


def _iso(value: date | None) -> str | None:
    return value.isoformat() if value else None


def get_coverage(
    db: Client,
    tenant_id: str,
    months: int | None,
    today: date | None = None,
) -> dict[str, Any]:
    """照合状況のサマリと、未割当の (製品, 工程名, 理由) ごとのまとめ（数量の多い順）。

    `months` は直近何か月（今月を含む、JST）の加工日で絞り込むか。None ならすべての期間。
    """
    today = today or datetime.now(JST).date()
    since = period_start(today, months)
    computed_at, coverage = _fetch_run(db, tenant_id)
    customer_rows = _fetch_by_id(
        db, SupabaseTableName.CUSTOMERS.value, "id, name, alias", tenant_id
    )
    customers = {int(c["id"]): c["name"] for c in customer_rows}
    customer_labels = {int(c["id"]): c.get("alias") or c["name"] for c in customer_rows}
    rows = _fetch_unallocated_rows(db, tenant_id, since)
    groups = group_unallocated(
        rows,
        _fetch_other_order_statuses(db, tenant_id),
        _fetch_stocked_product_ids(db, tenant_id),
        _fetch_open_orders_by_product(db, tenant_id, customer_labels),
    )
    summary = build_summary(
        [m for m in coverage if in_period(m.work_month, since)], groups
    )

    products = {
        int(p["id"]): p
        for p in _fetch_by_id(
            db, SupabaseTableName.PRODUCTS.value, "id, name, code", tenant_id
        )
    }
    routed = _fetch_routed_product_ids(db, tenant_id)
    # 受注の無い実績に、その製品のまだ受注になっていない内示を並べる（Issue #732）
    forecast_marks = (
        load_product_forecast_marks(db, tenant_id, today)
        if any(g.reason == "no_candidate_order" for g in groups)
        else {}
    )

    return {
        "computed_at": computed_at,
        "since": since,
        "summary": {
            "total_qty": summary.total_qty,
            "allocated_qty": summary.allocated_qty,
            "unallocated_qty": summary.unallocated_qty,
            "unmatched_rows": summary.unmatched_rows,
            "unmatched_qty": summary.unmatched_qty,
            "unallocated": [
                {"category": t.category, "row_count": t.row_count, "qty": t.qty}
                for t in summary.unallocated
            ],
        },
        "groups": [
            {
                "product_id": g.product_id,
                "product_name": (products.get(g.product_id) or {}).get("name"),
                "product_code": (products.get(g.product_id) or {}).get("code"),
                "product_has_routings": g.product_id in routed,
                "process_name": g.process_name,
                "reason": g.reason,
                "category": g.category,
                "row_count": g.row_count,
                "qty": g.qty,
                "first_work_date": _iso(g.first_work_date),
                "last_work_date": _iso(g.last_work_date),
                "customer_names": [
                    customers[c] for c in g.customer_ids if c in customers
                ],
                "other_customer_orders": [
                    {
                        "id": o.id,
                        "order_number": o.order_number,
                        "customer_name": o.customer_name,
                    }
                    for o in g.other_customer_orders
                ],
                "forecasts": (
                    marks_for_customers(
                        forecast_marks.get(g.product_id, []), g.customer_ids
                    )
                    if g.reason == "no_candidate_order"
                    else []
                ),
            }
            for g in groups
        ],
    }

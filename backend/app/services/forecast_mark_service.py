"""日報の実績に並べる内示の印の読み出し（Issue #732, Epic #721）。

日報の実績のハブの「受注の無い製造を確かめる」（照合状況の未割当のまとめ）と「作り置き」に、その製品の
まだ受注になっていない内示を並べる。印は保存せず参照のたびに内示・結び付け・受注から求める
（判定は内示の画面と同じ `forecast_service` の純粋関数）。照合状況・作り置きの API はユーザー JWT（RLS）で呼ぶ。
"""

from datetime import date, datetime
from typing import Any

from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services.daily_report_name_matching_service import fetch_all_rows
from app.services.forecast_service import product_forecast_marks
from app.utils.calendar import JST
from supabase import Client  # type: ignore

_FORECAST_COLUMNS = (
    "id, customer_id, product_id, period_start, period_end, quantity, status"
)


def _linked_orders(db: Client, tenant_id: str) -> dict[int, list[dict[str, Any]]]:
    """外していない結び付けの、内示ごとの受注（状態・数量）。"""
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.FORECAST_ORDER_LINKS.value)
            .select("id, forecast_id, orders(status, quantity)")
            .eq("tenant_id", tenant_id)
            .is_("unlinked_at", "null")
            .order("id")
        )
    )
    linked: dict[int, list[dict[str, Any]]] = {}
    for row in rows:
        linked.setdefault(int(row["forecast_id"]), []).append(row.get("orders") or {})
    return linked


def _customer_labels(
    db: Client, tenant_id: str, customer_ids: list[int]
) -> dict[int, str]:
    """顧客の通称（無ければ名称）。"""
    if not customer_ids:
        return {}
    rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.CUSTOMERS.value)
            .select("id, name, alias")
            .eq("tenant_id", tenant_id)
            .in_("id", customer_ids)
            .order("id")
        )
    )
    return {int(c["id"]): c.get("alias") or c["name"] for c in rows}


def load_product_forecast_marks(
    db: Client, tenant_id: str, today: date | None = None
) -> dict[int, list[dict[str, Any]]]:
    """製品ごとの、まだ受注になっていない内示の印（`forecast_service.product_forecast_marks()`）。"""
    forecasts = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.FORECASTS.value)
            .select(_FORECAST_COLUMNS)
            .eq("tenant_id", tenant_id)
            .eq("status", "open")
            .not_.is_("product_id", "null")
            .order("id")
        )
    )
    if not forecasts:
        return {}
    customer_ids = sorted(
        {int(f["customer_id"]) for f in forecasts if f.get("customer_id") is not None}
    )
    return product_forecast_marks(
        forecasts,
        _linked_orders(db, tenant_id),
        _customer_labels(db, tenant_id, customer_ids),
        today or datetime.now(JST).date(),
    )

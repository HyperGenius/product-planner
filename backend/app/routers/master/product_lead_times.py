# routers/master/product_lead_times.py
"""受注から完了までの実績の日数: /products/lead-times・/products/{product_id}/lead-time（Issue #824）。

値は日報の割り付けの再計算（cron）が求めて保存する。人の修正も、次の再計算で集計に入る。
"""

from datetime import datetime
from typing import Any, cast

from fastapi import APIRouter, Depends, HTTPException, status

from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_current_user_role,
    get_supabase_client,
)
from app.models.master.product_lead_time_schemas import (
    OrderLeadTimeOverrideRequest,
    ProductLeadTimeDetail,
    ProductLeadTimesResponse,
)
from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services import product_lead_time_service
from app.services.daily_report_allocation_service import _to_jst_date
from app.utils.calendar import JST
from supabase import Client  # type: ignore

product_lead_time_router = APIRouter(
    prefix="/products", tags=["Master (Product Lead Times)"]
)

# RLS（order_lead_time_overrides）・Frontend の LEAD_TIME_EDITOR_ROLES と揃える
LEAD_TIME_EDITOR_ROLES = ("president", "order_handler", "platform_admin")


@product_lead_time_router.get("/lead-times", response_model=ProductLeadTimesResponse)
def get_product_lead_times(
    include_stock: bool = False,
    tenant_id: str = Depends(get_current_tenant_id),
    client: Client = Depends(get_supabase_client),
):
    """全製品の代表の日数。`include_stock` で作り置きらしい注文を含めた値を返す。"""
    return {
        "items": product_lead_time_service.list_product_lead_times(
            client, tenant_id, include_stock
        )
    }


@product_lead_time_router.get(
    "/{product_id}/lead-time", response_model=ProductLeadTimeDetail
)
def get_product_lead_time(
    product_id: int,
    tenant_id: str = Depends(get_current_tenant_id),
    client: Client = Depends(get_supabase_client),
):
    """製品1つの分布・区間ごとの日数・月ごとの推移・元になった注文。"""
    return product_lead_time_service.get_product_lead_time(
        client, tenant_id, product_id
    )


@product_lead_time_router.put(
    "/{product_id}/lead-time/orders/{order_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def put_order_lead_time_override(
    product_id: int,
    order_id: int,
    body: OrderLeadTimeOverrideRequest,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
) -> None:
    """注文を集計から外す・完了日を直す。再計算では上書きされない。"""
    if get_current_user_role(tenant_id, user_id, client) not in LEAD_TIME_EDITOR_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="実績の日数を直す権限がありません",
        )
    result = (
        client.table(SupabaseTableName.ORDERS.value)
        .select("id, order_date")
        .eq("tenant_id", tenant_id)
        .eq("product_id", product_id)
        .eq("id", order_id)
        .limit(1)
        .execute()
    )
    rows = cast(list[dict[str, Any]], result.data or [])
    if not rows:
        raise HTTPException(status_code=404, detail="注文が見つかりません")
    if body.completed_on is not None:
        ordered_on = _to_jst_date(rows[0].get("order_date"))
        if body.completed_on > datetime.now(JST).date():
            raise HTTPException(
                status_code=422, detail="完了日には今日までの日付を入れてください"
            )
        if ordered_on is not None and body.completed_on < ordered_on:
            raise HTTPException(
                status_code=422, detail="完了日には受注日以降の日付を入れてください"
            )
    product_lead_time_service.save_order_override(
        client, tenant_id, user_id, order_id, body.excluded, body.completed_on
    )

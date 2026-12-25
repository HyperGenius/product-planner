# routers/master/customer_trade_flows.py
"""商流（日報の顧客先と受注の顧客が違う製品）の一覧・登録・削除 API（Issue #744）。

登録した商流は、次の割り付けの再計算（cron）で受注の候補に加わる（`daily_report_allocator`）。
参照はテナントメンバー全員、登録・削除は受注の進捗を変えるので事務担当者に限る。
"""

from typing import Any, cast
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from postgrest.exceptions import APIError

from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_current_user_role,
    get_supabase_client,
)
from app.models.master import CustomerTradeFlowCreateSchema, CustomerTradeFlowResponse
from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services.daily_report_name_matching_service import fetch_all_rows
from supabase import Client  # type: ignore

customer_trade_flow_router = APIRouter(
    prefix="/customer-trade-flows", tags=["Master (Customer Trade Flows)"]
)

_TABLE = SupabaseTableName.CUSTOMER_TRADE_FLOWS.value
# customers を参照する FK が2つあるので、どちらの列かを制約名で指定する
_COLUMNS = (
    "id, product_id, report_customer_id, order_customer_id, created_at, "
    "products(name, code), "
    "report_customer:customers!customer_trade_flows_report_customer_id_fkey(name), "
    "order_customer:customers!customer_trade_flows_order_customer_id_fkey(name)"
)

# 商流を登録・削除できるロール。Frontend の CUSTOMER_TRADE_FLOW_EDITOR_ROLES（types/member.ts）・RLS と揃える
_EDITOR_ROLES = ("order_handler", "president", "platform_admin")


def _require_editor(tenant_id: str, user_id: str, client: Client) -> None:
    role = get_current_user_role(tenant_id, user_id, client)
    if role not in _EDITOR_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"商流の編集は {'/'.join(_EDITOR_ROLES)} のみ操作できます",
        )


def _require_in_tenant(
    client: Client,
    table: SupabaseTableName,
    tenant_id: str,
    ids: set[int],
    message: str,
) -> None:
    """このテナントの行だけを指せるようにする（FK は他テナントの行も通す）。"""
    rows = (
        client.table(table.value)
        .select("id")
        .eq("tenant_id", tenant_id)
        .in_("id", sorted(ids))
        .execute()
        .data
        or []
    )
    if len(rows) != len(ids):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=message)


def _to_response(row: dict[str, Any]) -> dict[str, Any]:
    product = row.get("products") or {}
    return {
        **{
            k: row[k]
            for k in (
                "id",
                "product_id",
                "report_customer_id",
                "order_customer_id",
                "created_at",
            )
        },
        "product_name": product.get("name") or "",
        "product_code": product.get("code"),
        "report_customer_name": (row.get("report_customer") or {}).get("name") or "",
        "order_customer_name": (row.get("order_customer") or {}).get("name") or "",
    }


@customer_trade_flow_router.get("", response_model=list[CustomerTradeFlowResponse])
def list_customer_trade_flows(
    tenant_id: str = Depends(get_current_tenant_id),
    client: Client = Depends(get_supabase_client),
):
    """商流を登録順に一覧する（テナントメンバー全員）"""
    rows = fetch_all_rows(
        lambda: (
            client.table(_TABLE)
            .select(_COLUMNS)
            .eq("tenant_id", tenant_id)
            .order("created_at")
            .order("id")
        )
    )
    return [_to_response(row) for row in rows]


@customer_trade_flow_router.post(
    "", response_model=CustomerTradeFlowResponse, status_code=status.HTTP_201_CREATED
)
def create_customer_trade_flow(
    body: CustomerTradeFlowCreateSchema,
    tenant_id: str = Depends(get_current_tenant_id),
    current_user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """商流を登録する。同じ組み合わせが登録済みなら 409"""
    _require_editor(tenant_id, current_user_id, client)
    _require_in_tenant(
        client,
        SupabaseTableName.PRODUCTS,
        tenant_id,
        {body.product_id},
        "製品が見つかりません",
    )
    _require_in_tenant(
        client,
        SupabaseTableName.CUSTOMERS,
        tenant_id,
        {body.report_customer_id, body.order_customer_id},
        "顧客が見つかりません",
    )
    try:
        inserted = (
            client.table(_TABLE)
            .insert(
                {
                    "tenant_id": tenant_id,
                    "created_by": current_user_id,
                    **body.model_dump(),
                }
            )
            .execute()
        )
    except APIError as e:
        if e.code == "23505":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="この商流は登録済みです",
            ) from None
        raise
    flow_id = cast(list[dict[str, Any]], inserted.data)[0]["id"]
    result = (
        client.table(_TABLE)
        .select(_COLUMNS)
        .eq("tenant_id", tenant_id)
        .eq("id", flow_id)
        .execute()
    )
    return _to_response(cast(list[dict[str, Any]], result.data)[0])


@customer_trade_flow_router.delete("/{flow_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_customer_trade_flow(
    flow_id: UUID,
    tenant_id: str = Depends(get_current_tenant_id),
    current_user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
) -> None:
    """商流を削除する。割り付けていた実績は次の再計算で未割当に戻る"""
    _require_editor(tenant_id, current_user_id, client)
    result = (
        client.table(_TABLE)
        .delete()
        .eq("tenant_id", tenant_id)
        .eq("id", str(flow_id))
        .execute()
    )
    if not result.data:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="商流が見つかりません"
        )

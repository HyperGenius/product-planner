# routers/transaction/orders/manufactured.py
"""製造完了（推定）の根拠と、人による修正: /orders/{order_id}/manufactured（Issue #823）。

製造完了は日報の割り付けの再計算（cron）が付ける。ここでは根拠を返し、「違う」の取り消し・別の注文への
付け替えを RPC で記録する。記録は次の再計算でも優先される（`daily_report_allocator`）。
"""

from typing import Any, cast

from fastapi import APIRouter, Depends, HTTPException, status
from postgrest.exceptions import APIError

from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_supabase_client,
)
from app.models.transaction.order_manufactured import (
    ManufacturedRejectRequest,
    ManufacturedRejectResponse,
    OrderManufacturedResponse,
)
from app.repositories.supa_infra.common.table_name import SupabaseTableName
from supabase import Client  # type: ignore

from ._shared import _require_any_role

router = APIRouter()

# 送品済みにする操作と同じロール（RPC `require_manufactured_editor` と揃える）
MANUFACTURED_EDITOR_ROLES = ("president", "order_handler")

_ERRORS: dict[str, tuple[int, str]] = {
    "42501": (status.HTTP_403_FORBIDDEN, "製造完了を直す権限がありません"),
    "P0002": (status.HTTP_404_NOT_FOUND, "注文が見つかりません"),
    "55000": (
        status.HTTP_409_CONFLICT,
        "注文のステータスが変わっています。画面を開き直してください",
    ),
    "22023": (
        status.HTTP_409_CONFLICT,
        "同じ製品の確定済・生産中の注文にだけ付け替えられます",
    ),
    "P0001": (
        status.HTTP_409_CONFLICT,
        "この後に別の変更があります。画面を開き直してください",
    ),
}


def _call_rpc(client: Client, name: str, params: dict[str, Any]) -> Any:
    try:
        return client.rpc(name, params).execute().data
    except APIError as e:
        known = _ERRORS.get(e.code or "")
        if known is None:
            raise
        raise HTTPException(status_code=known[0], detail=known[1]) from None


@router.get("/{order_id}/manufactured", response_model=OrderManufacturedResponse)
def get_order_manufactured(
    order_id: int,
    tenant_id: str = Depends(get_current_tenant_id),
    client: Client = Depends(get_supabase_client),
):
    """製造完了日と根拠（カシメ・検査の日と数量）、この注文に関わる最後の修正。"""

    def rows(result: Any) -> list[dict[str, Any]]:
        return cast(list[dict[str, Any]], result.data or [])

    order = rows(
        client.table(SupabaseTableName.ORDERS.value)
        .select("id, manufactured_on")
        .eq("tenant_id", tenant_id)
        .eq("id", order_id)
        .limit(1)
        .execute()
    )
    if not order:
        raise HTTPException(status_code=404, detail="Order not found")
    evidence = rows(
        client.table(SupabaseTableName.ORDER_MANUFACTURED_ESTIMATES.value)
        .select(
            "inspection_process_name, inspection_first_on, inspection_last_on, "
            "inspection_qty, assembly_process_name, assembly_on, assembly_qty"
        )
        .eq("tenant_id", tenant_id)
        .eq("order_id", order_id)
        .limit(1)
        .execute()
    )
    corrections = rows(
        client.table(SupabaseTableName.ORDER_MANUFACTURED_CORRECTIONS.value)
        .select("id, order_id, reassigned_order_id, manufactured_on, created_at")
        .eq("tenant_id", tenant_id)
        .is_("canceled_at", "null")
        .or_(f"order_id.eq.{order_id},reassigned_order_id.eq.{order_id}")
        .order("id", desc=True)
        .limit(1)
        .execute()
    )
    return {
        "order_id": order_id,
        "manufactured_on": order[0].get("manufactured_on"),
        "evidence": evidence[0] if evidence else None,
        "correction": corrections[0] if corrections else None,
    }


@router.post(
    "/{order_id}/manufactured/reject", response_model=ManufacturedRejectResponse
)
def reject_manufactured(
    order_id: int,
    body: ManufacturedRejectRequest,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """製造完了を取り消して生産中に戻す。`reassign_to_order_id` の注文があれば製造完了にする。"""
    _require_any_role(
        tenant_id, user_id, client, MANUFACTURED_EDITOR_ROLES, "製造完了の修正"
    )
    correction_id = _call_rpc(
        client,
        "reject_manufactured_order",
        {
            "p_tenant_id": tenant_id,
            "p_order_id": order_id,
            "p_reassign_to": body.reassign_to_order_id,
        },
    )
    return {"correction_id": correction_id}


@router.post(
    "/{order_id}/manufactured/corrections/{correction_id}/cancel",
    status_code=status.HTTP_204_NO_CONTENT,
)
def cancel_manufactured_correction(
    order_id: int,
    correction_id: int,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
) -> None:
    """製造完了の修正を取り消し、直す前のステータスに戻す。"""
    _require_any_role(
        tenant_id, user_id, client, MANUFACTURED_EDITOR_ROLES, "製造完了の修正"
    )
    _call_rpc(
        client,
        "cancel_manufactured_correction",
        {
            "p_tenant_id": tenant_id,
            "p_order_id": order_id,
            "p_correction_id": correction_id,
        },
    )

# routers/transaction/orders/deadline_risk_response.py
"""納期リスクへの対応状況: PUT /orders/{order_id}/deadline-risk-response（Issue #803）。

社長ダッシュボードの「納期に間に合わない注文」で、1タップで残す印（顧客と調整中・確認済み）を書く。
`orders.status` とは別の列（`deadline_risk_response`）に持ち、リスクの判定自体は保存しない。
"""

from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_order_repo,
    get_supabase_client,
)
from app.repositories.supa_infra.transaction.order_repo import OrderRepository
from supabase import Client

from ._shared import _map_order_response, _require_role

router = APIRouter()

DeadlineRiskResponse = Literal["customer_negotiating", "acknowledged"]


class DeadlineRiskResponseRequest(BaseModel):
    """`response` が null なら印を外して未対応に戻す。"""

    response: DeadlineRiskResponse | None


@router.put("/{order_id}/deadline-risk-response")
def set_deadline_risk_response(
    order_id: int,
    body: DeadlineRiskResponseRequest,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
    order_repo: OrderRepository = Depends(get_order_repo),
):
    """納期リスクへの対応状況を書く（president限定）。承認・差し戻し等のステータス遷移は行わない。"""
    _require_role(
        tenant_id, user_id, client, "president", "納期リスクへの対応状況の更新"
    )

    order = order_repo.get_by_id(order_id)
    if not order:
        raise HTTPException(status_code=404, detail="Order not found")

    result = order_repo.update(
        order_id,
        {
            "deadline_risk_response": body.response,
            "deadline_risk_responded_at": (
                datetime.now(UTC).isoformat() if body.response else None
            ),
        },
    )
    return _map_order_response(result)

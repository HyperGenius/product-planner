# routers/daily_reports/unordered_assignments.py
"""③「受注の無い製造を確かめる」の行から受注に引き当てる (Issue #742, Epic #739)。

引き当ては受注詳細の作り置きの引き当て（#624 `daily_report_stock_assignments`）と同じ記録に**加算**し、
次の割り付けの再計算（cron）で未割当の実績から充当される。取り消しは足した分を減らす。
引き当てる数は画面から受け取らず、サービスが反映待ちの引き当てを差し引いた割り付けの結果から求め直す。

参照は `GET /daily-reports/unordered`（`assignments`）。登録・取り消しは作り置きの引き当てと同じロール（`_ALIAS_EDITOR_ROLES`）。
"""

from typing import NoReturn
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from postgrest.exceptions import APIError

from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_supabase_client,
)
from app.models.daily_report_unordered import (
    UnorderedAssignmentCreate,
    UnorderedAssignmentResult,
    UnorderedAssignmentRetarget,
)
from app.routers.daily_reports.name_matching import _require_alias_editor
from app.services import daily_report_unordered_service as service
from supabase import Client  # type: ignore

daily_report_unordered_assignment_router = APIRouter(
    prefix="/daily-reports/unordered", tags=["Daily Reports (Unordered)"]
)

_NOT_FOUND = "P0002"
_CONFLICT = "P0001"


def _raise_rpc_error(exc: APIError) -> NoReturn:
    if exc.code == _NOT_FOUND:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="引き当てが見つかりません"
        ) from None
    if exc.code == _CONFLICT:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="この引き当ては取り消し済みです",
        ) from None
    raise exc


def _raise_service_error(exc: service.UnorderedAssignmentError) -> NoReturn:
    raise HTTPException(status_code=exc.status_code, detail=exc.message) from None


@daily_report_unordered_assignment_router.post(
    "/assignments",
    response_model=UnorderedAssignmentResult,
    status_code=status.HTTP_201_CREATED,
)
def create_unordered_assignment(
    payload: UnorderedAssignmentCreate,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """③の行の実績を受注に引き当てる（既存の引き当てに加算）。足す前の数を返す。"""
    _require_alias_editor(tenant_id, user_id, client)
    try:
        return service.add_assignment(
            client,
            tenant_id,
            order_id=payload.order_id,
            product_id=payload.product_id,
            customer_id=payload.customer_id,
            destination=payload.destination,
        )
    except service.UnorderedAssignmentError as exc:
        _raise_service_error(exc)
    except APIError as exc:
        _raise_rpc_error(exc)


@daily_report_unordered_assignment_router.post(
    "/assignments/{assignment_id}/retarget",
    response_model=UnorderedAssignmentResult,
)
def retarget_unordered_assignment(
    assignment_id: UUID,
    payload: UnorderedAssignmentRetarget,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """③からの引き当ての引き当て先を変える（取り消して別の受注に引き当てる）。"""
    _require_alias_editor(tenant_id, user_id, client)
    try:
        return service.retarget_assignment(
            client, tenant_id, str(assignment_id), payload.order_id
        )
    except service.UnorderedAssignmentError as exc:
        _raise_service_error(exc)
    except APIError as exc:
        _raise_rpc_error(exc)


@daily_report_unordered_assignment_router.delete(
    "/assignments/{assignment_id}", response_model=UnorderedAssignmentResult
)
def cancel_unordered_assignment(
    assignment_id: UUID,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """③からの引き当てを取り消す（元に戻す）。足した分を減らす。"""
    _require_alias_editor(tenant_id, user_id, client)
    try:
        return service.cancel_assignment(client, tenant_id, str(assignment_id))
    except APIError as exc:
        _raise_rpc_error(exc)

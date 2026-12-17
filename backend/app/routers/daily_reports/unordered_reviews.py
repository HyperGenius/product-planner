# routers/daily_reports/unordered_reviews.py
"""③「受注の無い製造を確かめる」で確かめた結果を記録する (Issue #745, Epic #739)。

「受注を起票する」の行で、受注を起票しないと確かめた結果（予備として残す・見込みで作った）を (製品, 日報の顧客先) ごとに
記録する。今の行の数量が記録した数量以下のあいだは③に数えない（`GET /daily-reports/unordered` の `reviewed`）。
記録する数量は画面から受け取らず、サービスがすべての期間の実績から求める。

書き込めるロールは引き当てと同じ（`_ALIAS_EDITOR_ROLES`）。
"""

from typing import NoReturn
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status

from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_supabase_client,
)
from app.models.daily_report_unordered import (
    NonOrderMarkCreate,
    NonOrderMarkResponse,
    UnorderedReviewCreate,
    UnorderedReviewRecord,
)
from app.routers.daily_reports.name_matching import _require_alias_editor
from app.services import daily_report_unordered_service as service
from supabase import Client  # type: ignore

daily_report_unordered_review_router = APIRouter(
    prefix="/daily-reports/unordered", tags=["Daily Reports (Unordered)"]
)


def _raise_service_error(exc: service.UnorderedAssignmentError) -> NoReturn:
    raise HTTPException(status_code=exc.status_code, detail=exc.message) from None


@daily_report_unordered_review_router.post(
    "/reviews",
    response_model=UnorderedReviewRecord,
    status_code=status.HTTP_201_CREATED,
)
def create_unordered_review(
    payload: UnorderedReviewCreate,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """「受注を起票する」の行で確かめた結果を記録する（同じ行の記録があれば書き換える）。"""
    _require_alias_editor(tenant_id, user_id, client)
    try:
        return service.add_review(
            client,
            tenant_id,
            product_id=payload.product_id,
            customer_id=payload.customer_id,
            kind=payload.kind,
        )
    except service.UnorderedAssignmentError as exc:
        _raise_service_error(exc)


@daily_report_unordered_review_router.delete(
    "/reviews/{review_id}", status_code=status.HTTP_204_NO_CONTENT
)
def delete_unordered_review(
    review_id: UUID,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """確かめた結果を取り消す（元に戻す）。行は「受注を起票する」に戻る。"""
    _require_alias_editor(tenant_id, user_id, client)
    try:
        service.delete_review(client, tenant_id, str(review_id))
    except service.UnorderedAssignmentError as exc:
        _raise_service_error(exc)


@daily_report_unordered_review_router.post(
    "/non-order-products",
    response_model=NonOrderMarkResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_non_order_mark(
    payload: NonOrderMarkCreate,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """①の「受注以外の生産」で登録した製品の印を付ける（Issue #794）。付けてあれば同じ印を返す。"""
    _require_alias_editor(tenant_id, user_id, client)
    return service.add_non_order_mark(client, tenant_id, user_id, payload.product_id)


@daily_report_unordered_review_router.delete(
    "/non-order-products/{mark_id}", status_code=status.HTTP_204_NO_CONTENT
)
def delete_non_order_mark(
    mark_id: UUID,
    tenant_id: str = Depends(get_current_tenant_id),
    user_id: str = Depends(get_current_user_id),
    client: Client = Depends(get_supabase_client),
):
    """受注以外の生産の印を外す（取り消す）。製品の行は「受注を起票する」に戻る。"""
    _require_alias_editor(tenant_id, user_id, client)
    try:
        service.delete_non_order_mark(client, tenant_id, str(mark_id))
    except service.UnorderedAssignmentError as exc:
        _raise_service_error(exc)

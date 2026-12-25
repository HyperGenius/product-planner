# routers/daily_reports/inspection_lots.py
"""自動検査機と外観検査の数が合わないロットの参照 (Issue #820)。

結果は保存せず、参照のたびに日報の行から求める（日報を直して取り込み直すと消える）。参照はテナントメンバー全員。
"""

from datetime import datetime

from fastapi import APIRouter, Depends

from app.dependencies import get_current_tenant_id, get_supabase_client
from app.models.daily_report_inspection_lots import InspectionLotDifferenceResponse
from app.services.daily_report_inspection_lot_service import load_lot_differences
from app.utils.calendar import JST
from supabase import Client  # type: ignore

daily_report_inspection_lot_router = APIRouter(
    prefix="/daily-reports", tags=["Daily Reports (Inspection Lots)"]
)


@daily_report_inspection_lot_router.get(
    "/inspection-lot-differences",
    response_model=list[InspectionLotDifferenceResponse],
)
def list_inspection_lot_differences(
    tenant_id: str = Depends(get_current_tenant_id),
    client: Client = Depends(get_supabase_client),
):
    """数が合わないロット（外観検査の新しい順）"""
    return load_lot_differences(client, tenant_id, datetime.now(JST).date())

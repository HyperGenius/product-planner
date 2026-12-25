# backend/app/services/daily_report_inspection_lot_service.py
"""自動検査機と外観検査の数が合わないロットの読み出し (Issue #820)。判定は `daily_report_inspection_lots`。"""

from datetime import date, timedelta
from typing import Any

from app.repositories.supa_infra.common.table_name import SupabaseTableName
from app.services.daily_report_inspection_lots import (
    AutoInspection,
    LotDifference,
    SheetRow,
    VisualInspection,
    find_lot_differences,
)
from app.services.daily_report_name_matching_service import fetch_all_rows
from app.services.daily_report_parser import is_single_product_inspection_sheet
from supabase import Client  # type: ignore

# 外観検査した日がこの日数以内のロットだけを出す（古いロットは現物が無く、確かめられない）
LOOKBACK_DAYS = 60


def _to_date(value: str | None) -> date | None:
    return date.fromisoformat(value) if value else None


def _row(row: dict[str, Any]) -> SheetRow:
    return SheetRow(row["sheet_name"], int(row["row_no"]))


def load_lot_differences(
    db: Client, tenant_id: str, today: date
) -> list[LotDifference]:
    """数が合わないロット。自動検査日の書き間違いがありうるので、日付では絞らずに読む。"""
    auto_rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.DAILY_REPORT_AUTO_INSPECTIONS.value)
            .select(
                "sheet_name, row_no, work_date, homeworker_raw, drawing_date, "
                "lot_raw, good_qty"
            )
            .eq("tenant_id", tenant_id)
            .order("id")
        )
    )
    if not auto_rows:
        return []
    visual_rows = fetch_all_rows(
        lambda: (
            db.table(SupabaseTableName.DAILY_REPORT_ENTRIES.value)
            .select(
                "sheet_name, row_no, work_date, product_raw, homeworker_raw, note, "
                "processed_qty"
            )
            .eq("tenant_id", tenant_id)
            .like("sheet_name", "%検査部門%")
            .order("id")
        )
    )
    return find_lot_differences(
        [
            AutoInspection(
                row=_row(r),
                work_date=_to_date(r["work_date"]),
                homeworker=r["homeworker_raw"],
                drawing_date=_to_date(r["drawing_date"]),
                lot=r["lot_raw"],
                good_qty=r["good_qty"],
            )
            for r in auto_rows
        ],
        [
            VisualInspection(
                row=_row(r),
                work_date=_to_date(r["work_date"]),
                product=r["product_raw"],
                homeworker=r["homeworker_raw"],
                note=r["note"],
                inspected_qty=r["processed_qty"],
            )
            for r in visual_rows
            if is_single_product_inspection_sheet(r["sheet_name"])
        ],
        since=today - timedelta(days=LOOKBACK_DAYS),
    )

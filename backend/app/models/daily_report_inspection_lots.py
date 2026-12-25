"""自動検査機と外観検査の数が合わないロットの API のスキーマ (Issue #820)。"""

from datetime import date

from pydantic import BaseModel, ConfigDict


class InspectionSheetRow(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    sheet_name: str
    # Excel の行番号
    row_no: int


class InspectionLotDifferenceResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    lot: str
    # 日報の表記（品番）
    product: str | None
    # None は内職者の欄が空のロット（機械で加工した分）
    homeworker: str | None
    auto_date: date | None
    visual_date: date
    # 自動検査機の良品数（投入数 − 不良数）
    auto_good_qty: int
    # 外観検査の検査数
    visual_qty: int
    # visual_qty − auto_good_qty
    difference: int
    auto_rows: list[InspectionSheetRow]
    visual_rows: list[InspectionSheetRow]

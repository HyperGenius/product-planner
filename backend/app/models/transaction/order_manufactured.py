"""製造完了（推定）の根拠と修正のスキーマ（Issue #823）。Frontend `types/order-manufactured.ts` と揃える。"""

from datetime import date, datetime

from pydantic import BaseModel


class ManufacturedEvidence(BaseModel):
    """製造完了と推定した根拠。`assembly_*` は検査と結び付けた直近のカシメ。"""

    inspection_process_name: str | None = None
    inspection_first_on: date | None = None
    inspection_last_on: date | None = None
    inspection_qty: int
    assembly_process_name: str | None = None
    assembly_on: date | None = None
    assembly_qty: int


class ManufacturedCorrectionItem(BaseModel):
    """この注文に関わる最後の修正。`order_id` の製造完了を取り消し、`reassigned_order_id` に付け替えた。"""

    id: int
    order_id: int
    reassigned_order_id: int | None = None
    manufactured_on: date
    created_at: datetime


class OrderManufacturedResponse(BaseModel):
    order_id: int
    manufactured_on: date | None = None
    evidence: ManufacturedEvidence | None = None
    correction: ManufacturedCorrectionItem | None = None


class ManufacturedRejectRequest(BaseModel):
    # 検査が実際にはどの注文の分だったか。分からなければ null
    reassign_to_order_id: int | None = None


class ManufacturedRejectResponse(BaseModel):
    correction_id: int

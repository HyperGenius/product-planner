"""内示（forecasts、Issue #726 / #728 / #730）のスキーマ。日付は "YYYY-MM-DD"、日時は ISO 8601 の文字列。"""

from datetime import date
from typing import Any, Literal

from pydantic import BaseModel, Field

ForecastCertainty = Literal["forecast", "forecast_tentative"]
ForecastStatus = Literal["open", "canceled"]
ForecastEventKind = Literal[
    "created_from_document",
    "updated_from_document",
    "document_not_applied",
    "manually_updated",
    "linked",
    "unlinked",
    "canceled",
    "reopened",
]
# 受注済みの状態（保存せず、結び付けた受注から求める。Issue #730）
ForecastOrderState = Literal["none", "partial", "ordered"]
# auto: 自動 / manual: 手で / created_from_forecast: 内示の「受注にする」で作った受注
ForecastLinkMethod = Literal["auto", "manual", "created_from_forecast"]


class ForecastPendingDocument(BaseModel):
    """手で直した後に届いた注文書の値（反映していない値）。"""

    quantity: int | None = None
    desired_deadline: str | None = None
    certainty: ForecastCertainty | None = None
    received_at: str


class ForecastListItem(BaseModel):
    id: int
    customer_id: int | None = None
    customer_name: str | None = None
    product_id: int | None = None
    product_name: str | None = None
    product_code: str | None = None
    # 製品が未照合のときに出す注文書の品名
    extracted_product_name: str | None = None
    period_start: str | None = None
    period_end: str | None = None
    quantity: int | None = None
    desired_deadline: str | None = None
    certainty: ForecastCertainty
    status: ForecastStatus
    manually_edited_at: str | None = None
    source_received_at: str | None = None
    pending_document: ForecastPendingDocument | None = None
    # 期間の最後の月が今月より前（JST）
    is_past: bool
    # 結び付けた受注（取り消したものを除く）の数量の合計と状態（Issue #730）
    ordered_quantity: int
    order_state: ForecastOrderState


class ForecastDocument(BaseModel):
    """内示に反映した注文書（その注文書での数量）。"""

    attachment_id: str
    original_filename: str | None = None
    received_at: str | None = None
    quantity: int | None = None
    delivery_date: str | None = None
    # PDF を開く署名付き URL（作れなければ None）
    signed_url: str | None = None


class ForecastEvent(BaseModel):
    id: int
    kind: ForecastEventKind
    before: dict[str, Any] | None = None
    after: dict[str, Any] | None = None
    source_attachment_id: str | None = None
    # 手で操作したか（取り込みは False）
    by_user: bool
    created_at: str
    # 結び付け・外しの履歴の受注の注文番号（Issue #730。他の履歴は None）
    order_no: str | None = None


class ForecastLinkedOrder(BaseModel):
    """内示に結び付けた受注（Issue #730）。"""

    order_id: int
    order_no: str | None = None
    status: str
    quantity: int | None = None
    desired_deadline: str | None = None
    method: ForecastLinkMethod
    # 自動の判定に使った規則（手のときは None）
    rule: str | None = None
    linked_at: str


class ForecastCandidateOrder(BaseModel):
    """結び付けの候補の受注（同じ顧客・製品で、どの内示にも結び付いていない。Issue #730）。"""

    order_id: int
    order_no: str | None = None
    status: str
    quantity: int | None = None
    desired_deadline: str | None = None
    # 希望納期の月が内示の期間に入る（自動の結び付けの条件に合う）
    in_period: bool


class ForecastDetail(ForecastListItem):
    documents: list[ForecastDocument]
    events: list[ForecastEvent]
    links: list[ForecastLinkedOrder]
    candidate_orders: list[ForecastCandidateOrder]


class ForecastUpdate(BaseModel):
    """数量・希望納期を直す。空欄で消すときは null を送る（どちらも省略できない）。"""

    quantity: int | None = Field(..., ge=0, le=2_147_483_647)
    desired_deadline: date | None = Field(...)


class ForecastLinkCreate(BaseModel):
    """受注を内示に結び付ける（Issue #730）。"""

    order_id: int = Field(..., gt=0, le=9_223_372_036_854_775_807)
    method: Literal["manual", "created_from_forecast"] = "manual"

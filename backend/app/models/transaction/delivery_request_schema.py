"""顧客からの督促・分割納入の依頼（order_delivery_requests、Issue #619）のスキーマ。"""

from typing import Literal

from pydantic import BaseModel

# order_change: 承認依頼以降の受注と製品・希望納期が同じで、数量・注文番号の違う注文書の明細（Issue #734）
DeliveryRequestKind = Literal["delivery_chase", "split_delivery", "order_change"]


class OrderDeliveryRequestResponse(BaseModel):
    id: str
    order_id: int | None
    kind: DeliveryRequestKind
    extracted_product_name: str | None = None
    quantity: int | None = None
    requested_date: str | None = None
    body_snippet: str | None = None
    # 依頼元の注文書の注文番号（order_change だけが持つ。Issue #734）
    customer_order_no: str | None = None
    resolved_at: str | None = None
    created_at: str


class OpenDeliveryRequestListItem(OrderDeliveryRequestResponse):
    """未対応の依頼の一覧の1行（受注・顧客名付き。未紐づけは order_id が None）。"""

    order_number: str | None = None
    customer_name: str | None = None
    # 紐づけ済みの依頼だけ受注の現状を持つ（未紐づけは None。Issue #635）。日付のみ（"YYYY-MM-DD"）
    order_quantity: int | None = None
    # 受注の注文番号（依頼の注文番号と見比べる。Issue #734）
    order_customer_order_no: str | None = None
    desired_deadline: str | None = None
    confirmed_deadline: str | None = None
    simulated_deadline: str | None = None


class OpenDeliveryRequestCount(BaseModel):
    """受注ごとの未対応の依頼件数（一覧の印用）。"""

    order_id: int
    count: int


class DeliveryRequestResolveRequest(BaseModel):
    resolved: bool

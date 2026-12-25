# models/master/customer_trade_flow_schemas.py
from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, Field, model_validator


class CustomerTradeFlowCreateSchema(BaseModel):
    """商流の登録リクエスト（Issue #744）"""

    product_id: int = Field(description="製品 ID")
    report_customer_id: int = Field(description="日報の顧客先の顧客 ID")
    order_customer_id: int = Field(description="受注の顧客の顧客 ID")

    @model_validator(mode="after")
    def _different_customers(self) -> CustomerTradeFlowCreateSchema:
        if self.report_customer_id == self.order_customer_id:
            raise ValueError("日報の顧客先と受注の顧客には別の顧客を指定してください")
        return self


class CustomerTradeFlowResponse(BaseModel):
    """商流: この製品で、日報の顧客先の実績を受注の顧客の受注にも割り付ける"""

    id: UUID
    product_id: int
    product_name: str
    product_code: str | None = None
    report_customer_id: int
    report_customer_name: str
    order_customer_id: int
    order_customer_name: str
    created_at: datetime

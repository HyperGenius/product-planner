"""受注から完了までの実績の日数のスキーマ（Issue #824）。Frontend `types/product-lead-time.ts` と揃える。"""

from datetime import date, datetime

from pydantic import BaseModel

from app.services.product_lead_times import Basis, CompletionSource, Segment


class ProductLeadTimeSummary(BaseModel):
    """製品の代表の日数。`includes_stock` は作り置きらしい注文を含めた値か。"""

    product_id: int
    includes_stock: bool
    basis: Basis
    # 作り置きらしい注文しか無い（stock_only）ときは null
    days: float | None = None
    # 5件未満・注文の実績でないときは null
    p80_days: int | None = None
    order_count: int
    shipped_count: int
    manufactured_count: int
    corrected_count: int
    stock_order_count: int
    # 工程の標準時間の積み上げと、計算に使った数量
    routing_days: int | None = None
    routing_quantity: int | None = None
    computed_at: datetime


class ProductLeadTimesResponse(BaseModel):
    items: list[ProductLeadTimeSummary]


class ProductLeadTimeStat(BaseModel):
    includes_stock: bool
    segment: Segment
    # 月の初日。null は全期間
    month: date | None = None
    sample_count: int
    median_days: float
    p80_days: int | None = None
    min_days: int
    max_days: int
    stddev_days: float | None = None


class OrderLeadTimeItem(BaseModel):
    order_id: int
    order_no: str | None = None
    quantity: int | None = None
    ordered_on: date | None = None
    source: CompletionSource | None = None
    completed_on: date | None = None
    first_process_on: date | None = None
    next_process_on: date | None = None
    next_process_name: str | None = None
    lead_days: int | None = None
    process_days: int | None = None
    next_process_days: int | None = None
    is_stock: bool
    # 今の人の修正
    excluded: bool
    corrected_completed_on: date | None = None
    # 人の修正が、まだ集計に入っていない
    is_pending: bool


class ProductLeadTimeDetail(BaseModel):
    product_id: int
    summaries: list[ProductLeadTimeSummary]
    stats: list[ProductLeadTimeStat]
    orders: list[OrderLeadTimeItem]


class OrderLeadTimeOverrideRequest(BaseModel):
    """両方とも既定の値なら、修正を消して計算の値に戻す。"""

    excluded: bool = False
    completed_on: date | None = None

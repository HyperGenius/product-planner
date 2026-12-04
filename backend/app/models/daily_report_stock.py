"""日報からの作り置き（先行着手）の推定と、現場の指摘 API のスキーマ (Issue #591)。"""

from datetime import date, datetime
from typing import Literal, Self

from pydantic import BaseModel, Field, field_validator, model_validator

from app.models.daily_report_progress import ProductForecastMark

StockFeedbackKind = Literal["not_stocked", "stock_process"]

_NOTE_MAX_LENGTH = 500


class StockEstimateResponse(BaseModel):
    product_id: int
    product_name: str | None
    product_code: str | None
    # 作り置きしている工程（この工程の後に置いている）
    process_name: str
    # 日報に出てくる次の工程。None は日報に出てくる最後の工程（送品で減る）
    next_process_name: str | None
    qty: int
    # 最後に増減した加工日（指摘の基準日の方が新しければ基準日）
    last_movement_date: date | None
    # その製品のまだ受注になっていない内示（期間の早い順。Issue #732）
    forecasts: list[ProductForecastMark]


class StockFeedbackResponse(BaseModel):
    product_id: int
    product_name: str | None
    product_code: str | None
    kind: StockFeedbackKind
    process_name: str | None
    baseline_qty: int | None
    baseline_date: date | None
    note: str | None
    updated_by: str
    updated_at: datetime


class StockEstimatesResponse(BaseModel):
    # 推定の最終計算日時（割り付けと同じ）。一度も計算していなければ None
    computed_at: datetime | None
    # 推定数の多い順
    items: list[StockEstimateResponse]
    # 指摘（指摘日時の新しい順）。推定が出ていない製品の指摘も含む
    feedback: list[StockFeedbackResponse]


class StockFeedbackUpsert(BaseModel):
    """「ここは違う」の指摘。

    * not_stocked: この製品は作り置きしていない
    * stock_process: 作り置きしているのは process_name の工程の後。baseline_qty / baseline_date を
      両方指定すると、その日（の作業を終えた時点）の作り置きの数として推定の起点にする
    """

    kind: StockFeedbackKind
    process_name: str | None = Field(default=None, max_length=200)
    baseline_qty: int | None = Field(default=None, ge=0)
    baseline_date: date | None = None
    note: str | None = Field(default=None, max_length=_NOTE_MAX_LENGTH)

    @field_validator("process_name", "note", mode="before")
    @classmethod
    def _strip_blank(cls, value: object) -> object:
        if isinstance(value, str):
            return value.strip() or None
        return value

    @model_validator(mode="after")
    def _fields_by_kind(self) -> Self:
        if self.kind == "not_stocked":
            if (
                self.process_name is not None
                or self.baseline_qty is not None
                or self.baseline_date is not None
            ):
                raise ValueError(
                    "not_stocked では process_name / baseline_qty / baseline_date を指定しない"
                )
            return self
        if self.process_name is None:
            raise ValueError("stock_process では process_name が必要")
        if (self.baseline_qty is None) != (self.baseline_date is None):
            raise ValueError("baseline_qty と baseline_date は両方指定する")
        return self


class StockSourceEntryResponse(BaseModel):
    """引き当て元の日報の明細（日報に書かれた表記のまま。Issue #624）。"""

    entry_id: int
    work_date: date | None
    product_raw: str | None
    customer_raw: str | None
    equipment_raw: str | None
    # 日報の顧客先を照合した顧客（候補だけ。照合できない・充当した明細では None。Issue #673）
    customer_id: int | None = None
    # 充てた数（候補では未割当に残っている数）
    qty: int


class StockAssignmentResponse(BaseModel):
    """受注に手で引き当てた作り置き（Issue #624）。"""

    id: str
    order_id: int
    # 受注の製品の工程ルートにある工程名。この工程まで済んだ作り置きを充てた
    process_name: str
    qty: int
    # 引き当てた日（JST 暦日）。この日以前の加工日の日報だけを充てる
    assigned_on: date
    note: str | None
    updated_by: str
    updated_at: datetime
    # 前回の集計で充当した日報の明細（加工日の新しい順）。登録後、次の集計までは空
    sources: list[StockSourceEntryResponse] = []


class OrderStockEstimateResponse(BaseModel):
    process_name: str
    next_process_name: str | None
    qty: int
    last_movement_date: date | None


class StockCandidateTotalResponse(BaseModel):
    """工程ごとの引き当て元の候補（未割当の日報の明細）の合計（Issue #673）。"""

    # 明細の件数（`candidates` は先頭30件に打ち切るが、これは全件）
    count: int
    # 未割当に残っている数の合計
    qty: int


class OrderStockAssignmentsResponse(BaseModel):
    """受注詳細の「作り置きから引き当て」に出すもの。"""

    # 割り付けの最終計算日時。引き当ての登録・取り消しはこれより後の計算で反映される
    computed_at: datetime | None
    # 引き当てられる受注か（確定済み・生産中の生産の受注）
    assignable: bool
    # 引き当て先（受注の製品のマスタ上の名前）
    product_name: str | None = None
    product_code: str | None = None
    # 受注の製品の工程名（工程ルートの順、重複なし）
    process_names: list[str]
    # 受注の製品の作り置きの推定（この受注への引き当てを差し引いた後）
    stock_estimates: list[OrderStockEstimateResponse]
    assignments: list[StockAssignmentResponse]
    # 引き当て元の候補: 受注の製品の未割当の日報の明細（工程名ごと、加工日の新しい順）
    candidates: dict[str, list[StockSourceEntryResponse]] = {}
    # 引き当て元の候補の工程ごとの合計（打ち切らない全件。Issue #673）
    candidate_totals: dict[str, StockCandidateTotalResponse] = {}


class StockAssignmentUpsert(BaseModel):
    process_name: str = Field(min_length=1, max_length=200)
    qty: int = Field(gt=0)
    note: str | None = Field(default=None, max_length=_NOTE_MAX_LENGTH)

    @field_validator("process_name", "note", mode="before")
    @classmethod
    def _strip_blank(cls, value: object) -> object:
        if isinstance(value, str):
            return value.strip() or None
        return value

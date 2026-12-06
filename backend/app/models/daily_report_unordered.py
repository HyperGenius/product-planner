"""日報の実績の③「受注の無い製造を確かめる」の行き先 API のスキーマ (Issue #740, Epic #739)。"""

from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel

from app.models.daily_report_progress import ProductForecastMark

# 実績の行き先（次にやること）。判定は `services/daily_report_unordered.py`
UnorderedDestination = Literal[
    # 日報を直してもらう（加工日が空欄）
    "fix_report",
    # 参考・出荷した受注の分
    "ref_shipped",
    # 参考・作り置き
    "ref_stock",
    # 後の受注に引き当てる（同じ顧客の、受注日が加工日より後の受注）
    "allocate_later",
    # 別の顧客の受注に引き当てる
    "allocate_other",
    # 承認する（承認前の受注がある）
    "approve",
    # 参考・予備の範囲（受注数を超えた分が受注数の 5% 以内）
    "ref_spare",
    # 受注を起票する
    "register",
]


class UnorderedProcess(BaseModel):
    # マスタの工程名
    process_name: str
    row_count: int
    qty: int


class CandidateOrderProcess(BaseModel):
    """引き当てられる受注の工程（日報で追う工程だけ。`order_process_progress` に行がある工程）。"""

    process_name: str
    # 割り付いた良品数（作り置きの引き当ての分を含む）
    good_qty: int
    # 受注数 − 良品数（0未満は0）
    remaining: int


class UnorderedCandidateOrder(BaseModel):
    id: int
    order_number: str | None
    product_name: str | None
    product_code: str | None
    customer_id: int | None
    # 顧客の通称（無ければ名称）
    customer_name: str | None
    # order_date の JST 暦日
    order_date: date | None
    desired_deadline: date | None
    quantity: int
    # 工程ルートの順
    processes: list[CandidateOrderProcess]


class UnorderedGroupResponse(BaseModel):
    product_id: int
    product_name: str | None
    product_code: str | None
    # 日報の顧客先（照合できた顧客）。照合できていない実績は None で1つにまとめる
    customer_id: int | None
    # 顧客の通称（無ければ名称）
    customer_name: str | None
    destination: UnorderedDestination
    row_count: int
    # 行の数量。同じ品物が工程を流れるので、工程の合計ではなく最大の工程の数
    qty: int
    first_work_date: date | None
    last_work_date: date | None
    # 工程ごとの行数・数量（工程ルートの順）
    processes: list[UnorderedProcess]
    # 日報の表記（品名・顧客先。重複を除く）
    product_raws: list[str]
    customer_raws: list[str]
    # 日報の顧客先と同じ顧客のその製品の確定済み・生産中の受注の件数・受注数の合計
    # （顧客先が照合できていなければすべての顧客。行の説明「受注2件（20,000個）を作り終えた後も…」に使う。#741）
    open_order_count: int
    open_order_quantity: int
    # その製品の出荷済み・完了の受注の最後の出荷日（JST 暦日。行の説明に使う。#741）
    last_shipped_on: date | None
    # allocate_later / allocate_other のとき、引き当てられる受注（希望納期の早い順。それ以外は空）
    candidate_orders: list[UnorderedCandidateOrder]
    # register のとき、その製品のまだ受注になっていない内示（日報の顧客先と同じ顧客の内示が先。それ以外は空。#732）
    forecasts: list[ProductForecastMark]


class DailyReportUnorderedResponse(BaseModel):
    # 割り付けの最終計算日時。一度も計算していなければ None
    computed_at: datetime | None
    # 加工日の絞り込みの開始日（直近 N か月の初日）。すべての期間なら None
    since: date | None
    # (製品, 日報の顧客先, 行き先) ごとのまとまり（数量の多い順）
    items: list[UnorderedGroupResponse]

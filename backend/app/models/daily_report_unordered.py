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
    # 受注以外の生産の印がある製品の、受注を起票するはずだった行（参考。Issue #794）
    "ref_non_order",
]


# 「受注を起票する」の行で確かめた結果（Issue #745）
#   spare: 予備として残す（受注数を超えて作った行） / speculative: 見込みで作った（受注の無い製品の行）
UnorderedReviewKind = Literal["spare", "speculative"]


class UnorderedReviewRecord(BaseModel):
    """「受注を起票する」の行で確かめた結果の記録（Issue #745）。"""

    id: str
    kind: UnorderedReviewKind
    # 記録したときの行の数量（すべての期間の実績での、工程のうち一番多い数）
    qty: int
    recorded_at: datetime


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
    # register のとき、その行で確かめた結果の記録（Issue #745）。`items` では記録した後に数量が増えた行、
    # `reviewed` では今の数量が記録した数量以下の行に付く
    review: UnorderedReviewRecord | None = None


# ③から引き当てた行き先（引き当ての行き先だけ）
UnorderedAssignmentDestination = Literal["allocate_later", "allocate_other"]

# ③からの引き当ての状態（Issue #742）
#   pending: 引き当てた後、まだ割り付けに反映されていない / applied: 反映済み
#   cancel_pending: 反映済みの引き当てを取り消し、まだ割り付けに反映されていない
UnorderedAssignmentStatus = Literal["pending", "applied", "cancel_pending"]


class UnorderedAssignmentProcess(BaseModel):
    process_name: str
    # 足した数
    qty: int
    # 足す前の (受注, 工程) の引き当ての数
    previous_qty: int


class UnorderedAssignmentResponse(BaseModel):
    """③から受注に引き当てた実績（「引き当てた・確かめた実績」の1行。Issue #742）。"""

    id: str
    order_id: int
    # 引き当て先の受注（確定済み・生産中・承認前・出荷済み・完了でなくなったら None）
    order: UnorderedCandidateOrder | None
    product_id: int | None
    product_name: str | None
    product_code: str | None
    # 引き当てた③の行の日報の顧客先（照合できた顧客）
    customer_id: int | None
    customer_name: str | None
    destination: UnorderedAssignmentDestination
    # 引き当てたときの③の行の日報の表記・加工日の範囲・行数
    product_raws: list[str]
    customer_raws: list[str]
    first_work_date: date | None
    last_work_date: date | None
    row_count: int
    # 工程ごとに足した数（工程ルートの順）
    processes: list[UnorderedAssignmentProcess]
    # 工程のうち一番多い数
    qty: int
    status: UnorderedAssignmentStatus
    created_at: datetime
    canceled_at: datetime | None
    # 引き当て先を変えられる受注（希望納期の早い順。取り消したものは空）
    retarget_orders: list[UnorderedCandidateOrder]


class NonOrderMarkResponse(BaseModel):
    """①の「受注以外の生産」で登録した製品の印（Issue #794）。"""

    id: str
    product_id: int


class DailyReportUnorderedResponse(BaseModel):
    # 割り付けの最終計算日時。一度も計算していなければ None
    computed_at: datetime | None
    # 加工日の絞り込みの開始日（直近 N か月の初日）。すべての期間なら None
    since: date | None
    # (製品, 日報の顧客先, 行き先) ごとのまとまり（数量の多い順）。反映待ちの引き当ての分は差し引く
    items: list[UnorderedGroupResponse]
    # ③からの引き当て（反映待ち・直近7日。引き当てた日時の新しい順）
    assignments: list[UnorderedAssignmentResponse] = []
    # 確かめた結果を記録し、今の数量が記録した数量以下の「受注を起票する」の行（Issue #745）。③の件数に数えない
    reviewed: list[UnorderedGroupResponse] = []
    # 受注以外の生産の印（Issue #794）。`ref_non_order` の行の取り消しに使う
    non_order_marks: list[NonOrderMarkResponse] = []


class NonOrderMarkCreate(BaseModel):
    product_id: int


class UnorderedAssignmentCreate(BaseModel):
    """③の行（製品, 日報の顧客先, 行き先）から受注に引き当てる。引き当てる数はサーバーが求める。"""

    order_id: int
    product_id: int
    customer_id: int | None = None
    destination: UnorderedAssignmentDestination


class UnorderedAssignmentRetarget(BaseModel):
    order_id: int


class UnorderedAssignmentResult(BaseModel):
    id: str
    order_id: int
    processes: list[UnorderedAssignmentProcess]


class UnorderedReviewCreate(BaseModel):
    """「受注を起票する」の行（製品, 日報の顧客先）で確かめた結果を記録する。数量はサーバーが求める。"""

    product_id: int
    customer_id: int | None = None
    kind: UnorderedReviewKind

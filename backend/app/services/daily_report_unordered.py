"""日報の実績の③「受注の無い製造を確かめる」の行き先とまとまり (Issue #740, Epic #739)。

DB から切り離した純粋なロジック。DB の入出力は `daily_report_unordered_service`。

未割当の実績（`daily_report_unallocated_actuals`）の行ごとに、割り付かなかった理由ではなく
**次にやること（行き先）**を1つ決め、(製品, 日報の顧客先, 行き先) でまとめる。行き先は保存せず
参照のたびに求める。割り付けの規則（#490 `daily_report_allocator`）は変えない。

行き先（実績の行ごとに、上から順に最初に当てはまったもの）:

1. 加工日が空欄 → `fix_report`（日報を直してもらう）
2. `no_candidate_order` で、その製品の出荷済み・完了の受注があり、加工日 ≦ その最後の出荷日 → `ref_shipped`
3. `before_order_date` で、その製品に作り置きの推定（#591）がある → `ref_stock`
4. 同じ顧客の確定済み・生産中の受注のうち、受注日が加工日より後で、その工程の残りがあるものがある → `allocate_later`
5. 別の顧客の確定済み・生産中の受注に、その工程の残りがある → `allocate_other`
6. その製品の承認前（下書き・承認待ち）の受注がある → `approve`
7. `exceeds_order_qty` で、超えた分が同じ顧客のその製品の確定済み・生産中の受注数の合計の `SPARE_RATIO` 以内 → `ref_spare`
8. それ以外 → `register`（受注を起票する）。①の「受注以外の生産」の印がある製品は `ref_non_order`（参考。Issue #794）

「同じ顧客」は割り付けと同じく、日報の顧客先が照合できていない（`customer_id` が NULL）実績ではどの顧客の受注も
同じ顧客とみなす（割り付けは顧客の照合できない明細をどの顧客の受注にも充当する）。そのため NULL の実績は 5 にならない。
商流（Issue #744）を登録した製品の、商流の顧客の受注も 4・7 では同じ顧客とみなす。5 では別の顧客のままにする
（商流を登録してから次の再計算までの間に、受注があるのに 8 の「受注を起票する」にならないように）。

受注の工程の残り ＝ 受注数 − その (受注, 工程) に割り付いた良品数（`order_process_progress`。作り置きの引き当て #624 の分を含む）。
進捗の行が無い工程（日報で追わない工程）は残りが分からないので、引き当ての候補にしない。
割り付けの再計算の前に確定した受注（③から起票した受注など。進捗の行が1つも無い）は、`fill_uncomputed_progress()` で
日報で追う工程を良品数0とみなす（次の再計算で割り付けが作る行と同じ。Issue #743）。

7 の「超えた分」は、1〜6 のどれにも当てはまらなかった `exceeds_order_qty` の実績の (製品, 顧客先, 工程) ごとの合計。
期間の絞り込みにかかわらずすべての実績で判定してから期間で絞る（期間を変えて行き先が変わらないようにする）。

確かめた結果（Issue #745）: 「受注を起票する」の行で、受注を起票しないと確かめた結果（予備として残す・見込みで作った）は
(製品, 日報の顧客先) ごとに、そのときの行の数量とともに記録する。`review_states()` で、すべての期間の実績での今の行の数量が
記録した数量以下なら閉じた（③に数えない）とみなす。数量が増えたらまた「受注を起票する」に出る。行き先の判定は変えない。

反映待ちの引き当て（Issue #742）: 受注への引き当て（#624 `daily_report_stock_assignments`）は次の割り付けの再計算まで
未割当に残る。行き先を決める前に `apply_pending_assignments()` で、反映待ちの分を割り付けと同じ順（加工日の新しい実績から）で
未割当の実績から引き、受注の良品数に足す。同じ実績を二重に引き当てさせないため。
"""

from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from datetime import date
from typing import Literal

from app.services.daily_report_allocator import (
    TradeFlow,
    UnallocatedReason,
    is_trade_flow,
)
from app.services.daily_report_coverage import (
    CLOSED_ORDER_STATUSES,
    OPEN_ORDER_STATUSES,
    UNAPPROVED_ORDER_STATUSES,
    in_period,
)

UnorderedDestination = Literal[
    "fix_report",
    "ref_shipped",
    "ref_stock",
    "allocate_later",
    "allocate_other",
    "approve",
    "ref_spare",
    "register",
    "ref_non_order",
]

# 参考（確かめなくてよい実績）の行き先。ハブ・③の件数に数えない（数え方は #741）
REFERENCE_DESTINATIONS: frozenset[UnorderedDestination] = frozenset(
    {"ref_shipped", "ref_stock", "ref_spare", "ref_non_order"}
)

# 引き当てられる受注の一覧を付ける行き先
ALLOCATE_DESTINATIONS: frozenset[UnorderedDestination] = frozenset(
    {"allocate_later", "allocate_other"}
)

# 確かめた結果の種類（Issue #745）。spare: 予備として残す / speculative: 見込みで作った
UnorderedReviewKind = Literal["spare", "speculative"]

# 受注数を超えた分を予備（不良の見越し）とみなす割合。固定値（テナントの設定は必要になったら別 Issue。Epic #739）
SPARE_RATIO = 0.05

# ③で扱う未割当の理由。工程に関する未割当（`no_routing_process` / `untracked_process`）は②で扱う
UNORDERED_REASONS: tuple[UnallocatedReason, ...] = (
    "no_candidate_order",
    "before_order_date",
    "exceeds_order_qty",
    "no_work_date",
)


@dataclass(frozen=True)
class UnorderedActual:
    """未割当の実績1行（明細×マスタの工程名）と、元の明細の日報の表記。"""

    id: int
    product_id: int
    customer_id: int | None
    process_name: str
    work_date: date | None
    qty: int
    reason: UnallocatedReason
    product_raw: str | None = None
    customer_raw: str | None = None
    # 元の明細。反映待ちの引き当てを引く順（割り付けと同じ加工日・明細の新しい順）に使う
    entry_id: int = 0


@dataclass(frozen=True)
class OrderInfo:
    """製品のある受注（確定済み・生産中・承認前・出荷済み・完了）。"""

    id: int
    product_id: int
    customer_id: int | None
    status: str
    quantity: int
    # order_date の JST 暦日
    order_date: date | None
    # 希望納期（`orders.deadline_date`）
    desired_deadline: date | None = None
    # 出荷日（`shipped_at` の JST 暦日。記録の無い出荷済みの受注は納期で代用する）
    shipped_on: date | None = None


@dataclass(frozen=True)
class OrderProcessProgress:
    """受注×工程の割り付いた良品数（`order_process_progress` の行。工程名はマスタの工程名）。"""

    order_id: int
    process_name: str
    sequence_order: int
    good_qty: int


@dataclass(frozen=True)
class RoutingProcess:
    """製品の工程ルートの1工程（工程名はマスタの工程名）。"""

    product_id: int
    process_name: str
    sequence_order: int


@dataclass(frozen=True)
class PendingAssignment:
    """反映待ちの引き当て（受注, 工程）の、前回の割り付けの後に増えた数。"""

    order_id: int
    process_name: str
    qty: int
    # 引き当てた日。この日以前の加工日の実績だけを充てる（割り付けと同じ）
    assigned_on: date


@dataclass(frozen=True)
class ProcessQty:
    process_name: str
    row_count: int
    qty: int


@dataclass
class UnorderedGroup:
    product_id: int
    customer_id: int | None
    destination: UnorderedDestination
    row_count: int = 0
    first_work_date: date | None = None
    last_work_date: date | None = None
    # 工程ごとの行数・数量（工程ルートの順）
    processes: list[ProcessQty] = field(default_factory=list)
    # 日報の表記（重複を除き、実績の行の順に初めて出た順）
    product_raws: list[str] = field(default_factory=list)
    customer_raws: list[str] = field(default_factory=list)
    # allocate_later / allocate_other のとき、引き当てられる受注（希望納期の早い順）
    candidate_order_ids: list[int] = field(default_factory=list)
    # 日報の顧客先と同じ顧客のその製品の確定済み・生産中の受注の件数・受注数の合計（行の説明に使う。#741）
    open_order_count: int = 0
    open_order_quantity: int = 0
    # その製品の出荷済み・完了の受注の最後の出荷日（行の説明に使う。#741）
    last_shipped_on: date | None = None

    @property
    def qty(self) -> int:
        """行の数量。同じ品物が工程を流れるので、工程の合計ではなく最大の工程の数。"""
        return max((p.qty for p in self.processes), default=0)


@dataclass(frozen=True)
class UnorderedReview:
    """「受注を起票する」の行で確かめた結果の記録（Issue #745）。"""

    id: str
    product_id: int
    customer_id: int | None
    kind: UnorderedReviewKind
    # 記録したときの行の数量（すべての期間の実績での、工程のうち一番多い数）
    qty: int


# (製品, 日報の顧客先)
ReviewKey = tuple[int, int | None]

# (製品, 日報の顧客先, 行き先)
_GroupKey = tuple[int, int | None, UnorderedDestination]


def _strip(name: str | None) -> str:
    return (name or "").strip()


class _Context:
    """判定に使う受注・進捗の索引。"""

    def __init__(
        self,
        orders: Iterable[OrderInfo],
        progress: Iterable[OrderProcessProgress],
        stocked_product_ids: Iterable[int],
        non_order_product_ids: Iterable[int] = (),
        trade_flows: Iterable[TradeFlow] = (),
    ):
        self.trade_flows = frozenset(trade_flows)
        self.stocked = set(stocked_product_ids)
        # ①の「受注以外の生産」で登録した製品（Issue #794）
        self.non_order = set(non_order_product_ids)
        self.open_orders: dict[int, list[OrderInfo]] = {}
        self.unapproved_products: set[int] = set()
        self.last_shipped_on: dict[int, date] = {}
        self.orders: dict[int, OrderInfo] = {}
        for order in sorted(orders, key=lambda o: o.id):
            self.orders[order.id] = order
            if order.status in OPEN_ORDER_STATUSES:
                self.open_orders.setdefault(order.product_id, []).append(order)
            elif order.status in UNAPPROVED_ORDER_STATUSES:
                self.unapproved_products.add(order.product_id)
            elif order.status in CLOSED_ORDER_STATUSES and order.shipped_on:
                last = self.last_shipped_on.get(order.product_id)
                if last is None or order.shipped_on > last:
                    self.last_shipped_on[order.product_id] = order.shipped_on

        # (受注, 工程名) → 良品数。同じ工程名の行が複数あるときは割り付けと同じく sequence_order の最小の行
        self.progress: dict[int, dict[str, OrderProcessProgress]] = {}
        for p in sorted(progress, key=lambda p: (p.order_id, p.sequence_order)):
            name = _strip(p.process_name)
            if name:
                self.progress.setdefault(p.order_id, {}).setdefault(name, p)

    def remaining(self, order: OrderInfo, process_name: str) -> int | None:
        """受注のその工程の残り。進捗の行が無い工程は None。"""
        p = self.progress.get(order.id, {}).get(_strip(process_name))
        if p is None:
            return None
        return max(order.quantity - p.good_qty, 0)

    def has_remaining(self, order: OrderInfo, process_name: str) -> bool:
        return (self.remaining(order, process_name) or 0) > 0

    def same_customer_open_orders(
        self, product_id: int, customer_id: int | None
    ) -> list[OrderInfo]:
        """日報の顧客先と同じ顧客（商流の顧客を含む）の確定済み・生産中の受注。

        顧客先が NULL ならすべての顧客。
        """
        return [
            o
            for o in self.open_orders.get(product_id, [])
            if self.can_allocate(customer_id, o)
        ]

    def can_allocate(self, customer_id: int | None, order: OrderInfo) -> bool:
        """日報の顧客先の実績を、割り付けがこの受注の候補にするか。"""
        return _same_customer(customer_id, order) or is_trade_flow(
            self.trade_flows, order.product_id, customer_id, order.customer_id
        )


def _same_customer(customer_id: int | None, order: OrderInfo) -> bool:
    return customer_id is None or order.customer_id == customer_id


def _decide(
    row: UnorderedActual, ctx: _Context
) -> tuple[UnorderedDestination | None, list[int]]:
    """1〜6 の行き先と引き当てられる受注。どれにも当てはまらなければ (None, [])。"""
    if row.work_date is None or row.reason == "no_work_date":
        return "fix_report", []
    work_date = row.work_date

    last_shipped = ctx.last_shipped_on.get(row.product_id)
    if (
        row.reason == "no_candidate_order"
        and last_shipped is not None
        and work_date <= last_shipped
    ):
        return "ref_shipped", []

    if row.reason == "before_order_date" and row.product_id in ctx.stocked:
        return "ref_stock", []

    open_orders = ctx.open_orders.get(row.product_id, [])
    later = [
        o.id
        for o in open_orders
        if ctx.can_allocate(row.customer_id, o)
        and o.order_date is not None
        and o.order_date > work_date
        and ctx.has_remaining(o, row.process_name)
    ]
    if later:
        return "allocate_later", later

    other = [
        o.id
        for o in open_orders
        if not _same_customer(row.customer_id, o)
        and ctx.has_remaining(o, row.process_name)
    ]
    if other:
        return "allocate_other", other

    if row.product_id in ctx.unapproved_products:
        return "approve", []
    return None, []


def _spare_or_register(
    pending: list[UnorderedActual], ctx: _Context
) -> dict[int, UnorderedDestination]:
    """1〜6 に当てはまらなかった実績を予備の範囲（ref_spare）か受注の起票（register）にする。"""
    excess: dict[tuple[int, int | None, str], int] = {}
    for row in pending:
        if row.reason == "exceeds_order_qty":
            key = (row.product_id, row.customer_id, _strip(row.process_name))
            excess[key] = excess.get(key, 0) + row.qty

    destinations: dict[int, UnorderedDestination] = {}
    for row in pending:
        destination: UnorderedDestination = (
            "ref_non_order" if row.product_id in ctx.non_order else "register"
        )
        if row.reason == "exceeds_order_qty":
            ordered = sum(
                o.quantity
                for o in ctx.same_customer_open_orders(row.product_id, row.customer_id)
            )
            key = (row.product_id, row.customer_id, _strip(row.process_name))
            if ordered > 0 and excess[key] <= ordered * SPARE_RATIO:
                destination = "ref_spare"
        destinations[row.id] = destination
    return destinations


def decide_destinations(
    rows: Iterable[UnorderedActual],
    orders: Iterable[OrderInfo],
    progress: Iterable[OrderProcessProgress],
    stocked_product_ids: Iterable[int] = (),
    non_order_product_ids: Iterable[int] = (),
    trade_flows: Iterable[TradeFlow] = (),
) -> dict[int, tuple[UnorderedDestination, list[int]]]:
    """未割当の実績の行 ID → (行き先, 引き当てられる受注の ID)。③で扱わない理由の行は含めない。"""
    return _decide_all(
        rows,
        _Context(
            orders, progress, stocked_product_ids, non_order_product_ids, trade_flows
        ),
    )


def _decide_all(
    rows: Iterable[UnorderedActual], ctx: _Context
) -> dict[int, tuple[UnorderedDestination, list[int]]]:
    result: dict[int, tuple[UnorderedDestination, list[int]]] = {}
    pending: list[UnorderedActual] = []
    for row in rows:
        if row.reason not in UNORDERED_REASONS:
            continue
        destination, candidates = _decide(row, ctx)
        if destination is None:
            pending.append(row)
        else:
            result[row.id] = (destination, candidates)
    for row_id, destination in _spare_or_register(pending, ctx).items():
        result[row_id] = (destination, [])
    return result


def _deadline_key(order: OrderInfo | None, order_id: int) -> tuple[bool, date, int]:
    deadline = order.desired_deadline if order else None
    return (deadline is None, deadline or date.min, order_id)


def group_unordered(
    rows: Iterable[UnorderedActual],
    orders: Iterable[OrderInfo],
    progress: Iterable[OrderProcessProgress],
    stocked_product_ids: Iterable[int] = (),
    since: date | None = None,
    process_sequence: dict[tuple[int, str], int] | None = None,
    non_order_product_ids: Iterable[int] = (),
    trade_flows: Iterable[TradeFlow] = (),
) -> list[UnorderedGroup]:
    """未割当の実績を (製品, 日報の顧客先, 行き先) にまとめ、数量の多い順に返す。

    行き先はすべての期間の実績で決めてから、`since` 以降の加工日（加工日の無い実績は常に含める）で絞る。
    `process_sequence` は (製品, 工程名) → 工程ルートの順。まとまりの工程をこの順に並べる（無い工程は後ろに名前順）。
    """
    orders = list(orders)
    order_by_id = {o.id: o for o in orders}
    all_rows = sorted(rows, key=lambda r: r.id)
    ctx = _Context(
        orders, progress, stocked_product_ids, non_order_product_ids, trade_flows
    )
    destinations = _decide_all(all_rows, ctx)
    sequence = process_sequence or {}

    groups: dict[_GroupKey, UnorderedGroup] = {}
    process_totals: dict[_GroupKey, dict[str, list[int]]] = {}
    candidates: dict[_GroupKey, set[int]] = {}
    for row in all_rows:
        decided = destinations.get(row.id)
        if decided is None or not in_period(row.work_date, since):
            continue
        destination, order_ids = decided
        key = (row.product_id, row.customer_id, destination)
        group = groups.get(key)
        if group is None:
            group = groups[key] = UnorderedGroup(
                product_id=row.product_id,
                customer_id=row.customer_id,
                destination=destination,
            )
        group.row_count += 1
        if row.work_date is not None:
            if group.first_work_date is None or row.work_date < group.first_work_date:
                group.first_work_date = row.work_date
            if group.last_work_date is None or row.work_date > group.last_work_date:
                group.last_work_date = row.work_date
        totals = process_totals.setdefault(key, {}).setdefault(row.process_name, [0, 0])
        totals[0] += 1
        totals[1] += row.qty
        product_raw = _strip(row.product_raw)
        if product_raw and product_raw not in group.product_raws:
            group.product_raws.append(product_raw)
        customer_raw = _strip(row.customer_raw)
        if customer_raw and customer_raw not in group.customer_raws:
            group.customer_raws.append(customer_raw)
        candidates.setdefault(key, set()).update(order_ids)

    for key, group in groups.items():
        product_id = group.product_id
        group.processes = [
            ProcessQty(process_name=name, row_count=row_count, qty=qty)
            for name, (row_count, qty) in sorted(
                process_totals[key].items(),
                key=lambda kv: (
                    (product_id, _strip(kv[0])) not in sequence,
                    sequence.get((product_id, _strip(kv[0])), 0),
                    kv[0],
                ),
            )
        ]
        group.candidate_order_ids = sorted(
            candidates.get(key, set()),
            key=lambda order_id: _deadline_key(order_by_id.get(order_id), order_id),
        )
        open_orders = ctx.same_customer_open_orders(product_id, group.customer_id)
        group.open_order_count = len(open_orders)
        group.open_order_quantity = sum(o.quantity for o in open_orders)
        group.last_shipped_on = ctx.last_shipped_on.get(product_id)

    return sorted(
        groups.values(),
        key=lambda g: (
            -g.qty,
            g.product_id,
            g.customer_id is None,
            g.customer_id or 0,
            g.destination,
        ),
    )


def fill_uncomputed_progress(
    orders: Iterable[OrderInfo],
    progress: Iterable[OrderProcessProgress],
    routings: Iterable[RoutingProcess],
    untracked_process_names: frozenset[str] = frozenset(),
) -> list[OrderProcessProgress]:
    """割り付けの再計算の前に確定した受注に、日報で追う工程の良品数0の進捗の行を足す (Issue #743)。

    進捗の行は割り付けの再計算（cron）が確定済み・生産中の受注の日報で追う工程ごとに作るので、再計算の前に確定した受注
    （③の「受注を起票する」から作った受注など）には1つも無く、引き当ての候補にならない。進捗の行が1つも無い確定済み・生産中の
    受注だけに、製品の工程ルートのうち日報で追う工程（`untracked_process_names` に無い工程）の行を良品数0で足す。
    同じ工程名の行は sequence_order の最小の行だけ（割り付けが計上する行）。行が1つでもある受注には足さない。
    """
    progress = list(progress)
    has_progress = {p.order_id for p in progress}
    routings_by_product: dict[int, dict[str, RoutingProcess]] = {}
    for routing in sorted(routings, key=lambda r: (r.product_id, r.sequence_order)):
        name = _strip(routing.process_name)
        if not name or name in untracked_process_names:
            continue
        routings_by_product.setdefault(routing.product_id, {}).setdefault(name, routing)

    filled = list(progress)
    for order in sorted(orders, key=lambda o: o.id):
        if order.status not in OPEN_ORDER_STATUSES or order.id in has_progress:
            continue
        for name, routing in routings_by_product.get(order.product_id, {}).items():
            filled.append(
                OrderProcessProgress(
                    order_id=order.id,
                    process_name=name,
                    sequence_order=routing.sequence_order,
                    good_qty=0,
                )
            )
    return filled


def apply_pending_assignments(
    rows: Iterable[UnorderedActual],
    orders: Iterable[OrderInfo],
    progress: Iterable[OrderProcessProgress],
    pending: Iterable[PendingAssignment],
) -> tuple[list[UnorderedActual], list[OrderProcessProgress]]:
    """反映待ちの引き当てを、未割当の実績から引いて受注の良品数に足す (Issue #742)。

    割り付けの作り置きの引き当て（`daily_report_allocator._apply_stock_assignments()`）と同じく、確定済み・生産中の受注の
    進捗の行がある工程だけに、受注数を超えない分を、同じ製品・同じ工程の実績から加工日・明細の新しい順に充てる
    （日報の顧客先は問わない）。0 になった実績は返さない。
    """
    order_by_id = {o.id: o for o in orders if o.status in OPEN_ORDER_STATUSES}
    rows = list(rows)
    remaining_qty = [r.qty for r in rows]
    progress_rows = sorted(progress, key=lambda p: (p.order_id, p.sequence_order))
    # (受注, 工程名) → 進捗の行の位置（同じ工程名は sequence_order の最小の行）
    index: dict[tuple[int, str], int] = {}
    for i, p in enumerate(progress_rows):
        index.setdefault((p.order_id, _strip(p.process_name)), i)
    good = [p.good_qty for p in progress_rows]

    for assignment in sorted(
        pending, key=lambda a: (a.assigned_on, a.order_id, a.process_name)
    ):
        order = order_by_id.get(assignment.order_id)
        name = _strip(assignment.process_name)
        position = index.get((assignment.order_id, name))
        if order is None or position is None:
            continue
        remaining = min(assignment.qty, order.quantity - good[position])
        sources = sorted(
            (
                i
                for i, r in enumerate(rows)
                if r.product_id == order.product_id
                and _strip(r.process_name) == name
                and r.work_date is not None
                and r.work_date <= assignment.assigned_on
            ),
            key=lambda i: (rows[i].work_date, rows[i].entry_id, rows[i].id),
            reverse=True,
        )
        for i in sources:
            if remaining <= 0:
                break
            take = min(remaining_qty[i], remaining)
            if take <= 0:
                continue
            remaining_qty[i] -= take
            good[position] += take
            remaining -= take

    adjusted_rows = [
        replace(r, qty=qty)
        for r, qty in zip(rows, remaining_qty, strict=True)
        if qty > 0
    ]
    adjusted_progress = [
        replace(p, good_qty=qty) for p, qty in zip(progress_rows, good, strict=True)
    ]
    return adjusted_rows, adjusted_progress


def assignable_quantities(
    source: dict[str, int],
    order: OrderInfo,
    progress: Iterable[OrderProcessProgress],
) -> list[tuple[str, int]]:
    """③の行（工程名 → 数量）から受注に引き当てる工程と数 (Issue #742)。

    工程ごとに min(実績の数, 受注のその工程の残り)。受注の進捗の行がある工程（日報で追う工程）だけを、工程ルートの順に返し、
    0 の工程は含めない。画面の前後の数（`lib/unordered-assignment-utils.ts`）と同じ求め方。
    """
    rows: dict[str, OrderProcessProgress] = {}
    for p in sorted(progress, key=lambda p: p.sequence_order):
        if p.order_id == order.id:
            rows.setdefault(_strip(p.process_name), p)
    available = {_strip(name): qty for name, qty in source.items()}
    result: list[tuple[str, int]] = []
    for name, p in rows.items():
        qty = min(available.get(name, 0), max(order.quantity - p.good_qty, 0))
        if qty > 0:
            result.append((name, qty))
    return result


def review_states(
    groups: Iterable[UnorderedGroup], reviews: Iterable[UnorderedReview]
) -> dict[ReviewKey, tuple[UnorderedReview, bool]]:
    """記録のある「受注を起票する」の行 (製品, 日報の顧客先) → (記録, 閉じたか) (Issue #745)。

    `groups` はすべての期間の実績のまとまり（期間の絞り込みで閉じたり開いたりしないように）。今の行の数量が
    記録した数量以下なら閉じた（③に数えず「引き当てた・確かめた実績」に並べる）、増えていれば閉じていない
    （③に戻り、前の記録を添える）。「受注を起票する」の行が無くなった記録（引き当て・起票で行き先が変わった）は含めない。
    """
    by_key = {(r.product_id, r.customer_id): r for r in reviews}
    states: dict[ReviewKey, tuple[UnorderedReview, bool]] = {}
    for group in groups:
        if group.destination != "register":
            continue
        key = (group.product_id, group.customer_id)
        review = by_key.get(key)
        if review is not None:
            states[key] = (review, group.qty <= review.qty)
    return states

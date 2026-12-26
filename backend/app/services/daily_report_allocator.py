"""日報の実績の受注への割り付けと進捗の算出 (Issue #490, 親Issue #485)。

DB から切り離した純粋なロジック。照合済みの明細（`ActualEntry`）・割り付けの候補になる受注
（`OrderRef`）・工程ルート（`RoutingRef`）を受け取り、受注×工程ごとの進捗と未割当の実績を返す。
DB の読み書きは `daily_report_allocation_service`。

割り付け:
* 単位は (製品, マスタの工程名)。明細を加工日の古い順に、同じ製品でその工程を持つ受注へ
  **納期の早い順**に充当する（受注数量を満たしたら、あふれた分を次の受注へ）。納期は
  `deadline_date`（顧客希望納期）、無ければ `confirmed_deadline`。どちらも無い受注は最後
* 顧客が照合できている明細は、同じ顧客の受注にだけ充当する。商流（`TradeFlow`、Issue #744）を登録した製品は、
  同じ顧客の受注の後に、商流の顧客の受注にも納期の早い順に充当する
* 1つの日報の工程名が複数の工程に対応する場合（「カシメ、仕上げ加工」）は、各工程に同じ数量を計上する
* 加工日が受注日（`order_date` の JST 暦日）より前の実績はその受注に充当しない。在庫の先行生産や、
  出荷済みで候補から外れた過去の受注の実績が、後から入った受注を完了に見せるのを避けるため
  （充当できなかった分は未割当 `before_order_date` として残る。作り置きの推定 `daily_report_stock_estimator`
  （Issue #591）は、割り付けの結果の受注ごとの充当 `allocations` を使って受注の仕掛かりを除く）
* 作り置きの引き当て（`StockAssignment`、Issue #624）は通常の割り付けの後で、未割当に残った実績から充当する。
  引き当てた受注の製品・工程の未割当を、**顧客と理由（受注なし・受注日より前・受注数を超過）を問わず**、
  引き当てた日以前の加工日の新しい順に使う（作り置きのうち最も新しいロットを使ったとみなす割り切り）。
  日報の顧客先の誤記や、受注日より前に作った作り置きを受注に充てるため。他の受注に割り付いた実績は使わない。
  受注数量（通常の割り付けで充当した分を除く）と未割当の数を超えては充当しない
* 検査部門の日報の実績（`ActualEntry.is_inspection`）は、製造の実績を割り付けた後で、**同じ製品の直近のカシメ**
  （外観検査より前の工程のうち、日報に実績が出てくる最後の工程）が割り付いた受注から充当する（Issue #823）。
  納期の早い順だと、送品したのに残っている古い受注に新しい検査が付くため。カシメの付いた受注で使い切れない分は、
  今までどおり納期の早い順に充当する。弥生で送品済みと分かる受注（`OrderRef.shipped_on`）には、送品日より後の検査を
  充当しない。人が直した受注（`ManufacturedCorrection`）は、その結果を優先する
* どの受注にも充当できなかった数量は未割当として返す。製品の工程ルートにその工程名が無い実績は、
  受注の有無より先に `no_routing_process` にする（工程の棚卸しで聞くことが受注の有無と違うため。Issue #542）
* 日報で追わない工程（`untracked_process_names`。検査など日報に書かない・まだ取り込めていない工程、Issue #681）は
  進捗の行を作らない（ガント・受注詳細で「計画のみ」になり遅れに見えない。受注の最終工程の判定も日報で追う
  最後の工程になる）。その工程に実績が来たら充当せず、工程ルートの有無より先に `untracked_process` で未割当に
  残す（日報を取り込み始めた合図。設定を外せば次の再計算で割り付く）。作り置きの引き当ても充当しない

進捗の状態（受注×工程）:
* completed: 割り付けた良品数が受注数量以上、または後の工程（`sequence_order` が大きい工程）に
  実績がある。日報に出てこない工程（洗浄・内職・検査など）も同じ規則で完了になる。日報で追わない工程の
  手前の工程は、後の工程（日報で追わない工程）に実績が無いので、良品数が受注数量に達したときだけ完了になる。
  検査部門の日報の実績（`ActualEntry.is_inspection`、Issue #817）は、その工程が受注数量に達するまで手前の
  工程を完了にしない（検査はロットごとに進むので、一部を検査しただけの受注の手前の工程はまだ終わっていない）
* in_progress: 実績があり、完了でない
* not_started: それ以外

製造完了（推定）の判定（`ManufacturedEstimate`、Issue #823）:
* 外観検査が受注数量に達し、検査日までのカシメの実績がその受注に割り付いているもの。カシメの実績が無い受注は、
  どの注文の検査か見当が付かないので付けない（外観検査の前に日報で追う工程が無い製品と、検査の実績を手で
  引き当てた受注は除く）。製造完了日は外観検査の最後の実績日
"""

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field, replace
from datetime import date
from typing import Literal

ProgressStatus = Literal["not_started", "in_progress", "completed"]
CompletedBy = Literal["quantity", "later_process"]
UnallocatedReason = Literal[
    "untracked_process",
    "no_routing_process",
    "no_candidate_order",
    "before_order_date",
    "exceeds_order_qty",
    "no_work_date",
]


@dataclass(frozen=True)
class ActualEntry:
    """照合済みの明細1行（良品数が1以上のもの）。"""

    entry_id: int
    work_date: date | None
    product_id: int
    customer_id: int | None
    # マスタの工程名（1:N）
    process_names: tuple[str, ...]
    good_qty: int
    # 加工数（不良を含む）。作り置きの推定で、次の工程が前の工程の作り置きを使った数に使う（Issue #591）
    processed_qty: int | None = None
    # 検査部門の日報の明細（Issue #817）。受注数量に達するまで手前の工程を完了にしない
    is_inspection: bool = False


@dataclass(frozen=True)
class OrderRef:
    """割り付けの候補になる受注（status が confirmed / in_progress / manufactured のもの）。"""

    id: int
    product_id: int
    customer_id: int | None
    quantity: int
    # deadline_date、無ければ confirmed_deadline
    deadline: date | None
    # order_date の JST 暦日
    order_date: date | None
    # 弥生で受注数量の送品を確かめられた日（最新の売上日）。これより後の検査は割り付けない（Issue #823）
    shipped_on: date | None = None


@dataclass(frozen=True)
class ManufacturedCorrection:
    """人が直した製造完了（受注ごとに最後の修正。Issue #823）。

    * rejected: `inspection_to` 以前の検査は、この受注の分ではない
    * assigned: `inspection_from`〜`inspection_to` の検査はこの受注の分で、`manufactured_on` に製造完了した
    """

    order_id: int
    kind: Literal["rejected", "assigned"]
    inspection_from: date
    inspection_to: date
    manufactured_on: date


@dataclass(frozen=True)
class ManufacturedEstimate:
    """製造完了（推定）の受注と、その根拠（Issue #823）。"""

    order_id: int
    manufactured_on: date
    inspection_process_name: str | None = None
    inspection_first_on: date | None = None
    inspection_last_on: date | None = None
    inspection_qty: int = 0
    # 検査と結び付けた直近のカシメ（外観検査の前の、日報に出てくる最後の工程）
    assembly_process_name: str | None = None
    assembly_on: date | None = None
    assembly_qty: int = 0


@dataclass(frozen=True)
class StockAssignment:
    """受注に手で引き当てた作り置き（Issue #624）。"""

    order_id: int
    # 受注の製品の工程ルートにある工程名。この工程まで済んだ作り置きを充てた
    process_name: str
    qty: int
    # 引き当てた日（JST 暦日）。この日以前の加工日の明細だけを充てる
    assigned_on: date


@dataclass(frozen=True)
class TradeFlow:
    """商流: この製品で、日報の顧客先の実績を別の顧客の受注にも割り付ける（Issue #744）。"""

    product_id: int
    # 日報の顧客先
    report_customer_id: int
    # 受注の顧客
    order_customer_id: int


@dataclass(frozen=True)
class RoutingRef:
    id: int
    product_id: int
    sequence_order: int
    process_name: str | None


@dataclass(frozen=True)
class ProcessProgress:
    order_id: int
    process_routing_id: int
    good_qty: int
    first_actual_date: date | None
    last_actual_date: date | None
    status: ProgressStatus
    completed_by: CompletedBy | None


@dataclass(frozen=True)
class UnallocatedActual:
    entry_id: int
    product_id: int
    customer_id: int | None
    process_name: str
    work_date: date | None
    qty: int
    reason: UnallocatedReason


@dataclass(frozen=True)
class Allocation:
    """明細1行の1工程分のうち、受注1件に充当した数量（作り置きの推定で使う。Issue #591）。"""

    order_id: int
    product_id: int
    process_name: str
    work_date: date
    qty: int


@dataclass(frozen=True)
class StockAssignmentSource:
    """作り置きの引き当て（受注・工程）に充当した日報の明細と数量（引き当て元の表示用。Issue #624）。"""

    order_id: int
    process_name: str
    entry_id: int
    work_date: date
    qty: int


@dataclass
class AllocationResult:
    progress: list[ProcessProgress] = field(default_factory=list)
    unallocated: list[UnallocatedActual] = field(default_factory=list)
    allocations: list[Allocation] = field(default_factory=list)
    stock_sources: list[StockAssignmentSource] = field(default_factory=list)
    manufactured: list[ManufacturedEstimate] = field(default_factory=list)


@dataclass
class _Allocated:
    qty: int = 0
    first: date | None = None
    last: date | None = None
    # 検査部門の日報以外の実績があるか（手前の工程を完了にする根拠になる。Issue #817）
    has_production: bool = False
    has_inspection: bool = False

    def add(self, qty: int, work_date: date, *, is_inspection: bool = False) -> None:
        self.qty += qty
        self.has_production = self.has_production or not is_inspection
        self.has_inspection = self.has_inspection or is_inspection
        self.first = work_date if self.first is None else min(self.first, work_date)
        self.last = work_date if self.last is None else max(self.last, work_date)


def _routing_by_process(
    routings: Iterable[RoutingRef],
) -> dict[tuple[int, str], RoutingRef]:
    """(製品, 工程名) → 工程ルートの行。

    同じ製品に同じ工程名の行が複数あるときは、日報からはどの行か区別できないので
    `sequence_order` の最も小さい行に計上する（後の行は「後の工程に実績がある」規則で完了になりうる）。
    """
    index: dict[tuple[int, str], RoutingRef] = {}
    for routing in sorted(routings, key=lambda r: (r.sequence_order, r.id)):
        name = (routing.process_name or "").strip()
        if name:
            index.setdefault((routing.product_id, name), routing)
    return index


def _deadline_order_key(order: OrderRef) -> tuple[bool, date, int]:
    return (order.deadline is None, order.deadline or date.min, order.id)


def allocate_actuals(
    entries: Iterable[ActualEntry],
    orders: Iterable[OrderRef],
    routings: Iterable[RoutingRef],
    assignments: Iterable[StockAssignment] = (),
    untracked_process_names: Iterable[str] = (),
    trade_flows: Iterable[TradeFlow] = (),
    corrections: Iterable[ManufacturedCorrection] = (),
) -> AllocationResult:
    """`untracked_process_names` は日報で追わない工程名（前後の空白を除いて比べる。Issue #681）。"""
    untracked = frozenset(n.strip() for n in untracked_process_names if n.strip())
    flows = frozenset(trade_flows)
    routing_list = list(routings)
    tracked_routings = [r for r in routing_list if not is_untracked(r, untracked)]
    routing_index = _routing_by_process(tracked_routings)
    sorted_orders = sorted(orders, key=_deadline_order_key)
    orders_by_product: dict[int, list[OrderRef]] = {}
    for order in sorted_orders:
        orders_by_product.setdefault(order.product_id, []).append(order)

    allocated: dict[tuple[int, int], _Allocated] = {}
    result = AllocationResult()
    entry_list = sorted(
        entries,
        key=lambda e: (e.work_date is None, e.work_date or date.min, e.entry_id),
    )
    inspection_entry_ids = frozenset(e.entry_id for e in entry_list if e.is_inspection)
    inspection_keys = {
        (e.product_id, name)
        for e in entry_list
        if e.is_inspection
        for name in e.process_names
    }

    def run(
        target: Iterable[ActualEntry],
        allocate: Callable[[ActualEntry, str], tuple[UnallocatedReason | None, int]],
    ) -> None:
        for entry in target:
            if entry.good_qty <= 0:
                continue
            for process_name in dict.fromkeys(entry.process_names):
                reason: UnallocatedReason | None
                if process_name.strip() in untracked:
                    reason, remaining = "untracked_process", entry.good_qty
                else:
                    reason, remaining = allocate(entry, process_name)
                if reason is not None:
                    result.unallocated.append(
                        UnallocatedActual(
                            entry_id=entry.entry_id,
                            product_id=entry.product_id,
                            customer_id=entry.customer_id,
                            process_name=process_name,
                            work_date=entry.work_date,
                            qty=remaining,
                            reason=reason,
                        )
                    )

    def apply_assignments(targets: list[StockAssignment]) -> None:
        result.unallocated = _apply_stock_assignments(
            result.unallocated,
            sorted_orders,
            routing_index,
            targets,
            allocated,
            result.allocations,
            result.stock_sources,
            inspection_entry_ids,
        )

    # 製造の実績と、その手での引き当てを先に割り付ける（検査はその結果と結ぶ。Issue #823）
    run(
        (e for e in entry_list if not e.is_inspection),
        lambda entry, name: _allocate_one(
            entry,
            name,
            routing_index,
            orders_by_product,
            allocated,
            result.allocations,
            flows,
        ),
    )
    production_assignments, inspection_assignments = _split_assignments(
        assignments, sorted_orders, inspection_keys
    )
    apply_assignments(production_assignments)

    links = _AssemblyLinks(entry_list, tracked_routings, routing_index, result)
    corrections_by_order = {c.order_id: c for c in corrections}
    run(
        (e for e in entry_list if e.is_inspection),
        lambda entry, name: _allocate_inspection(
            entry,
            name,
            routing_index,
            orders_by_product,
            allocated,
            result.allocations,
            flows,
            links,
            corrections_by_order,
        ),
    )
    apply_assignments(inspection_assignments)

    result.unallocated.sort(
        key=lambda u: (u.work_date is None, u.work_date or date.min, u.entry_id)
    )
    result.progress = _progress_rows(sorted_orders, tracked_routings, allocated)
    result.manufactured = _manufactured_estimates(
        sorted_orders,
        tracked_routings,
        allocated,
        links,
        corrections_by_order,
        frozenset(
            s.order_id
            for s in result.stock_sources
            if s.entry_id in inspection_entry_ids
        ),
    )
    return result


def _split_assignments(
    assignments: Iterable[StockAssignment],
    orders: list[OrderRef],
    inspection_keys: set[tuple[int, str]],
) -> tuple[list[StockAssignment], list[StockAssignment]]:
    """手での引き当てを、検査の実績がある (製品, 工程) 以外と、検査の分に分ける。"""
    product_by_order = {o.id: o.product_id for o in orders}
    production: list[StockAssignment] = []
    inspection: list[StockAssignment] = []
    for assignment in assignments:
        product_id = product_by_order.get(assignment.order_id)
        is_inspection = (product_id, assignment.process_name) in inspection_keys
        (inspection if is_inspection else production).append(assignment)
    return production, inspection


def is_untracked(routing: RoutingRef, untracked_process_names: frozenset[str]) -> bool:
    """日報で追わない工程か（工程名の前後の空白を除いて比べる。Issue #681）。"""
    return (routing.process_name or "").strip() in untracked_process_names


def is_trade_flow(
    trade_flows: frozenset[TradeFlow],
    product_id: int,
    report_customer_id: int | None,
    order_customer_id: int | None,
) -> bool:
    """日報の顧客先と受注の顧客が、その製品の商流に登録された組み合わせか（Issue #744）。"""
    if report_customer_id is None or order_customer_id is None:
        return False
    return TradeFlow(product_id, report_customer_id, order_customer_id) in trade_flows


def _apply_stock_assignments(
    unallocated: list[UnallocatedActual],
    orders: list[OrderRef],
    routing_index: dict[tuple[int, str], RoutingRef],
    assignments: Iterable[StockAssignment],
    allocated: dict[tuple[int, int], _Allocated],
    allocations: list[Allocation],
    stock_sources: list[StockAssignmentSource],
    inspection_entry_ids: frozenset[int],
) -> list[UnallocatedActual]:
    """作り置きの引き当てを未割当の実績から充当し、残った未割当を返す。

    割り付けの候補でない受注（出荷済み・取り消し等）や、受注の製品の工程ルートに無い工程の引き当ては無視する。
    """
    remaining_qty = [u.qty for u in unallocated]
    orders_by_id = {order.id: order for order in orders}
    for assignment in sorted(
        assignments, key=lambda a: (a.assigned_on, a.order_id, a.process_name)
    ):
        order = orders_by_id.get(assignment.order_id)
        if order is None:
            continue
        routing = routing_index.get((order.product_id, assignment.process_name))
        if routing is None:
            continue
        slot = allocated.setdefault((order.id, routing.id), _Allocated())
        remaining = min(assignment.qty, order.quantity - slot.qty)
        sources = sorted(
            (
                i
                for i, u in enumerate(unallocated)
                if u.product_id == order.product_id
                and u.process_name == assignment.process_name
                and u.work_date is not None
                and u.work_date <= assignment.assigned_on
            ),
            key=lambda i: (unallocated[i].work_date, unallocated[i].entry_id),
            reverse=True,
        )
        for i in sources:
            if remaining <= 0:
                break
            work_date = unallocated[i].work_date
            take = min(remaining_qty[i], remaining)
            if take <= 0 or work_date is None:
                continue
            remaining_qty[i] -= take
            slot.add(
                take,
                work_date,
                is_inspection=unallocated[i].entry_id in inspection_entry_ids,
            )
            allocations.append(
                Allocation(
                    order_id=order.id,
                    product_id=order.product_id,
                    process_name=assignment.process_name,
                    work_date=work_date,
                    qty=take,
                )
            )
            stock_sources.append(
                StockAssignmentSource(
                    order_id=order.id,
                    process_name=assignment.process_name,
                    entry_id=unallocated[i].entry_id,
                    work_date=work_date,
                    qty=take,
                )
            )
            remaining -= take
    return [
        replace(u, qty=qty)
        for u, qty in zip(unallocated, remaining_qty, strict=True)
        if qty > 0
    ]


class _AssemblyLinks:
    """検査を結ぶ「直近のカシメ」（Issue #823）。

    カシメに当たる工程は製品ごとに、外観検査より前で日報に実績が出てくる最後の工程とする
    （カシメの無い製品や、カシメの後に日報に出る工程がある製品もあるので、工程名では決めない）。
    """

    def __init__(
        self,
        entries: list[ActualEntry],
        routings: list[RoutingRef],
        routing_index: dict[tuple[int, str], RoutingRef],
        result: AllocationResult,
    ) -> None:
        reported = {
            routing.id
            for e in entries
            if not e.is_inspection and e.good_qty > 0
            for name in e.process_names
            if (routing := routing_index.get((e.product_id, name))) is not None
        }
        self._routings_by_product: dict[int, list[RoutingRef]] = {}
        for routing in routings:
            self._routings_by_product.setdefault(routing.product_id, []).append(routing)
        self._reported = reported
        # (受注, 工程ルート) → 割り付いた (加工日, 数量)
        self._allocated: dict[tuple[int, int], list[tuple[date, int]]] = {}
        for a in result.allocations:
            allocated_routing = routing_index[(a.product_id, a.process_name)]
            self._allocated.setdefault((a.order_id, allocated_routing.id), []).append(
                (a.work_date, a.qty)
            )

    def has_previous_process(self, inspection: RoutingRef) -> bool:
        """外観検査の前に、日報で追う工程があるか。"""
        return any(
            r.sequence_order < inspection.sequence_order
            for r in self._routings_by_product.get(inspection.product_id, [])
        )

    def assembly_routing(self, inspection: RoutingRef) -> RoutingRef | None:
        return max(
            (
                r
                for r in self._routings_by_product.get(inspection.product_id, [])
                if r.id in self._reported
                and r.sequence_order < inspection.sequence_order
            ),
            key=lambda r: (r.sequence_order, r.id),
            default=None,
        )

    def latest(
        self, order_id: int, assembly: RoutingRef, until: date
    ) -> tuple[date, int] | None:
        """受注に割り付いた `until` 以前のカシメの (最後の加工日, 数量の合計)。"""
        rows = [
            row
            for row in self._allocated.get((order_id, assembly.id), [])
            if row[0] <= until
        ]
        if not rows:
            return None
        return max(d for d, _ in rows), sum(qty for _, qty in rows)


def _candidate_orders(
    entry: ActualEntry,
    orders_by_product: dict[int, list[OrderRef]],
    trade_flows: frozenset[TradeFlow],
) -> list[OrderRef]:
    product_orders = orders_by_product.get(entry.product_id, [])
    candidates = [
        order
        for order in product_orders
        if entry.customer_id is None or order.customer_id == entry.customer_id
    ]
    # 同じ顧客の受注を満たしてから、商流の顧客の受注に充当する（Issue #744）
    candidates += [
        order
        for order in product_orders
        if is_trade_flow(
            trade_flows, entry.product_id, entry.customer_id, order.customer_id
        )
    ]
    return candidates


def _inspection_steps(
    orders: list[OrderRef],
    work_date: date,
    links: _AssemblyLinks,
    assembly: RoutingRef | None,
    corrections: dict[int, ManufacturedCorrection],
) -> list[tuple[OrderRef, int]]:
    """検査を入れる受注の順と、その受注に入れてよい検査の数の合計。"""
    eligible = [
        order
        for order in orders
        if (order.shipped_on is None or work_date <= order.shipped_on)
        and not (
            (c := corrections.get(order.id)) is not None
            and c.kind == "rejected"
            and work_date <= c.inspection_to
        )
    ]

    linked: list[tuple[OrderRef, date, int]] = []
    if assembly is not None:
        for order in eligible:
            latest = links.latest(order.id, assembly, work_date)
            if latest is not None:
                linked.append((order, *latest))
        # 直近のカシメから。同じ日なら納期の早い順
        linked.sort(key=lambda row: _deadline_order_key(row[0]))
        linked.sort(key=lambda row: row[1], reverse=True)

    # カシメの数までを先に入れ、余りは受注数量まで入れる
    steps = [(order, min(order.quantity, qty)) for order, _, qty in linked]
    steps += [(order, order.quantity) for order, _, _ in linked]
    steps += [(order, order.quantity) for order in eligible]
    return steps


def _allocate_inspection(
    entry: ActualEntry,
    process_name: str,
    routing_index: dict[tuple[int, str], RoutingRef],
    orders_by_product: dict[int, list[OrderRef]],
    allocated: dict[tuple[int, int], _Allocated],
    allocations: list[Allocation],
    trade_flows: frozenset[TradeFlow],
    links: _AssemblyLinks,
    corrections: dict[int, ManufacturedCorrection],
) -> tuple[UnallocatedReason | None, int]:
    """検査の明細1行を、直近のカシメが割り付いた受注から順に充当する（Issue #823）。"""
    routing = routing_index.get((entry.product_id, process_name))
    if routing is None:
        return "no_routing_process", entry.good_qty
    candidates = _candidate_orders(entry, orders_by_product, trade_flows)
    work_date = entry.work_date
    # 人が付け替えた受注は、顧客・受注日を問わず先に充当する
    assigned = [
        order
        for order in orders_by_product.get(entry.product_id, [])
        if work_date is not None
        and (c := corrections.get(order.id)) is not None
        and c.kind == "assigned"
        and c.inspection_from <= work_date <= c.inspection_to
    ]
    if not candidates and not assigned:
        return "no_candidate_order", entry.good_qty
    if work_date is None:
        return "no_work_date", entry.good_qty

    after_order_date = [
        order
        for order in candidates
        if order.order_date is None or order.order_date <= work_date
    ]
    if not after_order_date and not assigned:
        return "before_order_date", entry.good_qty
    steps = [(order, order.quantity) for order in assigned]
    steps += _inspection_steps(
        after_order_date, work_date, links, links.assembly_routing(routing), corrections
    )

    remaining = entry.good_qty
    for order, limit in steps:
        slot = allocated.setdefault((order.id, routing.id), _Allocated())
        take = min(limit - slot.qty, remaining)
        if take <= 0:
            continue
        slot.add(take, work_date, is_inspection=True)
        allocations.append(
            Allocation(
                order_id=order.id,
                product_id=entry.product_id,
                process_name=process_name,
                work_date=work_date,
                qty=take,
            )
        )
        remaining -= take
        if remaining == 0:
            return None, 0
    return "exceeds_order_qty", remaining


def _manufactured_estimates(
    orders: list[OrderRef],
    routings: list[RoutingRef],
    allocated: dict[tuple[int, int], _Allocated],
    links: _AssemblyLinks,
    corrections: dict[int, ManufacturedCorrection],
    manually_inspected_order_ids: frozenset[int],
) -> list[ManufacturedEstimate]:
    """製造完了（推定）の受注を受注 ID の順に返す（規則はモジュールの docstring）。"""
    routings_by_product: dict[int, list[RoutingRef]] = {}
    for routing in sorted(routings, key=lambda r: (r.sequence_order, r.id)):
        routings_by_product.setdefault(routing.product_id, []).append(routing)

    estimates: list[ManufacturedEstimate] = []
    for order in sorted(orders, key=lambda o: o.id):
        correction = corrections.get(order.id)
        assigned = correction is not None and correction.kind == "assigned"
        inspection: tuple[RoutingRef, _Allocated] | None = None
        for routing in routings_by_product.get(order.product_id, []):
            slot = allocated.get((order.id, routing.id))
            if slot is not None and slot.has_inspection:
                inspection = (routing, slot)
        if inspection is None:
            if correction is not None and assigned:
                estimates.append(
                    ManufacturedEstimate(order.id, correction.manufactured_on)
                )
            continue

        routing, slot = inspection
        if slot.last is None:
            continue
        assembly = links.assembly_routing(routing)
        latest = links.latest(order.id, assembly, slot.last) if assembly else None
        is_complete = order.quantity > 0 and slot.qty >= order.quantity
        is_linked = (
            latest is not None
            or order.id in manually_inspected_order_ids
            or not links.has_previous_process(routing)
        )
        if not assigned and not (is_complete and is_linked):
            continue
        estimates.append(
            ManufacturedEstimate(
                order_id=order.id,
                manufactured_on=(
                    correction.manufactured_on
                    if correction is not None and assigned
                    else slot.last
                ),
                inspection_process_name=routing.process_name,
                inspection_first_on=slot.first,
                inspection_last_on=slot.last,
                inspection_qty=slot.qty,
                assembly_process_name=(
                    assembly.process_name if assembly and latest else None
                ),
                assembly_on=latest[0] if latest else None,
                assembly_qty=latest[1] if latest else 0,
            )
        )
    return estimates


def _allocate_one(
    entry: ActualEntry,
    process_name: str,
    routing_index: dict[tuple[int, str], RoutingRef],
    orders_by_product: dict[int, list[OrderRef]],
    allocated: dict[tuple[int, int], _Allocated],
    allocations: list[Allocation],
    trade_flows: frozenset[TradeFlow],
) -> tuple[UnallocatedReason | None, int]:
    """明細1行の1工程分を充当する。充当しきれなければ (理由, 残数) を返す。"""
    routing = routing_index.get((entry.product_id, process_name))
    if routing is None:
        return "no_routing_process", entry.good_qty
    candidates = _candidate_orders(entry, orders_by_product, trade_flows)
    if not candidates:
        return "no_candidate_order", entry.good_qty

    work_date = entry.work_date
    if work_date is None:
        return "no_work_date", entry.good_qty

    eligible = [
        order
        for order in candidates
        if order.order_date is None or order.order_date <= work_date
    ]
    if not eligible:
        return "before_order_date", entry.good_qty

    remaining = entry.good_qty
    for order in eligible:
        slot = allocated.setdefault((order.id, routing.id), _Allocated())
        capacity = order.quantity - slot.qty
        if capacity <= 0:
            continue
        take = min(capacity, remaining)
        slot.add(take, work_date, is_inspection=entry.is_inspection)
        allocations.append(
            Allocation(
                order_id=order.id,
                product_id=entry.product_id,
                process_name=process_name,
                work_date=work_date,
                qty=take,
            )
        )
        remaining -= take
        if remaining == 0:
            return None, 0
    return "exceeds_order_qty", remaining


def _progress_rows(
    orders: list[OrderRef],
    routings: list[RoutingRef],
    allocated: dict[tuple[int, int], _Allocated],
) -> list[ProcessProgress]:
    routings_by_product: dict[int, list[RoutingRef]] = {}
    for routing in sorted(routings, key=lambda r: (r.sequence_order, r.id)):
        routings_by_product.setdefault(routing.product_id, []).append(routing)

    rows: list[ProcessProgress] = []
    for order in sorted(orders, key=lambda o: o.id):
        product_routings = routings_by_product.get(order.product_id, [])
        # 後の工程から順に見て「より後の工程に実績があるか」を持ち回る
        # （sequence_order は製品内で UNIQUE なので、後ろの行は必ず後の工程）
        has_later_actual = False
        order_rows: list[ProcessProgress] = []
        for routing in reversed(product_routings):
            slot = allocated.get((order.id, routing.id)) or _Allocated()
            status: ProgressStatus
            completed_by: CompletedBy | None = None
            if order.quantity > 0 and slot.qty >= order.quantity:
                status, completed_by = "completed", "quantity"
            elif has_later_actual:
                status, completed_by = "completed", "later_process"
            elif slot.qty > 0:
                status = "in_progress"
            else:
                status = "not_started"
            order_rows.append(
                ProcessProgress(
                    order_id=order.id,
                    process_routing_id=routing.id,
                    good_qty=slot.qty,
                    first_actual_date=slot.first,
                    last_actual_date=slot.last,
                    status=status,
                    completed_by=completed_by,
                )
            )
            # 検査の実績だけなら、受注数量を検査し終えるまで手前の工程を完了にしない（Issue #817）
            if slot.qty > 0 and (slot.has_production or slot.qty >= order.quantity):
                has_later_actual = True
        rows.extend(reversed(order_rows))
    return rows

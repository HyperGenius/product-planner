"""受注から完了までの実績の日数と、製品ごとのばらつき (Issue #824)。

DB から切り離した純粋なロジック。DB の読み書きは `product_lead_time_service`。日数はすべて暦日。

注文ごとの完了日は、使えるものを次の順に1つ採る:
1. 人が直した完了日（`corrected`）
2. 弥生で受注数量の送品がそろった売上日（`shipped`）
3. 製造完了日（`manufactured`、Issue #823 の推定）
`orders.shipped_at` は「送品済みにする」を押した日で、まとめて操作した日が混ざるので使わない。

起点は「受注日」と「日報で最初の工程が記録された日」の2つを別々に集計する（承認は受注から遅れるので使わない）。

作り置きらしい注文（受注の翌日までに内職・外注の次の工程へ入ったもの）は、除いた値と含めた値の両方を求める。

「カシメ → 外観検査」は注文を介さず、検査を同じ製品の直近のカシメと結んで求める。注文を介すと、完了した注文が
無い製品で「日報から推定」（受注 → 内職の次の工程 ＋ カシメ → 外観検査）を出せないため。
"""

import math
import statistics
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Literal

from app.services.daily_report_allocator import (
    ActualEntry,
    ProcessProgress,
    RoutingRef,
    is_untracked,
)
from app.utils.calendar import MAX_DAILY_WORK_HOURS

CompletionSource = Literal["shipped", "manufactured", "corrected"]
Basis = Literal["actual", "report", "routing", "stock_only"]
Segment = Literal[
    "order_to_completion",
    "process_to_completion",
    "order_to_next_process",
    "assembly_to_inspection",
]

# これより少ない件数では「8割が収まる日数」と標準偏差を出さない（Frontend の LEAD_TIME_MIN_SAMPLES と揃える）
MIN_SAMPLES_FOR_SPREAD = 5
# 社外に出す工程は工程名で見分ける
OUTSIDE_PROCESS_KEYWORDS = ("内職", "外注")
WORKDAYS_PER_WEEK = 5


@dataclass(frozen=True)
class ReportDates:
    """日報から分かる、注文の工程の日付。"""

    first_process_on: date | None = None
    # 内職・外注の次の工程が最初に記録された日
    next_process_on: date | None = None
    next_process_name: str | None = None


@dataclass(frozen=True)
class OrderInput:
    order_id: int
    product_id: int
    ordered_on: date | None
    # 弥生で受注数量がそろった売上日
    shipped_on: date | None = None
    manufactured_on: date | None = None
    report: ReportDates = ReportDates()
    # 人の修正
    excluded: bool = False
    corrected_completed_on: date | None = None


@dataclass(frozen=True)
class OrderLeadTime:
    order_id: int
    product_id: int
    source: CompletionSource | None
    completed_on: date | None
    report: ReportDates
    lead_days: int | None
    process_days: int | None
    next_process_days: int | None
    is_stock: bool
    excluded: bool
    corrected_completed_on: date | None


@dataclass(frozen=True)
class SegmentSample:
    product_id: int
    segment: Segment
    # 区間が終わった日（月ごとの集計に使う）
    ended_on: date
    days: int
    is_stock: bool = False


@dataclass(frozen=True)
class Distribution:
    sample_count: int
    median_days: float
    p80_days: int | None
    min_days: int
    max_days: int
    stddev_days: float | None


@dataclass(frozen=True)
class ProductStat:
    product_id: int
    includes_stock: bool
    segment: Segment
    # 月の初日。None は全期間
    month: date | None
    distribution: Distribution


@dataclass(frozen=True)
class RoutingEstimate:
    """工程の標準時間の積み上げ。`quantity` は計算に使った数量（製品の受注の中央値）。"""

    days: int
    quantity: int


@dataclass(frozen=True)
class ProductLeadTime:
    product_id: int
    includes_stock: bool
    basis: Basis
    days: float | None
    p80_days: int | None
    order_count: int
    shipped_count: int
    manufactured_count: int
    corrected_count: int
    # 完了した注文のうち、作り置きらしいもの
    stock_order_count: int
    routing: RoutingEstimate | None


def is_outside_process(name: str | None) -> bool:
    return any(keyword in (name or "") for keyword in OUTSIDE_PROCESS_KEYWORDS)


def _days_between(start: date | None, end: date | None) -> int | None:
    """暦日の差。終わりが前になる組み合わせ（日付の誤り）は集計に使えないので None。"""
    if start is None or end is None or end < start:
        return None
    return (end - start).days


def report_dates_by_order(
    progress: Iterable[ProcessProgress], routings: Iterable[RoutingRef]
) -> dict[int, ReportDates]:
    """割り付けの結果から、注文ごとの工程の日付を求める。

    「内職の次の工程」は、最初の内職・外注の工程より後で日報に記録があるもののうち、いちばん早い日の工程。
    """
    routing_by_id = {r.id: r for r in routings}
    outside_sequence: dict[int, int] = {}
    for routing in routing_by_id.values():
        if is_outside_process(routing.process_name):
            current = outside_sequence.get(routing.product_id, routing.sequence_order)
            outside_sequence[routing.product_id] = min(current, routing.sequence_order)

    actuals: dict[int, list[tuple[date, int, RoutingRef]]] = {}
    for row in progress:
        progress_routing = routing_by_id.get(row.process_routing_id)
        if row.first_actual_date is not None and progress_routing is not None:
            actuals.setdefault(row.order_id, []).append(
                (
                    row.first_actual_date,
                    progress_routing.sequence_order,
                    progress_routing,
                )
            )

    result: dict[int, ReportDates] = {}
    for order_id, rows in actuals.items():
        rows.sort(key=lambda row: row[:2])
        after_outside = next(
            (
                (day, routing)
                for day, sequence, routing in rows
                if (outside := outside_sequence.get(routing.product_id)) is not None
                and sequence > outside
                and not is_outside_process(routing.process_name)
            ),
            None,
        )
        result[order_id] = ReportDates(
            first_process_on=rows[0][0],
            next_process_on=after_outside[0] if after_outside else None,
            next_process_name=after_outside[1].process_name if after_outside else None,
        )
    return result


def compute_order_lead_time(order: OrderInput) -> OrderLeadTime | None:
    """注文1件の実績の日数。完了日も工程の記録も人の修正も無ければ None。"""
    source: CompletionSource | None = None
    completed_on: date | None = None
    candidates: tuple[tuple[CompletionSource, date | None], ...] = (
        ("corrected", order.corrected_completed_on),
        ("shipped", order.shipped_on),
        ("manufactured", order.manufactured_on),
    )
    for candidate_source, day in candidates:
        if day is not None:
            source, completed_on = candidate_source, day
            break
    report = order.report
    if completed_on is None and report.first_process_on is None and not order.excluded:
        return None

    ordered_on, next_on = order.ordered_on, report.next_process_on
    is_stock = (
        ordered_on is not None
        and next_on is not None
        and next_on <= ordered_on + timedelta(days=1)
    )
    next_process_days = _days_between(ordered_on, next_on)
    if ordered_on is not None and next_on is not None and next_on < ordered_on:
        # 受注日より前に作った分を手で引き当てた注文は、受注の時点で済んでいる
        next_process_days = 0
    return OrderLeadTime(
        order_id=order.order_id,
        product_id=order.product_id,
        source=source,
        completed_on=completed_on,
        report=report,
        lead_days=_days_between(ordered_on, completed_on),
        process_days=_days_between(report.first_process_on, completed_on),
        next_process_days=next_process_days,
        is_stock=is_stock,
        excluded=order.excluded,
        corrected_completed_on=order.corrected_completed_on,
    )


def assembly_to_inspection_samples(
    entries: Iterable[ActualEntry],
    routings: Iterable[RoutingRef],
    untracked_process_names: frozenset[str] = frozenset(),
) -> list[SegmentSample]:
    """「カシメ → 外観検査の完了」の日数。検査を、同じ製品のその日以前で直近のカシメと結ぶ。

    カシメに当たる工程は、割り付けと同じく外観検査より前で日報に実績が出てくる最後の工程とする。
    同じカシメに結んだ検査が複数の日にまたがるときは、最後の日を検査の完了とする。
    """
    sequences: dict[int, dict[str, int]] = {}
    for routing in routings:
        name = (routing.process_name or "").strip()
        if not name or is_untracked(routing, untracked_process_names):
            continue
        by_name = sequences.setdefault(routing.product_id, {})
        by_name[name] = min(
            by_name.get(name, routing.sequence_order), routing.sequence_order
        )

    production, inspections = _work_dates(entries, sequences)
    samples: list[SegmentSample] = []
    for product_id, rows in sorted(inspections.items()):
        completed_by_assembly: dict[date, date] = {}
        for inspected_on, inspection_sequence in rows:
            assembled_on = _latest_assembly(
                production.get(product_id, {}), inspection_sequence, inspected_on
            )
            if assembled_on is not None:
                completed_by_assembly[assembled_on] = max(
                    completed_by_assembly.get(assembled_on, inspected_on), inspected_on
                )
        samples.extend(
            SegmentSample(
                product_id=product_id,
                segment="assembly_to_inspection",
                ended_on=inspected_on,
                days=(inspected_on - assembled_on).days,
            )
            for assembled_on, inspected_on in sorted(completed_by_assembly.items())
        )
    return samples


def _work_dates(
    entries: Iterable[ActualEntry], sequences: dict[int, dict[str, int]]
) -> tuple[dict[int, dict[int, set[date]]], dict[int, set[tuple[date, int]]]]:
    """製品ごとの、製造の工程の順 → 加工日と、検査の (検査日, 工程の順)。"""
    production: dict[int, dict[int, set[date]]] = {}
    inspections: dict[int, set[tuple[date, int]]] = {}
    for entry in entries:
        if entry.good_qty <= 0 or entry.work_date is None:
            continue
        by_name = sequences.get(entry.product_id, {})
        for name in entry.process_names:
            sequence = by_name.get(name.strip())
            if sequence is None:
                continue
            if entry.is_inspection:
                rows = inspections.setdefault(entry.product_id, set())
                rows.add((entry.work_date, sequence))
            else:
                by_sequence = production.setdefault(entry.product_id, {})
                by_sequence.setdefault(sequence, set()).add(entry.work_date)
    return production, inspections


def _latest_assembly(
    production: dict[int, set[date]], inspection_sequence: int, until: date
) -> date | None:
    before = [s for s in production if s < inspection_sequence]
    if not before:
        return None
    return max((d for d in production[max(before)] if d <= until), default=None)


def _order_samples(order: OrderLeadTime) -> list[SegmentSample]:
    if order.excluded:
        return []
    rows: tuple[tuple[Segment, date | None, int | None], ...] = (
        ("order_to_completion", order.completed_on, order.lead_days),
        ("process_to_completion", order.completed_on, order.process_days),
        (
            "order_to_next_process",
            order.report.next_process_on,
            order.next_process_days,
        ),
    )
    return [
        SegmentSample(order.product_id, segment, ended_on, days, order.is_stock)
        for segment, ended_on, days in rows
        if ended_on is not None and days is not None
    ]


def describe(days: list[int]) -> Distribution:
    """日数の分布。`p80_days` は、8割以上の件数がその日数以内に収まる最小の実績値。"""
    values = sorted(days)
    count = len(values)
    has_spread = count >= MIN_SAMPLES_FOR_SPREAD
    # 0.8 * count は浮動小数の誤差で切り上がることがあるので、整数で計算する
    p80_index = -(-count * 8 // 10) - 1
    return Distribution(
        sample_count=count,
        median_days=float(statistics.median(values)),
        p80_days=values[p80_index] if has_spread else None,
        min_days=values[0],
        max_days=values[-1],
        stddev_days=round(statistics.stdev(values), 1) if has_spread else None,
    )


def compute_stats(samples: Iterable[SegmentSample]) -> list[ProductStat]:
    """製品・区間ごとの分布を、全期間と区間が終わった月ごとに求める。"""
    groups: dict[tuple[int, bool, Segment, date | None], list[int]] = {}
    for sample in samples:
        variants = (True,) if sample.is_stock else (False, True)
        for includes_stock in variants:
            for month in (None, sample.ended_on.replace(day=1)):
                key = (sample.product_id, includes_stock, sample.segment, month)
                groups.setdefault(key, []).append(sample.days)
    return [
        ProductStat(product_id, includes_stock, segment, month, describe(days))
        for (product_id, includes_stock, segment, month), days in groups.items()
    ]


def estimate_from_routing(
    total_setup_seconds: float, total_unit_seconds: float, quantities: list[int]
) -> RoutingEstimate | None:
    """工程の標準時間の合計を暦日にする（1日7時間・週5日）。数量は製品の受注の中央値を使う。"""
    positive = [q for q in quantities if q > 0]
    if not positive:
        return None
    quantity = int(statistics.median_low(positive))
    seconds = total_setup_seconds + total_unit_seconds * quantity
    if seconds <= 0:
        return None
    workdays = seconds / (MAX_DAILY_WORK_HOURS * 3600)
    return RoutingEstimate(
        days=math.ceil(workdays * 7 / WORKDAYS_PER_WEEK), quantity=quantity
    )


def summarize_products(
    orders: Iterable[OrderLeadTime],
    stats: Iterable[ProductStat],
    routing_estimates: dict[int, RoutingEstimate],
) -> list[ProductLeadTime]:
    """製品ごとの代表の日数を、注文の実績 → 日報から推定 → 工程の積み上げの順に選ぶ。"""
    overall = {
        (s.product_id, s.includes_stock, s.segment): s.distribution
        for s in stats
        if s.month is None
    }
    completed: dict[int, list[OrderLeadTime]] = {}
    for order in orders:
        if order.lead_days is not None and not order.excluded:
            completed.setdefault(order.product_id, []).append(order)

    result: list[ProductLeadTime] = []
    product_ids = {key[0] for key in overall} | set(routing_estimates)
    for product_id in sorted(product_ids):
        all_orders = completed.get(product_id, [])
        for includes_stock in (False, True):
            used = [o for o in all_orders if includes_stock or not o.is_stock]
            routing = routing_estimates.get(product_id)
            actual = overall.get((product_id, includes_stock, "order_to_completion"))
            to_next = overall.get((product_id, includes_stock, "order_to_next_process"))
            to_inspection = overall.get(
                (product_id, includes_stock, "assembly_to_inspection")
            )
            basis: Basis
            days: float | None
            if actual is not None:
                basis, days = "actual", actual.median_days
            elif all_orders:
                basis, days = "stock_only", None
            elif to_next is not None and to_inspection is not None:
                basis = "report"
                days = to_next.median_days + to_inspection.median_days
            elif routing is not None:
                basis, days = "routing", float(routing.days)
            else:
                continue
            sources = [o.source for o in used]
            result.append(
                ProductLeadTime(
                    product_id=product_id,
                    includes_stock=includes_stock,
                    basis=basis,
                    days=days,
                    p80_days=actual.p80_days if actual is not None else None,
                    order_count=len(used),
                    shipped_count=sources.count("shipped"),
                    manufactured_count=sources.count("manufactured"),
                    corrected_count=sources.count("corrected"),
                    stock_order_count=sum(o.is_stock for o in all_orders),
                    routing=routing,
                )
            )
    return result


def compute_samples(
    orders: Iterable[OrderLeadTime], inspection_samples: Iterable[SegmentSample]
) -> list[SegmentSample]:
    return [s for o in orders for s in _order_samples(o)] + list(inspection_samples)

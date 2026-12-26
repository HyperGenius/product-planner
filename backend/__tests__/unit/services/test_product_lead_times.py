"""受注から完了までの実績の日数の計算のテスト (Issue #824)。"""

from datetime import date, timedelta

import pytest
from app.services.daily_report_allocator import (
    ActualEntry,
    ProcessProgress,
    RoutingRef,
)
from app.services.product_lead_times import (
    OrderInput,
    ReportDates,
    RoutingEstimate,
    assembly_to_inspection_samples,
    compute_order_lead_time,
    compute_samples,
    compute_stats,
    describe,
    estimate_from_routing,
    report_dates_by_order,
    summarize_products,
)

ORDERED = date(2026, 10, 1)


def _day(offset: int) -> date:
    return ORDERED + timedelta(days=offset)


def _order(order_id: int, lead: int | None, **extra) -> OrderInput:
    return OrderInput(
        order_id=order_id,
        product_id=extra.pop("product_id", 1),
        ordered_on=extra.pop("ordered_on", ORDERED),
        manufactured_on=None if lead is None else _day(lead),
        **extra,
    )


def _stock(order_id: int, lead: int) -> OrderInput:
    """受注の翌日に内職の次の工程へ入った注文。"""
    return _order(order_id, lead, report=ReportDates(_day(1), _day(1), "カシメ"))


def _run(orders, routing=None, inspections=()):
    lead_times = [o for o in map(compute_order_lead_time, orders) if o is not None]
    stats = compute_stats(compute_samples(lead_times, inspections))
    summaries = {
        (p.product_id, p.includes_stock): p
        for p in summarize_products(lead_times, stats, routing or {})
    }
    return stats, summaries


ROUTINGS = [
    RoutingRef(11, 1, 1, "プレス"),
    RoutingRef(12, 1, 2, "内職（組付け）"),
    RoutingRef(13, 1, 3, "洗浄"),
    RoutingRef(14, 1, 4, "カシメ"),
    RoutingRef(15, 1, 5, "外観検査"),
]


class TestOrderLeadTime:
    @pytest.mark.parametrize(
        ("extra", "expected"),
        [
            ({}, ("manufactured", 20)),
            ({"shipped_on": _day(25)}, ("shipped", 25)),
            (
                {"shipped_on": _day(25), "corrected_completed_on": _day(22)},
                ("corrected", 22),
            ),
        ],
    )
    def test_source_priority(self, extra, expected):
        result = compute_order_lead_time(_order(1, 20, **extra))
        assert result is not None
        assert (result.source, result.lead_days) == expected

    def test_two_origins(self):
        result = compute_order_lead_time(_order(1, 20, report=ReportDates(_day(12))))
        assert result is not None
        assert (result.lead_days, result.process_days) == (20, 8)

    def test_completion_before_order_date_is_not_counted(self):
        stats, summaries = _run([_order(1, -3)])
        assert stats == [] and summaries == {}

    @pytest.mark.parametrize(
        ("next_day", "is_stock", "days"),
        [(-5, True, 0), (0, True, 0), (1, True, 1), (2, False, 2)],
    )
    def test_stock_is_marked(self, next_day, is_stock, days):
        report = ReportDates(_day(next_day), _day(next_day), "カシメ")
        result = compute_order_lead_time(_order(1, 20, report=report))
        assert result is not None
        assert (result.is_stock, result.next_process_days) == (is_stock, days)

    def test_order_without_any_record_is_skipped(self):
        assert compute_order_lead_time(_order(1, None)) is None


def _progress(routing_id: int, day: int | None) -> ProcessProgress:
    on = None if day is None else _day(day)
    return ProcessProgress(1, routing_id, 0, on, on, "in_progress", None)


class TestReportDates:
    def test_next_process_is_the_first_record_after_outside_process(self):
        progress = [
            _progress(11, 3),
            _progress(12, None),
            _progress(13, None),
            _progress(14, 15),
            _progress(15, 18),
        ]
        assert report_dates_by_order(progress, ROUTINGS) == {
            1: ReportDates(_day(3), _day(15), "カシメ")
        }

    def test_product_without_outside_process_has_no_next_process(self):
        routings = [r for r in ROUTINGS if r.id != 12]
        assert report_dates_by_order([_progress(14, 15)], routings) == {
            1: ReportDates(_day(15))
        }


def _entry(day: int, name: str, inspection=False, qty=10) -> ActualEntry:
    return ActualEntry(
        entry_id=day,
        work_date=_day(day),
        product_id=1,
        customer_id=None,
        process_names=(name,),
        good_qty=qty,
        is_inspection=inspection,
    )


class TestAssemblyToInspection:
    def test_links_inspection_to_latest_assembly(self):
        entries = [
            _entry(0, "プレス"),
            _entry(2, "カシメ"),
            _entry(10, "カシメ"),
            _entry(1, "外観検査", inspection=True),  # カシメより前の検査は結べない
            _entry(4, "外観検査", inspection=True),
            _entry(5, "外観検査", inspection=True),
            _entry(12, "外観検査", inspection=True),
        ]

        samples = assembly_to_inspection_samples(entries, ROUTINGS)

        # 1回目のカシメは最後の検査（5日目）まで
        assert [(s.ended_on, s.days) for s in samples] == [(_day(5), 3), (_day(12), 2)]

    def test_untracked_or_missing_assembly_gives_nothing(self):
        entries = [_entry(2, "カシメ"), _entry(4, "外観検査", inspection=True)]
        assert (
            assembly_to_inspection_samples(entries, ROUTINGS, frozenset({"外観検査"}))
            == []
        )
        assert assembly_to_inspection_samples(entries[1:], ROUTINGS) == []


class TestDistribution:
    def test_mixed_zero_and_extreme_values(self):
        d = describe([0, 0, 12, 14, 15, 16, 18, 20, 71, 76])
        assert (d.median_days, d.p80_days, d.min_days, d.max_days) == (15.5, 20, 0, 76)
        # 平均24.2に対して標準偏差が大きく、平均−2σ は負になる
        assert d.stddev_days is not None and 24.2 - 2 * d.stddev_days < 0

    def test_p80_covers_at_least_eighty_percent(self):
        for count in range(5, 40):
            days = list(range(count))
            p80 = describe(days).p80_days
            assert p80 is not None
            assert sum(d <= p80 for d in days) * 10 >= count * 8
            assert sum(d < p80 for d in days) * 10 < count * 8

    @pytest.mark.parametrize(("count", "has_spread"), [(4, False), (5, True)])
    def test_few_samples_have_no_spread(self, count, has_spread):
        d = describe([10] * count)
        assert (d.p80_days is not None, d.stddev_days is not None) == (
            has_spread,
            has_spread,
        )


class TestProducts:
    def test_stock_orders_are_excluded_by_default(self):
        orders = [_order(i, 20 + i) for i in range(1, 6)] + [_stock(9, 2)]
        stats, summaries = _run(orders)

        without, with_stock = summaries[(1, False)], summaries[(1, True)]
        assert (without.basis, without.days, without.p80_days) == ("actual", 23, 24)
        assert (without.order_count, without.stock_order_count) == (5, 1)
        assert (with_stock.days, with_stock.order_count) == (22.5, 6)
        assert (without.manufactured_count, without.shipped_count) == (5, 0)

    def test_only_stock_orders_show_no_days(self):
        _, summaries = _run([_stock(1, 2)], {1: RoutingEstimate(30, 100)})
        assert (summaries[(1, False)].basis, summaries[(1, False)].days) == (
            "stock_only",
            None,
        )
        assert summaries[(1, True)].basis == "actual"

    def test_excluded_order_is_not_counted(self):
        _, summaries = _run([_order(1, 10), _order(2, 90, excluded=True)])
        assert (summaries[(1, False)].days, summaries[(1, False)].order_count) == (
            10,
            1,
        )

    def test_falls_back_to_report_then_routing(self):
        orders = [_order(1, None, report=ReportDates(_day(15), _day(15), "カシメ"))]
        inspections = assembly_to_inspection_samples(
            [_entry(2, "カシメ"), _entry(5, "外観検査", inspection=True)], ROUTINGS
        )
        routing = {1: RoutingEstimate(40, 100)}

        _, both = _run(orders, routing, inspections)
        assert (both[(1, False)].basis, both[(1, False)].days) == ("report", 18)
        assert both[(1, False)].p80_days is None
        # 片方の区間しか無ければ足せない
        _, one = _run(orders, routing)
        assert (one[(1, False)].basis, one[(1, False)].days) == ("routing", 40)

    def test_monthly_stats_are_split_by_completion_month(self):
        stats, _ = _run([_order(1, 10), _order(2, 40), _order(3, 45)])
        monthly = {
            s.month: s.distribution.sample_count
            for s in stats
            if s.segment == "order_to_completion" and not s.includes_stock
        }
        assert monthly == {None: 3, date(2026, 10, 1): 1, date(2026, 11, 1): 2}


def test_routing_estimate_uses_median_quantity_and_calendar_days():
    # 7時間 × 5日分の作業は暦日で7日
    estimate = estimate_from_routing(3600, 34 * 3600 / 100, [0, 50, 100, 5000])
    assert estimate == RoutingEstimate(days=7, quantity=100)
    assert estimate_from_routing(3600, 1, []) is None
    assert estimate_from_routing(0, 0, [10]) is None

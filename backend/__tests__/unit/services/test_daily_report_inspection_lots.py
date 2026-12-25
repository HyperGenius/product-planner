"""自動検査機と外観検査の数の突き合わせ (Issue #820)。値はダミー。"""

from datetime import date

import pytest
from app.services.daily_report_inspection_lots import (
    AutoInspection,
    SheetRow,
    VisualInspection,
    find_lot_differences,
    parse_drawing_period,
    parse_lot,
)

SINCE = date(2026, 11, 1)


def _auto(row_no=1, **values) -> AutoInspection:
    defaults = {
        "work_date": date(2026, 12, 1),
        "homeworker": "内職A",
        "drawing_date": date(2026, 10, 1),
        "lot": "A-6",
        "good_qty": 6000,
    }
    return AutoInspection(row=SheetRow("auto", row_no), **{**defaults, **values})


def _visual(row_no=1, **values) -> VisualInspection:
    defaults = {
        "work_date": date(2026, 12, 2),
        "product": "X100",
        "homeworker": "内職A",
        "note": "9/30~10/5   A-6",
        "inspected_qty": 5000,
    }
    return VisualInspection(row=SheetRow("visual", row_no), **{**defaults, **values})


def _find(autos, visuals, since=SINCE):
    return find_lot_differences(autos, visuals, since)


@pytest.mark.parametrize(
    ("text", "lot"),
    [
        ("A-6", "A-6"),
        ("9/24~9/29   C1-19", "C1-19"),
        ("9/30～10/5　Ａ－13", "A-13"),
        ("10/6~10/9　B-10　 12号機で初物加工", "B-10"),
        # ハイフン・波線の書き忘れ
        ("10/1311/12     C11", "C-11"),
        ("10/6~10/9", None),
        ("メモ", None),
        (None, None),
    ],
)
def test_parse_lot(text, lot):
    assert parse_lot(text) == lot


@pytest.mark.parametrize(
    ("text", "inspected_on", "period"),
    [
        ("9/30~10/5 A-6", date(2026, 12, 1), (date(2026, 9, 30), date(2026, 10, 5))),
        ("10/1311/12 C11", date(2026, 12, 1), (date(2026, 10, 13), date(2026, 11, 12))),
        # 年をまたぐ
        ("11/13~12/15 A-1", date(2027, 1, 5), (date(2026, 11, 13), date(2026, 12, 15))),
        ("12/20~1/10 A-1", date(2027, 1, 20), (date(2026, 12, 20), date(2027, 1, 10))),
        ("13/40~1/10 A-1", date(2027, 1, 20), None),
        ("A-6", date(2026, 12, 1), None),
    ],
)
def test_parse_drawing_period(text, inspected_on, period):
    assert parse_drawing_period(text, inspected_on) == period


class TestFindLotDifferences:
    @pytest.mark.parametrize(
        ("inspected", "found"),
        [(5940, False), (6060, False), (5939, True), (6061, True)],
    )
    def test_only_over_one_percent(self, inspected, found):
        result = _find([_auto()], [_visual(inspected_qty=inspected)])
        assert [d.difference for d in result] == ([inspected - 6000] if found else [])

    def test_result_carries_both_sides(self):
        [item] = _find([_auto(7)], [_visual(9)])
        assert (item.lot, item.product, item.homeworker) == ("A-6", "X100", "内職A")
        assert (item.auto_good_qty, item.visual_qty) == (6000, 5000)
        assert (item.auto_date, item.visual_date) == (
            date(2026, 12, 1),
            date(2026, 12, 2),
        )
        assert item.auto_rows == (SheetRow("auto", 7),)
        assert item.visual_rows == (SheetRow("visual", 9),)

    def test_same_lot_number_in_another_period_is_another_lot(self):
        autos = [
            _auto(1, good_qty=6000),
            _auto(2, drawing_date=date(2026, 11, 9), good_qty=5000),
        ]
        visuals = [
            _visual(1, inspected_qty=6000),
            _visual(2, note="10/13~11/12 A-6", inspected_qty=5000),
        ]
        assert _find(autos, visuals) == []

    def test_other_homeworker_is_another_lot(self):
        assert _find([_auto()], [_visual(homeworker="内職B")]) == []

    def test_blank_homeworker_matches_blank(self):
        assert len(_find([_auto(homeworker=None)], [_visual(homeworker=None)])) == 1

    def test_split_rows_are_summed(self):
        visuals = [_visual(1, inspected_qty=2000), _visual(2, inspected_qty=4000)]
        assert _find([_auto()], visuals) == []

    @pytest.mark.parametrize("drawing_date", [date(2026, 11, 1), None])
    def test_wrong_or_blank_drawing_date_falls_back_to_the_only_lot(self, drawing_date):
        assert len(_find([_auto(drawing_date=drawing_date)], [_visual()])) == 1

    def test_next_lot_waiting_for_visual_inspection_is_not_mixed(self):
        # 前の期間の同じロット番号は検査済み。次の期間の分はまだ外観検査をしていない
        next_lot = _auto(
            2, work_date=date(2026, 12, 20), drawing_date=date(2026, 11, 16)
        )
        assert _find([next_lot], [_visual()]) == []
        assert _find([_auto(good_qty=5000), next_lot], [_visual()]) == []

    def test_ambiguous_fallback_is_not_decided(self):
        autos = [_auto(1, drawing_date=None), _auto(2, drawing_date=None)]
        assert _find(autos, [_visual()]) == []

    def test_lots_without_counterpart_or_quantity_are_not_returned(self):
        assert _find([_auto()], []) == []
        assert _find([], [_visual()]) == []
        assert _find([_auto(good_qty=None)], [_visual()]) == []
        assert _find([_auto()], [_visual(inspected_qty=None)]) == []

    def test_since_and_order(self):
        autos = [_auto(i, lot=f"A-{i}") for i in (1, 2, 3)]
        visuals = [
            _visual(i, note=f"9/30~10/5 A-{i}", work_date=day)
            for i, day in (
                (1, date(2026, 10, 31)),
                (2, date(2026, 12, 2)),
                (3, date(2026, 12, 3)),
            )
        ]
        assert [d.lot for d in _find(autos, visuals)] == ["A-3", "A-2"]

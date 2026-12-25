# backend/app/services/daily_report_inspection_lots.py
"""自動検査機と外観検査の数が合わないロットを見つける純粋関数 (Issue #820)。

同じロットを 自動検査機 → 外観検査 の順に検査するので、自動検査機の良品数と外観検査の検査数はほぼ同じになる。
差が `DIFFERENCE_RATIO` を超えたロットを返す。結果は保存しない（日報を直して取り込み直せば消える）。

ロットの見分け方:
* 外観検査は備考に「抜き絞りの期間＋ロット」（`9/30~10/5 A-6`）、自動検査機はロットと抜き絞り日を別の列に書く
* ロット番号は期間が変わると使い回されるので、ロット・内職者（空欄は機械で加工した分）・期間で見分ける
* 抜き絞り日が期間に入る外観検査のロットに結び付ける。どの期間にも入らない（書き間違い・空欄）ときは、
  他の自動検査の行と結び付いておらず、自動検査の後 `_FALLBACK_DAYS` 日以内に外観検査したロットが1つだけなら結び付ける
* 相手が無い・1つに決まらないロットは返さない（まだ外観検査をしていないロットと区別できない）
"""

import re
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import date

# 自動検査機の良品数に対する差の割合。これを超えたら返す
DIFFERENCE_RATIO = 0.01
_FALLBACK_DAYS = 31

_DASHES = str.maketrans({"−": "-", "‐": "-", "‑": "-", "–": "-", "—": "-", "ー": "-"})
_PERIOD_PATTERN = re.compile(r"(\d{1,2})/(\d{1,2})[^\d/]*(\d{1,2})/(\d{1,2})")
_LOT_PATTERN = re.compile(r"(?<![A-Z0-9])[A-Z]\d*-\d+")
# ハイフンの書き忘れ（`C11`）
_LOT_WITHOUT_DASH_PATTERN = re.compile(r"(?<![A-Z0-9])([A-Z])(\d+)(?!\d)")


@dataclass(frozen=True)
class SheetRow:
    """日報のどの行か（画面で Excel の行を探すため）。"""

    sheet_name: str
    row_no: int


@dataclass(frozen=True)
class AutoInspection:
    row: SheetRow
    work_date: date | None
    homeworker: str | None
    drawing_date: date | None
    lot: str | None
    good_qty: int | None


@dataclass(frozen=True)
class VisualInspection:
    row: SheetRow
    work_date: date | None
    product: str | None
    homeworker: str | None
    note: str | None
    inspected_qty: int | None


@dataclass(frozen=True)
class LotDifference:
    lot: str
    product: str | None
    homeworker: str | None
    auto_date: date | None
    visual_date: date
    auto_good_qty: int
    visual_qty: int
    auto_rows: tuple[SheetRow, ...]
    visual_rows: tuple[SheetRow, ...]

    @property
    def difference(self) -> int:
        """外観検査の検査数 − 自動検査機の良品数。"""
        return self.visual_qty - self.auto_good_qty


@dataclass
class _Lot:
    """外観検査の1ロット（複数の行に分けて検査したものはまとめる）。"""

    period: tuple[date, date] | None
    visuals: list[VisualInspection] = field(default_factory=list)
    autos: list[AutoInspection] = field(default_factory=list)

    @property
    def last_date(self) -> date:
        return max(v.work_date for v in self.visuals if v.work_date is not None)

    def contains(self, day: date | None) -> bool:
        return (
            day is not None
            and self.period is not None
            and self.period[0] <= day <= self.period[1]
        )


def _normalize(text: str | None) -> str:
    return unicodedata.normalize("NFKC", text or "").translate(_DASHES).upper()


def parse_lot(text: str | None) -> str | None:
    """`9/30~10/5 A-6` / `A-6` → `A-6`。期間はロットと読み違えないよう先に除く。"""
    normalized = _PERIOD_PATTERN.sub(" ", _normalize(text), count=1)
    if m := _LOT_PATTERN.search(normalized):
        return m.group(0)
    if m := _LOT_WITHOUT_DASH_PATTERN.search(normalized):
        return f"{m.group(1)}-{m.group(2)}"
    return None


def parse_drawing_period(
    text: str | None, inspected_on: date
) -> tuple[date, date] | None:
    """備考の抜き絞りの期間。年は書かれていないので、外観検査の日以前で最も新しい年にする。"""
    m = _PERIOD_PATTERN.search(_normalize(text))
    if m is None:
        return None
    start_md, end_md = (int(m[1]), int(m[2])), (int(m[3]), int(m[4]))
    try:
        start = date(inspected_on.year, *start_md)
        if start > inspected_on:
            start = date(inspected_on.year - 1, *start_md)
        end = date(start.year + (end_md < start_md), *end_md)
    except ValueError:
        return None
    return start, end


def _homeworker_key(name: str | None) -> str:
    return re.sub(r"\s+", "", _normalize(name))


def _group_visuals(
    visuals: Iterable[VisualInspection],
) -> dict[tuple[str, str], list[_Lot]]:
    lots: dict[tuple[str, str, str | None, tuple[date, date] | None], _Lot] = {}
    for visual in visuals:
        lot = parse_lot(visual.note)
        if lot is None or visual.work_date is None:
            continue
        period = parse_drawing_period(visual.note, visual.work_date)
        key = (lot, _homeworker_key(visual.homeworker), visual.product, period)
        lots.setdefault(key, _Lot(period)).visuals.append(visual)

    by_lot: dict[tuple[str, str], list[_Lot]] = {}
    for (lot, homeworker, _, _), group in lots.items():
        by_lot.setdefault((lot, homeworker), []).append(group)
    return by_lot


def _assign_autos(
    autos: Iterable[AutoInspection], by_lot: dict[tuple[str, str], list[_Lot]]
) -> None:
    fallback: list[tuple[AutoInspection, list[_Lot]]] = []
    for auto in autos:
        lot = parse_lot(auto.lot)
        if lot is None:
            continue
        candidates = by_lot.get((lot, _homeworker_key(auto.homeworker)), [])
        in_period = [c for c in candidates if c.contains(auto.drawing_date)]
        if len(in_period) == 1:
            in_period[0].autos.append(auto)
        elif not in_period:
            fallback.append((auto, candidates))

    # 抜き絞り日で決まった行を先に結び付けてから、残りを空いているロットに当てる
    matched: list[tuple[_Lot, AutoInspection]] = []
    for auto, candidates in fallback:
        inspected_on = auto.work_date
        if inspected_on is None:
            continue
        free = [
            c
            for c in candidates
            if not c.autos and 0 <= (c.last_date - inspected_on).days <= _FALLBACK_DAYS
        ]
        if len(free) == 1:
            matched.append((free[0], auto))
    for lot_group, auto in matched:
        # 2行以上が同じロットに当たるときは、どちらの分か決められない
        if sum(1 for other, _ in matched if other is lot_group) == 1:
            lot_group.autos.append(auto)


def find_lot_differences(
    autos: Iterable[AutoInspection],
    visuals: Iterable[VisualInspection],
    since: date,
) -> list[LotDifference]:
    """`since` 以降に外観検査したロットのうち数が合わないもの（外観検査の新しい順）。"""
    by_lot = _group_visuals(visuals)
    _assign_autos(autos, by_lot)

    differences: list[LotDifference] = []
    for (lot, _), groups in by_lot.items():
        for group in groups:
            if not group.autos or group.last_date < since:
                continue
            goods = [a.good_qty for a in group.autos if a.good_qty is not None]
            inspected = [
                v.inspected_qty for v in group.visuals if v.inspected_qty is not None
            ]
            # 数が空欄・読めない行があるロットは比べられない
            if len(goods) < len(group.autos) or len(inspected) < len(group.visuals):
                continue
            item = LotDifference(
                lot=lot,
                product=group.visuals[0].product,
                homeworker=group.visuals[0].homeworker,
                auto_date=max(
                    (a.work_date for a in group.autos if a.work_date), default=None
                ),
                visual_date=group.last_date,
                auto_good_qty=sum(goods),
                visual_qty=sum(inspected),
                auto_rows=tuple(a.row for a in group.autos),
                visual_rows=tuple(v.row for v in group.visuals),
            )
            if abs(item.difference) > item.auto_good_qty * DIFFERENCE_RATIO:
                differences.append(item)
    differences.sort(key=lambda d: (-d.visual_date.toordinal(), d.lot))
    return differences

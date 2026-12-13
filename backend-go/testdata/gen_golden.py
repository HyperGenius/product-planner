"""Go 実装との突き合わせ用データを、Python 実装の結果から書き出す（Issue #758）。

実行（リポジトリルートから）:
    backend/.venv/bin/python backend-go/testdata/gen_golden.py

出力: backend-go/testdata/golden.json
Python 側のロジックを変えたら再生成し、Go のテストが通ることを確かめる。
入力は固定の組み合わせと固定シードの乱数だけなので、再生成しても同じ内容になる。
"""

import json
import random
import sys
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))

from app import scheduler_logic  # noqa: E402
from app.models.common.scheduling_settings import SchedulingParams  # noqa: E402
from app.scheduler_logic import (  # noqa: E402
    _build_gaps,
    _greedy_fill_gaps,
    _select_best_machine,
)
from app.utils.calendar import (  # noqa: E402
    JST,
    CalendarConfig,
    add_working_days,
    calculate_end_time,
    calculate_remaining_work_minutes,
    count_working_minutes,
    get_next_available_start_time,
    get_next_work_start,
    split_work_across_days,
    split_work_in_window,
)

# 2026-12-07 は月曜。祝日・土曜出勤を絡めるため水曜と土曜を使う。
HOLIDAY = date(2026, 12, 9)  # 水曜を休みにする
SATURDAY_WORK = date(2026, 12, 12)  # 土曜を稼働日にする

CONFIGS = {
    "default": CalendarConfig(),
    "holiday": CalendarConfig(holidays={HOLIDAY}),
    "saturday_work": CalendarConfig(workdays={SATURDAY_WORK}),
    "both": CalendarConfig(holidays={HOLIDAY}, workdays={SATURDAY_WORK}),
}


def cfg_json(name: str) -> dict:
    c = CONFIGS[name]
    return {
        "holidays": sorted(d.isoformat() for d in c.holidays),
        "workdays": sorted(d.isoformat() for d in c.workdays),
    }


def iso(dt: datetime) -> str:
    return dt.isoformat()


def seg_json(segs) -> list[dict]:
    return [{"start": iso(s), "end": iso(e)} for s, e in segs]


def attempt(fn, *args, post=lambda v: v):
    """例外は {"error": true} として記録する（メッセージは言語で違うので比べない）。"""
    try:
        return {"value": post(fn(*args))}
    except ValueError:
        return {"error": True}


# 2026-12-05(土)〜12-16(水) の、境界を含む時刻。
def sample_starts() -> list[datetime]:
    times = [
        (0, 0),
        (8, 59),
        (9, 0),
        (9, 30),
        (11, 59),
        (12, 0),
        (12, 30),
        (12, 59),
        (13, 0),
        (14, 15),
        (16, 59),
        (17, 0),
        (17, 1),
        (23, 59),
    ]
    out = []
    for day in range(5, 17):
        for h, m in times:
            out.append(datetime(2026, 12, day, h, m, tzinfo=JST))
    return out


# 0.01 分の許容誤差の境界（0.015 / 420.005 / 420.015 など）を含める
DURATIONS = [
    0.005,
    0.01,
    0.015,
    0.02,
    0.5,
    30,
    60,
    179.99,
    180,
    240,
    419.995,
    420,
    420.005,
    420.015,
    420.025,
    421,
    600,
    1000,
    3000,
]


def _point_cases(starts: list[datetime]) -> list[dict]:
    """開始時刻・所要時間ごとの単純な関数の組み合わせ。"""
    cases: list[dict] = []

    for cname in CONFIGS:
        c = CONFIGS[cname]
        base = {"config": cfg_json(cname)}

        for s in starts:
            cases.append(
                {
                    "fn": "next_work_start",
                    **base,
                    "start": iso(s),
                    "expect": {"value": iso(get_next_work_start(s, c))},
                }
            )
            cases.append(
                {
                    "fn": "next_available_start",
                    **base,
                    "start": iso(s),
                    "expect": {"value": iso(get_next_available_start_time(s, 0, c))},
                }
            )
            cases.append(
                {
                    "fn": "remaining_work_minutes",
                    **base,
                    "start": iso(s),
                    "expect": attempt(calculate_remaining_work_minutes, s, c),
                }
            )
            for d in DURATIONS:
                cases.append(
                    {
                        "fn": "calculate_end_time",
                        **base,
                        "start": iso(s),
                        "duration": d,
                        "expect": attempt(calculate_end_time, s, d, c, post=iso),
                    }
                )
                cases.append(
                    {
                        "fn": "split_across_days",
                        **base,
                        "start": iso(s),
                        "duration": d,
                        "expect": attempt(
                            split_work_across_days, s, d, c, post=seg_json
                        ),
                    }
                )

    return cases


def _window_cases(starts: list[datetime]) -> list[dict]:
    """ウィンドウ詰め込み: 開始・ウィンドウ幅・所要の組み合わせ。"""
    cases: list[dict] = []
    for cname in ("default", "both"):
        c = CONFIGS[cname]
        base = {"config": cfg_json(cname)}
        for s in starts[::3]:
            for width_h in (1, 3, 8, 30, 80):
                w = s + timedelta(hours=width_h)
                for d in (30, 240, 600, 3000):
                    segs, rem = split_work_in_window(s, w, d, c)
                    cases.append(
                        {
                            "fn": "split_in_window",
                            **base,
                            "start": iso(s),
                            "window_end": iso(w),
                            "duration": d,
                            "expect": {
                                "value": {"segments": seg_json(segs), "remaining": rem}
                            },
                        }
                    )

    return cases


def _count_and_add_cases(starts: list[datetime]) -> list[dict]:
    """稼働分数・稼働日の加算。"""
    cases: list[dict] = []
    rng = random.Random(758)
    for cname in CONFIGS:
        c = CONFIGS[cname]
        base = {"config": cfg_json(cname)}
        for _ in range(200):
            a = starts[rng.randrange(len(starts))] + timedelta(
                minutes=rng.randrange(0, 60)
            )
            b = a + timedelta(minutes=rng.randrange(0, 60 * 24 * 6))
            cases.append(
                {
                    "fn": "count_working_minutes",
                    **base,
                    "start": iso(a),
                    "end": iso(b),
                    "expect": {"value": count_working_minutes(a, b, c)},
                }
            )
        for s in starts[::5]:
            for days in (-7, -3, -1, 0, 1, 2, 5, 9):
                cases.append(
                    {
                        "fn": "add_working_days",
                        **base,
                        "start": iso(s),
                        "days": days,
                        "expect": {"value": iso(add_working_days(s, days, c))},
                    }
                )
    return cases


def build_calendar_cases() -> list[dict]:
    starts = sample_starts()
    return _point_cases(starts) + _window_cases(starts) + _count_and_add_cases(starts)


def build_gap_cases() -> list[dict]:
    """ランダムな既存スケジュールに対して、ギャップ構築と詰め込みを比べる。"""
    rng = random.Random(7580)
    cases: list[dict] = []
    for i in range(300):
        cname = ["default", "holiday", "saturday_work", "both"][i % 4]
        c = CONFIGS[cname]
        params = SchedulingParams(
            guard_time_minutes=rng.choice([0, 0, 10, 30]),
            min_slot_minutes=rng.choice([0, 0, 15, 60, 120]),
            max_fragments=rng.choice([1, 2, 3, 10]),
        )
        origin = datetime(2026, 12, 7, 9, 0, tzinfo=JST) + timedelta(
            minutes=rng.randrange(0, 60 * 24 * 3)
        )
        # 開始時刻の昇順で互いに重ならない既存スケジュールを作る
        existing = []
        cursor = origin + timedelta(minutes=rng.randrange(0, 600))
        for _ in range(rng.randrange(1, 7)):
            start = cursor + timedelta(minutes=rng.randrange(0, 900))
            end = start + timedelta(minutes=rng.randrange(15, 600))
            existing.append((start, end))
            cursor = end
        raw = [{"start_datetime": iso(s), "end_datetime": iso(e)} for s, e in existing]
        gaps = _build_gaps(origin, raw, params.guard_time_minutes)
        duration = rng.choice([30, 90, 240, 480, 900, 2000])
        filled = _greedy_fill_gaps(gaps, duration, params, c)
        cases.append(
            {
                "config": cfg_json(cname),
                "origin": iso(origin),
                "existing": raw,
                "params": {
                    "guard_time_minutes": params.guard_time_minutes,
                    "min_slot_minutes": params.min_slot_minutes,
                    "max_fragments": params.max_fragments,
                },
                "duration": duration,
                "expect_gaps": seg_json(gaps),
                "expect_fill": None if filled is None else seg_json(filled),
            }
        )
    return cases


# --- PlaceProcess（_select_best_machine。Issue #765）-------------------------------


class _Res:
    def __init__(self, data: list[dict]):
        self.data = data


class _Query:
    def __init__(self, machine_ids: list[int]):
        self._ids = machine_ids

    def select(self, *_a: Any) -> _Query:
        return self

    def eq(self, *_a: Any) -> _Query:
        return self

    def execute(self) -> _Res:
        return _Res([{"equipment_id": i} for i in self._ids])


class _ProductRepo:
    """設備グループのメンバー取得（client.table().select().eq().execute()）だけを偽装する。"""

    def __init__(self, machine_ids: list[int]):
        self.client = type("C", (), {"table": lambda _s, _n: _Query(machine_ids)})()


class _ScheduleRepo:
    """既存スケジュールと最後の終了を、メモリ上の値から返す。期間の絞り込みは本物の repo と同じ条件。"""

    def __init__(self, existing: dict[int, list], last_end: dict[int, datetime | None]):
        self._existing = existing
        self._last_end = last_end

    def get_schedules_by_equipment(self, machine_id: int, start, end) -> list[dict]:
        return [
            {"id": 0, "start_datetime": iso(s), "end_datetime": iso(e)}
            for s, e in self._existing[machine_id]
            if s < end and e > start
        ]

    def get_last_end_time(self, machine_id: int):
        return self._last_end[machine_id]


def _place(
    cands: list[dict], start: datetime, duration: float, standalone: bool, cal
) -> dict:
    """Python の _select_best_machine を、候補の事実を持つ偽リポジトリで動かし、スキーマの出力に直す。"""
    params = {c["machine_id"]: c["params"] for c in cands}
    existing = {c["machine_id"]: c["_existing"] for c in cands}
    last_end = {c["machine_id"]: c["_last_end"] for c in cands}

    def run(ids: list[int]) -> tuple[dict, list]:
        with mock.patch.object(
            scheduler_logic, "_resolve_params", lambda mid, *_a, **_k: params[mid]
        ):
            best = _select_best_machine(
                1,
                start,
                duration * 60,
                duration,
                "t",
                None,
                _ProductRepo(ids),
                _ScheduleRepo(existing, last_end),
                cal,
                standalone=standalone,
            )
        segs = best["segments"] or split_work_across_days(best["start"], duration, cal)
        return best, segs

    best, segs = run([c["machine_id"] for c in cands])
    summary = []
    for c in cands:
        b, sg = run([c["machine_id"]])
        summary.append(
            {
                "machine_id": c["machine_id"],
                "placement": "gap_fill" if b["segments"] else "append",
                "start": iso(sg[0][0]),
                "completion": iso(sg[-1][1]),
            }
        )
    if not cands:
        placement = "no_equipment"
    else:
        placement = "gap_fill" if best["segments"] else "append"
    return {
        "machine_id": best["machine_id"],
        "placement": placement,
        "start": iso(segs[0][0]),
        "completion": iso(segs[-1][1]),
        "segments": [{"start": iso(a), "end": iso(b)} for a, b in segs],
        "candidates": summary,
    }


def _place_case(
    cname: str,
    start: datetime,
    duration: float,
    standalone: bool,
    cands: list[dict],
    horizon_days: int = 90,
) -> dict:
    """リクエスト（Go に渡す形）と、Python が出した期待値を 1 ケースにまとめる。

    existing は本物の repo と同じく process_start から horizon_days 日と重なる分に絞って渡し、
    last_end は絞らない全体の最後の終了を渡す。
    """
    cal = CONFIGS[cname]
    end = start + timedelta(days=horizon_days)
    req_cands = []
    for c in cands:
        within = [(s, e) for s, e in c["_existing"] if s < end and e > start]
        req_cands.append(
            {
                "machine_id": c["machine_id"],
                "params": {
                    "guard_time_minutes": c["params"].guard_time_minutes,
                    "min_slot_minutes": c["params"].min_slot_minutes,
                    "max_fragments": c["params"].max_fragments,
                },
                "existing": [{"start": iso(s), "end": iso(e)} for s, e in within],
                "last_end": None if c["_last_end"] is None else iso(c["_last_end"]),
            }
        )
    request = {
        "process_start": iso(start),
        "duration_minutes": duration,
        "standalone": standalone,
        "calendar": cfg_json(cname),
        "candidates": req_cands,
    }
    try:
        expect: dict = {"value": _place(cands, start, duration, standalone, cal)}
    except ValueError:
        expect = {"error": True}
    return {"request": request, "expect": expect}


def _random_candidate(rng: random.Random, machine_id: int, origin: datetime) -> dict:
    params = SchedulingParams(
        guard_time_minutes=rng.choice([0, 0, 10, 30]),
        min_slot_minutes=rng.choice([0, 0, 15, 60, 120]),
        max_fragments=rng.choice([1, 2, 3, 10]),
    )
    # 開始の昇順で互いに重ならない既存。process_start より前から始まるものも作る
    # （期間の絞り込みと、last_end が絞り込み前の全体から求まることを確かめるため）
    existing = []
    cursor = origin - timedelta(minutes=rng.randrange(0, 1500))
    for _ in range(rng.choice([0, 0, 1, 2, 3, 5, 7])):
        start = cursor + timedelta(minutes=rng.randrange(0, 900))
        end = start + timedelta(minutes=rng.randrange(15, 600))
        existing.append((start, end))
        cursor = end
    last_end = existing[-1][1] if existing else None
    if rng.random() < 0.15 and last_end is not None:
        # 期間（90 日）より先の予定だけが last_end になる設備
        last_end = last_end + timedelta(days=rng.randrange(95, 120))
    return {
        "machine_id": machine_id,
        "params": params,
        "_existing": existing,
        "_last_end": last_end,
    }


def build_place_cases() -> list[dict]:
    rng = random.Random(7650)
    cases: list[dict] = []
    names = ["default", "holiday", "saturday_work", "both"]
    durations = [0.5, 30, 90, 240, 419.995, 420, 420.005, 480, 900, 2000]
    for i in range(400):
        # 稼働時間外・休憩中・休日の開始も含めて、分単位でばらつかせる
        start = datetime(2026, 12, 5, 0, 0, tzinfo=JST) + timedelta(
            minutes=rng.randrange(0, 60 * 24 * 11)
        )
        n = rng.choice([0, 1, 1, 2, 3, 4])
        cands = [
            _random_candidate(rng, 100 + j * 3 + rng.randrange(0, 3), start)
            for j in range(n)
        ]
        # 設備 ID の重複は入力として不正なので避ける
        for j, c in enumerate(cands):
            c["machine_id"] = 100 + j
        cases.append(
            _place_case(
                names[i % 4],
                start,
                rng.choice(durations),
                standalone=rng.random() < 0.2,
                cands=cands,
            )
        )

    # 固定のケース: 完了時刻が同じ候補（並びの先を選ぶ）、既存が空で last_end あり／なし、
    # last_end が process_start より前、断片数超過
    monday = datetime(2026, 12, 7, 9, 0, tzinfo=JST)

    def cand(mid: int, existing: list, last_end, **kw) -> dict:
        return {
            "machine_id": mid,
            "params": SchedulingParams(**kw),
            "_existing": existing,
            "_last_end": last_end,
        }

    busy = [(monday, monday + timedelta(hours=8))]
    cases += [
        _place_case(
            "default", monday, 120, False, [cand(7, [], None), cand(5, [], None)]
        ),
        _place_case(
            "default", monday, 120, False, [cand(5, [], None), cand(7, [], None)]
        ),
        _place_case(
            "default", monday, 120, False, [cand(1, [], monday + timedelta(hours=3))]
        ),
        _place_case(
            "default", monday, 120, False, [cand(1, [], monday - timedelta(days=2))]
        ),
        _place_case("default", monday, 120, False, [cand(1, busy, busy[0][1])]),
        _place_case(
            "default",
            monday,
            900,
            False,
            [
                cand(
                    1,
                    [
                        (monday + timedelta(hours=1), monday + timedelta(hours=2)),
                        (monday + timedelta(hours=3), monday + timedelta(hours=4)),
                    ],
                    monday + timedelta(hours=4),
                    max_fragments=1,
                )
            ],
        ),
        _place_case("default", monday, 120, True, [cand(1, busy, busy[0][1])]),
    ]
    return cases


def main() -> None:
    out = {
        "calendar": build_calendar_cases(),
        "gaps": build_gap_cases(),
        "place": build_place_cases(),
    }
    path = ROOT / "backend-go" / "testdata" / "golden.json"
    path.write_text(
        json.dumps(out, ensure_ascii=False, indent=0) + "\n", encoding="utf-8"
    )
    print(
        f"calendar={len(out['calendar'])} gaps={len(out['gaps'])} "
        f"place={len(out['place'])} -> {path}"
    )


if __name__ == "__main__":
    main()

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

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))

from app.models.common.scheduling_settings import SchedulingParams  # noqa: E402
from app.scheduler_logic import _build_gaps, _greedy_fill_gaps  # noqa: E402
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


def main() -> None:
    out = {"calendar": build_calendar_cases(), "gaps": build_gap_cases()}
    path = ROOT / "backend-go" / "testdata" / "golden.json"
    path.write_text(
        json.dumps(out, ensure_ascii=False, indent=0) + "\n", encoding="utf-8"
    )
    print(f"calendar={len(out['calendar'])} gaps={len(out['gaps'])} -> {path}")


if __name__ == "__main__":
    main()

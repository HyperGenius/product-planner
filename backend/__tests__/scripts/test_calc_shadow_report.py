"""calc_shadow_report.py（シャドー比較のログの集計）のテスト（Issue #779）。ログはダミー値。"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.calc_shadow_report import collect, judge, main


def _summary(
    match: int = 0,
    diff: int = 0,
    go_failures: int = 0,
    gap_fill: int = 0,
    append: int = 0,
    no_equipment: int = 0,
    standalone: int = 0,
    failures: str = "{}",
) -> str:
    return (
        f"calc_shadow summary sim=abc processes={match + diff} milestones=0 match={match} "
        f"python_error=0 diff={diff} go_failures={go_failures} aborted=0 python_failed=False "
        f"gap_fill={gap_fill} append={append} no_equipment={no_equipment} standalone={standalone} "
        f"go_ms_min=1.0 go_ms_max=12.5 failures={failures}"
    )


def test_text_and_json_lines_are_both_parsed() -> None:
    lines = [
        "[2026-12-14 17:00:19,191] [INFO] x: "
        + _summary(match=2, gap_fill=1, append=1),
        '{"level": "INFO", "message": "'
        + _summary(
            match=1, no_equipment=1, go_failures=1, failures='{\\"go_timeout\\": 1}'
        )
        + '"}',
        "unrelated",
    ]
    stats = collect(lines)
    assert stats.sims == 2
    assert stats.totals["match"] == 3
    assert stats.totals["go_failures"] == 1
    assert {k: v for k, v in stats.by_placement.items() if v} == {
        "gap_fill": 1,
        "append": 1,
        "no_equipment": 1,
    }
    assert stats.ms_max == 12.5


def test_go_failures_field_is_not_confused_with_trailing_failures_json() -> None:
    stats = collect([_summary(match=1, append=1, go_failures=4)])
    assert stats.totals["go_failures"] == 4


def test_diff_kinds_are_counted() -> None:
    stats = collect(
        [
            "calc_shadow diff sim=a process=0 kind=machine_mismatch py_machine=1 go_machine=2",
            'x "message": "calc_shadow diff sim=b process=1 kind=start_mismatch py_machine=1',
        ]
    )
    assert dict(stats.diff_kinds) == {"machine_mismatch": 1, "start_mismatch": 1}


def test_criteria_met() -> None:
    stats = collect(
        [_summary(match=100, gap_fill=40, append=40, no_equipment=20, standalone=0)]
    )
    assert judge(stats) == []


def test_criteria_not_met_reasons() -> None:
    few = collect([_summary(match=10, gap_fill=10)])
    assert any("100 未満" in p for p in judge(few))
    assert any("足りない" in p for p in judge(few))
    diff = collect(
        [_summary(match=100, diff=1, gap_fill=40, append=40, no_equipment=21)]
    )
    assert "食い違いがある" in judge(diff)
    flaky = collect(
        [_summary(match=100, go_failures=20, gap_fill=40, append=40, no_equipment=20)]
    )
    assert any("失敗" in p for p in judge(flaky))


def test_main_exit_code(capsys) -> None:  # type: ignore[no-untyped-def]
    ok = [_summary(match=100, gap_fill=40, append=40, no_equipment=20)]
    assert main(ok) == 0
    assert main([_summary(match=1, diff=1)]) == 1
    assert "基準" in capsys.readouterr().out

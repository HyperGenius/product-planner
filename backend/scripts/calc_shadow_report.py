#!/usr/bin/env python3
"""計算サービスとのシャドー比較のログを集計する（Epic #762 / Issue #779）。

Render のログ（テキスト・JSON のどちらでも。``calc_shadow summary`` / ``calc_shadow diff`` の行を拾う）を
標準入力かファイルから読み、「一致の基準」を満たすかを出す。標準ライブラリだけで動く。

使い方:
    python3 -I backend/scripts/calc_shadow_report.py render-logs.txt
    cat render-logs.txt | python3 -I backend/scripts/calc_shadow_report.py

一致の基準（docs/features/go-compute-service-design.md）:
    比べた工程が 100 以上・食い違い 0・呼び出しの失敗が 5% 以下・配置の 4 種類がそろっている
    （standalone が本番で出ないときは、突き合わせのテストで代える）。期間（7 日以上）はログの日付で確かめる。

ログに入力の値は無い。食い違いの行のリクエストのボディ（設備の ID・日時・所要時間のみ）は読まない。
"""

import re
import sys
from collections import Counter

MIN_COMPARED = 100
MAX_FAILURE_RATE = 0.05
PLACEMENTS = ("gap_fill", "append", "no_equipment", "standalone")

_SUMMARY = re.compile(r"calc_shadow summary (?P<body>.*)")
_DIFF = re.compile(r"calc_shadow diff .*?kind=(?P<kind>\w+)")
_KV = re.compile(r"(?P<k>[a-z_]+)=(?P<v>[^\s\\\"]+)")


def parse_summary(body: str) -> dict[str, str]:
    # failures={...} は JSON なので手前までで切る（JSON のログでは " がエスケープされる）
    body = body.split(" failures=")[0]
    return {m["k"]: m["v"] for m in _KV.finditer(body)}


class Stats:
    def __init__(self) -> None:
        self.sims = 0
        self.python_failed_sims = 0
        self.totals: Counter[str] = Counter()
        self.by_placement: Counter[str] = Counter()
        self.diff_kinds: Counter[str] = Counter()
        self.ms_max = 0.0

    @property
    def compared(self) -> int:
        return self.totals["match"] + self.totals["diff"]

    @property
    def failure_rate(self) -> float:
        attempted = self.compared + self.totals["go_failures"]
        return self.totals["go_failures"] / attempted if attempted else 0.0

    def add_summary(self, kv: dict[str, str]) -> None:
        for key in _TOTAL_KEYS:
            self.totals[key] += int(kv.get(key, "0"))
        for p in PLACEMENTS:
            self.by_placement[p] += int(kv.get(p, "0"))
        if kv.get("go_ms_max") not in (None, "None"):
            self.ms_max = max(self.ms_max, float(kv["go_ms_max"]))
        self.python_failed_sims += kv.get("python_failed") == "True"
        self.sims += 1


_TOTAL_KEYS = (
    "processes",
    "milestones",
    "match",
    "python_error",
    "diff",
    "go_failures",
    "aborted",
)


def collect(lines: list[str]) -> Stats:
    stats = Stats()
    for line in lines:
        if (m := _SUMMARY.search(line)) is not None:
            try:
                stats.add_summary(parse_summary(m["body"]))
            except ValueError:
                continue  # 読めない行は数えない
        elif (m := _DIFF.search(line)) is not None:
            stats.diff_kinds[m["kind"]] += 1
    return stats


def judge(stats: Stats) -> list[str]:
    """基準を満たさない理由の一覧（空なら達成）。"""
    problems: list[str] = []
    if stats.compared < MIN_COMPARED:
        problems.append(f"比べた工程が {MIN_COMPARED} 未満")
    if stats.totals["diff"]:
        problems.append("食い違いがある")
    if stats.failure_rate > MAX_FAILURE_RATE:
        problems.append(f"呼び出しの失敗が {MAX_FAILURE_RATE:.0%} を超える")
    missing = [p for p in PLACEMENTS[:3] if not stats.by_placement[p]]
    if missing:
        problems.append("配置の種類が足りない: " + "・".join(missing))
    return problems


def render(stats: Stats) -> list[str]:
    t = stats.totals
    out = [
        f"シミュレーション: {stats.sims}（Python が例外で終わったもの {stats.python_failed_sims}）",
        f"工程: {t['processes']}（マイルストーン {t['milestones']}、"
        f"Python が失敗 {t['python_error']}、途中で止めた {t['aborted']}）",
        f"比べた工程: {stats.compared}（一致 {t['match']}・食い違い {t['diff']}）",
        f"呼び出しの失敗: {t['go_failures']}（失敗率 {stats.failure_rate:.1%}）",
        "配置の種類: " + "・".join(f"{p} {stats.by_placement[p]}" for p in PLACEMENTS),
        f"Go の呼び出しの最大: {stats.ms_max:.0f} ms",
    ]
    if stats.diff_kinds:
        out.append(
            "食い違いの種類: "
            + "・".join(f"{k} {v}" for k, v in stats.diff_kinds.most_common())
        )
    if not stats.by_placement["standalone"]:
        out.append(
            "注意: standalone の工程が無い（本番で出ないなら、突き合わせのテストで代える）"
        )
    return out


def main(lines: list[str]) -> int:
    stats = collect(lines)
    for line in render(stats):
        print(line)
    problems = judge(stats)
    if problems:
        print("基準: 未達 — " + " / ".join(problems))
        return 1
    print("基準: 達成（期間 7 日以上かは、ログの日付で確かめる）")
    return 0


if __name__ == "__main__":
    path_args = sys.argv[1:]
    if path_args:
        with open(path_args[0], encoding="utf-8") as f:
            raise SystemExit(main(f.read().splitlines()))
    raise SystemExit(main(sys.stdin.read().splitlines()))

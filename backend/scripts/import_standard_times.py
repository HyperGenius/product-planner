"""
標準工数表（Excel）の標準工数と段取り時間を、対象テナントの工程マスタ `process_routings` の
`unit_time_seconds` / `setup_time_seconds` へ反映する 1 回限りのスクリプト（Issue #813）。

## 値の読み方（顧客に確認済み）

  - 標準工数 = 1人・1台が1時間に作る個数 → unit_time_seconds = 3600 ÷ 標準工数
  - 段取り時間 = 分                       → setup_time_seconds = 分 × 60
  - 段取り時間の列は1つだけで、1番目の工程の隣にある。1番目の工程の段取りとして扱う

## このスクリプトがやること / やらないこと

  - やる  : 製品と工程が両方とも 1:1 に対応し、表に標準工数がある工程の時間だけを UPDATE する
  - やらない: 工程の行の追加・削除（日報の進捗 `order_process_progress` は工程の行に
             ON DELETE CASCADE で紐づくため、作り直すと進捗が消える）、工程の確定 `is_confirmed` の変更、
             標準工数が空欄の工程と内職・外注の工程の変更、曖昧一致の適用

製品は `import_zumen_products.py` と同じ正規化（NFKC → 空白除去 → 大文字化）で、表の商品名と
products の code / name を突き合わせる（製品名だけ × と x、径の記号の位置等も揃える。`norm_product()`）。工程名も同じ正規化で突き合わせ、名前が違う工程は対応表
（`--process-map`、列は `table_name,master_name`）にあるものだけを寄せる。

次のものは反映せず、理由を付けて一覧に出す（正しいと確かめたものは製品マスタの画面で直す）:

  - 製品が見つからない / 候補が複数ある行
  - 同じ製品の行が複数あり、値が違うもの
  - 工程が見つからない / 1:1 に決まらないもの
  - 同じ工程名の中央値と 10 倍以上違う値（個数でなく分を書いた可能性がある）。正しいと確かめた行は
    `--accept-row <行番号>` で反映できる

## DB 接続

CLAUDE.md「本番 Supabase への接続」に従い `supabase db query --db-url ...` を用いる。
--execute を付けない限り SELECT だけを発行する。本番への適用は、dry-run の結果を確認し、承認を得てから行う。
標準工数表・対応表・更新前の値のファイルは実データなので、リポジトリに置かない。

Usage（backend/ で実行）:
    # dry-run
    python scripts/import_standard_times.py --xlsx <表.xlsx> --process-map <対応表.csv> \\
        --tenant-id <uuid> --db-url "postgresql://..."

    # 適用（承認後）。更新前の値を --backup のファイルに残す
    python scripts/import_standard_times.py ...（同じ引数）... --backup <控え.json> --execute

    # 元に戻す（これも --execute を付けるまでは dry-run）
    python scripts/import_standard_times.py --restore <控え.json> --tenant-id <uuid> --db-url "..."
"""

import argparse
import csv
import json
import re
import subprocess
import sys
import tempfile
import unicodedata
import uuid
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass, field
from decimal import Decimal
from pathlib import Path
from statistics import median
from typing import Any

import openpyxl

REPO_ROOT = Path(__file__).resolve().parents[2]

HEADER_ROW = 3
FIRST_DATA_ROW = 5
PRODUCT_COL = 3
FIRST_PROCESS_COL = 4
SETUP_COL = 5
FIRST_RATE_COL = 6
SECOND_PROCESS_COL = 7

# 同じ工程名の中央値とこの倍率以上違う値は、単位の書き間違いを疑って反映しない
OUTLIER_RATIO = 10
# 中央値と比べるのに必要な件数
OUTLIER_MIN_SAMPLES = 3

# 社外へ出す工程。日数で計画する（Issue #810）ので、対応表で指定されても変更しない
OUTSOURCED_WORDS = ("内職", "外注")

_UNIT_QUANTUM = Decimal("0.0001")  # unit_time_seconds は numeric(10, 4)


class StandardTimeError(Exception):
    """CLI の利用者に表示するエラー（スタックトレースを出さずに終了する）。"""


@dataclass(frozen=True)
class TableProcess:
    name: str
    rate: Any  # 標準工数（個/時）。空欄は None。数値でない値もそのまま持つ


@dataclass(frozen=True)
class TableRow:
    row_no: int
    product_name: str
    setup_minutes: Any  # 1番目の工程の隣にある段取り時間（分）
    processes: tuple[TableProcess, ...]


@dataclass(frozen=True)
class Change:
    """工程1行の変更。時間は更新しない列も含めて前後の値を持つ。"""

    routing_id: int
    old_setup: int | None
    old_unit: str
    new_setup: int | None
    new_unit: str
    product: str = ""
    process: str = ""
    is_confirmed: bool = False

    def reversed(self) -> Change:
        return Change(
            self.routing_id,
            self.new_setup,
            self.new_unit,
            self.old_setup,
            self.old_unit,
            self.product,
            self.process,
            self.is_confirmed,
        )


@dataclass(frozen=True)
class Held:
    """反映しない行・工程とその理由"""

    reason: str
    row_no: int
    product: str
    detail: str = ""


@dataclass
class Plan:
    changes: list[Change] = field(default_factory=list)
    held: list[Held] = field(default_factory=list)
    unchanged: int = 0  # 表の値と既に同じ工程
    blank: int = 0  # 標準工数が空欄の工程
    # 対応の無い表の工程名 → 同じ製品でどの表の工程にも対応しなかったマスタの工程名
    unmatched_names: dict[str, Counter[str]] = field(default_factory=dict)


def norm(value: str | None) -> str:
    """NFKC → 空白除去 → 大文字化（import_zumen_products.py と同じ規則）"""
    return re.sub(r"\s", "", unicodedata.normalize("NFKC", value or "")).upper()


def norm_product(value: str | None) -> str:
    """norm() に加え、製品名の書き方の違いのうち、意味が変わらないものを揃える。

    × と x、径の記号の位置（99.5φ と φ99.5）、表だけに付く先頭の「マトメ」。
    寸法・材質・顧客名の接頭辞は別の製品を表すことがあるので、残して不一致のままにする。
    """
    text = norm(value).replace("×", "X").removeprefix("マトメ")
    return re.sub(r"(?<![Φ\d.])(\d+(?:\.\d+)?)Φ", r"Φ\1", text)


def unit_seconds(rate: Any) -> Decimal:
    return (Decimal(3600) / Decimal(str(rate))).quantize(_UNIT_QUANTUM)


def _is_positive_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0


# ---------------------------------------------------------------------------
# ファイルの読み込み
# ---------------------------------------------------------------------------


def _text(value: Any) -> str:
    return "" if value is None else str(value).strip()


def load_table(path: str) -> list[TableRow]:
    """標準工数表を読む。列の並びが想定と違えばエラーにする。"""
    sheet = openpyxl.load_workbook(path, data_only=True).worksheets[0]

    def header(col: int) -> str:
        return norm(_text(sheet.cell(HEADER_ROW, col).value))

    pairs = [(FIRST_PROCESS_COL, FIRST_RATE_COL)]
    col = SECOND_PROCESS_COL
    while header(col) == "工程名":
        pairs.append((col, col + 1))
        col += 2
    if (
        header(PRODUCT_COL) != "商品名"
        or header(SETUP_COL) != "段取り時間"
        or any(header(n) != "工程名" or header(r) != "標準工数" for n, r in pairs)
    ):
        raise StandardTimeError(
            f"{path}: 見出し（{HEADER_ROW}行目）の並びが想定と違います"
        )

    def cell(row_no: int, col: int) -> Any:
        value = sheet.cell(row_no, col).value
        return None if isinstance(value, str) and not value.strip() else value

    rows: list[TableRow] = []
    for row_no in range(FIRST_DATA_ROW, sheet.max_row + 1):
        product_name = _text(cell(row_no, PRODUCT_COL))
        processes = tuple(
            TableProcess(_text(cell(row_no, n)), cell(row_no, r))
            for n, r in pairs
            if cell(row_no, n) is not None or cell(row_no, r) is not None
        )
        if product_name and processes:
            rows.append(
                TableRow(row_no, product_name, cell(row_no, SETUP_COL), processes)
            )
    return rows


def load_process_map(path: str | None) -> dict[str, set[str]]:
    """工程名の対応表を読む。{正規化した表の工程名: {正規化したマスタの工程名}}"""
    result: dict[str, set[str]] = defaultdict(set)
    if path is None:
        return result
    with open(path, encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        if not {"table_name", "master_name"} <= set(reader.fieldnames or []):
            raise StandardTimeError(f"{path}: 列 table_name,master_name が必要です")
        for row in reader:
            table_name, master_name = norm(row["table_name"]), norm(row["master_name"])
            if table_name and master_name:
                result[table_name].add(master_name)
    return result


# ---------------------------------------------------------------------------
# 計画（純粋関数）
# ---------------------------------------------------------------------------


def _medians(values: dict[str, list[float]]) -> dict[str, float]:
    return {k: median(v) for k, v in values.items() if len(v) >= OUTLIER_MIN_SAMPLES}


def _is_outlier(value: float, typical: float | None) -> bool:
    if typical is None:
        return False
    return value >= typical * OUTLIER_RATIO or value * OUTLIER_RATIO <= typical


def _signature(row: TableRow) -> tuple[Any, ...]:
    return (row.setup_minutes, tuple((norm(p.name), p.rate) for p in row.processes))


def _match_products(
    rows: list[TableRow], products: list[dict[str, Any]], plan: Plan
) -> list[tuple[TableRow, dict[str, Any]]]:
    """表の行を製品に 1:1 で対応させる。対応しない行は plan.held に積む。"""
    by_key: dict[str, dict[int, dict[str, Any]]] = defaultdict(dict)
    for product in products:
        for key in (norm_product(product["code"]), norm_product(product["name"])):
            if key:
                by_key[key][product["id"]] = product

    rows_by_product: dict[int, list[TableRow]] = defaultdict(list)
    for row in rows:
        found = by_key.get(norm_product(row.product_name), {})
        if len(found) == 1:
            rows_by_product[next(iter(found))].append(row)
        elif not found:
            plan.held.append(Held("製品が見つからない", row.row_no, row.product_name))
        else:
            ids = ", ".join(str(i) for i in sorted(found))
            plan.held.append(
                Held(
                    "製品の候補が複数ある",
                    row.row_no,
                    row.product_name,
                    f"product_id={ids}",
                )
            )

    products_by_id = {p["id"]: p for p in products}
    matched: list[tuple[TableRow, dict[str, Any]]] = []
    for product_id, same in rows_by_product.items():
        if len({_signature(r) for r in same}) > 1:
            others = ", ".join(str(r.row_no) for r in same)
            plan.held.extend(
                Held(
                    "同じ製品の行が複数あり値が違う",
                    r.row_no,
                    r.product_name,
                    f"product_id={product_id} 行={others}",
                )
                for r in same
            )
        else:
            matched.append((same[0], products_by_id[product_id]))
    return matched


@dataclass(frozen=True)
class Typical:
    """桁違いの値を見つけるための、表の中の代表値"""

    rates: dict[str, float]  # 正規化した工程名ごとの標準工数の中央値
    setup: float | None  # 段取り時間の中央値
    accepted_rows: frozenset[int] = frozenset()  # 桁違いでも正しいと確かめた表の行


def _typical_values(rows: list[TableRow], accepted_rows: frozenset[int]) -> Typical:
    rates: dict[str, list[float]] = defaultdict(list)
    setups = [r.setup_minutes for r in rows if _is_positive_number(r.setup_minutes)]
    for row in rows:
        for p in row.processes:
            if _is_positive_number(p.rate):
                rates[norm(p.name)].append(p.rate)
    return Typical(_medians(rates), _medians({"": setups}).get(""), accepted_rows)


def _hold(plan: Plan, row: TableRow, reason: str, detail: str) -> None:
    plan.held.append(Held(reason, row.row_no, row.product_name, detail))


def _match_processes(
    row: TableRow,
    routings: list[dict[str, Any]],
    process_map: dict[str, set[str]],
    plan: Plan,
) -> list[tuple[int, dict[str, Any]]]:
    """標準工数のある表の工程を、工程マスタの行に 1:1 で対応させる。

    (表の工程の位置, 工程マスタの行) を返し、対応しない工程は plan.held に積む。
    """
    candidates: list[list[dict[str, Any]]] = []
    # マスタの工程ごとに、候補にした表の工程の数。標準工数が空欄の工程も数える
    claimed: Counter[int] = Counter()
    for p in row.processes:
        names = ({norm(p.name)} | process_map.get(norm(p.name), set())) - {""}
        found = [r for r in routings if norm(r["process_name"]) in names]
        candidates.append(found)
        claimed.update(r["id"] for r in found)
    leftover = [r["process_name"] or "" for r in routings if not claimed[r["id"]]]

    matched: list[tuple[int, dict[str, Any]]] = []
    for index, (p, found) in enumerate(zip(row.processes, candidates, strict=True)):
        value = f"{p.name} 標準工数={p.rate}"
        if p.rate is None:
            plan.blank += 1
            if index == 0 and row.setup_minutes is not None:
                _hold(
                    plan,
                    row,
                    "標準工数が空欄なので段取り時間も反映しない",
                    f"{p.name} 段取り={row.setup_minutes}分",
                )
        elif not found:
            _hold(plan, row, "工程が見つからない", value)
            plan.unmatched_names.setdefault(p.name, Counter()).update(leftover)
        elif len(found) > 1 or claimed[found[0]["id"]] > 1:
            _hold(plan, row, "工程が1対1に決まらない", value)
        elif any(w in norm(found[0]["process_name"]) for w in OUTSOURCED_WORDS):
            _hold(plan, row, "内職・外注の工程", value)
        else:
            matched.append((index, found[0]))
    return matched


def _new_unit(
    row: TableRow, p: TableProcess, typical: Typical, plan: Plan
) -> Decimal | None:
    """反映する標準時間（秒）。反映しないときは理由を積んで None を返す。"""
    value = f"{p.name} 標準工数={p.rate}"
    rate_median = typical.rates.get(norm(p.name))
    if not _is_positive_number(p.rate):
        _hold(plan, row, "標準工数が正の数でない", value)
    elif row.row_no not in typical.accepted_rows and _is_outlier(p.rate, rate_median):
        _hold(
            plan,
            row,
            "標準工数の桁が同じ工程名の他の行と大きく違う",
            f"{value} 中央値={rate_median:g}",
        )
    else:
        return unit_seconds(p.rate)
    return None


def _new_setup(row: TableRow, typical: Typical, plan: Plan) -> int | None:
    """1番目の工程に反映する段取り時間（秒）。反映しないときは None を返す。"""
    minutes = row.setup_minutes
    if minutes is None:
        return None
    value = f"{row.processes[0].name} 段取り={minutes}分"
    if not _is_positive_number(minutes):
        _hold(plan, row, "段取り時間が正の数でない", value)
    elif row.row_no not in typical.accepted_rows and _is_outlier(
        minutes, typical.setup
    ):
        _hold(
            plan,
            row,
            "段取り時間の桁が他の行と大きく違う",
            f"{value} 中央値={typical.setup:g}分",
        )
    else:
        return round(minutes * 60)
    return None


def build_plan(
    rows: list[TableRow],
    products: list[dict[str, Any]],
    routings: list[dict[str, Any]],
    process_map: dict[str, set[str]] | None = None,
    accepted_rows: frozenset[int] = frozenset(),
) -> Plan:
    """表と DB の現在の値から、変更する工程と反映しない行を決める。"""
    plan = Plan()
    typical = _typical_values(rows, accepted_rows)
    routings_by_product: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for routing in routings:
        routings_by_product[routing["product_id"]].append(routing)

    for row, product in _match_products(rows, products, plan):
        product_routings = routings_by_product[product["id"]]
        if not product_routings:
            detail = f"product_id={product['id']}"
            _hold(plan, row, "製品に工程が登録されていない", detail)
            continue
        for index, routing in _match_processes(
            row, product_routings, process_map or {}, plan
        ):
            old_unit = Decimal(str(routing["unit_time_seconds"])).quantize(
                _UNIT_QUANTUM
            )
            old_setup = routing["setup_time_seconds"]
            unit = _new_unit(row, row.processes[index], typical, plan)
            setup = _new_setup(row, typical, plan) if index == 0 else None
            change = Change(
                routing_id=routing["id"],
                old_setup=old_setup,
                old_unit=str(old_unit),
                new_setup=old_setup if setup is None else setup,
                new_unit=str(old_unit if unit is None else unit),
                product=product["code"] or product["name"],
                process=routing["process_name"],
                is_confirmed=bool(routing["is_confirmed"]),
            )
            if (change.old_unit, old_setup) != (change.new_unit, change.new_setup):
                plan.changes.append(change)
            elif unit is not None:
                plan.unchanged += 1
    return plan


# ---------------------------------------------------------------------------
# DB
# ---------------------------------------------------------------------------


def query(db_url: str, sql: str) -> list[dict[str, Any]]:
    """supabase db query で単一 SQL 文を実行し、結果の行を返す。"""
    with tempfile.NamedTemporaryFile(mode="w", suffix=".sql", encoding="utf-8") as tf:
        tf.write(sql)
        tf.flush()
        # --agent no: エージェント向けの包み（boundary / rows）を付けず、行の配列だけを返させる
        command = ["supabase", "db", "query", "--agent", "no", "--output", "json"]
        result = subprocess.run(
            [*command, "--db-url", db_url, "-f", tf.name],
            check=False,
            capture_output=True,
            text=True,
        )
    if result.returncode != 0:
        raise StandardTimeError(f"supabase db query が失敗しました:\n{result.stderr}")
    rows: list[dict[str, Any]] = json.loads(result.stdout)
    return rows


def fetch_products(db_url: str, tenant_id: str) -> list[dict[str, Any]]:
    return query(
        db_url, f"SELECT id, code, name FROM products WHERE tenant_id = '{tenant_id}'"
    )


def fetch_routings(db_url: str, tenant_id: str) -> list[dict[str, Any]]:
    return query(
        db_url,
        "SELECT id, product_id, process_name, setup_time_seconds, unit_time_seconds,"
        f" is_confirmed FROM process_routings WHERE tenant_id = '{tenant_id}'"
        " ORDER BY product_id, sequence_order",
    )


def fetch_progress_count(db_url: str, tenant_id: str) -> int:
    rows = query(
        db_url,
        f"SELECT count(*)::int AS n FROM order_process_progress WHERE tenant_id = '{tenant_id}'",
    )
    return int(rows[0]["n"])


def build_apply_sql(changes: list[Change], tenant_id: str) -> str:
    """時間の列だけを更新する単一文を返す。

    計画を作った後に1行でも値が変わっていたら（locked が全件に満たない）、1行も更新しない。
    """

    def setup(value: int | None) -> str:
        return "NULL::int" if value is None else f"{int(value)}::int"

    values = ",\n    ".join(
        f"({int(c.routing_id)}::bigint, {setup(c.old_setup)}, {Decimal(c.old_unit)}::numeric,"
        f" {setup(c.new_setup)}, {Decimal(c.new_unit)}::numeric)"
        for c in changes
    )
    return f"""\
WITH v(id, old_setup, old_unit, new_setup, new_unit) AS (
  VALUES
    {values}
),
locked AS (
  SELECT pr.id
  FROM process_routings pr
  JOIN v ON v.id = pr.id
  WHERE pr.tenant_id = '{tenant_id}'::uuid
    AND pr.setup_time_seconds IS NOT DISTINCT FROM v.old_setup
    AND pr.unit_time_seconds = v.old_unit
  FOR UPDATE OF pr
),
updated AS (
  UPDATE process_routings pr
  SET setup_time_seconds = v.new_setup, unit_time_seconds = v.new_unit
  FROM v
  WHERE pr.id = v.id
    AND pr.tenant_id = '{tenant_id}'::uuid
    AND (SELECT count(*) FROM locked) = {len(changes)}
  RETURNING pr.id
)
SELECT count(*)::int AS n FROM updated;"""


def _times(routings: list[dict[str, Any]]) -> dict[int, tuple[int | None, Decimal]]:
    return {
        r["id"]: (r["setup_time_seconds"], Decimal(str(r["unit_time_seconds"])))
        for r in routings
    }


def find_differences(
    before: list[dict[str, Any]], after: list[dict[str, Any]], changes: list[Change]
) -> list[str]:
    """適用の前後を比べ、計画と違うところを返す（空なら計画どおり）。"""
    expected = _times(before)
    for c in changes:
        expected[c.routing_id] = (c.new_setup, Decimal(c.new_unit))
    actual = _times(after)
    problems = []
    if expected.keys() != actual.keys():
        problems.append(
            f"工程の行の ID が変わりました: {sorted(expected.keys() ^ actual.keys())}"
        )
    wrong = [i for i in expected.keys() & actual.keys() if expected[i] != actual[i]]
    if wrong:
        problems.append(f"時間が計画と違う工程があります: {sorted(wrong)}")
    return problems


def apply_changes(
    db_url: str, tenant_id: str, before: list[dict[str, Any]], changes: list[Change]
) -> None:
    """変更を適用し、工程の行・時間・日報の進捗の件数を前後で確かめる。"""
    progress_before = fetch_progress_count(db_url, tenant_id)
    updated = int(query(db_url, build_apply_sql(changes, tenant_id))[0]["n"])
    if updated != len(changes):
        raise StandardTimeError(
            "確認の後に工程の時間が変わったため、1件も更新していません。dry-run からやり直してください。"
        )
    after = fetch_routings(db_url, tenant_id)
    progress_after = fetch_progress_count(db_url, tenant_id)
    print(f"\n更新した工程: {updated} 件")
    print(f"工程の行: {len(before)} → {len(after)} 件")
    print(f"日報の進捗: {progress_before} → {progress_after} 件")
    problems = find_differences(before, after, changes)
    if progress_before != progress_after:
        problems.append(
            "日報の進捗の件数が変わりました（同じ時間に日報の取り込みが動いた可能性もあります）"
        )
    if problems:
        raise StandardTimeError(
            "更新は済みましたが、確認が必要です:\n" + "\n".join(problems)
        )
    print("✓ 工程の行の ID・対象外の工程の時間・日報の進捗の件数は変わっていません。")


# ---------------------------------------------------------------------------
# 控え（更新前の値）
# ---------------------------------------------------------------------------


def write_backup(path: str, tenant_id: str, changes: list[Change]) -> None:
    """更新前後の値を残す。既にあるファイルは上書きしない。"""
    try:
        with open(path, "x", encoding="utf-8") as f:
            json.dump(
                {"tenant_id": tenant_id, "changes": [asdict(c) for c in changes]},
                f,
                ensure_ascii=False,
                indent=1,
            )
    except FileExistsError as e:
        raise StandardTimeError(
            f"{path} は既にあります。別の名前を指定してください"
        ) from e


def load_restore_changes(path: str, tenant_id: str) -> list[Change]:
    """控えから、更新前の値に戻す変更を作る。"""
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if data["tenant_id"] != tenant_id:
        raise StandardTimeError("控えのテナントと --tenant-id が違います")
    return [Change(**c).reversed() for c in data["changes"]]


# ---------------------------------------------------------------------------
# 表示と CLI
# ---------------------------------------------------------------------------


def print_changes(changes: list[Change]) -> None:
    confirmed = sum(c.is_confirmed for c in changes)
    print(f"\n──── 変更する工程: {len(changes)} 件（うち確定済み {confirmed} 件） ────")
    for c in changes:
        parts = []
        if c.old_unit != c.new_unit:
            old, new = Decimal(c.old_unit), Decimal(c.new_unit)
            # どちらかが 0 だと倍率を出せない
            ratio = f"（{float(new / old):.2g} 倍）" if old and new else ""
            parts.append(f"標準時間 {c.old_unit} → {c.new_unit} 秒{ratio}")
        if c.old_setup != c.new_setup:
            parts.append(f"段取り {c.old_setup} → {c.new_setup} 秒")
        mark = " [確定済み]" if c.is_confirmed else ""
        print(f"  {c.routing_id} {c.product} / {c.process}{mark}: {'、'.join(parts)}")


def print_plan(plan: Plan) -> None:
    print_changes(plan.changes)
    print(f"\n表の値と既に同じ工程: {plan.unchanged} 件")
    print(f"標準工数が空欄の工程（今の値を残す）: {plan.blank} 件")

    by_reason: dict[str, list[Held]] = defaultdict(list)
    for h in plan.held:
        by_reason[h.reason].append(h)
    print(f"\n──── 反映しないもの: {len(plan.held)} 件 ────")
    for reason, items in by_reason.items():
        print(f"\n[{reason}] {len(items)} 件")
        for h in sorted(items, key=lambda h: h.row_no):
            print(f"  表の{h.row_no}行目 {h.product} {h.detail}".rstrip())

    if plan.unmatched_names:
        print("\n──── 対応表に足すか確かめる工程名 ────")
        print("（右は、同じ製品で表のどの工程にも対応しなかったマスタの工程名と件数）")
        for name, masters in sorted(plan.unmatched_names.items()):
            listed = "、".join(f"{m}×{n}" for m, n in masters.most_common())
            print(f"  {name}: {listed or 'なし'}")


def _check_backup_path(path: str) -> None:
    resolved = Path(path).expanduser().resolve()
    if resolved.is_relative_to(REPO_ROOT):
        raise StandardTimeError(
            "控えは実データを含むので、リポジトリの外を指定してください"
        )
    if resolved.exists():
        raise StandardTimeError(f"{path} は既にあります。別の名前を指定してください")


def run(args: argparse.Namespace) -> None:
    if args.execute and not args.restore:
        if not args.backup:
            raise StandardTimeError(
                "--execute には --backup（更新前の値の控え）が必要です"
            )
        _check_backup_path(args.backup)

    if args.restore:
        changes = load_restore_changes(args.restore, args.tenant_id)
        routings = fetch_routings(args.db_url, args.tenant_id)
        print_changes(changes)
    else:
        rows = load_table(args.xlsx)
        process_map = load_process_map(args.process_map)
        products = fetch_products(args.db_url, args.tenant_id)
        routings = fetch_routings(args.db_url, args.tenant_id)
        print(
            f"標準工数表: {len(rows)} 行 / 製品: {len(products)} 件 / 工程: {len(routings)} 件"
        )
        plan = build_plan(
            rows,
            products,
            routings,
            process_map,
            frozenset(args.accept_row),
        )
        print_plan(plan)
        changes = plan.changes

    if not changes:
        print("\n変更はありません。")
        return
    if not args.execute:
        print(
            "\n[dry-run] 書き込みは行っていません。適用するには --execute を付けます。"
        )
        return
    if not args.restore:
        write_backup(args.backup, args.tenant_id, changes)
        print(f"\n更新前の値を {args.backup} に残しました。")
    apply_changes(args.db_url, args.tenant_id, routings, changes)


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--xlsx", help="標準工数表のパス")
    source.add_argument("--restore", help="控えのファイル。更新前の値に戻す")
    parser.add_argument("--process-map", help="工程名の対応表（CSV）")
    parser.add_argument(
        "--accept-row",
        type=int,
        action="append",
        default=[],
        help="桁が大きく違っても正しいと確かめた表の行番号（複数回指定できる）",
    )
    parser.add_argument("--tenant-id", required=True, type=uuid.UUID)
    parser.add_argument("--db-url", required=True, help="接続 URL（CLAUDE.md 参照）")
    parser.add_argument("--backup", help="更新前の値を残すファイル（--execute で必須）")
    parser.add_argument(
        "--execute", action="store_true", help="書き込む（既定は dry-run）"
    )
    args = parser.parse_args()
    args.tenant_id = str(args.tenant_id)
    try:
        run(args)
    except StandardTimeError as e:
        sys.exit(f"✗ {e}")


if __name__ == "__main__":
    main()

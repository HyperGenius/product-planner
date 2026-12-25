"""import_standard_times.py のユニットテスト (Issue #813)。フィクスチャは全てダミー値。"""

import sys
from pathlib import Path
from typing import Any

import openpyxl
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.import_standard_times import (
    Change,
    Plan,
    StandardTimeError,
    TableProcess,
    TableRow,
    build_apply_sql,
    build_plan,
    find_differences,
    load_process_map,
    load_restore_changes,
    load_table,
    norm_product,
    write_backup,
)

from scripts import import_standard_times as target

TENANT_ID = "00000000-0000-0000-0000-000000000001"


def _row(row_no: int, product: str, *processes: tuple[str, Any], setup: Any = None):
    return TableRow(
        row_no, product, setup, tuple(TableProcess(n, r) for n, r in processes)
    )


def _product(id_: int, code: str | None, name: str = "ダミー品") -> dict[str, Any]:
    return {"id": id_, "code": code, "name": f"{name}{id_}"}


def _routing(id_: int, product_id: int, name: str, unit: Any = "10.0000", setup=0):
    return {
        "id": id_,
        "product_id": product_id,
        "process_name": name,
        "setup_time_seconds": setup,
        "unit_time_seconds": unit,
        "is_confirmed": True,
    }


def _reasons(plan: Plan) -> list[str]:
    return [h.reason for h in plan.held]


def _after(routings: list[dict[str, Any]], changes: list[Change]):
    by_id = {c.routing_id: c for c in changes}
    return [
        {
            **r,
            "setup_time_seconds": by_id[r["id"]].new_setup,
            "unit_time_seconds": by_id[r["id"]].new_unit,
        }
        if r["id"] in by_id
        else r
        for r in routings
    ]


class TestBuildPlan:
    def test_updates_matched_process_and_is_idempotent(self) -> None:
        rows = [_row(5, " ａ-1 ", ("切断", 1100), ("研磨", None), setup=40)]
        products = [_product(1, "A-1")]
        routings = [_routing(11, 1, "切 断"), _routing(12, 1, "研磨")]

        plan = build_plan(rows, products, routings)

        assert [(c.routing_id, c.new_unit, c.new_setup) for c in plan.changes] == [
            (11, "3.2727", 2400)
        ]
        assert plan.blank == 1
        after = _after(routings, plan.changes)
        assert find_differences(routings, after, plan.changes) == []
        again = build_plan(rows, products, after)
        assert again.changes == []
        assert again.unchanged == 1

    def test_blank_rate_keeps_setup_too(self) -> None:
        plan = build_plan(
            [_row(5, "A-1", ("切断", None), setup=40)],
            [_product(1, "A-1")],
            [_routing(11, 1, "切断")],
        )
        assert plan.changes == []
        assert _reasons(plan) == ["標準工数が空欄なので段取り時間も反映しない"]

    def test_product_must_match_one_to_one(self) -> None:
        plan = build_plan(
            [_row(5, "無い", ("切断", 100)), _row(6, "B", ("切断", 100))],
            [_product(1, "B"), {"id": 2, "code": None, "name": "ｂ"}],
            [_routing(11, 1, "切断"), _routing(21, 2, "切断")],
        )
        assert plan.changes == []
        assert _reasons(plan) == ["製品が見つからない", "製品の候補が複数ある"]

    def test_product_matching_code_and_name_is_one_candidate(self) -> None:
        plan = build_plan(
            [_row(5, "B", ("切断", 100))],
            [{"id": 1, "code": "B", "name": "b"}],
            [_routing(11, 1, "切断")],
        )
        assert len(plan.changes) == 1

    @pytest.mark.parametrize(("second", "changed"), [(100, 1), (200, 0)])
    def test_duplicate_rows_apply_only_when_values_agree(
        self, second: int, changed: int
    ) -> None:
        plan = build_plan(
            [_row(5, "B", ("切断", 100)), _row(6, "b", ("切断", second))],
            [_product(1, "B")],
            [_routing(11, 1, "切断")],
        )
        assert len(plan.changes) == changed
        assert len(plan.held) == (0 if changed else 2)

    def test_process_name_needs_map(self) -> None:
        rows = [_row(5, "B", ("切断", 100))]
        products = [_product(1, "B")]
        routings = [_routing(11, 1, "切断加工")]

        plan = build_plan(rows, products, routings)
        assert _reasons(plan) == ["工程が見つからない"]
        assert plan.unmatched_names == {"切断": {"切断加工": 1}}

        mapped = build_plan(rows, products, routings, {"切断": {"切断加工"}})
        assert [c.routing_id for c in mapped.changes] == [11]

    @pytest.mark.parametrize(
        ("processes", "masters"),
        [
            ([("切断", 100), ("切断", 200)], ["切断"]),
            ([("切断", 100), ("切断", None)], ["切断"]),
            ([("切断", 100)], ["切断", "切断"]),
            ([("切断", 100)], ["切断", "切断加工"]),
            ([("切断", 100), ("切断加工", 200)], ["切断加工"]),
        ],
    )
    def test_ambiguous_process_is_held(self, processes: Any, masters: Any) -> None:
        plan = build_plan(
            [_row(5, "B", *processes)],
            [_product(1, "B")],
            [_routing(10 + i, 1, m) for i, m in enumerate(masters)],
            {"切断": {"切断加工"}},
        )
        assert plan.changes == []
        assert set(_reasons(plan)) == {"工程が1対1に決まらない"}

    def test_outsourced_process_is_never_changed(self) -> None:
        plan = build_plan(
            [_row(5, "B", ("組立", 100))],
            [_product(1, "B")],
            [_routing(11, 1, "組立（内職）")],
            {"組立": {"組立(内職)"}},
        )
        assert plan.changes == []
        assert _reasons(plan) == ["内職・外注の工程"]

    def test_outlier_rate_is_held(self) -> None:
        rows = [
            _row(5 + i, f"P{i}", ("洗浄", r))
            for i, r in enumerate([20, 7500, 5000, 7500])
        ]
        plan = build_plan(
            rows,
            [_product(i, f"P{i}") for i in range(4)],
            [_routing(10 + i, i, "洗浄") for i in range(4)],
        )
        assert [c.routing_id for c in plan.changes] == [11, 12, 13]
        assert _reasons(plan) == ["標準工数の桁が同じ工程名の他の行と大きく違う"]

        accepted = build_plan(
            rows,
            [_product(i, f"P{i}") for i in range(4)],
            [_routing(10 + i, i, "洗浄") for i in range(4)],
            accepted_rows=frozenset({5}),
        )
        assert [c.routing_id for c in accepted.changes] == [10, 11, 12, 13]
        assert accepted.held == []

    @pytest.mark.parametrize("rate", [0, -1, "要確認", True])
    def test_invalid_rate_is_held(self, rate: Any) -> None:
        plan = build_plan(
            [_row(5, "B", ("切断", rate))],
            [_product(1, "B")],
            [_routing(11, 1, "切断")],
        )
        assert plan.changes == []
        assert _reasons(plan) == ["標準工数が正の数でない"]


def test_find_differences_reports_unplanned_changes() -> None:
    before = [_routing(1, 1, "切断"), _routing(2, 1, "研磨"), _routing(3, 1, "検査")]
    after = [_routing(1, 1, "切断"), _routing(2, 1, "研磨", unit="9.0000")]
    assert len(find_differences(before, after, [])) == 2


def test_apply_sql_only_updates_time_columns() -> None:
    sql = build_apply_sql([Change(11, None, "10.0000", 60, "3.0000")], TENANT_ID)
    assert "(11::bigint, NULL::int, 10.0000::numeric, 60::int, 3.0000::numeric)" in sql
    assert "DELETE" not in sql and "INSERT" not in sql and "is_confirmed" not in sql


def test_backup_roundtrip(tmp_path: Path) -> None:
    path = str(tmp_path / "backup.json")
    change = Change(11, 0, "10.0000", 60, "3.0000", "B", "切断", True)
    write_backup(path, TENANT_ID, [change])
    assert load_restore_changes(path, TENANT_ID) == [change.reversed()]
    with pytest.raises(StandardTimeError):
        write_backup(path, TENANT_ID, [change])
    with pytest.raises(StandardTimeError):
        load_restore_changes(path, "00000000-0000-0000-0000-000000000002")


def test_backup_inside_repository_is_rejected() -> None:
    with pytest.raises(StandardTimeError):
        target._check_backup_path(str(target.REPO_ROOT / "backup.json"))


def _write_xlsx(path: Path, setup_header: str = "段取り時間") -> str:
    book = openpyxl.Workbook()
    sheet = book.worksheets[0]
    header = ["商品名", "工程名", setup_header, "標準工数", "工程名", "標準工数"]
    for col, value in enumerate(header, start=3):
        sheet.cell(3, col, value)
    for col, value in enumerate(["A-1", "切断", 40, 1200, "研磨", " "], start=3):
        sheet.cell(5, col, value)
    sheet.cell(6, 3, "工程なし")
    book.save(path)
    return str(path)


def test_load_table(tmp_path: Path) -> None:
    rows = load_table(_write_xlsx(tmp_path / "t.xlsx"))
    assert rows == [_row(5, "A-1", ("切断", 1200), ("研磨", None), setup=40)]


def test_load_table_rejects_unexpected_header(tmp_path: Path) -> None:
    with pytest.raises(StandardTimeError):
        load_table(_write_xlsx(tmp_path / "t.xlsx", setup_header="備考"))


def test_load_process_map(tmp_path: Path) -> None:
    path = tmp_path / "map.csv"
    path.write_text("table_name,master_name\n切断, 切断加工\n,\n", encoding="utf-8-sig")
    assert load_process_map(str(path)) == {"切断": {"切断加工"}}
    path.write_text("a,b\n", encoding="utf-8")
    with pytest.raises(StandardTimeError):
        load_process_map(str(path))


@pytest.mark.parametrize(
    ("table", "master"),
    [
        ("φ99.5×77L ABC 50", "99.5φ X 77L ＡＢＣ50"),
        ("Φ99.5x77L", "φ99.5×77L"),
        ("ﾏﾄﾒ　99Z x A", "99Z×A"),
    ],
)
def test_norm_product_absorbs_notation(table: str, master: str) -> None:
    assert norm_product(table) == norm_product(master)


@pytest.mark.parametrize(
    ("one", "other"),
    [
        ("φ99.5×77L", "φ99.2×77L"),
        ("φ90×88L", "Zφ90×88L"),
        ("φ91xφ88x66L", "φ91x88x66L"),
    ],
)
def test_norm_product_keeps_different_products(one: str, other: str) -> None:
    assert norm_product(one) != norm_product(other)

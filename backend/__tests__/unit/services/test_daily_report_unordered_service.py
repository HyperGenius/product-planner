"""③「受注の無い製造を確かめる」の行き先の参照のテスト (Issue #740)。"""

from datetime import date
from typing import Any
from unittest.mock import MagicMock

import pytest
from app.services import daily_report_unordered_service as service

TENANT = "tenant-1"
OTHER_TENANT = "tenant-2"
TODAY = date(2026, 10, 21)


class _FakeNot:
    def __init__(self, query: _FakeQuery):
        self._query = query

    def is_(self, column, value):
        assert value == "null"
        self._query._rows = [r for r in self._query._rows if r.get(column) is not None]
        return self._query


class _FakeQuery:
    """PostgREST のクエリチェーンを受け、絞り込みを行に適用して `.range()` の範囲を返す。"""

    def __init__(self, rows: list[dict[str, Any]]):
        self._rows = list(rows)
        self._range: tuple[int, int] | None = None
        self.not_ = _FakeNot(self)

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, column, value):
        self._rows = [r for r in self._rows if r.get(column) == value]
        return self

    def in_(self, column, values):
        self._rows = [r for r in self._rows if r.get(column) in values]
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, count):
        self._range = (0, count - 1)
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        assert self._range is not None, "全件読み込みは range() でページングする"
        start, end = self._range
        return MagicMock(data=self._rows[start : end + 1])


def _fake_db(tables: dict[str, list[dict[str, Any]]]):
    db = MagicMock()
    db.table.side_effect = lambda name: _FakeQuery(tables.get(name, []))
    return db


def _unallocated(row_id, qty, reason, work_date, **extra):
    return {
        "tenant_id": TENANT,
        "id": row_id,
        "product_id": 100,
        "customer_id": 10,
        "process_name": "プレス",
        "work_date": work_date,
        "qty": qty,
        "reason": reason,
        "daily_report_entries": {"product_raw": "ピン", "customer_raw": "A社"},
        **extra,
    }


def _order(order_id, status, **extra):
    return {
        "tenant_id": TENANT,
        "id": order_id,
        "order_number": f"R-{order_id}",
        "product_id": 100,
        "customer_id": 10,
        "status": status,
        "quantity": 100,
        "order_date": "2026-09-01T00:00:00+09:00",
        "deadline_date": None,
        "confirmed_deadline": None,
        "shipped_at": None,
        **extra,
    }


def _tables() -> dict[str, list[dict[str, Any]]]:
    return {
        "daily_report_allocation_runs": [
            {"tenant_id": TENANT, "computed_at": "2026-10-21T03:00:00+00:00"},
            {"tenant_id": OTHER_TENANT, "computed_at": "x"},
        ],
        "daily_report_unallocated_actuals": [
            # 出荷日（JST の暦日 9/30）以前 → 参考・出荷した受注の分
            _unallocated(1, 40, "no_candidate_order", "2026-09-30", product_id=200),
            # 受注日（JST 10/2）より前で、同じ顧客の後の受注にプレスの残りがある
            _unallocated(2, 70, "before_order_date", "2026-09-25"),
            _unallocated(
                3,
                60,
                "before_order_date",
                "2026-09-26",
                process_name="カシメ",
                daily_report_entries={"product_raw": "ピン ", "customer_raw": "Ａ社"},
            ),
            # 期間外（7月）。行き先の判定には使うが、まとまりには含めない
            _unallocated(4, 5, "no_candidate_order", "2026-07-10", product_id=300),
            # 期間内で受注の無い製品 → 受注を起票する
            _unallocated(5, 15, "no_candidate_order", "2026-10-10", product_id=300),
            # 加工日が空欄は期間にかかわらず含める
            _unallocated(6, 8, "no_work_date", None, customer_id=None),
            # 工程に関する未割当は②で扱う
            _unallocated(7, 999, "no_routing_process", "2026-10-01"),
            {
                **_unallocated(8, 999, "no_candidate_order", "2026-10-01"),
                "tenant_id": OTHER_TENANT,
            },
        ],
        "orders": [
            # shipped_at は UTC。JST では 9/30
            _order(
                1,
                "shipped",
                product_id=200,
                shipped_at="2026-09-29T16:00:00+00:00",
            ),
            # order_date は UTC 10/1 17:00 ＝ JST 10/2
            _order(
                2,
                "in_progress",
                order_date="2026-10-01T17:00:00+00:00",
                deadline_date="2026-11-30",
            ),
            _order(3, "canceled"),
        ],
        "order_process_progress": [
            {
                "tenant_id": TENANT,
                "order_id": 2,
                "process_routing_id": 21,
                "good_qty": 30,
                "process_routings": {"sequence_order": 1, "process_name": "プレス"},
            },
            {
                "tenant_id": TENANT,
                "order_id": 2,
                "process_routing_id": 22,
                "good_qty": 40,
                "process_routings": {"sequence_order": 2, "process_name": "カシメ"},
            },
        ],
        "process_routings": [
            {
                "tenant_id": TENANT,
                "id": 21,
                "product_id": 100,
                "sequence_order": 1,
                "process_name": "プレス",
            },
            {
                "tenant_id": TENANT,
                "id": 22,
                "product_id": 100,
                "sequence_order": 2,
                "process_name": "カシメ",
            },
        ],
        "daily_report_stock_estimates": [],
        "customers": [
            {"tenant_id": TENANT, "id": 10, "name": "株式会社A", "alias": "A"},
        ],
        "products": [
            {"tenant_id": TENANT, "id": 100, "name": "ピン", "code": "12345"},
            {"tenant_id": TENANT, "id": 200, "name": "カラー", "code": None},
            {"tenant_id": TENANT, "id": 300, "name": "シャフト", "code": None},
        ],
    }


@pytest.fixture()
def forecast_marks(monkeypatch):
    marks = {
        300: [
            {"forecast_id": 1, "customer_id": 99, "customer_name": "Z"},
            {"forecast_id": 2, "customer_id": 10, "customer_name": "A"},
        ]
    }
    loader = MagicMock(return_value=marks)
    monkeypatch.setattr(service, "load_product_forecast_marks", loader)
    return loader


def test_get_unordered(forecast_marks):
    result = service.get_unordered(_fake_db(_tables()), TENANT, months=3, today=TODAY)

    assert result["computed_at"] == "2026-10-21T03:00:00+00:00"
    assert result["since"] == date(2026, 8, 1)
    items = result["items"]
    assert [(i["product_id"], i["destination"], i["qty"]) for i in items] == [
        # プレス 70・カシメ 60 の最大
        (100, "allocate_later", 70),
        (200, "ref_shipped", 40),
        (300, "register", 15),
        (100, "fix_report", 8),
    ]

    later = items[0]
    assert later["customer_id"] == 10
    assert later["customer_name"] == "A"
    assert later["product_code"] == "12345"
    assert later["processes"] == [
        {"process_name": "プレス", "row_count": 1, "qty": 70},
        {"process_name": "カシメ", "row_count": 1, "qty": 60},
    ]
    assert later["product_raws"] == ["ピン"]
    assert later["customer_raws"] == ["A社", "Ａ社"]
    assert later["first_work_date"] == "2026-09-25"
    assert later["last_work_date"] == "2026-09-26"
    assert later["forecasts"] == []
    # 行の説明に使う同じ顧客の確定済み・生産中の受注（#741）
    assert (later["open_order_count"], later["open_order_quantity"]) == (1, 100)
    assert later["last_shipped_on"] is None
    assert later["candidate_orders"] == [
        {
            "id": 2,
            "order_number": "R-2",
            "product_name": "ピン",
            "product_code": "12345",
            "customer_id": 10,
            "customer_name": "A",
            "order_date": "2026-10-02",
            "desired_deadline": "2026-11-30",
            "quantity": 100,
            "processes": [
                {"process_name": "プレス", "good_qty": 30, "remaining": 70},
                {"process_name": "カシメ", "good_qty": 40, "remaining": 60},
            ],
        }
    ]

    register = items[2]
    assert register["row_count"] == 1
    assert (register["open_order_count"], register["open_order_quantity"]) == (0, 0)
    # 出荷日は JST の暦日
    assert items[1]["last_shipped_on"] == "2026-09-30"
    # 日報の顧客先と同じ顧客の内示が先
    assert [m["forecast_id"] for m in register["forecasts"]] == [2, 1]
    assert register["candidate_orders"] == []

    fix = items[3]
    assert fix["customer_id"] is None
    assert fix["customer_name"] is None
    assert items[1]["forecasts"] == []


def test_get_unordered_skips_forecasts_without_register(forecast_marks):
    tables = _tables()
    tables["daily_report_unallocated_actuals"] = [
        _unallocated(6, 8, "no_work_date", None)
    ]
    result = service.get_unordered(_fake_db(tables), TENANT, months=None, today=TODAY)

    assert result["since"] is None
    assert [i["destination"] for i in result["items"]] == ["fix_report"]
    forecast_marks.assert_not_called()


def test_get_unordered_without_run(forecast_marks):
    tables = _tables()
    tables["daily_report_allocation_runs"] = []
    tables["daily_report_unallocated_actuals"] = []
    result = service.get_unordered(_fake_db(tables), TENANT, months=3, today=TODAY)

    assert result["computed_at"] is None
    assert result["items"] == []

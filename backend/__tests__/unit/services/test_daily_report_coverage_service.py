"""日報の照合状況の参照のテスト (Issue #542)。"""

from datetime import date
from typing import Any
from unittest.mock import MagicMock

from app.services import daily_report_coverage_service as service

TENANT = "tenant-1"
OTHER_TENANT = "tenant-2"
TODAY = date(2026, 10, 21)


class _FakeNot:
    def __init__(self, query: _FakeQuery):
        self._query = query

    def is_(self, column, value):
        # `.not_.is_(column, "null")` のみ使う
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

    def is_(self, column, value):
        assert value == "null"
        self._rows = [r for r in self._rows if r.get(column) is None]
        return self

    def or_(self, filters):
        # `work_date.gte.<日付>,work_date.is.null` のみ使う
        gte, _ = filters.split(",")
        column, _, value = gte.split(".", 2)
        self._rows = [
            r for r in self._rows if r.get(column) is None or r[column] >= value
        ]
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
        **extra,
    }


def _tables(**overrides) -> dict[str, list[dict[str, Any]]]:
    tables: dict[str, list[dict[str, Any]]] = {
        "daily_report_allocation_runs": [
            {
                "tenant_id": TENANT,
                "computed_at": "2026-10-21T03:00:00+00:00",
                "coverage": [
                    {
                        "work_month": "2026-07-01",
                        "matched_rows": 5,
                        "matched_qty": 500,
                        "unmatched_rows": 1,
                        "unmatched_qty": 50,
                    },
                    {
                        "work_month": "2026-09-01",
                        "matched_rows": 3,
                        "matched_qty": 300,
                        "unmatched_rows": 2,
                        "unmatched_qty": 20,
                    },
                    {
                        "work_month": None,
                        "matched_rows": 1,
                        "matched_qty": 10,
                        "unmatched_rows": 0,
                        "unmatched_qty": 0,
                    },
                ],
            },
            {"tenant_id": OTHER_TENANT, "computed_at": "x", "coverage": []},
        ],
        "daily_report_unallocated_actuals": [
            _unallocated(1, 40, "no_candidate_order", "2026-09-10"),
            _unallocated(2, 60, "no_candidate_order", "2026-07-10"),
            _unallocated(3, 10, "no_work_date", None),
            _unallocated(
                4,
                30,
                "no_routing_process",
                "2026-10-01",
                product_id=200,
                process_name="溶接",
                customer_id=None,
            ),
            {
                **_unallocated(9, 999, "no_candidate_order", "2026-10-01"),
                "tenant_id": OTHER_TENANT,
            },
        ],
        "orders": [
            {"tenant_id": TENANT, "id": 1, "product_id": 100, "status": "shipped"},
            {"tenant_id": TENANT, "id": 2, "product_id": 100, "status": "canceled"},
            {"tenant_id": TENANT, "id": 3, "product_id": None, "status": "draft"},
            {"tenant_id": OTHER_TENANT, "id": 9, "product_id": 100, "status": "draft"},
        ],
        "products": [
            {"tenant_id": TENANT, "id": 100, "name": "ピン", "code": "P-1"},
            {"tenant_id": TENANT, "id": 200, "name": "ブラケット", "code": None},
        ],
        "customers": [{"tenant_id": TENANT, "id": 10, "name": "顧客A"}],
        "process_routings": [
            {"tenant_id": TENANT, "id": 11, "product_id": 100},
            {"tenant_id": OTHER_TENANT, "id": 91, "product_id": 200},
        ],
    }
    tables.update(overrides)
    return tables


class TestGetCoverage:
    def test_all_periods(self):
        result = service.get_coverage(_fake_db(_tables()), TENANT, None, TODAY)

        assert result["computed_at"] == "2026-10-21T03:00:00+00:00"
        assert result["since"] is None
        assert result["summary"] == {
            "total_qty": 880,
            "allocated_qty": 670,
            "unallocated_qty": 140,
            "unmatched_rows": 3,
            "unmatched_qty": 70,
            "unallocated": [
                # 出荷済みの受注だけがある製品の「受注が無い」実績
                {"category": "closed_order_only", "row_count": 2, "qty": 100},
                {"category": "no_routing_process", "row_count": 1, "qty": 30},
                {"category": "no_work_date", "row_count": 1, "qty": 10},
            ],
        }
        assert [
            (g["product_id"], g["process_name"], g["category"], g["qty"])
            for g in result["groups"]
        ] == [
            (100, "プレス", "closed_order_only", 100),
            (200, "溶接", "no_routing_process", 30),
            (100, "プレス", "no_work_date", 10),
        ]
        press = result["groups"][0]
        assert press["product_name"] == "ピン"
        assert press["product_code"] == "P-1"
        assert press["product_has_routings"] is True
        assert press["customer_names"] == ["顧客A"]
        assert press["other_customer_orders"] == []
        assert (press["first_work_date"], press["last_work_date"]) == (
            "2026-07-10",
            "2026-09-10",
        )
        # 他テナントの工程ルートは数えない
        welding = result["groups"][1]
        assert welding["product_has_routings"] is False
        assert welding["customer_names"] == []

    def test_open_order_of_another_customer_is_reported(self):
        """no_candidate_order なのに確定済み・生産中の受注があれば、別の顧客の受注として案内する（#625）。"""
        tables = _tables()
        tables["orders"] += [
            {
                "tenant_id": TENANT,
                "id": 20,
                "product_id": 300,
                "status": "in_progress",
                "order_number": "A-20",
                "customer_id": 20,
            },
            # 取消・他テナントの受注は案内しない
            {"tenant_id": TENANT, "id": 21, "product_id": 300, "status": "canceled"},
            {
                "tenant_id": OTHER_TENANT,
                "id": 22,
                "product_id": 300,
                "status": "confirmed",
            },
        ]
        tables["customers"] += [
            {"tenant_id": TENANT, "id": 20, "name": "株式会社顧客B", "alias": "顧客B"}
        ]
        tables["daily_report_unallocated_actuals"].append(
            _unallocated(5, 25, "no_candidate_order", "2026-09-12", product_id=300)
        )

        result = service.get_coverage(_fake_db(tables), TENANT, None, TODAY)

        group = next(g for g in result["groups"] if g["product_id"] == 300)
        assert group["category"] == "other_customer_order"
        assert group["other_customer_orders"] == [
            {"id": 20, "order_number": "A-20", "customer_name": "顧客B"}
        ]
        assert {
            "category": "other_customer_order",
            "row_count": 1,
            "qty": 25,
        } in result["summary"]["unallocated"]

    def test_recent_months_keep_undated_rows(self):
        result = service.get_coverage(_fake_db(_tables()), TENANT, 3, TODAY)

        assert result["since"] == date(2026, 8, 1)
        summary = result["summary"]
        # 7月の集計・未割当を除く（加工日の無い分は残す）
        assert summary["total_qty"] == 330
        assert summary["unallocated_qty"] == 80
        assert summary["allocated_qty"] == 230
        assert [g["qty"] for g in result["groups"]] == [40, 30, 10]

    def test_before_order_date_of_stocked_product_is_stocked(self):
        """作り置きの推定（#591）が出ている製品の「受注日より前」は作り置きに分ける。"""
        tables = _tables(
            daily_report_unallocated_actuals=[
                _unallocated(1, 40, "before_order_date", "2026-09-10"),
                _unallocated(2, 25, "before_order_date", "2026-09-11", product_id=200),
            ],
            daily_report_stock_estimates=[
                {"tenant_id": TENANT, "product_id": 100, "process_name": "プレス"},
                # 他テナントの推定は使わない
                {"tenant_id": OTHER_TENANT, "product_id": 200, "process_name": "溶接"},
            ],
        )

        result = service.get_coverage(_fake_db(tables), TENANT, None, TODAY)

        assert [(g["product_id"], g["category"]) for g in result["groups"]] == [
            (100, "stocked"),
            (200, "before_order_date"),
        ]

    def test_not_computed_yet(self):
        result = service.get_coverage(
            _fake_db(
                _tables(
                    daily_report_allocation_runs=[],
                    daily_report_unallocated_actuals=[],
                )
            ),
            TENANT,
            None,
            TODAY,
        )

        assert result["computed_at"] is None
        assert result["summary"]["total_qty"] == 0
        assert result["groups"] == []


class TestCoverageForecastMarks:
    """受注の無い実績に、その製品のまだ受注になっていない内示を並べる（Issue #732）。"""

    @staticmethod
    def _forecast(forecast_id, customer_id, **extra):
        return {
            "tenant_id": TENANT,
            "id": forecast_id,
            "customer_id": customer_id,
            "product_id": 100,
            "period_start": "2026-11-01",
            "period_end": "2026-11-01",
            "quantity": 100,
            "status": "open",
            **extra,
        }

    def test_marks_on_no_candidate_order_groups_only(self):
        tables = _tables(
            forecasts=[
                # 別の顧客の内示も出す（明細の顧客の内示が先）
                self._forecast(
                    1, 20, period_start="2026-10-01", period_end="2026-10-01"
                ),
                self._forecast(2, 10),
                # 受注済み・取り消し・他テナントは出さない
                self._forecast(3, 10),
                self._forecast(4, 10, status="canceled"),
                {**self._forecast(5, 10), "tenant_id": OTHER_TENANT},
            ],
            forecast_order_links=[
                {
                    "tenant_id": TENANT,
                    "id": 1,
                    "forecast_id": 3,
                    "unlinked_at": None,
                    "orders": {"status": "confirmed", "quantity": 100},
                },
                # 外した結び付けは数えない
                {
                    "tenant_id": TENANT,
                    "id": 2,
                    "forecast_id": 2,
                    "unlinked_at": "2026-10-20T00:00:00+00:00",
                    "orders": {"status": "confirmed", "quantity": 100},
                },
            ],
        )
        tables["customers"] += [
            {"tenant_id": TENANT, "id": 20, "name": "株式会社顧客B", "alias": "顧客B"}
        ]

        result = service.get_coverage(_fake_db(tables), TENANT, None, TODAY)

        groups = {g["category"]: g for g in result["groups"]}
        assert [
            (m["forecast_id"], m["customer_name"], m["order_state"])
            for m in groups["closed_order_only"]["forecasts"]
        ] == [(2, "顧客A", "none"), (1, "顧客B", "none")]
        # 受注が無い以外の理由には出さない
        assert groups["no_work_date"]["forecasts"] == []
        assert groups["no_routing_process"]["forecasts"] == []

    def test_no_forecasts(self):
        result = service.get_coverage(_fake_db(_tables()), TENANT, None, TODAY)

        assert all(g["forecasts"] == [] for g in result["groups"])

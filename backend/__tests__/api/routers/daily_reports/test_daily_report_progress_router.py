"""日報の実績による受注の進捗・照合状況・③の行き先 API のテスト (Issue #490 / #542 / #740)。"""

from datetime import date
from typing import Any, cast
from unittest.mock import MagicMock, patch

import pytest
from app.dependencies import get_current_tenant_id, get_supabase_client
from app.main import app
from fastapi.testclient import TestClient

client = TestClient(app)

DAILY_REPORTS_ROUTER = "app.routers.daily_reports.progress"
ORDERS_ROUTER = "app.routers.transaction.orders.progress"
TENANT = "tenant-1"
COMPUTED_AT = "2026-10-01T03:00:00+00:00"

PROGRESS_ROW = {
    "order_id": 1000001,
    "process_routing_id": 100001,
    "sequence_order": 1,
    "process_name": "プレス",
    "good_qty": 100,
    "order_quantity": 100,
    "first_actual_date": "2026-09-10",
    "last_actual_date": "2026-09-12",
    "status": "completed",
    "completed_by": "quantity",
    "planned_end_datetime": "2026-09-12T08:00:00Z",
    "computed_at": COMPUTED_AT,
}
PROGRESS_RESPONSE = {k: v for k, v in PROGRESS_ROW.items() if k != "computed_at"}


@pytest.mark.api
class TestDailyReportProgressRouter:
    @pytest.fixture
    def mock_client(self):
        return MagicMock()

    @pytest.fixture(autouse=True)
    def override_dependency(self, mock_client):
        app.dependency_overrides[get_current_tenant_id] = lambda: TENANT
        app.dependency_overrides[get_supabase_client] = lambda: mock_client
        yield
        app.dependency_overrides = {}

    def test_order_progress_list(self, mock_client):
        with (
            patch(
                f"{DAILY_REPORTS_ROUTER}.fetch_order_progress",
                return_value=[PROGRESS_ROW],
            ) as fetch,
            patch(
                f"{DAILY_REPORTS_ROUTER}.fetch_last_computed_at",
                return_value=COMPUTED_AT,
            ),
        ):
            response = client.get(
                "/daily-reports/order-progress?order_id=1000001&order_id=1000002"
            )

        assert response.status_code == 200
        assert response.json() == {
            "computed_at": "2026-10-01T03:00:00Z",
            "items": [PROGRESS_RESPONSE],
        }
        fetch.assert_called_once_with(mock_client, TENANT, [1000001, 1000002])

    def test_order_progress_list_without_filter_returns_all(self, mock_client):
        with (
            patch(
                f"{DAILY_REPORTS_ROUTER}.fetch_order_progress", return_value=[]
            ) as fetch,
            patch(f"{DAILY_REPORTS_ROUTER}.fetch_last_computed_at", return_value=None),
        ):
            response = client.get("/daily-reports/order-progress")

        assert response.status_code == 200
        assert response.json() == {"computed_at": None, "items": []}
        fetch.assert_called_once_with(mock_client, TENANT, None)

    def test_order_progress_list_rejects_too_many_order_ids(self):
        query = "&".join(f"order_id={i}" for i in range(501))
        response = client.get(f"/daily-reports/order-progress?{query}")
        assert response.status_code == 422

    def test_unallocated_actuals(self, mock_client):
        item = {
            "id": 1,
            "entry_id": 10,
            "product_id": 100,
            "customer_id": None,
            "process_name": "プレス",
            "work_date": "2026-09-01",
            "qty": 30,
            "reason": "before_order_date",
            "computed_at": COMPUTED_AT,
            "sheet_name": "2609製造",
            "row_no": 5,
            "customer_raw": None,
            "product_raw": "ピン",
            "process_raw": "プレス",
        }
        with patch(
            f"{DAILY_REPORTS_ROUTER}.fetch_unallocated_actuals", return_value=[item]
        ) as fetch:
            response = client.get("/daily-reports/unallocated-actuals")

        assert response.status_code == 200
        assert response.json() == [
            {k: v for k, v in item.items() if k != "computed_at"}
        ]
        fetch.assert_called_once_with(
            mock_client,
            TENANT,
            product_id=None,
            customer_id=None,
            process_name=None,
            reason=None,
            since=None,
            limit=None,
        )

    def test_unallocated_actuals_filters(self, mock_client):
        with (
            patch(
                f"{DAILY_REPORTS_ROUTER}.fetch_unallocated_actuals", return_value=[]
            ) as fetch,
            patch(
                f"{DAILY_REPORTS_ROUTER}.period_start", return_value=date(2026, 8, 1)
            ) as start,
        ):
            response = client.get(
                "/daily-reports/unallocated-actuals",
                params={
                    "product_id": 100,
                    "customer_id": 10,
                    "process_name": "プレス",
                    "reason": "no_routing_process",
                    "months": 3,
                    "limit": 100,
                },
            )

        assert response.status_code == 200
        assert start.call_args.args[1] == 3
        fetch.assert_called_once_with(
            mock_client,
            TENANT,
            product_id=100,
            customer_id=10,
            process_name="プレス",
            reason="no_routing_process",
            since=date(2026, 8, 1),
            limit=100,
        )

    @pytest.mark.parametrize(
        "query", ["reason=unknown", "months=0", "months=37", "limit=1001"]
    )
    def test_unallocated_actuals_rejects_invalid_filters(self, query):
        response = client.get(f"/daily-reports/unallocated-actuals?{query}")
        assert response.status_code == 422

    # --- GET /daily-reports/coverage (Issue #542) --------------------------

    def test_coverage(self, mock_client):
        coverage = {
            "computed_at": COMPUTED_AT,
            "since": date(2026, 8, 1),
            "summary": {
                "total_qty": 100,
                "allocated_qty": 60,
                "unallocated_qty": 30,
                "unmatched_rows": 1,
                "unmatched_qty": 10,
                "unallocated": [
                    {"category": "no_routing_process", "row_count": 2, "qty": 30}
                ],
            },
            "groups": [
                {
                    "product_id": 100,
                    "product_name": "ピン",
                    "product_code": None,
                    "product_has_routings": False,
                    "process_name": "溶接",
                    "reason": "no_routing_process",
                    "category": "no_routing_process",
                    "row_count": 2,
                    "qty": 30,
                    "first_work_date": "2026-09-01",
                    "last_work_date": "2026-09-03",
                    "customer_names": ["顧客A"],
                    "other_customer_orders": [],
                    "forecasts": [],
                },
                {
                    "product_id": 100,
                    "product_name": "ピン",
                    "product_code": None,
                    "product_has_routings": True,
                    "process_name": "プレス",
                    "reason": "no_candidate_order",
                    "category": "no_order",
                    "row_count": 1,
                    "qty": 10,
                    "first_work_date": "2026-09-02",
                    "last_work_date": "2026-09-02",
                    "customer_names": ["顧客A"],
                    "other_customer_orders": [],
                    "forecasts": [
                        {
                            "forecast_id": 7,
                            "customer_id": None,
                            "customer_name": None,
                            "period_start": None,
                            "period_end": None,
                            "quantity": None,
                            "ordered_quantity": 0,
                            "order_state": "none",
                        }
                    ],
                },
            ],
        }
        with patch(
            f"{DAILY_REPORTS_ROUTER}.get_coverage", return_value=coverage
        ) as get:
            response = client.get("/daily-reports/coverage?months=3")

        assert response.status_code == 200
        body = response.json()
        assert body["computed_at"] == "2026-10-01T03:00:00Z"
        assert body["since"] == "2026-08-01"
        assert body["summary"] == coverage["summary"]
        assert body["groups"] == coverage["groups"]
        get.assert_called_once_with(mock_client, TENANT, 3)

    def test_coverage_without_months_returns_all_periods(self, mock_client):
        with patch(f"{DAILY_REPORTS_ROUTER}.get_coverage") as get:
            get.return_value = {
                "computed_at": None,
                "since": None,
                "summary": {
                    "total_qty": 0,
                    "allocated_qty": 0,
                    "unallocated_qty": 0,
                    "unmatched_rows": 0,
                    "unmatched_qty": 0,
                    "unallocated": [],
                },
                "groups": [],
            }
            response = client.get("/daily-reports/coverage")

        assert response.status_code == 200
        get.assert_called_once_with(mock_client, TENANT, None)

    # --- GET /daily-reports/unordered (Issue #740) -------------------------

    def test_unordered(self, mock_client):
        unordered = {
            "computed_at": COMPUTED_AT,
            "since": date(2026, 8, 1),
            "items": [
                {
                    "product_id": 100,
                    "product_name": "ピン",
                    "product_code": "12345",
                    "customer_id": 10,
                    "customer_name": "A",
                    "destination": "allocate_later",
                    "row_count": 2,
                    "qty": 70,
                    "first_work_date": "2026-09-25",
                    "last_work_date": "2026-09-26",
                    "processes": [
                        {"process_name": "プレス", "row_count": 1, "qty": 70},
                        {"process_name": "カシメ", "row_count": 1, "qty": 60},
                    ],
                    "product_raws": ["ピン"],
                    "customer_raws": ["A社"],
                    "open_order_count": 1,
                    "open_order_quantity": 100,
                    "last_shipped_on": None,
                    "candidate_orders": [
                        {
                            "id": 2,
                            "order_number": None,
                            "product_name": "ピン",
                            "product_code": "12345",
                            "customer_id": 10,
                            "customer_name": "A",
                            "order_date": "2026-10-02",
                            "desired_deadline": None,
                            "quantity": 100,
                            "processes": [
                                {
                                    "process_name": "プレス",
                                    "good_qty": 30,
                                    "remaining": 70,
                                }
                            ],
                        }
                    ],
                    "forecasts": [],
                },
                {
                    "product_id": 200,
                    "product_name": None,
                    "product_code": None,
                    "customer_id": None,
                    "customer_name": None,
                    "destination": "fix_report",
                    "row_count": 1,
                    "qty": 8,
                    "first_work_date": None,
                    "last_work_date": None,
                    "processes": [{"process_name": "プレス", "row_count": 1, "qty": 8}],
                    "product_raws": [],
                    "customer_raws": [],
                    "open_order_count": 0,
                    "open_order_quantity": 0,
                    "last_shipped_on": "2026-09-30",
                    "candidate_orders": [],
                    "forecasts": [],
                },
            ],
        }
        with patch(
            f"{DAILY_REPORTS_ROUTER}.get_unordered", return_value=unordered
        ) as get:
            response = client.get("/daily-reports/unordered?months=3")

        assert response.status_code == 200
        body = response.json()
        assert body["computed_at"] == "2026-10-01T03:00:00Z"
        assert body["since"] == "2026-08-01"
        # 確かめた結果の記録（#745）の無い行は review が null
        items = cast(list[dict[str, Any]], unordered["items"])
        assert body["items"] == [{**i, "review": None} for i in items]
        assert body["reviewed"] == []
        get.assert_called_once_with(mock_client, TENANT, 3)

    def test_unordered_without_months_returns_all_periods(self, mock_client):
        with patch(f"{DAILY_REPORTS_ROUTER}.get_unordered") as get:
            get.return_value = {"computed_at": None, "since": None, "items": []}
            response = client.get("/daily-reports/unordered")

        assert response.status_code == 200
        get.assert_called_once_with(mock_client, TENANT, None)

    @pytest.mark.parametrize("months", ["0", "37"])
    def test_unordered_rejects_months_out_of_range(self, mock_client, months):
        response = client.get(f"/daily-reports/unordered?months={months}")
        assert response.status_code == 422

    # --- GET /orders/{order_id}/progress -----------------------------------

    def _order_exists(self, mock_client, exists: bool):
        query = mock_client.table.return_value.select.return_value
        query.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": 1000001}] if exists else []
        )
        return query

    def test_single_order_progress(self, mock_client):
        query = self._order_exists(mock_client, True)
        with (
            patch(
                f"{ORDERS_ROUTER}.fetch_order_progress", return_value=[PROGRESS_ROW]
            ) as fetch,
            patch(f"{ORDERS_ROUTER}.fetch_last_computed_at", return_value=COMPUTED_AT),
        ):
            response = client.get("/orders/1000001/progress")

        assert response.status_code == 200
        assert response.json() == {
            "order_id": 1000001,
            "computed_at": "2026-10-01T03:00:00Z",
            "processes": [PROGRESS_RESPONSE],
        }
        mock_client.table.assert_called_with("orders")
        query.eq.assert_called_once_with("tenant_id", TENANT)
        query.eq.return_value.eq.assert_called_once_with("id", 1000001)
        fetch.assert_called_once_with(mock_client, TENANT, [1000001])

    def test_single_order_progress_returns_404_for_unknown_order(self, mock_client):
        self._order_exists(mock_client, False)
        with patch(f"{ORDERS_ROUTER}.fetch_order_progress") as fetch:
            response = client.get("/orders/999/progress")

        assert response.status_code == 404
        fetch.assert_not_called()

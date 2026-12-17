"""③で確かめた結果を記録する API のテスト (Issue #745)。"""

from unittest.mock import MagicMock, patch

import pytest
from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_supabase_client,
)
from app.main import app
from app.services.daily_report_unordered_service import UnorderedAssignmentError
from fastapi.testclient import TestClient

client = TestClient(app)

SERVICE = "app.routers.daily_reports.unordered_reviews.service"
ROLE = "app.routers.daily_reports.name_matching.get_current_user_role"
TENANT = "tenant-1"
USER = "user-1"
REVIEW_ID = "6f1c4c52-1d2e-4f8e-9d55-0a4f3c2b1a90"
RECORD = {
    "id": REVIEW_ID,
    "kind": "spare",
    "qty": 120,
    "recorded_at": "2026-12-06T05:00:00+00:00",
}
BODY = {"product_id": 100, "customer_id": None, "kind": "spare"}


@pytest.mark.api
class TestDailyReportUnorderedReviewRouter:
    @pytest.fixture
    def mock_client(self):
        return MagicMock()

    @pytest.fixture
    def role(self):
        return {"value": "order_handler"}

    @pytest.fixture(autouse=True)
    def override_dependency(self, mock_client, role):
        app.dependency_overrides[get_current_tenant_id] = lambda: TENANT
        app.dependency_overrides[get_current_user_id] = lambda: USER
        app.dependency_overrides[get_supabase_client] = lambda: mock_client
        with patch(ROLE, side_effect=lambda *_: role["value"]):
            yield
        app.dependency_overrides = {}

    def test_create(self, mock_client):
        with patch(f"{SERVICE}.add_review", return_value=RECORD) as add:
            response = client.post("/daily-reports/unordered/reviews", json=BODY)
        assert response.status_code == 201
        assert response.json() == {**RECORD, "recorded_at": "2026-12-06T05:00:00Z"}
        add.assert_called_once_with(
            mock_client, TENANT, product_id=100, customer_id=None, kind="spare"
        )

    def test_create_rejects_unknown_kind(self):
        response = client.post(
            "/daily-reports/unordered/reviews", json={**BODY, "kind": "ignored"}
        )
        assert response.status_code == 422

    def test_create_requires_editor_role(self, role):
        role["value"] = "iso_officer"
        with patch(f"{SERVICE}.add_review") as add:
            response = client.post("/daily-reports/unordered/reviews", json=BODY)
        assert response.status_code == 403
        add.assert_not_called()

    def test_create_stale_is_conflict(self):
        with patch(
            f"{SERVICE}.add_review",
            side_effect=UnorderedAssignmentError(409, "画面を更新してください"),
        ):
            response = client.post("/daily-reports/unordered/reviews", json=BODY)
        assert response.status_code == 409
        assert response.json()["detail"] == "画面を更新してください"

    def test_delete(self, mock_client):
        with patch(f"{SERVICE}.delete_review") as delete:
            response = client.delete(f"/daily-reports/unordered/reviews/{REVIEW_ID}")
        assert response.status_code == 204
        delete.assert_called_once_with(mock_client, TENANT, REVIEW_ID)

    def test_delete_not_found(self):
        with patch(
            f"{SERVICE}.delete_review",
            side_effect=UnorderedAssignmentError(404, "見つかりません"),
        ):
            response = client.delete(f"/daily-reports/unordered/reviews/{REVIEW_ID}")
        assert response.status_code == 404

    def test_delete_requires_editor_role(self, role):
        role["value"] = "iso_officer"
        with patch(f"{SERVICE}.delete_review") as delete:
            response = client.delete(f"/daily-reports/unordered/reviews/{REVIEW_ID}")
        assert response.status_code == 403
        delete.assert_not_called()

    def test_create_non_order_mark(self, mock_client):
        mark = {"id": REVIEW_ID, "product_id": 100}
        with patch(f"{SERVICE}.add_non_order_mark", return_value=mark) as add:
            response = client.post(
                "/daily-reports/unordered/non-order-products", json={"product_id": 100}
            )
        assert response.status_code == 201
        assert response.json() == mark
        add.assert_called_once_with(mock_client, TENANT, USER, 100)

    def test_create_non_order_mark_requires_editor_role(self, role):
        role["value"] = "iso_officer"
        with patch(f"{SERVICE}.add_non_order_mark") as add:
            response = client.post(
                "/daily-reports/unordered/non-order-products", json={"product_id": 100}
            )
        assert response.status_code == 403
        add.assert_not_called()

    def test_delete_non_order_mark(self, mock_client):
        with patch(f"{SERVICE}.delete_non_order_mark") as delete:
            response = client.delete(
                f"/daily-reports/unordered/non-order-products/{REVIEW_ID}"
            )
        assert response.status_code == 204
        delete.assert_called_once_with(mock_client, TENANT, REVIEW_ID)

    def test_delete_non_order_mark_not_found(self):
        with patch(
            f"{SERVICE}.delete_non_order_mark",
            side_effect=UnorderedAssignmentError(404, "見つかりません"),
        ):
            response = client.delete(
                f"/daily-reports/unordered/non-order-products/{REVIEW_ID}"
            )
        assert response.status_code == 404

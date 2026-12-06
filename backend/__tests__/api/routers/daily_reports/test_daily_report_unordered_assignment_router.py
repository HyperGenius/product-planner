"""③の行から受注に引き当てる API のテスト (Issue #742)。"""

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
from postgrest.exceptions import APIError

client = TestClient(app)

SERVICE = "app.routers.daily_reports.unordered_assignments.service"
ROLE = "app.routers.daily_reports.name_matching.get_current_user_role"
TENANT = "tenant-1"
USER = "user-1"
ASSIGNMENT_ID = "6f1c4c52-1d2e-4f8e-9d55-0a4f3c2b1a90"
RESULT = {
    "id": ASSIGNMENT_ID,
    "order_id": 2,
    "processes": [{"process_name": "カシメ", "qty": 800, "previous_qty": 100}],
}
BODY = {
    "order_id": 2,
    "product_id": 100,
    "customer_id": 10,
    "destination": "allocate_other",
}


def _api_error(code: str) -> APIError:
    return APIError({"code": code, "message": "x", "details": None, "hint": None})


@pytest.mark.api
class TestDailyReportUnorderedAssignmentRouter:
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
        with patch(f"{SERVICE}.add_assignment", return_value=RESULT) as add:
            response = client.post("/daily-reports/unordered/assignments", json=BODY)
        assert response.status_code == 201
        assert response.json() == RESULT
        add.assert_called_once_with(
            mock_client,
            TENANT,
            order_id=2,
            product_id=100,
            customer_id=10,
            destination="allocate_other",
        )

    def test_create_rejects_other_destinations(self):
        response = client.post(
            "/daily-reports/unordered/assignments",
            json={**BODY, "destination": "register"},
        )
        assert response.status_code == 422

    def test_create_requires_editor_role(self, role):
        role["value"] = "iso_officer"
        with patch(f"{SERVICE}.add_assignment") as add:
            response = client.post("/daily-reports/unordered/assignments", json=BODY)
        assert response.status_code == 403
        add.assert_not_called()

    def test_create_stale_is_conflict(self):
        with patch(
            f"{SERVICE}.add_assignment",
            side_effect=UnorderedAssignmentError(409, "画面を更新してください"),
        ):
            response = client.post("/daily-reports/unordered/assignments", json=BODY)
        assert response.status_code == 409
        assert response.json()["detail"] == "画面を更新してください"

    def test_retarget(self, mock_client):
        with patch(f"{SERVICE}.retarget_assignment", return_value=RESULT) as retarget:
            response = client.post(
                f"/daily-reports/unordered/assignments/{ASSIGNMENT_ID}/retarget",
                json={"order_id": 3},
            )
        assert response.status_code == 200
        retarget.assert_called_once_with(mock_client, TENANT, ASSIGNMENT_ID, 3)

    def test_cancel(self, mock_client):
        with patch(f"{SERVICE}.cancel_assignment", return_value=RESULT) as cancel:
            response = client.delete(
                f"/daily-reports/unordered/assignments/{ASSIGNMENT_ID}"
            )
        assert response.status_code == 200
        assert response.json() == RESULT
        cancel.assert_called_once_with(mock_client, TENANT, ASSIGNMENT_ID)

    @pytest.mark.parametrize(("code", "expected"), [("P0002", 404), ("P0001", 409)])
    def test_cancel_rpc_errors(self, code, expected):
        with patch(f"{SERVICE}.cancel_assignment", side_effect=_api_error(code)):
            response = client.delete(
                f"/daily-reports/unordered/assignments/{ASSIGNMENT_ID}"
            )
        assert response.status_code == expected
        # 生の DB の例外文言を返さない
        assert "x" not in response.json()["detail"]

    def test_cancel_requires_editor_role(self, role):
        role["value"] = "iso_officer"
        with patch(f"{SERVICE}.cancel_assignment") as cancel:
            response = client.delete(
                f"/daily-reports/unordered/assignments/{ASSIGNMENT_ID}"
            )
        assert response.status_code == 403
        cancel.assert_not_called()

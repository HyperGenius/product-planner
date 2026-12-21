# __tests__/api/routers/transaction/test_orders_deadline_risk_response.py
"""PUT /orders/{id}/deadline-risk-response（Issue #803）。"""

from unittest.mock import MagicMock

import pytest
from app.dependencies import get_current_user_id, get_order_repo, get_supabase_client
from app.main import app
from fastapi.testclient import TestClient

client = TestClient(app)


@pytest.mark.api
class TestDeadlineRiskResponse:
    @pytest.fixture
    def mock_repo(self):
        return MagicMock()

    @pytest.fixture
    def mock_supabase_client(self):
        return MagicMock()

    @pytest.fixture(autouse=True)
    def override_dependency(self, mock_repo, mock_supabase_client):
        app.dependency_overrides[get_order_repo] = lambda: mock_repo
        app.dependency_overrides[get_supabase_client] = lambda: mock_supabase_client
        app.dependency_overrides[get_current_user_id] = lambda: "test-user-id"
        yield
        app.dependency_overrides = {}

    @staticmethod
    def _set_role(mock_supabase_client, role: str):
        (
            mock_supabase_client.table.return_value.select.return_value.eq.return_value.eq.return_value.single.return_value.execute.return_value.data
        ) = {"role": role}

    def test_set_response(self, headers, mock_repo, mock_supabase_client):
        self._set_role(mock_supabase_client, "president")
        mock_repo.get_by_id.return_value = {"id": 1, "status": "confirmed"}
        mock_repo.update.return_value = {
            "id": 1,
            "status": "confirmed",
            "deadline_risk_response": "customer_negotiating",
        }

        res = client.put(
            "/orders/1/deadline-risk-response",
            json={"response": "customer_negotiating"},
            headers=headers,
        )

        assert res.status_code == 200
        assert res.json()["deadline_risk_response"] == "customer_negotiating"
        payload = mock_repo.update.call_args.args[1]
        assert payload["deadline_risk_response"] == "customer_negotiating"
        assert payload["deadline_risk_responded_at"] is not None
        # ステータスは書き換えない
        assert "status" not in payload

    def test_clear_response(self, headers, mock_repo, mock_supabase_client):
        self._set_role(mock_supabase_client, "president")
        mock_repo.get_by_id.return_value = {"id": 1}
        mock_repo.update.return_value = {"id": 1, "deadline_risk_response": None}

        res = client.put(
            "/orders/1/deadline-risk-response",
            json={"response": None},
            headers=headers,
        )

        assert res.status_code == 200
        mock_repo.update.assert_called_once_with(
            1, {"deadline_risk_response": None, "deadline_risk_responded_at": None}
        )

    def test_forbidden_for_non_president(
        self, headers, mock_repo, mock_supabase_client
    ):
        self._set_role(mock_supabase_client, "order_handler")

        res = client.put(
            "/orders/1/deadline-risk-response",
            json={"response": "acknowledged"},
            headers=headers,
        )

        assert res.status_code == 403
        mock_repo.update.assert_not_called()

    def test_invalid_value_is_422(self, headers, mock_repo, mock_supabase_client):
        self._set_role(mock_supabase_client, "president")

        res = client.put(
            "/orders/1/deadline-risk-response",
            json={"response": "done"},
            headers=headers,
        )

        assert res.status_code == 422

    def test_not_found(self, headers, mock_repo, mock_supabase_client):
        self._set_role(mock_supabase_client, "president")
        mock_repo.get_by_id.return_value = None

        res = client.put(
            "/orders/99/deadline-risk-response",
            json={"response": "acknowledged"},
            headers=headers,
        )

        assert res.status_code == 404

# __tests__/api/routers/master/test_customer_trade_flows_router.py
from unittest.mock import MagicMock

import pytest
from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_supabase_client,
)
from app.main import app
from app.routers.master import customer_trade_flows as router_module
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

client = TestClient(app)

_TENANT_ID = "11111111-1111-1111-1111-111111111111"
_FLOW_ID = "22222222-2222-2222-2222-222222222222"
_ROW = {
    "id": _FLOW_ID,
    "product_id": 10,
    "report_customer_id": 1,
    "order_customer_id": 2,
    "created_at": "2026-12-25T00:00:00+00:00",
    "products": {"name": "テスト製品", "code": "X100"},
    "report_customer": {"name": "テスト商社"},
    "order_customer": {"name": "テスト注文元"},
}
_BODY = {"product_id": 10, "report_customer_id": 1, "order_customer_id": 2}


@pytest.mark.api
class TestCustomerTradeFlowsRouter:
    """商流 API（Issue #744）"""

    @pytest.fixture(autouse=True)
    def tables(self):
        tables = {
            name: MagicMock()
            for name in ("customers", "products", "customer_trade_flows")
        }

        def found(ids):
            return lambda _column, wanted: MagicMock(
                execute=lambda: MagicMock(data=[{"id": i} for i in wanted if i in ids])
            )

        tables["customers"].select.return_value.eq.return_value.in_.side_effect = found(
            {1, 2}
        )
        tables["products"].select.return_value.eq.return_value.in_.side_effect = found(
            {10}
        )
        flows = tables["customer_trade_flows"]
        flows.insert.return_value.execute.return_value.data = [{"id": _FLOW_ID}]
        flows.select.return_value.eq.return_value.eq.return_value.execute.return_value.data = [
            _ROW
        ]
        db = MagicMock()
        db.table.side_effect = lambda name: tables[name]
        app.dependency_overrides[get_current_user_id] = lambda: "test-user-id"
        app.dependency_overrides[get_current_tenant_id] = lambda: _TENANT_ID
        app.dependency_overrides[get_supabase_client] = lambda: db
        yield tables
        app.dependency_overrides = {}

    @pytest.fixture(autouse=True)
    def set_role(self, monkeypatch):
        def _set(role: str) -> None:
            monkeypatch.setattr(
                router_module, "get_current_user_role", lambda *_args: role
            )

        _set("order_handler")
        return _set

    def test_list(self, headers, tables):
        tables[
            "customer_trade_flows"
        ].select.return_value.eq.return_value.order.return_value.order.return_value.range.return_value.execute.return_value.data = [
            _ROW
        ]
        response = client.get("/customer-trade-flows", headers=headers)
        assert response.status_code == 200
        [flow] = response.json()
        assert flow["product_code"] == "X100"
        assert flow["report_customer_name"] == "テスト商社"
        assert flow["order_customer_name"] == "テスト注文元"

    def test_create(self, headers, tables):
        response = client.post("/customer-trade-flows", json=_BODY, headers=headers)
        assert response.status_code == 201
        assert response.json()["id"] == _FLOW_ID
        tables["customer_trade_flows"].insert.assert_called_once_with(
            {"tenant_id": _TENANT_ID, "created_by": "test-user-id", **_BODY}
        )

    def test_create_duplicate_is_409(self, headers, tables):
        tables[
            "customer_trade_flows"
        ].insert.return_value.execute.side_effect = APIError(
            {"code": "23505", "message": "customer_trade_flows_key"}
        )
        response = client.post("/customer-trade-flows", json=_BODY, headers=headers)
        assert response.status_code == 409

    @pytest.mark.parametrize(
        ("change", "status"),
        [
            ({"order_customer_id": 1}, 422),
            ({"order_customer_id": 99}, 404),
            ({"product_id": 99}, 404),
        ],
    )
    def test_create_rejects_invalid_targets(self, headers, tables, change, status):
        response = client.post(
            "/customer-trade-flows", json={**_BODY, **change}, headers=headers
        )
        assert response.status_code == status
        tables["customer_trade_flows"].insert.assert_not_called()

    def test_write_forbidden_for_other_roles(self, headers, tables, set_role):
        set_role("iso_officer")
        post = client.post("/customer-trade-flows", json=_BODY, headers=headers)
        delete = client.delete(f"/customer-trade-flows/{_FLOW_ID}", headers=headers)
        assert (post.status_code, delete.status_code) == (403, 403)
        tables["customer_trade_flows"].insert.assert_not_called()
        tables["customer_trade_flows"].delete.assert_not_called()

    @pytest.mark.parametrize(("rows", "status"), [([_ROW], 204), ([], 404)])
    def test_delete(self, headers, tables, rows, status):
        tables[
            "customer_trade_flows"
        ].delete.return_value.eq.return_value.eq.return_value.execute.return_value.data = rows
        response = client.delete(f"/customer-trade-flows/{_FLOW_ID}", headers=headers)
        assert response.status_code == status

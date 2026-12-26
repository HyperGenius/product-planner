"""製造完了（推定）の根拠と修正の API のテスト (Issue #823)。"""

from unittest.mock import MagicMock

import pytest
from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_supabase_client,
)
from app.main import app
from app.routers.transaction.orders import _shared
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

pytestmark = pytest.mark.api

client = TestClient(app)


@pytest.fixture
def db():
    mock = MagicMock()
    app.dependency_overrides[get_supabase_client] = lambda: mock
    app.dependency_overrides[get_current_tenant_id] = lambda: "tenant-1"
    app.dependency_overrides[get_current_user_id] = lambda: "user-1"
    yield mock
    app.dependency_overrides.clear()


@pytest.fixture
def role(monkeypatch):
    def set_role(value):
        monkeypatch.setattr(_shared, "get_current_user_role", lambda *_: value)

    set_role("order_handler")
    return set_role


def test_reject_reassigns_to_another_order(db, role):
    db.rpc.return_value.execute.return_value.data = 7

    res = client.post("/orders/1/manufactured/reject", json={"reassign_to_order_id": 2})

    assert res.status_code == 200
    assert res.json() == {"correction_id": 7}
    db.rpc.assert_called_once_with(
        "reject_manufactured_order",
        {"p_tenant_id": "tenant-1", "p_order_id": 1, "p_reassign_to": 2},
    )


def test_cancel_correction(db, role):
    res = client.post("/orders/1/manufactured/corrections/7/cancel")

    assert res.status_code == 204
    db.rpc.assert_called_once_with(
        "cancel_manufactured_correction",
        {"p_tenant_id": "tenant-1", "p_order_id": 1, "p_correction_id": 7},
    )


def test_other_roles_cannot_correct(db, role):
    role("iso_officer")

    assert client.post("/orders/1/manufactured/reject", json={}).status_code == 403
    assert client.post("/orders/1/manufactured/corrections/7/cancel").status_code == 403
    db.rpc.assert_not_called()


@pytest.mark.parametrize(
    ("code", "expected"),
    [("42501", 403), ("P0002", 404), ("55000", 409), ("22023", 409), ("P0001", 409)],
)
def test_rpc_errors_are_mapped_without_raw_message(db, role, code, expected):
    db.rpc.return_value.execute.side_effect = APIError(
        {"code": code, "message": "manufactured correction: raw"}
    )

    res = client.post("/orders/1/manufactured/reject", json={})

    assert res.status_code == expected
    assert "raw" not in res.text

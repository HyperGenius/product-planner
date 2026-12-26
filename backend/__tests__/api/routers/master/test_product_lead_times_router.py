"""受注から完了までの実績の日数の API のテスト (Issue #824)。"""

from datetime import datetime, timedelta
from unittest.mock import MagicMock

import pytest
from app.dependencies import (
    get_current_tenant_id,
    get_current_user_id,
    get_supabase_client,
)
from app.main import app
from app.routers.master import product_lead_times as router_module
from app.utils.calendar import JST
from fastapi.testclient import TestClient

pytestmark = pytest.mark.api

client = TestClient(app)
URL = "/products/1/lead-time/orders/5"


@pytest.fixture
def db():
    mock = MagicMock()
    app.dependency_overrides[get_supabase_client] = lambda: mock
    app.dependency_overrides[get_current_tenant_id] = lambda: "tenant-1"
    app.dependency_overrides[get_current_user_id] = lambda: "user-1"
    yield mock
    app.dependency_overrides.clear()


@pytest.fixture
def saved(monkeypatch, db):
    save = MagicMock()
    monkeypatch.setattr(
        router_module.product_lead_time_service, "save_order_override", save
    )
    monkeypatch.setattr(
        router_module, "get_current_user_role", lambda *_: "order_handler"
    )
    query = db.table.return_value.select.return_value
    query.eq.return_value = query
    query.limit.return_value.execute.return_value.data = [
        {"id": 5, "order_date": "2026-10-01T00:00:00+09:00"}
    ]
    save.query = query
    return save


def test_list_route_is_not_taken_as_product_id(db, monkeypatch):
    list_items = MagicMock(return_value=[])
    monkeypatch.setattr(
        router_module.product_lead_time_service,
        "list_product_lead_times",
        list_items,
    )

    assert client.get("/products/lead-times").json() == {"items": []}
    client.get("/products/lead-times?include_stock=true")
    assert [c.args[1:] for c in list_items.call_args_list] == [
        ("tenant-1", False),
        ("tenant-1", True),
    ]


def test_override_is_saved(saved, db):
    res = client.put(URL, json={"excluded": True, "completed_on": "2026-10-20"})

    assert res.status_code == 204
    args = saved.call_args.args
    assert args[1:5] == ("tenant-1", "user-1", 5, True)
    assert args[5].isoformat() == "2026-10-20"


def test_other_roles_cannot_save(saved, monkeypatch):
    monkeypatch.setattr(
        router_module, "get_current_user_role", lambda *_: "iso_officer"
    )
    assert client.put(URL, json={"excluded": True}).status_code == 403
    saved.assert_not_called()


def test_order_of_another_product_is_not_found(saved):
    saved.query.limit.return_value.execute.return_value.data = []
    assert client.put(URL, json={"excluded": True}).status_code == 404
    saved.assert_not_called()


def test_completed_on_must_be_between_order_date_and_today(saved):
    tomorrow = (datetime.now(JST).date() + timedelta(days=1)).isoformat()
    for day in ("2026-09-30", tomorrow):
        assert client.put(URL, json={"completed_on": day}).status_code == 422
    assert client.put(URL, json={"completed_on": "2026-10-01"}).status_code == 204

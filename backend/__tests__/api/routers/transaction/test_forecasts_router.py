"""API テスト: 内示の一覧・詳細・手直し（Issue #728）・受注との結び付け（Issue #730）。"""

from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from app.dependencies import get_current_user_id, get_supabase_client
from app.main import app
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

client = TestClient(app)

ROUTER = "app.routers.transaction.forecasts"

_FORECAST = {
    "id": 10,
    "customer_id": 1,
    "product_id": 100,
    "extracted_product_name": "FILTER COMP",
    "period_start": "2026-12-01",
    "period_end": "2026-12-01",
    "quantity": 36000,
    "desired_deadline": None,
    "certainty": "forecast",
    "status": "open",
    "manually_edited_at": None,
    "source_received_at": "2026-11-01T00:00:00+00:00",
}


def _query(data):
    q = MagicMock()
    for name in (
        "select",
        "eq",
        "neq",
        "is_",
        "gte",
        "lt",
        "in_",
        "order",
        "limit",
        "range",
    ):
        getattr(q, name).return_value = q
    q.execute.return_value = MagicMock(data=data)
    return q


def _db(by_table: dict[str, list], rpc_data=None):
    db = MagicMock()
    db.table.side_effect = lambda name: _query(by_table.get(name, []))
    db.rpc.return_value.execute.return_value = MagicMock(data=rpc_data or [{"id": 10}])
    app.dependency_overrides[get_supabase_client] = lambda: db
    return db


@pytest.mark.api
class TestForecastsRouter:
    @pytest.fixture(autouse=True)
    def override_dependency(self):
        app.dependency_overrides[get_current_user_id] = lambda: "test-user-id"
        yield
        app.dependency_overrides = {}

    def test_list_adds_names_and_pending_document_value(self, headers):
        edited = {
            **_FORECAST,
            "id": 11,
            "customer_id": 2,
            "product_id": None,
            "extracted_product_name": "UNKNOWN",
            "period_start": "2026-11-01",
            "period_end": "2026-11-01",
            "quantity": 30000,
            "manually_edited_at": "2026-11-05T00:00:00+00:00",
        }
        _db(
            {
                "forecasts": [_FORECAST, edited],
                "forecast_events": [
                    {
                        "id": 1,
                        "forecast_id": 11,
                        "kind": "document_not_applied",
                        "after": {"quantity": 32000, "certainty": "forecast"},
                        "created_at": "2026-11-10T00:00:00+00:00",
                    }
                ],
                "customers": [{"id": 1, "name": "顧客A"}, {"id": 2, "name": "顧客B"}],
                "products": [{"id": 100, "name": "フィルター", "code": "FC-1"}],
            }
        )

        res = client.get("/forecasts", headers=headers)

        assert res.status_code == 200
        body = res.json()
        # 期間の早い順
        assert [f["id"] for f in body] == [11, 10]
        assert body[0]["customer_name"] == "顧客B"
        assert body[0]["product_name"] is None
        assert body[0]["pending_document"] == {
            "quantity": 32000,
            "desired_deadline": None,
            "certainty": "forecast",
            "received_at": "2026-11-10T00:00:00+00:00",
        }
        assert (body[1]["product_name"], body[1]["product_code"]) == (
            "フィルター",
            "FC-1",
        )
        assert body[1]["pending_document"] is None

    def test_detail_returns_documents_and_events_newest_first(self, headers):
        db = _db(
            {
                "forecasts": [_FORECAST],
                "forecast_events": [
                    {
                        "id": 1,
                        "forecast_id": 10,
                        "kind": "created_from_document",
                        "before": None,
                        "after": {"quantity": 36000},
                        "source_attachment_id": "a1",
                        "actor_id": None,
                        "created_at": "2026-11-01T00:00:00+00:00",
                    },
                    {
                        "id": 2,
                        "forecast_id": 10,
                        "kind": "manually_updated",
                        "before": {"quantity": 36000},
                        "after": {"quantity": 30000},
                        "source_attachment_id": None,
                        "actor_id": "user-1",
                        "created_at": "2026-11-02T00:00:00+00:00",
                    },
                ],
                "order_forecasts": [
                    {
                        "source_attachment_id": "a1",
                        "quantity": 36000,
                        "delivery_date": None,
                    }
                ],
                "order_attachments": [
                    {
                        "id": "a1",
                        "original_filename": "order.pdf",
                        "storage_path": "t/order.pdf",
                        "created_at": "2026-11-01T00:00:00+00:00",
                    }
                ],
            }
        )
        with patch(
            f"{ROUTER}.create_signed_urls",
            return_value={"t/order.pdf": "https://signed"},
        ) as signed:
            res = client.get("/forecasts/10", headers=headers)

        assert res.status_code == 200
        body = res.json()
        assert [(e["kind"], e["by_user"]) for e in body["events"]] == [
            ("manually_updated", True),
            ("created_from_document", False),
        ]
        assert body["documents"] == [
            {
                "attachment_id": "a1",
                "original_filename": "order.pdf",
                "received_at": "2026-11-01T00:00:00+00:00",
                "quantity": 36000,
                "delivery_date": None,
                "signed_url": "https://signed",
            }
        ]
        # PDF のリンクはユーザー JWT のクライアントで作る
        assert signed.call_args.args[0] is db

    def test_detail_404(self, headers):
        _db({"forecasts": []})
        assert client.get("/forecasts/10", headers=headers).status_code == 404

    def test_patch_calls_rpc_with_both_values(self, headers):
        db = _db({"forecasts": [_FORECAST]})
        with patch(f"{ROUTER}.get_current_user_role", return_value="order_handler"):
            res = client.patch(
                "/forecasts/10",
                headers=headers,
                json={"quantity": 30000, "desired_deadline": "2026-12-20"},
            )

        assert res.status_code == 200
        db.rpc.assert_called_once_with(
            "update_forecast_values",
            {
                "p_tenant_id": headers["x-tenant-id"],
                "p_forecast_id": 10,
                "p_quantity": 30000,
                "p_desired_deadline": "2026-12-20",
            },
        )

    def test_patch_clears_values_with_null(self, headers):
        db = _db({"forecasts": [_FORECAST]})
        with patch(f"{ROUTER}.get_current_user_role", return_value="president"):
            res = client.patch(
                "/forecasts/10",
                headers=headers,
                json={"quantity": None, "desired_deadline": None},
            )

        assert res.status_code == 200
        assert db.rpc.call_args.args[1]["p_quantity"] is None
        assert db.rpc.call_args.args[1]["p_desired_deadline"] is None

    @pytest.mark.parametrize(
        "body",
        [
            {"quantity": 1},  # 希望納期を省略できない
            {"quantity": -1, "desired_deadline": None},
            {"quantity": 1, "desired_deadline": "2026-02-30"},
        ],
    )
    def test_patch_rejects_invalid_body(self, headers, body):
        _db({"forecasts": [_FORECAST]})
        with patch(f"{ROUTER}.get_current_user_role", return_value="president"):
            res = client.patch("/forecasts/10", headers=headers, json=body)
        assert res.status_code == 422

    @pytest.mark.parametrize(
        ("method", "path"),
        [
            ("patch", "/forecasts/10"),
            ("post", "/forecasts/10/cancel"),
            ("post", "/forecasts/10/reopen"),
            ("post", "/forecasts/10/links"),
            ("delete", "/forecasts/10/links/5"),
        ],
    )
    def test_other_roles_cannot_change(self, headers, method, path):
        db = _db({"forecasts": [_FORECAST]})
        kwargs = (
            {}
            if method == "delete"
            else {"json": {"quantity": 1, "desired_deadline": None, "order_id": 5}}
        )
        with patch(f"{ROUTER}.get_current_user_role", return_value="iso_officer"):
            res = getattr(client, method)(path, headers=headers, **kwargs)
        assert res.status_code == 403
        db.rpc.assert_not_called()

    @pytest.mark.parametrize(
        ("path", "expected_status"),
        [("/forecasts/10/cancel", "canceled"), ("/forecasts/10/reopen", "open")],
    )
    def test_cancel_and_reopen(self, headers, path, expected_status):
        db = _db({"forecasts": [_FORECAST]})
        with patch(f"{ROUTER}.get_current_user_role", return_value="platform_admin"):
            res = client.post(path, headers=headers)

        assert res.status_code == 200
        db.rpc.assert_called_once_with(
            "set_forecast_status",
            {
                "p_tenant_id": headers["x-tenant-id"],
                "p_forecast_id": 10,
                "p_status": expected_status,
            },
        )

    def test_rpc_forbidden_is_403(self, headers):
        """API のロール判定をすり抜けても RPC がロールを確かめる。"""
        db = _db({"forecasts": [_FORECAST]})
        db.rpc.return_value.execute.side_effect = APIError(
            {"code": "42501", "message": "forecast editor role required"}
        )
        with patch(f"{ROUTER}.get_current_user_role", return_value="president"):
            res = client.post("/forecasts/10/cancel", headers=headers)
        assert res.status_code == 403

    def test_rpc_not_found_is_404(self, headers):
        db = _db({"forecasts": [_FORECAST]})
        db.rpc.return_value.execute.side_effect = APIError(
            {"code": "P0002", "message": "forecast not found"}
        )
        with patch(f"{ROUTER}.get_current_user_role", return_value="president"):
            res = client.post("/forecasts/10/cancel", headers=headers)
        assert res.status_code == 404


_LINK: dict[str, Any] = {
    "id": 1,
    "forecast_id": 10,
    "order_id": 5,
    "method": "auto",
    "rule": "customer_product_period",
    "linked_at": "2026-12-01T00:00:00+00:00",
    "orders": {
        "order_number": "R-5",
        "status": "confirmed",
        "quantity": 9000,
        "deadline_date": "2026-12-14",
    },
}


@pytest.mark.api
class TestForecastLinksRouter:
    """受注との結び付け（Issue #730）。"""

    @pytest.fixture(autouse=True)
    def override_dependency(self):
        app.dependency_overrides[get_current_user_id] = lambda: "test-user-id"
        yield
        app.dependency_overrides = {}

    def test_list_adds_ordered_quantity_and_state(self, headers):
        other = {**_FORECAST, "id": 11, "period_start": "2027-01-01"}
        canceled_order = {
            **_LINK,
            "id": 2,
            "order_id": 6,
            "orders": {**_LINK["orders"], "status": "canceled", "quantity": 99999},
        }
        _db(
            {
                "forecasts": [_FORECAST, other],
                "forecast_order_links": [_LINK, canceled_order],
            }
        )

        body = client.get("/forecasts", headers=headers).json()

        assert [(f["id"], f["ordered_quantity"], f["order_state"]) for f in body] == [
            (10, 9000, "partial"),
            (11, 0, "none"),
        ]

    def test_detail_returns_links_candidates_and_event_orders(self, headers):
        _db(
            {
                "forecasts": [_FORECAST],
                "forecast_events": [
                    {
                        "id": 1,
                        "forecast_id": 10,
                        "kind": "linked",
                        "before": None,
                        "after": {"order_id": 5, "method": "auto"},
                        "source_attachment_id": None,
                        "actor_id": None,
                        "created_at": "2026-12-01T00:00:00+00:00",
                    }
                ],
                "forecast_order_links": [_LINK],
                # 候補の受注・履歴の注文番号はどちらも orders から読む（モックは同じ行を返す）
                "orders": [
                    {
                        "id": 5,
                        "order_number": "R-5",
                        "status": "confirmed",
                        "quantity": 9000,
                        "deadline_date": "2026-12-14",
                    },
                    {
                        "id": 7,
                        "order_number": "R-7",
                        "status": "draft",
                        "quantity": 9000,
                        "deadline_date": "2027-01-10",
                    },
                    {
                        "id": 8,
                        "order_number": None,
                        "status": "draft",
                        "quantity": 9000,
                        "deadline_date": "2026-12-21",
                    },
                ],
            }
        )

        body = client.get("/forecasts/10", headers=headers).json()

        assert body["links"] == [
            {
                "order_id": 5,
                "order_no": "R-5",
                "status": "confirmed",
                "quantity": 9000,
                "desired_deadline": "2026-12-14",
                "method": "auto",
                "rule": "customer_product_period",
                "linked_at": "2026-12-01T00:00:00+00:00",
            }
        ]
        assert body["ordered_quantity"] == 9000
        # 結び付いた受注（モックでは結び付けの行の order_id=5）は候補に出さない。期間に入る受注が先
        assert [(c["order_id"], c["in_period"]) for c in body["candidate_orders"]] == [
            (8, True),
            (7, False),
        ]
        assert body["events"][0]["order_no"] == "R-5"

    def test_canceled_forecast_has_no_candidates(self, headers):
        _db(
            {
                "forecasts": [{**_FORECAST, "status": "canceled"}],
                "orders": [{"id": 7, "status": "draft", "deadline_date": None}],
            }
        )
        body = client.get("/forecasts/10", headers=headers).json()
        assert body["candidate_orders"] == []

    @pytest.mark.parametrize("method", ["manual", "created_from_forecast"])
    def test_link_calls_rpc(self, headers, method):
        db = _db({"forecasts": [_FORECAST]})
        with patch(f"{ROUTER}.get_current_user_role", return_value="order_handler"):
            res = client.post(
                "/forecasts/10/links",
                headers=headers,
                json={"order_id": 5, "method": method},
            )

        assert res.status_code == 200
        db.rpc.assert_called_once_with(
            "link_forecast_order",
            {
                "p_tenant_id": headers["x-tenant-id"],
                "p_forecast_id": 10,
                "p_order_id": 5,
                "p_method": method,
            },
        )

    def test_link_rejects_auto_method(self, headers):
        """自動の結び付けはトリガーだけが作る。"""
        db = _db({"forecasts": [_FORECAST]})
        with patch(f"{ROUTER}.get_current_user_role", return_value="order_handler"):
            res = client.post(
                "/forecasts/10/links",
                headers=headers,
                json={"order_id": 5, "method": "auto"},
            )
        assert res.status_code == 422
        db.rpc.assert_not_called()

    @pytest.mark.parametrize(
        ("code", "expected"), [("P0001", 409), ("22023", 422), ("P0002", 404)]
    )
    def test_link_rpc_errors(self, headers, code, expected):
        db = _db({"forecasts": [_FORECAST]})
        db.rpc.return_value.execute.side_effect = APIError(
            {"code": code, "message": "error"}
        )
        with patch(f"{ROUTER}.get_current_user_role", return_value="order_handler"):
            res = client.post(
                "/forecasts/10/links", headers=headers, json={"order_id": 5}
            )

        assert res.status_code == expected
        if expected == 409:
            assert res.json()["detail"]["error"] == "order_linked_to_another_forecast"

    def test_unlink_calls_rpc(self, headers):
        db = _db({"forecasts": [_FORECAST]})
        with patch(f"{ROUTER}.get_current_user_role", return_value="president"):
            res = client.delete("/forecasts/10/links/5", headers=headers)

        assert res.status_code == 200
        db.rpc.assert_called_once_with(
            "unlink_forecast_order",
            {
                "p_tenant_id": headers["x-tenant-id"],
                "p_forecast_id": 10,
                "p_order_id": 5,
            },
        )

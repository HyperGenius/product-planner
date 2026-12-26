"""
Integration テスト: 製造完了（推定）のステータス反映と修正 (Issue #823)

- 日報の再計算で外観検査が終わった注文が製造完了になり、続けて再計算しても変わらず、日報の訂正で生産中に戻ること
- 人の修正（取り消し・付け替え・元に戻す）が再計算で上書きされないこと
- RPC のロール・付け替え先の検証、推定と修正の RLS、製造完了の注文が注文書の再送で上書きされないこと

実行:
  supabase start
  cd backend && pytest __tests__/integration/test_order_manufactured.py -v --run-integration
"""

import hashlib
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import pytest
from app.services.agent_token_service import hash_agent_token
from app.services.daily_report_allocation_service import recompute_tenant_allocation
from postgrest.exceptions import APIError

pytestmark = pytest.mark.integration

PRODUCTION_SHEET = "2612製造"
INSPECTION_SHEET = "26年12月検査部門用不良率管理"


def _rows(res: Any) -> list[dict[str, Any]]:
    return cast(list[dict[str, Any]], res.data or [])


@pytest.fixture()
def fx(admin_db, auth_user_id, real_supabase_client):
    tenant_id = _rows(
        admin_db.table("tenants")
        .insert({"name": f"integration manufactured {uuid.uuid4()}"})
        .execute()
    )[0]["id"]

    def insert(table: str, row: dict[str, Any]) -> Any:
        return _rows(
            admin_db.table(table).insert({"tenant_id": tenant_id, **row}).execute()
        )[0]["id"]

    admin_db.table("organization_members").insert(
        {"user_id": auth_user_id, "tenant_id": tenant_id, "role": "order_handler"}
    ).execute()
    token_id = insert(
        "agent_tokens",
        {"name": "test agent", "token_hash": hash_agent_token(str(uuid.uuid4()))},
    )
    customer_id = insert("customers", {"name": "サンプル工業"})
    product_id = insert("products", {"name": "ピン", "code": None})
    for i, name in enumerate(("カシメ", "外観検査")):
        insert(
            "process_routings",
            {
                "product_id": product_id,
                "sequence_order": i + 1,
                "process_name": name,
                "unit_time_seconds": 1,
            },
        )
    orders = {
        label: insert(
            "orders",
            {
                "product_id": product_id,
                "customer_id": customer_id,
                "quantity": 100,
                "status": "in_progress",
                "deadline_date": deadline,
                "order_date": "2026-09-01T00:00:00+09:00",
            },
        )
        for label, deadline in (("old", "2026-10-10"), ("new", "2026-12-20"))
    }

    yield {
        "tenant_id": tenant_id,
        "token_id": token_id,
        "customer_id": customer_id,
        "product_id": product_id,
        "orders": orders,
    }

    for table in (
        "daily_report_allocation_runs",
        "daily_report_unallocated_actuals",
        "daily_report_stock_estimates",
        "order_process_progress",
        "order_manufactured_estimates",
        "order_manufactured_corrections",
        "daily_report_files",
        "agent_tokens",
        "orders",
        "process_routings",
        "products",
        "customers",
        "organization_members",
    ):
        admin_db.table(table).delete().eq("tenant_id", tenant_id).execute()
    admin_db.table("tenants").delete().eq("id", tenant_id).execute()


def _put_entries(admin_db, fx, sheet: str, rows: list[tuple[str, str, int]]) -> None:
    sha256 = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
    file_id = _rows(
        admin_db.table("daily_report_files")
        .insert(
            {
                "tenant_id": fx["tenant_id"],
                "agent_token_id": fx["token_id"],
                "sha256": sha256,
                "storage_path": f"{fx['tenant_id']}/{sha256}.xlsx",
                "original_path": "test.xlsx",
                "file_name": "test.xlsx",
                "size_bytes": 1,
                "file_modified_at": datetime.now(UTC).isoformat(),
            }
        )
        .execute()
    )[0]["id"]
    admin_db.rpc(
        "replace_daily_report_sheet_entries",
        {
            "p_tenant_id": fx["tenant_id"],
            "p_source_file_id": file_id,
            "p_sheet_name": sheet,
            "p_entries": [
                {
                    "row_no": i + 1,
                    "work_date": work_date,
                    "customer_raw": "サンプル工業",
                    "product_raw": "ピン",
                    "process_raw": process,
                    "processed_qty": qty,
                    "defect_qty": 0,
                    "good_qty": qty,
                }
                for i, (work_date, process, qty) in enumerate(rows)
            ],
        },
    ).execute()


def _seed_reports(admin_db, fx) -> None:
    _put_entries(
        admin_db,
        fx,
        PRODUCTION_SHEET,
        [("2026-09-10", "カシメ", 100), ("2026-12-01", "カシメ", 100)],
    )
    _put_entries(admin_db, fx, INSPECTION_SHEET, [("2026-12-03", "外観検査", 100)])


def _recompute(admin_db, fx) -> None:
    result = recompute_tenant_allocation(admin_db, fx["tenant_id"])
    assert result["status"] == "replaced"


def _orders(admin_db, fx) -> dict[str, tuple[str, str | None]]:
    labels = {v: k for k, v in fx["orders"].items()}
    return {
        labels[r["id"]]: (r["status"], r["manufactured_on"])
        for r in _rows(
            admin_db.table("orders")
            .select("id, status, manufactured_on")
            .eq("tenant_id", fx["tenant_id"])
            .execute()
        )
    }


MANUFACTURED = ("manufactured", "2026-12-03")
IN_PROGRESS = ("in_progress", None)


def _reject(client, fx, label: str, to: str | None = None) -> int:
    return (
        client.rpc(
            "reject_manufactured_order",
            {
                "p_tenant_id": fx["tenant_id"],
                "p_order_id": fx["orders"][label],
                "p_reassign_to": fx["orders"][to] if to else None,
            },
        )
        .execute()
        .data
    )


def _cancel(client, fx, label: str, correction_id: int) -> None:
    client.rpc(
        "cancel_manufactured_correction",
        {
            "p_tenant_id": fx["tenant_id"],
            "p_order_id": fx["orders"][label],
            "p_correction_id": correction_id,
        },
    ).execute()


class TestApply:
    def test_inspection_marks_and_unmarks_order(self, admin_db, fx):
        _seed_reports(admin_db, fx)
        for _ in range(3):
            _recompute(admin_db, fx)
            # 納期の早い old ではなく、直近のカシメが付いた new
            assert _orders(admin_db, fx) == {"old": IN_PROGRESS, "new": MANUFACTURED}

        # 日報の訂正で検査が受注数量に届かなくなった
        _put_entries(admin_db, fx, INSPECTION_SHEET, [("2026-12-03", "外観検査", 60)])
        _recompute(admin_db, fx)
        assert _orders(admin_db, fx) == {"old": IN_PROGRESS, "new": IN_PROGRESS}

    def test_shipped_order_keeps_manufactured_date(self, admin_db, fx):
        _seed_reports(admin_db, fx)
        _recompute(admin_db, fx)
        admin_db.table("orders").update({"status": "shipped"}).eq(
            "id", fx["orders"]["new"]
        ).execute()

        _recompute(admin_db, fx)

        assert _orders(admin_db, fx)["new"] == ("shipped", "2026-12-03")
        estimates = _rows(
            admin_db.table("order_manufactured_estimates")
            .select("order_id, assembly_on")
            .eq("tenant_id", fx["tenant_id"])
            .execute()
        )
        assert {
            "order_id": fx["orders"]["new"],
            "assembly_on": "2026-12-01",
        } in estimates

    def test_correction_made_during_computation_is_not_overwritten(
        self, admin_db, fx, real_supabase_client, auth_session
    ):
        _seed_reports(admin_db, fx)
        _recompute(admin_db, fx)
        computed_at = (datetime.now(UTC) + timedelta(seconds=5)).isoformat()
        _reject(real_supabase_client, fx, "new")
        # 修正より前に読み始めた計算（古い判定）が後から反映されても、生産中のまま
        admin_db.table("daily_report_allocation_runs").update(
            {"computed_at": "2026-12-20T00:00:00+00:00"}
        ).eq("tenant_id", fx["tenant_id"]).execute()
        estimate = {
            "order_id": fx["orders"]["new"],
            "manufactured_on": "2026-12-03",
            "inspection_qty": 100,
        }

        def apply(at: str) -> str:
            return (
                admin_db.rpc(
                    "apply_manufactured_orders",
                    {
                        "p_tenant_id": fx["tenant_id"],
                        "p_computed_at": at,
                        "p_estimates": [estimate],
                    },
                )
                .execute()
                .data
            )

        assert apply(computed_at) == "stale"
        assert apply("2026-12-20T00:00:00+00:00") == "applied"
        assert _orders(admin_db, fx)["new"] == IN_PROGRESS


class TestCorrections:
    def test_reassign_survives_recomputation_and_can_be_undone(
        self, admin_db, fx, real_supabase_client, auth_session
    ):
        _seed_reports(admin_db, fx)
        _recompute(admin_db, fx)

        correction_id = _reject(real_supabase_client, fx, "new", "old")
        expected = {"old": MANUFACTURED, "new": IN_PROGRESS}
        assert _orders(admin_db, fx) == expected
        _recompute(admin_db, fx)
        assert _orders(admin_db, fx) == expected

        _cancel(real_supabase_client, fx, "old", correction_id)
        expected = {"old": IN_PROGRESS, "new": MANUFACTURED}
        assert _orders(admin_db, fx) == expected
        _recompute(admin_db, fx)
        assert _orders(admin_db, fx) == expected

        with pytest.raises(APIError) as e:
            _cancel(real_supabase_client, fx, "old", correction_id)
        assert e.value.code == "P0001"

    def test_older_correction_cannot_be_undone(
        self, admin_db, fx, real_supabase_client, auth_session
    ):
        _seed_reports(admin_db, fx)
        _recompute(admin_db, fx)
        first = _reject(real_supabase_client, fx, "new", "old")
        _reject(real_supabase_client, fx, "old")

        with pytest.raises(APIError) as e:
            _cancel(real_supabase_client, fx, "new", first)
        assert e.value.code == "P0001"

    def test_target_and_status_are_validated(
        self, admin_db, fx, real_supabase_client, auth_session
    ):
        _seed_reports(admin_db, fx)
        _recompute(admin_db, fx)

        with pytest.raises(APIError) as e:
            _reject(real_supabase_client, fx, "old")
        assert e.value.code == "55000"

        admin_db.table("orders").update({"status": "shipped"}).eq(
            "id", fx["orders"]["old"]
        ).execute()
        with pytest.raises(APIError) as e:
            _reject(real_supabase_client, fx, "new", "old")
        assert e.value.code == "22023"

    def test_role_and_rls(
        self, admin_db, fx, real_supabase_client, auth_session, auth_user_id
    ):
        _seed_reports(admin_db, fx)
        _recompute(admin_db, fx)
        admin_db.table("organization_members").update({"role": "iso_officer"}).eq(
            "tenant_id", fx["tenant_id"]
        ).eq("user_id", auth_user_id).execute()

        with pytest.raises(APIError) as e:
            _reject(real_supabase_client, fx, "new")
        assert e.value.code == "42501"
        with pytest.raises(APIError) as e:
            real_supabase_client.table("order_manufactured_corrections").insert(
                {
                    "tenant_id": fx["tenant_id"],
                    "order_id": fx["orders"]["new"],
                    "manufactured_on": "2026-12-03",
                    "inspection_from": "2026-12-03",
                    "inspection_to": "2026-12-03",
                }
            ).execute()
        assert e.value.code == "42501"
        with pytest.raises(APIError):
            real_supabase_client.rpc(
                "apply_manufactured_orders",
                {
                    "p_tenant_id": fx["tenant_id"],
                    "p_computed_at": datetime.now(UTC).isoformat(),
                    "p_estimates": [],
                },
            ).execute()

        def visible() -> list:
            return _rows(
                real_supabase_client.table("order_manufactured_estimates")
                .select("order_id")
                .eq("tenant_id", fx["tenant_id"])
                .execute()
            )

        assert len(visible()) == 1
        admin_db.table("organization_members").delete().eq(
            "tenant_id", fx["tenant_id"]
        ).execute()
        assert visible() == []


def test_resent_order_document_does_not_overwrite_manufactured_order(admin_db, fx):
    _seed_reports(admin_db, fx)
    _recompute(admin_db, fx)

    result = _rows(
        admin_db.rpc(
            "upsert_order_by_dedupe_key",
            {
                "p_tenant_id": fx["tenant_id"],
                "p_customer_id": fx["customer_id"],
                "p_product_id": fx["product_id"],
                "p_quantity": 999,
                "p_deadline_date": "2026-12-20",
                "p_customer_certainty": "confirmed",
                "p_source_type": "email",
                "p_source_raw": "",
                "p_extracted_product_name": "ピン",
            },
        ).execute()
    )

    assert result == [{"order_id": fx["orders"]["new"], "action": "skipped_downgrade"}]
    assert _orders(admin_db, fx)["new"] == MANUFACTURED

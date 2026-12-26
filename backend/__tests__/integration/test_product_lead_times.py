"""
Integration テスト: 受注から完了までの実績の日数 (Issue #824)

- 日報の再計算で注文・製品・月ごとの値が残り、送品済みにした後も工程の日付が消えないこと
- 人の修正（外す・完了日を直す）が再計算で上書きされず、ロール・テナントで書き込みが制限されること
- 製品を統合しても、実績と人の修正が残す製品に引き継がれること

実行:
  supabase start
  cd backend && pytest __tests__/integration/test_product_lead_times.py -v --run-integration
"""

import hashlib
import uuid
from datetime import UTC, date, datetime
from typing import Any, cast

import pytest
from app.services import product_lead_time_service as service
from app.services.agent_token_service import hash_agent_token
from app.services.daily_report_allocation_service import recompute_tenant_allocation
from postgrest.exceptions import APIError

pytestmark = pytest.mark.integration

PRODUCTION_SHEET = "2612製造"
INSPECTION_SHEET = "26年12月検査部門用不良率管理"


def _rows(res: Any) -> list[dict[str, Any]]:
    return cast(list[dict[str, Any]], res.data or [])


@pytest.fixture()
def fx(admin_db, auth_user_id, auth_session):
    tenant_id = _rows(
        admin_db.table("tenants")
        .insert({"name": f"integration lead time {uuid.uuid4()}"})
        .execute()
    )[0]["id"]

    def insert(table: str, row: dict[str, Any]) -> Any:
        return _rows(
            admin_db.table(table).insert({"tenant_id": tenant_id, **row}).execute()
        )[0]["id"]

    admin_db.table("organization_members").insert(
        {"user_id": auth_user_id, "tenant_id": tenant_id, "role": "president"}
    ).execute()
    token_id = insert(
        "agent_tokens",
        {"name": "test agent", "token_hash": hash_agent_token(str(uuid.uuid4()))},
    )
    customer_id = insert("customers", {"name": "サンプル工業"})
    products = {}
    for label, name in (("main", "ピン"), ("other", "ピン 旧")):
        products[label] = insert("products", {"name": name, "code": None})
        for i, process in enumerate(("内職", "カシメ", "外観検査")):
            insert(
                "process_routings",
                {
                    "product_id": products[label],
                    "sequence_order": i + 1,
                    "process_name": process,
                    "unit_time_seconds": 60,
                },
            )
    order_id = insert(
        "orders",
        {
            "product_id": products["main"],
            "customer_id": customer_id,
            "quantity": 100,
            "status": "in_progress",
            "deadline_date": "2026-12-20",
            "order_date": "2026-11-20T00:00:00+09:00",
        },
    )
    _put_entries(
        admin_db, tenant_id, token_id, PRODUCTION_SHEET, "2026-12-01", "カシメ"
    )
    _put_entries(
        admin_db, tenant_id, token_id, INSPECTION_SHEET, "2026-12-03", "外観検査"
    )

    yield {"tenant_id": tenant_id, "products": products, "order_id": order_id}

    for table in (
        "daily_report_allocation_runs",
        "daily_report_unallocated_actuals",
        "daily_report_stock_estimates",
        "order_process_progress",
        "order_manufactured_estimates",
        "order_lead_times",
        "order_lead_time_overrides",
        "product_lead_times",
        "product_lead_time_stats",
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


def _put_entries(admin_db, tenant_id, token_id, sheet, work_date, process) -> None:
    sha256 = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
    file_id = _rows(
        admin_db.table("daily_report_files")
        .insert(
            {
                "tenant_id": tenant_id,
                "agent_token_id": token_id,
                "sha256": sha256,
                "storage_path": f"{tenant_id}/{sha256}.xlsx",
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
            "p_tenant_id": tenant_id,
            "p_source_file_id": file_id,
            "p_sheet_name": sheet,
            "p_entries": [
                {
                    "row_no": 1,
                    "work_date": work_date,
                    "customer_raw": "サンプル工業",
                    "product_raw": "ピン",
                    "process_raw": process,
                    "processed_qty": 100,
                    "defect_qty": 0,
                    "good_qty": 100,
                }
            ],
        },
    ).execute()


def _recompute(admin_db, fx) -> None:
    assert recompute_tenant_allocation(admin_db, fx["tenant_id"])["status"] == (
        "replaced"
    )


def _detail(client, fx, label="main") -> dict[str, Any]:
    return service.get_product_lead_time(client, fx["tenant_id"], fx["products"][label])


def _summary(detail: dict[str, Any], includes_stock=False) -> dict[str, Any]:
    return next(s for s in detail["summaries"] if s["includes_stock"] is includes_stock)


def _save(client, fx, user_id, excluded=False, completed_on=None) -> None:
    service.save_order_override(
        client, fx["tenant_id"], user_id, fx["order_id"], excluded, completed_on
    )


def test_values_are_stored_and_survive_shipping(admin_db, fx, real_supabase_client):
    _recompute(admin_db, fx)

    before = _detail(real_supabase_client, fx)
    summary = _summary(before)
    assert (summary["basis"], summary["days"]) == ("actual", 13)
    assert summary["manufactured_count"] == 1
    # 60秒 × 3工程 × 100個 = 5時間 → 1日分の作業を暦日で切り上げ
    assert (summary["routing_days"], summary["routing_quantity"]) == (1, 100)
    [order] = before["orders"]
    assert (order["lead_days"], order["process_days"]) == (13, 2)
    assert order["next_process_name"] == "カシメ"
    assert order["next_process_days"] == 11
    assert order["is_pending"] is False
    months = {(s["segment"], s["month"]) for s in before["stats"]}
    assert ("order_to_completion", "2026-12-01") in months
    assert ("assembly_to_inspection", None) in months
    listed = service.list_product_lead_times(
        real_supabase_client, fx["tenant_id"], False
    )
    assert fx["products"]["main"] in {r["product_id"] for r in listed}

    admin_db.table("orders").update({"status": "shipped"}).eq(
        "id", fx["order_id"]
    ).execute()
    for _ in range(2):
        _recompute(admin_db, fx)
        assert _detail(real_supabase_client, fx)["orders"] == before["orders"]


def test_override_survives_recomputation(
    admin_db, fx, real_supabase_client, auth_user_id
):
    _recompute(admin_db, fx)
    _save(real_supabase_client, fx, auth_user_id, completed_on=date(2026, 12, 10))
    [order] = _detail(real_supabase_client, fx)["orders"]
    assert (order["is_pending"], order["lead_days"]) == (True, 13)

    for _ in range(2):
        _recompute(admin_db, fx)
        detail = _detail(real_supabase_client, fx)
        [order] = detail["orders"]
        assert (order["is_pending"], order["source"]) == (False, "corrected")
        assert _summary(detail)["days"] == 20

    _save(real_supabase_client, fx, auth_user_id, excluded=True)
    _recompute(admin_db, fx)
    detail = _detail(real_supabase_client, fx)
    assert detail["orders"][0]["excluded"] is True
    assert _summary(detail)["order_count"] == 0

    # 元に戻すと計算の値に戻る
    _save(real_supabase_client, fx, auth_user_id)
    assert _detail(real_supabase_client, fx)["orders"][0]["is_pending"] is True
    _recompute(admin_db, fx)
    assert _summary(_detail(real_supabase_client, fx))["days"] == 13


def test_merged_product_keeps_records_and_overrides(
    admin_db, fx, real_supabase_client, auth_user_id
):
    _recompute(admin_db, fx)
    _save(real_supabase_client, fx, auth_user_id, completed_on=date(2026, 12, 10))

    real_supabase_client.rpc(
        "merge_products",
        {
            "p_tenant_id": fx["tenant_id"],
            "p_keep_product_id": fx["products"]["other"],
            "p_merge_product_ids": [fx["products"]["main"]],
        },
    ).execute()

    # 統合の直後から、注文と人の修正は残す製品のものになる
    [order] = _detail(real_supabase_client, fx, "other")["orders"]
    assert order["corrected_completed_on"] == "2026-12-10"
    _recompute(admin_db, fx)
    detail = _detail(real_supabase_client, fx, "other")
    assert _summary(detail)["days"] == 20
    assert any(s["month"] == "2026-12-01" for s in detail["stats"])


def test_roles_and_rls(admin_db, fx, real_supabase_client, auth_user_id):
    _recompute(admin_db, fx)
    with pytest.raises(APIError) as e:
        real_supabase_client.rpc(
            "replace_product_lead_times",
            {
                "p_tenant_id": fx["tenant_id"],
                "p_computed_at": datetime.now(UTC).isoformat(),
                "p_orders": [],
                "p_products": [],
                "p_stats": [],
            },
        ).execute()
    assert e.value.code == "42501"

    # 別のテナントの注文には修正を付けられない
    other = _rows(admin_db.table("tenants").insert({"name": "other"}).execute())[0]
    try:
        admin_db.table("organization_members").insert(
            {"user_id": auth_user_id, "tenant_id": other["id"], "role": "president"}
        ).execute()
        with pytest.raises(APIError) as e:
            service.save_order_override(
                real_supabase_client,
                other["id"],
                auth_user_id,
                fx["order_id"],
                True,
                None,
            )
        assert e.value.code == "42501"
    finally:
        admin_db.table("organization_members").delete().eq(
            "tenant_id", other["id"]
        ).execute()
        admin_db.table("tenants").delete().eq("id", other["id"]).execute()

    admin_db.table("organization_members").update({"role": "iso_officer"}).eq(
        "tenant_id", fx["tenant_id"]
    ).execute()
    with pytest.raises(APIError) as e:
        _save(real_supabase_client, fx, auth_user_id, excluded=True)
    assert e.value.code == "42501"

    admin_db.table("organization_members").delete().eq(
        "tenant_id", fx["tenant_id"]
    ).execute()
    detail = _detail(real_supabase_client, fx)
    assert (detail["summaries"], detail["stats"], detail["orders"]) == ([], [], [])

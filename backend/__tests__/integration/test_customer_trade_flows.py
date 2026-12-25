"""
Integration テスト: 商流 customer_trade_flows (Issue #744)

以下は実際の Postgres (RLS込み) でしか検証できないため integration tier に置く。
- API の一覧・登録・削除がユーザー JWT（RLS）で通り、顧客を指す2つの FK の結合が解決できること
- 編集できないロール・所属しないテナントでは RLS で書き込めないこと
- 顧客・製品の統合で付け替わり、同じ組み合わせ・同じ顧客どうしになる行は消えること

実行:
  supabase start
  cd backend && pytest __tests__/integration/test_customer_trade_flows.py -v --run-integration
"""

import uuid
from typing import Any, cast

import pytest
from app.models.master import CustomerTradeFlowCreateSchema
from app.routers.master.customer_trade_flows import (
    create_customer_trade_flow,
    delete_customer_trade_flow,
    list_customer_trade_flows,
)
from app.services.daily_report_allocation_service import load_trade_flows
from fastapi import HTTPException
from postgrest.exceptions import APIError

pytestmark = pytest.mark.integration


def _rows(res) -> list[dict[str, Any]]:
    return cast(list[dict[str, Any]], res.data)


def _insert(admin_db, table: str, values):
    return _rows(admin_db.table(table).insert(values).execute())


@pytest.fixture()
def tenants(admin_db, auth_user_id):
    """ログインユーザーが president として所属する own と、所属しない other。"""
    result: dict[str, dict[str, Any]] = {}
    for key in ("own", "other"):
        tid = _insert(
            admin_db, "tenants", {"name": f"integration trade flows {uuid.uuid4()}"}
        )[0]["id"]
        customers = _insert(
            admin_db,
            "customers",
            [{"tenant_id": tid, "name": f"顧客{n}"} for n in "ABCD"],
        )
        products = _insert(
            admin_db,
            "products",
            [{"tenant_id": tid, "name": f"製品{n}", "code": n} for n in "XY"],
        )
        result[key] = {
            "id": tid,
            "c": [c["id"] for c in customers],
            "p": [p["id"] for p in products],
        }
    _insert(
        admin_db,
        "organization_members",
        {
            "user_id": auth_user_id,
            "tenant_id": result["own"]["id"],
            "role": "president",
        },
    )
    yield result
    for tenant in result.values():
        tid = tenant["id"]
        for table in (
            "customer_trade_flows",
            "customer_merge_log",
            "products",
            "customers",
            "organization_members",
        ):
            admin_db.table(table).delete().eq("tenant_id", tid).execute()
        admin_db.table("tenants").delete().eq("id", tid).execute()


def _flow(tenant, product: int, report: int, order: int) -> dict[str, Any]:
    return {
        "tenant_id": tenant["id"],
        "product_id": tenant["p"][product],
        "report_customer_id": tenant["c"][report],
        "order_customer_id": tenant["c"][order],
    }


def _flows(db, tenant) -> set[tuple[int, int, int]]:
    """(製品, 日報の顧客先, 受注の顧客) を、作った順の番号で返す。"""
    return {
        (
            tenant["p"].index(f.product_id),
            tenant["c"].index(f.report_customer_id),
            tenant["c"].index(f.order_customer_id),
        )
        for f in load_trade_flows(db, tenant["id"])
    }


class TestCustomerTradeFlows:
    def test_create_list_delete_with_user_jwt(
        self, real_supabase_client, auth_user_id, tenants
    ):
        own = tenants["own"]
        db = real_supabase_client
        body = CustomerTradeFlowCreateSchema(
            product_id=own["p"][0],
            report_customer_id=own["c"][0],
            order_customer_id=own["c"][1],
        )
        created = create_customer_trade_flow(body, own["id"], auth_user_id, db)
        assert created["product_name"] == "製品X"
        assert created["report_customer_name"] == "顧客A"
        assert created["order_customer_name"] == "顧客B"
        assert list_customer_trade_flows(own["id"], db) == [created]
        assert _flows(db, own) == {(0, 0, 1)}

        with pytest.raises(HTTPException) as exc:
            create_customer_trade_flow(body, own["id"], auth_user_id, db)
        assert exc.value.status_code == 409

        delete_customer_trade_flow(created["id"], own["id"], auth_user_id, db)
        assert _flows(db, own) == set()

    def test_rls_blocks_other_roles_and_tenants(
        self, admin_db, real_supabase_client, auth_user_id, tenants
    ):
        own, other = tenants["own"], tenants["other"]
        _insert(
            admin_db,
            "customer_trade_flows",
            [_flow(own, 0, 0, 1), _flow(other, 0, 0, 1)],
        )
        admin_db.table("organization_members").update({"role": "iso_officer"}).eq(
            "tenant_id", own["id"]
        ).eq("user_id", auth_user_id).execute()

        for tenant in (own, other):
            with pytest.raises(APIError):
                real_supabase_client.table("customer_trade_flows").insert(
                    {**_flow(tenant, 1, 0, 1), "created_by": auth_user_id}
                ).execute()
            real_supabase_client.table("customer_trade_flows").delete().eq(
                "tenant_id", tenant["id"]
            ).execute()
            assert _flows(admin_db, tenant) == {(0, 0, 1)}
        # 参照は所属するテナントの行だけ
        assert _flows(real_supabase_client, own) == {(0, 0, 1)}
        assert _flows(real_supabase_client, other) == set()

    def test_merge_customers_repoints(self, admin_db, real_supabase_client, tenants):
        own, other = tenants["own"], tenants["other"]
        _insert(
            admin_db,
            "customer_trade_flows",
            [
                _flow(own, 0, 0, 1),  # そのまま
                _flow(own, 0, 2, 1),  # C → A: 上と同じになるので消える
                _flow(own, 1, 2, 1),  # C → A
                _flow(own, 1, 3, 2),  # 受注側の C → A
                _flow(own, 0, 0, 2),  # A どうしになるので消える
                _flow(other, 0, 2, 1),
            ],
        )
        real_supabase_client.rpc(
            "merge_customers",
            {
                "p_tenant_id": own["id"],
                "p_keep_customer_id": own["c"][0],
                "p_merge_customer_ids": [own["c"][2]],
            },
        ).execute()
        assert _flows(admin_db, own) == {(0, 0, 1), (1, 0, 1), (1, 3, 0)}
        assert _flows(admin_db, other) == {(0, 2, 1)}

    def test_merge_products_repoints(self, admin_db, real_supabase_client, tenants):
        own = tenants["own"]
        _insert(
            admin_db,
            "customer_trade_flows",
            [_flow(own, 0, 0, 1), _flow(own, 1, 0, 1), _flow(own, 1, 2, 1)],
        )
        real_supabase_client.rpc(
            "merge_products",
            {
                "p_tenant_id": own["id"],
                "p_keep_product_id": own["p"][0],
                "p_merge_product_ids": [own["p"][1]],
            },
        ).execute()
        assert _flows(admin_db, own) == {(0, 0, 1), (0, 2, 1)}

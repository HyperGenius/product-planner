"""
Integration テスト: ③で確かめた結果の記録 (Issue #745)

`record_daily_report_unordered_review` が (製品, 日報の顧客先) ごとに1件の記録を作り、同じ行の記録は書き換えること
（日報の顧客先が照合できていない NULL も1つの値として扱う）、取り消し（DELETE）がユーザー JWT（RLS）で通ることを確かめる。
あわせて ③ の参照（`get_unordered()`）が記録を読むクエリが実 DB の列で通ることを確かめる。

実行:
  supabase start
  cd backend && pytest __tests__/integration/test_daily_report_unordered_reviews.py -v --run-integration
"""

import uuid
from typing import Any, cast

import pytest
from app.services.daily_report_unordered_service import delete_review, get_unordered

pytestmark = pytest.mark.integration


def _rows(result: Any) -> list[dict[str, Any]]:
    return cast(list[dict[str, Any]], result.data or [])


def _one(result: Any) -> dict[str, Any]:
    data = result.data
    return cast(dict[str, Any], data[0] if isinstance(data, list) else data)


@pytest.fixture()
def fixture(admin_db, auth_user_id):
    tenant_id = _rows(
        admin_db.table("tenants")
        .insert({"name": f"integration unordered reviews {uuid.uuid4()}"})
        .execute()
    )[0]["id"]
    admin_db.table("organization_members").insert(
        {"user_id": auth_user_id, "tenant_id": tenant_id, "role": "order_handler"}
    ).execute()
    customer_id = _rows(
        admin_db.table("customers")
        .insert({"tenant_id": tenant_id, "name": "integration review customer"})
        .execute()
    )[0]["id"]
    product_id = _rows(
        admin_db.table("products")
        .insert({"tenant_id": tenant_id, "name": "integration collar", "code": "745"})
        .execute()
    )[0]["id"]

    yield {
        "tenant_id": tenant_id,
        "customer_id": customer_id,
        "product_id": product_id,
    }

    admin_db.table("daily_report_unordered_reviews").delete().eq(
        "tenant_id", tenant_id
    ).execute()
    admin_db.table("products").delete().eq("tenant_id", tenant_id).execute()
    admin_db.table("customers").delete().eq("tenant_id", tenant_id).execute()
    admin_db.table("organization_members").delete().eq("user_id", auth_user_id).eq(
        "tenant_id", tenant_id
    ).execute()
    admin_db.table("tenants").delete().eq("id", tenant_id).execute()


def _record(client, fx, customer_id, kind, qty) -> dict[str, Any]:
    return _one(
        client.rpc(
            "record_daily_report_unordered_review",
            {
                "p_tenant_id": fx["tenant_id"],
                "p_product_id": fx["product_id"],
                "p_customer_id": customer_id,
                "p_kind": kind,
                "p_qty": qty,
            },
        ).execute()
    )


class TestUnorderedReviews:
    def test_record_rewrites_same_row(
        self, real_supabase_client, fixture, admin_db, auth_user_id
    ):
        first = _record(
            real_supabase_client, fixture, fixture["customer_id"], "spare", 100
        )
        assert (first["kind"], first["qty"]) == ("spare", 100)
        assert first["recorded_by"] == auth_user_id

        # 数量が増えてまた確かめたら同じ行を書き換える
        again = _record(
            real_supabase_client, fixture, fixture["customer_id"], "speculative", 150
        )
        assert again["id"] == first["id"]
        assert (again["kind"], again["qty"]) == ("speculative", 150)

        # 日報の顧客先が照合できていない行（NULL）は別の行で、NULL どうしは同じ行
        unmatched = _record(real_supabase_client, fixture, None, "speculative", 10)
        assert unmatched["id"] != first["id"]
        assert (
            _record(real_supabase_client, fixture, None, "spare", 20)["id"]
            == (unmatched["id"])
        )

        rows = _rows(
            admin_db.table("daily_report_unordered_reviews")
            .select("id")
            .eq("tenant_id", fixture["tenant_id"])
            .execute()
        )
        assert len(rows) == 2

    def test_delete_and_get_unordered(self, real_supabase_client, fixture):
        review = _record(
            real_supabase_client, fixture, fixture["customer_id"], "spare", 100
        )
        # 記録を読むクエリが実 DB の列で通る（③の行が無いので reviewed には出ない）
        result = get_unordered(real_supabase_client, fixture["tenant_id"], months=3)
        assert result["items"] == []
        assert result["reviewed"] == []

        delete_review(real_supabase_client, fixture["tenant_id"], review["id"])
        assert (
            _rows(
                real_supabase_client.table("daily_report_unordered_reviews")
                .select("id")
                .eq("tenant_id", fixture["tenant_id"])
                .execute()
            )
            == []
        )

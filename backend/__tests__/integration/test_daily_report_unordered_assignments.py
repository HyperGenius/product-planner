"""
Integration テスト: ③の行から受注に引き当てる RPC (Issue #742)

`add_daily_report_unordered_assignment` が作り置きの引き当て（#624 `daily_report_stock_assignments`）に**加算**し、
`cancel_daily_report_unordered_assignment` が足した分だけ減らす（足す前の数に戻る）こと、引き当て先の変更
（`p_replaces`）が取り消しと引き当てを1回で行うことを、ユーザー JWT（RLS）で確かめる。
あわせて ③ の参照（`get_unordered()`）のクエリが実 DB の列で通ることを確かめる。

実行:
  supabase start
  cd backend && pytest __tests__/integration/test_daily_report_unordered_assignments.py -v --run-integration
"""

import uuid
from typing import Any, cast

import pytest
from app.services.daily_report_unordered_service import get_unordered
from postgrest.exceptions import APIError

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
        .insert({"name": f"integration unordered assignments {uuid.uuid4()}"})
        .execute()
    )[0]["id"]
    admin_db.table("organization_members").insert(
        {"user_id": auth_user_id, "tenant_id": tenant_id, "role": "order_handler"}
    ).execute()
    customer_id = _rows(
        admin_db.table("customers")
        .insert({"tenant_id": tenant_id, "name": "integration unordered customer"})
        .execute()
    )[0]["id"]
    product_id = _rows(
        admin_db.table("products")
        .insert({"tenant_id": tenant_id, "name": "integration pin", "code": "742"})
        .execute()
    )[0]["id"]
    order_ids = [
        _rows(
            admin_db.table("orders")
            .insert(
                {
                    "tenant_id": tenant_id,
                    "customer_id": customer_id,
                    "product_id": product_id,
                    "quantity": 2000,
                    "status": "confirmed",
                    "deadline_date": f"2026-12-{10 + i}",
                }
            )
            .execute()
        )[0]["id"]
        for i in range(2)
    ]

    yield {
        "tenant_id": tenant_id,
        "customer_id": customer_id,
        "product_id": product_id,
        "order_ids": order_ids,
    }

    admin_db.table("daily_report_unordered_assignments").delete().eq(
        "tenant_id", tenant_id
    ).execute()
    admin_db.table("daily_report_stock_assignments").delete().eq(
        "tenant_id", tenant_id
    ).execute()
    admin_db.table("orders").delete().eq("tenant_id", tenant_id).execute()
    admin_db.table("products").delete().eq("tenant_id", tenant_id).execute()
    admin_db.table("customers").delete().eq("tenant_id", tenant_id).execute()
    admin_db.table("organization_members").delete().eq("user_id", auth_user_id).eq(
        "tenant_id", tenant_id
    ).execute()
    admin_db.table("tenants").delete().eq("id", tenant_id).execute()


def _add(client, fx, order_id, processes, replaces=None) -> dict[str, Any]:
    return _one(
        client.rpc(
            "add_daily_report_unordered_assignment",
            {
                "p_tenant_id": fx["tenant_id"],
                "p_order_id": order_id,
                "p_customer_id": fx["customer_id"],
                "p_destination": "allocate_other",
                "p_processes": processes,
                "p_product_raws": ["ピン"],
                "p_customer_raws": ["A社"],
                "p_first_work_date": "2026-11-01",
                "p_last_work_date": "2026-11-20",
                "p_row_count": 3,
                "p_replaces": replaces,
            },
        ).execute()
    )


def _cancel(client, fx, assignment_id) -> dict[str, Any]:
    return _one(
        client.rpc(
            "cancel_daily_report_unordered_assignment",
            {"p_tenant_id": fx["tenant_id"], "p_id": assignment_id},
        ).execute()
    )


def _stock(admin_db, fx, order_id) -> dict[str, int]:
    rows = _rows(
        admin_db.table("daily_report_stock_assignments")
        .select("process_name, qty")
        .eq("tenant_id", fx["tenant_id"])
        .eq("order_id", order_id)
        .execute()
    )
    return {r["process_name"]: r["qty"] for r in rows}


class TestUnorderedAssignmentRpc:
    def test_add_accumulates_and_cancel_restores(
        self, real_supabase_client, auth_session, admin_db, fixture
    ):
        order_id = fixture["order_ids"][0]
        # 受注詳細で登録済みの引き当て
        admin_db.table("daily_report_stock_assignments").insert(
            {
                "tenant_id": fixture["tenant_id"],
                "order_id": order_id,
                "process_name": "カシメ",
                "qty": 100,
                "assigned_on": "2026-11-01",
                "updated_by": auth_session.user.id,
            }
        ).execute()

        first = _add(
            real_supabase_client,
            fixture,
            order_id,
            [
                {"process_name": "カシメ", "qty": 800},
                {"process_name": "仕上げ", "qty": 700},
            ],
        )
        assert first["processes"] == [
            {"process_name": "カシメ", "qty": 800, "previous_qty": 100},
            {"process_name": "仕上げ", "qty": 700, "previous_qty": 0},
        ]
        assert first["created_by"] == auth_session.user.id
        assert first["customer_raws"] == ["A社"]
        assert _stock(admin_db, fixture, order_id) == {"カシメ": 900, "仕上げ": 700}

        # 足りない工程の日報が後で来たら、もう一度引き当てる（前の引き当ては消えない）
        second = _add(
            real_supabase_client,
            fixture,
            order_id,
            [{"process_name": "仕上げ", "qty": 200}],
        )
        assert second["processes"][0]["previous_qty"] == 700
        assert _stock(admin_db, fixture, order_id) == {"カシメ": 900, "仕上げ": 900}

        # 元に戻すと足した分だけ減る
        canceled = _cancel(real_supabase_client, fixture, first["id"])
        assert canceled["canceled_at"] is not None
        assert _stock(admin_db, fixture, order_id) == {"カシメ": 100, "仕上げ": 200}
        _cancel(real_supabase_client, fixture, second["id"])
        assert _stock(admin_db, fixture, order_id) == {"カシメ": 100}

        # 取り消し済みはもう一度取り消せない
        with pytest.raises(APIError) as exc:
            _cancel(real_supabase_client, fixture, first["id"])
        assert exc.value.code == "P0001"

    def test_retarget_moves_to_other_order(
        self, real_supabase_client, admin_db, fixture
    ):
        old_order, new_order = fixture["order_ids"]
        first = _add(
            real_supabase_client,
            fixture,
            old_order,
            [{"process_name": "カシメ", "qty": 500}],
        )
        moved = _add(
            real_supabase_client,
            fixture,
            new_order,
            [{"process_name": "カシメ", "qty": 400}],
            replaces=first["id"],
        )
        assert _stock(admin_db, fixture, old_order) == {}
        assert _stock(admin_db, fixture, new_order) == {"カシメ": 400}
        old = _rows(
            admin_db.table("daily_report_unordered_assignments")
            .select("canceled_at, replaced_by")
            .eq("id", first["id"])
            .execute()
        )[0]
        assert old["canceled_at"] is not None
        assert old["replaced_by"] == moved["id"]

    def test_rejects_invalid_quantities_and_unknown_assignment(
        self, real_supabase_client, admin_db, fixture
    ):
        order_id = fixture["order_ids"][0]
        with pytest.raises(APIError) as exc:
            _add(
                real_supabase_client,
                fixture,
                order_id,
                [{"process_name": "カシメ", "qty": 0}],
            )
        assert exc.value.code == "22023"
        assert _stock(admin_db, fixture, order_id) == {}
        with pytest.raises(APIError) as exc:
            _cancel(real_supabase_client, fixture, str(uuid.uuid4()))
        assert exc.value.code == "P0002"

    def test_get_unordered_lists_recent_assignment(self, real_supabase_client, fixture):
        """③の参照のクエリ（列・並び・期間）が実 DB で通り、反映待ちの引き当てが並ぶ。"""
        order_id = fixture["order_ids"][0]
        added = _add(
            real_supabase_client,
            fixture,
            order_id,
            [{"process_name": "カシメ", "qty": 300}],
        )
        result = get_unordered(real_supabase_client, fixture["tenant_id"], months=3)
        assert result["items"] == []
        [assignment] = result["assignments"]
        assert assignment["id"] == added["id"]
        # 一度も割り付けを計算していないテナントでは反映待ち
        assert assignment["status"] == "pending"
        assert assignment["customer_name"] == "integration unordered customer"
        assert assignment["order"]["id"] == order_id

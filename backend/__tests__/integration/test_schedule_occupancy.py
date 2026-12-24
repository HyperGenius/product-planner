"""
Integration テスト: 終わった工程・送品済みの受注の予定を設備の空きとして扱う（Issue #811）

受注のステータスでの絞り込み（PostgREST の `orders!inner`）と進捗との突き合わせは unit のモックでは
確かめられないため integration tier に置く。

実行:
  supabase start
  cd backend && pytest __tests__/integration/test_schedule_occupancy.py -v --run-integration
"""

from datetime import datetime
from typing import Any, cast

import pytest
from app.repositories.supa_infra.master.product_repo import ProductRepository
from app.repositories.supa_infra.transaction.schedule_repo import ScheduleRepository
from app.scheduler_logic import schedule_order

# 2026-11-02 は月曜日。受注Aの予定は木曜の終日
START = datetime.fromisoformat("2026-11-02T09:00:00+09:00")
BUSY_START = "2026-11-05T09:00:00+09:00"
BUSY_END = "2026-11-05T17:00:00+09:00"
# 所要 22 時間。木曜が使用中なら月〜水の空き（21 時間）に収まらず、末尾へ追加される
QUANTITY = 22


def _insert(admin_db, table: str, values: dict[str, Any]) -> dict[str, Any]:
    return cast(
        list[dict[str, Any]], admin_db.table(table).insert(values).execute().data
    )[0]


@pytest.fixture()
def seeded(admin_db):
    """設備1台のグループを使う工程と、その設備を木曜に使う受注A"""
    tenant_id = _insert(
        admin_db, "tenants", {"name": "integration test schedule occupancy"}
    )["id"]
    product_id = _insert(
        admin_db, "products", {"tenant_id": tenant_id, "name": "ピン", "code": None}
    )["id"]
    # 設備の INSERT トリガーが1台グループを作る（#512）
    equipment_id = _insert(
        admin_db, "equipments", {"tenant_id": tenant_id, "name": "プレス機"}
    )["id"]
    group_id = (
        admin_db.table("equipment_group_members")
        .select("equipment_group_id")
        .eq("equipment_id", equipment_id)
        .execute()
        .data[0]["equipment_group_id"]
    )
    routing_id = _insert(
        admin_db,
        "process_routings",
        {
            "tenant_id": tenant_id,
            "product_id": product_id,
            "sequence_order": 1,
            "process_name": "プレス",
            "unit_time_seconds": "3600",
            "equipment_group_id": group_id,
            "is_confirmed": True,
        },
    )["id"]
    order_id = _insert(
        admin_db,
        "orders",
        {
            "tenant_id": tenant_id,
            "product_id": product_id,
            "quantity": 7,
            "status": "confirmed",
            "order_date": "2026-10-01T00:00:00+09:00",
        },
    )["id"]
    _insert(
        admin_db,
        "production_schedules",
        {
            "tenant_id": tenant_id,
            "order_id": order_id,
            "process_routing_id": routing_id,
            "equipment_id": equipment_id,
            "start_datetime": BUSY_START,
            "end_datetime": BUSY_END,
        },
    )

    yield {
        "tenant_id": tenant_id,
        "product_id": product_id,
        "equipment_id": equipment_id,
        "routing_id": routing_id,
        "order_id": order_id,
    }

    for table in (
        "production_schedules",
        "orders",
        "process_routings",
        "products",
        "equipments",
        "equipment_groups",
    ):
        admin_db.table(table).delete().eq("tenant_id", tenant_id).execute()
    admin_db.table("tenants").delete().eq("id", tenant_id).execute()


def _set_progress(admin_db, seeded, status: str) -> None:
    _insert(
        admin_db,
        "order_process_progress",
        {
            "tenant_id": seeded["tenant_id"],
            "order_id": seeded["order_id"],
            "process_routing_id": seeded["routing_id"],
            "good_qty": 7 if status == "completed" else 0,
            "status": status,
            "completed_by": "quantity" if status == "completed" else None,
            "computed_at": "2026-11-01T00:00:00+09:00",
        },
    )


def _simulate_start(admin_db, seeded) -> datetime:
    result = schedule_order(
        order_id=None,
        product_id=seeded["product_id"],
        quantity=QUANTITY,
        product_repo=ProductRepository(admin_db),
        schedule_repo=ScheduleRepository(admin_db),
        tenant_id=seeded["tenant_id"],
        start_time=START,
        dry_run=True,
    )
    return datetime.fromisoformat(result[0]["start_datetime"])


def _is_occupied(admin_db, seeded) -> bool:
    """空きの計算と末尾への追加の両方が同じ判断をすることも確かめる"""
    repo = ScheduleRepository(admin_db)
    existing = repo.get_schedules_by_equipment(
        seeded["equipment_id"], START, datetime.fromisoformat(BUSY_END)
    )
    last_end = repo.get_last_end_time(seeded["equipment_id"])
    assert bool(existing) == (last_end is not None)
    if last_end is not None:
        assert last_end == datetime.fromisoformat(BUSY_END)
    return bool(existing)


@pytest.mark.integration
class TestScheduleOccupancy:
    @pytest.mark.parametrize("progress", [None, "not_started", "in_progress"])
    def test_unfinished_process_occupies(self, admin_db, seeded, progress):
        """未完了の工程、進捗の行が無い工程は使用中のまま"""
        if progress:
            _set_progress(admin_db, seeded, progress)

        assert _is_occupied(admin_db, seeded)
        assert _simulate_start(admin_db, seeded) > datetime.fromisoformat(BUSY_END)

    def test_completed_process_is_free(self, admin_db, seeded):
        _set_progress(admin_db, seeded, "completed")

        assert not _is_occupied(admin_db, seeded)
        assert _simulate_start(admin_db, seeded) == START

    @pytest.mark.parametrize("status", ["shipped", "completed", "canceled"])
    def test_closed_order_is_free(self, admin_db, seeded, status):
        admin_db.table("orders").update({"status": status}).eq(
            "id", seeded["order_id"]
        ).execute()

        assert not _is_occupied(admin_db, seeded)
        assert _simulate_start(admin_db, seeded) == START

    def test_gantt_still_shows_finished_schedules(self, admin_db, seeded):
        _set_progress(admin_db, seeded, "completed")
        admin_db.table("orders").update({"status": "shipped"}).eq(
            "id", seeded["order_id"]
        ).execute()

        rows = ScheduleRepository(admin_db).get_by_period("2026-11-02", "2026-11-06")

        assert seeded["order_id"] in {r["order_id"] for r in rows}

"""
Integration テスト: 日報の実績の受注への割り付けと進捗 (Issue #490)

以下は実際の Postgres (RLS込み) でしか検証できないため integration tier に置く。
- recompute_tenant_allocation() が明細・受注・工程ルートを読み、RPC replace_daily_report_allocation で
  進捗・未割当を保存すること（納期順の充当・あふれ・後工程の実績による完了・未割当）
- 再計算が冪等で、別名辞書の追加・明細の置き換えが再計算で反映されること
- RPC の古い計算結果での置き換え拒否（'stale'）と、消えた受注・他テナントの ID を入れないこと
- 進捗・未割当・計算履歴の RLS（所属テナントの行のみ SELECT 可・書き込み不可・RPC 実行不可）
- GET /orders/{order_id}/progress と GET /daily-reports/order-progress がユーザー JWT で読めること
- 作り置きの推定（#591）: 送品日時のトリガー、推定の保存、指摘の登録・取り消しと反映、RLS、
  製品の統合での指摘の引き継ぎ
- 作り置きの引き当て（#624）: API での登録・取り消しと、再計算での進捗・未割当・作り置きへの反映
- 日報で追わない工程（#681）: API での設定・解除と、再計算での進捗・未割当（新しい理由の CHECK）・
  照合状況への反映、設定のロール・RLS

実行:
  supabase start
  cd backend && pytest __tests__/integration/test_daily_report_allocation.py -v --run-integration
"""

import hashlib
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import pytest
from app.main import app
from app.services.agent_token_service import hash_agent_token
from app.services.daily_report_allocation_service import recompute_tenant_allocation
from app.services.daily_report_parser import parse_sheet_rows
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

SHEET = "2609製造"
# 作り置きの推定は最後の増減から6か月で0になるので、計算時刻を固定する
COMPUTED_AT = datetime(2026, 10, 29, 3, 0, tzinfo=UTC)
HEADER = ["加工日", "顧客先", "商品名", "工程名", "加工数", "不適合合計数"]
PROCESSES = ("プレス", "洗浄", "カシメ", "クグシ")


def _rows(res) -> list[dict[str, Any]]:
    return cast(list[dict[str, Any]], res.data)


def _replace_entries(
    admin_db, tenant: dict[str, Any], rows: list[list], modified_at: str
) -> None:
    sha256 = hashlib.sha256(str(uuid.uuid4()).encode()).hexdigest()
    file_id = _rows(
        admin_db.table("daily_report_files")
        .insert(
            {
                "tenant_id": tenant["id"],
                "agent_token_id": tenant["token_id"],
                "sha256": sha256,
                "storage_path": f"{tenant['id']}/{sha256}.xlsx",
                "original_path": r"\\fileserver\日報\日報.xlsx",
                "file_name": "日報.xlsx",
                "size_bytes": 1024,
                "file_modified_at": modified_at,
            }
        )
        .execute()
    )[0]["id"]
    result = admin_db.rpc(
        "replace_daily_report_sheet_entries",
        {
            "p_tenant_id": tenant["id"],
            "p_source_file_id": file_id,
            "p_sheet_name": SHEET,
            "p_entries": parse_sheet_rows(SHEET, [HEADER, *rows]).entries,
        },
    ).execute()
    assert result.data == "replaced"


@pytest.fixture()
def tenants(admin_db, auth_user_id):
    """ログインユーザーが所属する own と、所属しない other を作る。

    どちらも製品「ピン」（プレス → 洗浄 → カシメ → クグシ）と、確定済み・生産中・出荷済みの受注を持つ。
    """
    ids: dict[str, dict[str, Any]] = {}
    for key in ("own", "other"):
        tenant_id = _rows(
            admin_db.table("tenants")
            .insert({"name": f"integration test daily report allocation ({key})"})
            .execute()
        )[0]["id"]
        token_id = _rows(
            admin_db.table("agent_tokens")
            .insert(
                {
                    "tenant_id": tenant_id,
                    "name": "integration test agent",
                    "token_hash": hash_agent_token(str(uuid.uuid4())),
                }
            )
            .execute()
        )[0]["id"]
        customer_id = _rows(
            admin_db.table("customers")
            .insert({"tenant_id": tenant_id, "name": "株式会社サンプル工業"})
            .execute()
        )[0]["id"]
        product_id = _rows(
            admin_db.table("products")
            .insert({"tenant_id": tenant_id, "name": "ピン", "code": None})
            .execute()
        )[0]["id"]
        routings = _rows(
            admin_db.table("process_routings")
            .insert(
                [
                    {
                        "tenant_id": tenant_id,
                        "product_id": product_id,
                        "sequence_order": i + 1,
                        "process_name": name,
                        "unit_time_seconds": 1,
                    }
                    for i, name in enumerate(PROCESSES)
                ]
            )
            .execute()
        )
        orders: dict[str, int] = {}
        for label, status, deadline in (
            ("early", "confirmed", "2026-10-10"),
            ("late", "in_progress", "2026-10-20"),
            ("shipped", "shipped", "2026-09-05"),
        ):
            orders[label] = _rows(
                admin_db.table("orders")
                .insert(
                    {
                        "tenant_id": tenant_id,
                        "product_id": product_id,
                        "customer_id": customer_id,
                        "quantity": 100,
                        "status": status,
                        "deadline_date": deadline,
                        "order_date": "2026-09-01T00:00:00+09:00",
                    }
                )
                .execute()
            )[0]["id"]
        ids[key] = {
            "id": tenant_id,
            "token_id": token_id,
            "customer_id": customer_id,
            "product_id": product_id,
            "routing_ids": {r["process_name"]: r["id"] for r in routings},
            "orders": orders,
        }

    admin_db.table("organization_members").insert(
        {
            "user_id": auth_user_id,
            "tenant_id": ids["own"]["id"],
            "role": "order_handler",
        }
    ).execute()

    yield ids

    for tenant in ids.values():
        tid = tenant["id"]
        for table in (
            "daily_report_allocation_runs",
            "daily_report_unallocated_actuals",
            "daily_report_stock_estimates",
            "daily_report_stock_feedback",
            "daily_report_stock_assignment_sources",
            "daily_report_stock_assignments",
            "order_process_progress",
            "process_name_aliases",
            "untracked_process_names",
            "daily_report_files",
            "agent_tokens",
            "production_schedules",
            "orders",
            "process_routings",
            "products",
            "customers",
        ):
            admin_db.table(table).delete().eq("tenant_id", tid).execute()
    admin_db.table("organization_members").delete().eq("user_id", auth_user_id).eq(
        "tenant_id", ids["own"]["id"]
    ).execute()
    for tenant in ids.values():
        admin_db.table("tenants").delete().eq("id", tenant["id"]).execute()


ENTRY_ROWS = [
    # プレス 150 → 納期の早い受注に 100、あふれた 50 が次の受注へ
    ["2026.09.10", "サンプル工業", "ピン", "プレス", 150, 0],
    # カシメ 30（不適合 5）→ 早い受注のプレス・洗浄（日報に出ない）が後工程の実績で完了
    ["2026.09.11", "サンプル工業", "ピン", "カシメ", 30, 5],
    # 2つの工程に対応する表記（辞書が無いうちは照合できない）
    ["2026.09.12", "サンプル工業", "ピン", "カシメ、仕上げ加工", 20, 0],
    # 受注日より前の実績（在庫の先行生産）は未割当
    ["2026.08.20", "サンプル工業", "ピン", "プレス", 40, 0],
]


def _progress(admin_db, tenant: dict[str, Any]) -> dict[tuple[str, str], dict]:
    names = {v: k for k, v in tenant["routing_ids"].items()}
    labels = {v: k for k, v in tenant["orders"].items()}
    rows = _rows(
        admin_db.table("order_process_progress")
        .select("*")
        .eq("tenant_id", tenant["id"])
        .execute()
    )
    return {(labels[r["order_id"]], names[r["process_routing_id"]]): r for r in rows}


def _unallocated(admin_db, tenant: dict[str, Any]) -> list[tuple]:
    rows = _rows(
        admin_db.table("daily_report_unallocated_actuals")
        .select("process_name, work_date, qty, reason")
        .eq("tenant_id", tenant["id"])
        .order("work_date")
        .execute()
    )
    return [(r["process_name"], r["work_date"], r["qty"], r["reason"]) for r in rows]


@pytest.mark.integration
class TestRecomputeAllocation:
    def test_allocates_and_saves_progress(self, admin_db, tenants):
        own = tenants["own"]
        _replace_entries(admin_db, own, ENTRY_ROWS, "2026-09-12T18:00:00+09:00")

        summary = recompute_tenant_allocation(admin_db, own["id"], COMPUTED_AT)

        assert summary == {
            "status": "replaced",
            "entries": 3,
            "unmatched_entries": 1,
            # 出荷済みの受注は候補外（確定済み・生産中の2件 × 4工程）
            "progress": 8,
            "unallocated": 1,
            # 受注日より前のプレス 40 がプレスの後の作り置き（#591。詳細は TestStockEstimates）
            "stock_estimates": 1,
            "manufactured": 0,
        }
        progress = _progress(admin_db, own)
        assert set(progress) == {
            (order, process) for order in ("early", "late") for process in PROCESSES
        }
        press = progress[("early", "プレス")]
        assert (press["good_qty"], press["status"], press["completed_by"]) == (
            100,
            "completed",
            "quantity",
        )
        assert press["first_actual_date"] == press["last_actual_date"] == "2026-09-10"
        assert progress[("late", "プレス")]["good_qty"] == 50
        assert progress[("late", "プレス")]["status"] == "in_progress"
        assert progress[("early", "洗浄")]["completed_by"] == "later_process"
        assert progress[("early", "カシメ")]["good_qty"] == 25
        assert progress[("early", "カシメ")]["status"] == "in_progress"
        assert progress[("early", "クグシ")]["status"] == "not_started"
        assert progress[("late", "洗浄")]["status"] == "not_started"
        assert _unallocated(admin_db, own) == [
            ("プレス", "2026-08-20", 40, "before_order_date")
        ]
        run = _rows(
            admin_db.table("daily_report_allocation_runs")
            .select("progress_count, unallocated_count")
            .eq("tenant_id", own["id"])
            .execute()
        )
        assert run == [{"progress_count": 8, "unallocated_count": 1}]
        # 照合状況（#542）: 加工月ごとの照合済み・未照合の数量
        coverage = _rows(
            admin_db.table("daily_report_allocation_runs")
            .select("coverage")
            .eq("tenant_id", own["id"])
            .execute()
        )[0]["coverage"]
        assert coverage == [
            {
                "work_month": "2026-08-01",
                "matched_rows": 1,
                "matched_qty": 40,
                "unmatched_rows": 0,
                "unmatched_qty": 0,
            },
            {
                "work_month": "2026-09-01",
                "matched_rows": 2,
                "matched_qty": 175,
                "unmatched_rows": 1,
                "unmatched_qty": 20,
            },
        ]

    def test_process_missing_from_routing_is_no_routing_process(
        self, admin_db, tenants
    ):
        own = tenants["own"]
        # 別の製品の工程ルートにだけある工程名（マスタの工程名としては照合できる）
        other_product_id = _rows(
            admin_db.table("products")
            .insert({"tenant_id": own["id"], "name": "ブラケット", "code": None})
            .execute()
        )[0]["id"]
        admin_db.table("process_routings").insert(
            {
                "tenant_id": own["id"],
                "product_id": other_product_id,
                "sequence_order": 1,
                "process_name": "溶接",
                "unit_time_seconds": 1,
            }
        ).execute()
        _replace_entries(
            admin_db,
            own,
            [["2026.09.10", "サンプル工業", "ピン", "溶接", 10, 0]],
            "2026-09-12T18:00:00+09:00",
        )

        recompute_tenant_allocation(admin_db, own["id"])

        assert _unallocated(admin_db, own) == [
            ("溶接", "2026-09-10", 10, "no_routing_process")
        ]

    def test_recomputation_is_idempotent_and_reflects_changes(
        self, admin_db, auth_user_id, tenants
    ):
        own = tenants["own"]
        _replace_entries(admin_db, own, ENTRY_ROWS, "2026-09-12T18:00:00+09:00")
        recompute_tenant_allocation(admin_db, own["id"])
        first = _progress(admin_db, own)

        recompute_tenant_allocation(admin_db, own["id"])
        second = _progress(admin_db, own)
        strip = lambda rows: {k: {**v, "computed_at": None} for k, v in rows.items()}  # noqa: E731
        assert strip(second) == strip(first)
        assert len(_unallocated(admin_db, own)) == 1

        # 別名辞書の追加: 「カシメ、仕上げ加工」→ カシメ・クグシ
        admin_db.table("process_name_aliases").insert(
            {
                "tenant_id": own["id"],
                "raw_text": "カシメ、仕上げ加工",
                "process_names": ["カシメ", "クグシ"],
                "created_by": auth_user_id,
            }
        ).execute()
        recompute_tenant_allocation(admin_db, own["id"])
        progress = _progress(admin_db, own)
        assert progress[("early", "カシメ")]["good_qty"] == 45
        assert progress[("early", "カシメ")]["completed_by"] == "later_process"
        assert progress[("early", "クグシ")]["good_qty"] == 20

        # 明細の置き換え（同じシートの新しい版）: 先行生産の行が消え、プレスが増える
        _replace_entries(
            admin_db,
            own,
            [*ENTRY_ROWS[:3], ["2026.09.13", "サンプル工業", "ピン", "プレス", 60, 0]],
            "2026-09-13T18:00:00+09:00",
        )
        recompute_tenant_allocation(admin_db, own["id"])
        progress = _progress(admin_db, own)
        assert progress[("late", "プレス")]["good_qty"] == 100
        assert progress[("late", "プレス")]["last_actual_date"] == "2026-09-13"
        assert _unallocated(admin_db, own) == [
            ("プレス", "2026-09-13", 10, "exceeds_order_qty")
        ]

    def test_order_leaving_candidates_drops_its_progress(self, admin_db, tenants):
        own = tenants["own"]
        _replace_entries(admin_db, own, ENTRY_ROWS, "2026-09-12T18:00:00+09:00")
        recompute_tenant_allocation(admin_db, own["id"])

        admin_db.table("orders").update({"status": "shipped"}).eq(
            "id", own["orders"]["early"]
        ).execute()
        recompute_tenant_allocation(admin_db, own["id"])

        progress = _progress(admin_db, own)
        assert {order for order, _ in progress} == {"late"}
        assert progress[("late", "プレス")]["good_qty"] == 100


@pytest.mark.integration
class TestReplaceAllocationRpc:
    def _call(self, admin_db, tenant_id, computed_at, progress, unallocated=None):
        return (
            admin_db.rpc(
                "replace_daily_report_allocation",
                {
                    "p_tenant_id": tenant_id,
                    "p_computed_at": computed_at.isoformat(),
                    "p_progress": progress,
                    "p_unallocated": unallocated or [],
                },
            )
            .execute()
            .data
        )

    def _row(self, order_id, routing_id, qty=1):
        return {
            "order_id": order_id,
            "process_routing_id": routing_id,
            "good_qty": qty,
            "first_actual_date": "2026-09-10",
            "last_actual_date": "2026-09-10",
            "status": "in_progress",
            "completed_by": None,
        }

    def test_older_computation_does_not_overwrite(self, admin_db, tenants):
        own = tenants["own"]
        now = datetime.now(UTC)
        press = own["routing_ids"]["プレス"]
        assert (
            self._call(
                admin_db, own["id"], now, [self._row(own["orders"]["early"], press, 5)]
            )
            == "replaced"
        )

        assert (
            self._call(
                admin_db,
                own["id"],
                now - timedelta(minutes=1),
                [self._row(own["orders"]["early"], press, 9)],
            )
            == "stale"
        )
        assert _progress(admin_db, own)[("early", "プレス")]["good_qty"] == 5

    def test_skips_missing_and_other_tenant_ids(self, admin_db, tenants):
        own, other = tenants["own"], tenants["other"]
        press = own["routing_ids"]["プレス"]

        result = self._call(
            admin_db,
            own["id"],
            datetime.now(UTC),
            [
                self._row(own["orders"]["early"], press),
                # 計算後に削除された受注・他テナントの受注／工程は入れない
                self._row(999_999_999, press),
                self._row(other["orders"]["early"], press),
                self._row(own["orders"]["early"], other["routing_ids"]["カシメ"]),
            ],
            [
                {
                    "entry_id": 999_999_999,
                    "product_id": own["product_id"],
                    "customer_id": None,
                    "process_name": "プレス",
                    "work_date": "2026-09-10",
                    "qty": 1,
                    "reason": "exceeds_order_qty",
                }
            ],
        )

        assert result == "replaced"
        assert list(_progress(admin_db, own)) == [("early", "プレス")]
        assert _unallocated(admin_db, own) == []
        assert _progress(admin_db, other) == {}


@pytest.mark.integration
class TestAllocationRls:
    def test_member_reads_own_tenant_only_and_cannot_write(
        self, admin_db, real_supabase_client, auth_token, tenants
    ):
        own, other = tenants["own"], tenants["other"]
        for tenant in (own, other):
            _replace_entries(admin_db, tenant, ENTRY_ROWS, "2026-09-12T18:00:00+09:00")
            recompute_tenant_allocation(admin_db, tenant["id"])

        for table in (
            "order_process_progress",
            "daily_report_unallocated_actuals",
            "daily_report_allocation_runs",
        ):
            # ログインユーザーは seed 済みのテナントにも所属するので、テスト内のテナントに絞る
            visible = _rows(
                real_supabase_client.table(table)
                .select("tenant_id")
                .in_("tenant_id", [own["id"], other["id"]])
                .execute()
            )
            assert visible
            assert {r["tenant_id"] for r in visible} == {own["id"]}

        with pytest.raises(APIError):
            real_supabase_client.table("order_process_progress").insert(
                {
                    "tenant_id": own["id"],
                    "order_id": own["orders"]["early"],
                    "process_routing_id": own["routing_ids"]["クグシ"],
                    "good_qty": 1,
                    "status": "in_progress",
                    "computed_at": datetime.now(UTC).isoformat(),
                }
            ).execute()
        # UPDATE / DELETE はポリシーが無いので 0 行（エラーにはならない）
        real_supabase_client.table("order_process_progress").delete().eq(
            "tenant_id", own["id"]
        ).execute()
        assert len(_progress(admin_db, own)) == 8

        with pytest.raises(APIError):
            real_supabase_client.rpc(
                "replace_daily_report_allocation",
                {
                    "p_tenant_id": own["id"],
                    "p_computed_at": datetime.now(UTC).isoformat(),
                    "p_progress": [],
                    "p_unallocated": [],
                },
            ).execute()


@pytest.mark.integration
class TestProgressApi:
    def test_progress_endpoints_with_user_jwt(self, admin_db, auth_token, tenants):
        own, other = tenants["own"], tenants["other"]
        _replace_entries(admin_db, own, ENTRY_ROWS, "2026-09-12T18:00:00+09:00")
        recompute_tenant_allocation(admin_db, own["id"], COMPUTED_AT)
        # プレスのスケジュール（2セグメント）。計画の終了日時は最後のセグメントの終了
        admin_db.table("production_schedules").insert(
            [
                {
                    "tenant_id": own["id"],
                    "order_id": own["orders"]["early"],
                    "process_routing_id": own["routing_ids"]["プレス"],
                    "start_datetime": start,
                    "end_datetime": end,
                }
                for start, end in (
                    ("2026-09-10T09:00:00+09:00", "2026-09-10T17:00:00+09:00"),
                    ("2026-09-11T09:00:00+09:00", "2026-09-11T12:00:00+09:00"),
                )
            ]
        ).execute()
        client = TestClient(app)
        headers = {"Authorization": f"Bearer {auth_token}", "x-tenant-id": own["id"]}

        res = client.get(f"/orders/{own['orders']['early']}/progress", headers=headers)
        assert res.status_code == 200
        body = res.json()
        assert body["computed_at"] is not None
        assert {p["order_quantity"] for p in body["processes"]} == {100}
        planned_ends = {
            p["process_name"]: p["planned_end_datetime"] for p in body["processes"]
        }
        assert datetime.fromisoformat(planned_ends["プレス"]) == datetime.fromisoformat(
            "2026-09-11T12:00:00+09:00"
        )
        assert planned_ends["カシメ"] is None
        assert [
            (p["sequence_order"], p["process_name"], p["good_qty"], p["status"])
            for p in body["processes"]
        ] == [
            (1, "プレス", 100, "completed"),
            (2, "洗浄", 0, "completed"),
            (3, "カシメ", 25, "in_progress"),
            (4, "クグシ", 0, "not_started"),
        ]

        # 割り付けの対象外（出荷済み）の受注は空
        res = client.get(
            f"/orders/{own['orders']['shipped']}/progress", headers=headers
        )
        assert res.status_code == 200
        assert res.json()["processes"] == []

        # 他テナントの受注は 404
        res = client.get(
            f"/orders/{other['orders']['early']}/progress", headers=headers
        )
        assert res.status_code == 404

        res = client.get(
            f"/daily-reports/order-progress?order_id={own['orders']['late']}",
            headers=headers,
        )
        assert res.status_code == 200
        assert {p["order_id"] for p in res.json()["items"]} == {own["orders"]["late"]}
        assert len(res.json()["items"]) == 4

        res = client.get("/daily-reports/unallocated-actuals", headers=headers)
        assert res.status_code == 200
        assert [
            (u["reason"], u["qty"], u["sheet_name"], u["process_raw"])
            for u in res.json()
        ] == [("before_order_date", 40, SHEET, "プレス")]

        # 照合状況（#542）
        res = client.get("/daily-reports/coverage", headers=headers)
        assert res.status_code == 200
        body = res.json()
        assert body["summary"] == {
            "total_qty": 235,
            "allocated_qty": 175,
            "unallocated_qty": 40,
            "unmatched_rows": 1,
            "unmatched_qty": 20,
            "unallocated": [
                # 作り置きの推定（#591）が出ている製品なので「受注日より前」ではなく作り置き
                {"category": "stocked", "row_count": 1, "qty": 40}
            ],
        }
        assert [
            (
                g["product_name"],
                g["process_name"],
                g["category"],
                g["qty"],
                g["product_has_routings"],
            )
            for g in body["groups"]
        ] == [("ピン", "プレス", "stocked", 40, True)]

        res = client.get(
            "/daily-reports/unallocated-actuals",
            params={
                "product_id": own["product_id"],
                "process_name": "プレス",
                "reason": "exceeds_order_qty",
            },
            headers=headers,
        )
        assert res.status_code == 200
        assert res.json() == []


# ---------------------------------------------------------------------------
# 作り置きの推定（Issue #591）
# ---------------------------------------------------------------------------

STOCK_ROWS = [
    # 受注日（9/1）より前のプレス 40 は作り置き
    ["2026.08.20", "サンプル工業", "ピン", "プレス", 40, 0],
    # プレス 150 → 早い受注に 100、遅い受注に 50
    ["2026.09.10", "サンプル工業", "ピン", "プレス", 150, 0],
    # カシメ 30 → 早い受注に 30
    ["2026.09.11", "サンプル工業", "ピン", "カシメ", 30, 0],
]


def _stock(admin_db, tenant: dict[str, Any]) -> list[tuple]:
    rows = _rows(
        admin_db.table("daily_report_stock_estimates")
        .select("process_name, next_process_name, qty, last_movement_date")
        .eq("tenant_id", tenant["id"])
        .order("process_name")
        .execute()
    )
    return [
        (r["process_name"], r["next_process_name"], r["qty"], r["last_movement_date"])
        for r in rows
    ]


@pytest.mark.integration
class TestShippedAt:
    def _order(self, admin_db, tenant, status, deadline, **extra) -> dict[str, Any]:
        return _rows(
            admin_db.table("orders")
            .insert(
                {
                    "tenant_id": tenant["id"],
                    "product_id": tenant["product_id"],
                    "customer_id": tenant["customer_id"],
                    "quantity": 10,
                    "status": status,
                    # 受注の重複キー（顧客・製品・納期）が衝突しないよう納期を変える
                    "deadline_date": deadline,
                    **extra,
                }
            )
            .execute()
        )[0]

    def test_trigger_records_when_order_is_shipped(self, admin_db, tenants):
        own = tenants["own"]
        order_id = own["orders"]["early"]
        before = _rows(
            admin_db.table("orders").select("shipped_at").eq("id", order_id).execute()
        )[0]
        assert before["shipped_at"] is None

        shipped = _rows(
            admin_db.table("orders")
            .update({"status": "shipped"})
            .eq("id", order_id)
            .execute()
        )[0]
        assert shipped["shipped_at"] is not None

        # ステータス以外の更新・送品済みのままの更新では書き換えない
        again = _rows(
            admin_db.table("orders")
            .update({"status": "shipped", "quantity": 99})
            .eq("id", order_id)
            .execute()
        )[0]
        assert again["shipped_at"] == shipped["shipped_at"]

    def test_trigger_on_insert_keeps_explicit_value(self, admin_db, tenants):
        own = tenants["own"]
        created = self._order(admin_db, own, "shipped", "2026-11-10")
        assert created["shipped_at"] is not None
        explicit = self._order(
            admin_db,
            own,
            "completed",
            "2026-11-11",
            shipped_at="2026-09-05T10:00:00+09:00",
        )
        assert datetime.fromisoformat(explicit["shipped_at"]) == datetime.fromisoformat(
            "2026-09-05T10:00:00+09:00"
        )
        assert (
            self._order(admin_db, own, "confirmed", "2026-11-12")["shipped_at"] is None
        )


@pytest.mark.integration
class TestStockEstimates:
    def _ship_on(self, admin_db, tenant, shipped_at: str) -> None:
        # ステータスを変えない更新ではトリガーが動かないので、送品日時を直接書ける
        admin_db.table("orders").update({"shipped_at": shipped_at}).eq(
            "id", tenant["orders"]["shipped"]
        ).execute()

    def test_saves_stock_excluding_orders_work_in_progress(self, admin_db, tenants):
        own = tenants["own"]
        _replace_entries(admin_db, own, STOCK_ROWS, "2026-09-12T18:00:00+09:00")
        # 出荷済みの受注（100）は 9/5 に送品
        self._ship_on(admin_db, own, "2026-09-05T10:00:00+09:00")

        summary = recompute_tenant_allocation(admin_db, own["id"], COMPUTED_AT)

        assert summary["stock_estimates"] == 1
        # プレスの後: 仕掛かり 40 + 150 − 30 = 160 から、受注に割り付いた
        # 早い受注 100 − 30 と遅い受注 50 を除いた 40。
        # カシメの後: 9/5 の送品 100 で 0 になってから 9/11 に 30。早い受注に割り付いているので 0
        assert _stock(admin_db, own) == [("プレス", "カシメ", 40, "2026-09-11")]

    def test_feedback_via_api_is_reflected_on_recompute(
        self, admin_db, auth_token, auth_user_id, tenants
    ):
        own = tenants["own"]
        _replace_entries(admin_db, own, STOCK_ROWS, "2026-09-12T18:00:00+09:00")
        self._ship_on(admin_db, own, "2026-09-05T10:00:00+09:00")
        recompute_tenant_allocation(admin_db, own["id"], COMPUTED_AT)
        client = TestClient(app)
        headers = {"Authorization": f"Bearer {auth_token}", "x-tenant-id": own["id"]}

        res = client.get("/daily-reports/stock-estimates", headers=headers)
        assert res.status_code == 200
        assert [(i["product_name"], i["qty"]) for i in res.json()["items"]] == [
            ("ピン", 40)
        ]
        assert res.json()["feedback"] == []

        # 作り置きしているのはカシメの後で、基準日 9/30 の時点で 12 個
        res = client.put(
            f"/daily-reports/stock-feedback/{own['product_id']}",
            json={
                "kind": "stock_process",
                "process_name": "カシメ",
                "baseline_qty": 12,
                "baseline_date": "2026-09-30",
            },
            headers=headers,
        )
        assert res.status_code == 200, res.text
        assert res.json()["updated_by"] == auth_user_id
        recompute_tenant_allocation(
            admin_db, own["id"], COMPUTED_AT + timedelta(minutes=1)
        )
        assert _stock(admin_db, own) == [("カシメ", None, 12, "2026-09-30")]

        # 作り置きしていない → 推定が消え、「受注日より前」が要確認に戻る
        res = client.put(
            f"/daily-reports/stock-feedback/{own['product_id']}",
            json={"kind": "not_stocked", "note": "試作の残り"},
            headers=headers,
        )
        assert res.status_code == 200, res.text
        recompute_tenant_allocation(
            admin_db, own["id"], COMPUTED_AT + timedelta(minutes=2)
        )
        assert _stock(admin_db, own) == []
        res = client.get("/daily-reports/coverage", headers=headers)
        assert [g["category"] for g in res.json()["groups"]] == ["before_order_date"]
        res = client.get("/daily-reports/stock-estimates", headers=headers)
        assert [(f["kind"], f["note"]) for f in res.json()["feedback"]] == [
            ("not_stocked", "試作の残り")
        ]

        res = client.delete(
            f"/daily-reports/stock-feedback/{own['product_id']}", headers=headers
        )
        assert res.status_code == 200
        recompute_tenant_allocation(
            admin_db, own["id"], COMPUTED_AT + timedelta(minutes=3)
        )
        assert _stock(admin_db, own) == [("プレス", "カシメ", 40, "2026-09-11")]

    def test_feedback_for_other_tenant_product_is_rejected(
        self, admin_db, auth_token, tenants
    ):
        own, other = tenants["own"], tenants["other"]
        client = TestClient(app)
        headers = {"Authorization": f"Bearer {auth_token}", "x-tenant-id": own["id"]}

        res = client.put(
            f"/daily-reports/stock-feedback/{other['product_id']}",
            json={"kind": "not_stocked"},
            headers=headers,
        )

        assert res.status_code == 404
        assert (
            _rows(
                admin_db.table("daily_report_stock_feedback")
                .select("id")
                .eq("tenant_id", other["id"])
                .execute()
            )
            == []
        )


@pytest.mark.integration
class TestStockAssignments:
    def test_assignment_via_api_is_reflected_on_recompute(
        self, admin_db, auth_token, auth_user_id, tenants
    ):
        own = tenants["own"]
        late = own["orders"]["late"]
        _replace_entries(admin_db, own, STOCK_ROWS, "2026-09-12T18:00:00+09:00")
        recompute_tenant_allocation(admin_db, own["id"], COMPUTED_AT)
        assert _progress(admin_db, own)[("late", "プレス")]["good_qty"] == 50
        assert _unallocated(admin_db, own) == [
            ("プレス", "2026-08-20", 40, "before_order_date")
        ]
        client = TestClient(app)
        headers = {"Authorization": f"Bearer {auth_token}", "x-tenant-id": own["id"]}
        url = f"/daily-reports/orders/{late}/stock-assignments"

        res = client.get(url, headers=headers)
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["assignable"] is True
        assert body["process_names"] == list(PROCESSES)
        assert [(e["process_name"], e["qty"]) for e in body["stock_estimates"]] == [
            ("プレス", 40)
        ]
        # 引き当て元の候補の工程ごとの合計（Issue #673）
        assert body["candidate_totals"] == {"プレス": {"count": 1, "qty": 40}}

        # 受注日より前に作ったプレスの作り置き 40 を遅い受注に充てる
        res = client.put(
            url, json={"process_name": "プレス", "qty": 40}, headers=headers
        )
        assert res.status_code == 200, res.text
        assert res.json()["updated_by"] == auth_user_id
        recompute_tenant_allocation(
            admin_db, own["id"], COMPUTED_AT + timedelta(minutes=1)
        )
        progress = _progress(admin_db, own)[("late", "プレス")]
        assert progress["good_qty"] == 90
        assert progress["first_actual_date"] == "2026-08-20"
        assert _unallocated(admin_db, own) == []
        assert _stock(admin_db, own) == []
        # 引き当て元の日報の明細（日報の表記）が、引き当てごとに返る
        body = client.get(url, headers=headers).json()
        sources = body["assignments"][0]["sources"]
        assert [(s["work_date"], s["qty"]) for s in sources] == [("2026-08-20", 40)]
        assert sources[0]["product_raw"]

        # 上書き（1受注1工程で1件）
        res = client.put(
            url, json={"process_name": "プレス", "qty": 10}, headers=headers
        )
        assert res.status_code == 200, res.text
        assignments = client.get(url, headers=headers).json()["assignments"]
        assert [(a["process_name"], a["qty"]) for a in assignments] == [("プレス", 10)]

        res = client.delete(f"{url}/{assignments[0]['id']}", headers=headers)
        assert res.status_code == 200
        recompute_tenant_allocation(
            admin_db, own["id"], COMPUTED_AT + timedelta(minutes=2)
        )
        assert _progress(admin_db, own)[("late", "プレス")]["good_qty"] == 50
        assert _stock(admin_db, own) == [("プレス", "カシメ", 40, "2026-09-11")]

    def test_rejects_non_candidate_and_other_tenant_orders(
        self, admin_db, auth_token, tenants
    ):
        own, other = tenants["own"], tenants["other"]
        client = TestClient(app)
        headers = {"Authorization": f"Bearer {auth_token}", "x-tenant-id": own["id"]}
        payload = {"process_name": "プレス", "qty": 10}

        shipped = own["orders"]["shipped"]
        res = client.put(
            f"/daily-reports/orders/{shipped}/stock-assignments",
            json=payload,
            headers=headers,
        )
        assert res.status_code == 422
        res = client.get(
            f"/daily-reports/orders/{shipped}/stock-assignments", headers=headers
        )
        assert res.json()["assignable"] is False

        other_order = other["orders"]["late"]
        res = client.put(
            f"/daily-reports/orders/{other_order}/stock-assignments",
            json=payload,
            headers=headers,
        )
        assert res.status_code == 404
        assert (
            _rows(
                admin_db.table("daily_report_stock_assignments")
                .select("id")
                .in_("tenant_id", [own["id"], other["id"]])
                .execute()
            )
            == []
        )


@pytest.mark.integration
class TestStockRls:
    def test_member_reads_own_tenant_only(
        self, admin_db, real_supabase_client, auth_token, auth_user_id, tenants
    ):
        own, other = tenants["own"], tenants["other"]
        for tenant in (own, other):
            _replace_entries(admin_db, tenant, STOCK_ROWS, "2026-09-12T18:00:00+09:00")
            recompute_tenant_allocation(admin_db, tenant["id"], COMPUTED_AT)
            admin_db.table("daily_report_stock_feedback").insert(
                {
                    "tenant_id": tenant["id"],
                    "product_id": tenant["product_id"],
                    "kind": "not_stocked",
                    "updated_by": auth_user_id,
                }
            ).execute()

        for table in ("daily_report_stock_estimates", "daily_report_stock_feedback"):
            visible = _rows(
                real_supabase_client.table(table)
                .select("tenant_id")
                .in_("tenant_id", [own["id"], other["id"]])
                .execute()
            )
            assert {r["tenant_id"] for r in visible} == {own["id"]}

        # 推定は cron の RPC だけが書く
        with pytest.raises(APIError):
            real_supabase_client.table("daily_report_stock_estimates").insert(
                {
                    "tenant_id": own["id"],
                    "product_id": own["product_id"],
                    "process_name": "クグシ",
                    "qty": 1,
                    "computed_at": datetime.now(UTC).isoformat(),
                }
            ).execute()

        # 指摘の updated_by は自分のみ
        admin_db.table("daily_report_stock_feedback").delete().eq(
            "tenant_id", own["id"]
        ).execute()
        with pytest.raises(APIError):
            real_supabase_client.table("daily_report_stock_feedback").insert(
                {
                    "tenant_id": own["id"],
                    "product_id": own["product_id"],
                    "kind": "not_stocked",
                    "updated_by": str(uuid.uuid4()),
                }
            ).execute()
        # 他テナントへは書けない
        with pytest.raises(APIError):
            real_supabase_client.table("daily_report_stock_feedback").insert(
                {
                    "tenant_id": other["id"],
                    "product_id": other["product_id"],
                    "kind": "not_stocked",
                    "updated_by": auth_user_id,
                }
            ).execute()

    def test_kind_fields_are_checked(self, admin_db, auth_user_id, tenants):
        own = tenants["own"]
        base = {
            "tenant_id": own["id"],
            "product_id": own["product_id"],
            "updated_by": auth_user_id,
        }
        for row in (
            {"kind": "not_stocked", "process_name": "プレス"},
            {"kind": "stock_process"},
            {"kind": "stock_process", "process_name": "プレス", "baseline_qty": 1},
        ):
            with pytest.raises(APIError) as exc:
                admin_db.table("daily_report_stock_feedback").insert(
                    {**base, **row}
                ).execute()
            assert exc.value.code == "23514"


@pytest.mark.integration
class TestMergeProductsKeepsStockFeedback:
    def test_feedback_of_merged_product_moves_to_kept_product(
        self, admin_db, real_supabase_client, auth_user_id, tenants
    ):
        own = tenants["own"]
        duplicate_id = _rows(
            admin_db.table("products")
            .insert({"tenant_id": own["id"], "name": "ピン（重複）"})
            .execute()
        )[0]["id"]
        admin_db.table("daily_report_stock_feedback").insert(
            {
                "tenant_id": own["id"],
                "product_id": duplicate_id,
                "kind": "not_stocked",
                "note": "重複側の指摘",
                "updated_by": auth_user_id,
                "updated_at": "2026-10-01T00:00:00+00:00",
            }
        ).execute()
        # 統合は社長のみ
        admin_db.table("organization_members").update({"role": "president"}).eq(
            "user_id", auth_user_id
        ).eq("tenant_id", own["id"]).execute()

        real_supabase_client.rpc(
            "merge_products",
            {
                "p_tenant_id": own["id"],
                "p_keep_product_id": own["product_id"],
                "p_merge_product_ids": [duplicate_id],
            },
        ).execute()

        rows = _rows(
            admin_db.table("daily_report_stock_feedback")
            .select("product_id, note, updated_by, updated_at")
            .eq("tenant_id", own["id"])
            .execute()
        )
        assert len(rows) == 1
        assert (rows[0]["product_id"], rows[0]["note"], rows[0]["updated_by"]) == (
            own["product_id"],
            "重複側の指摘",
            auth_user_id,
        )
        # 指摘した日時のまま
        assert datetime.fromisoformat(rows[0]["updated_at"]) == datetime(
            2026, 10, 1, tzinfo=UTC
        )


@pytest.mark.integration
class TestUntrackedProcesses:
    """日報で追わない工程（Issue #681）"""

    def _set_role(self, admin_db, auth_user_id, tenant, role: str) -> None:
        admin_db.table("organization_members").update({"role": role}).eq(
            "user_id", auth_user_id
        ).eq("tenant_id", tenant["id"]).execute()

    def test_setting_via_api_is_reflected_on_recompute(
        self, admin_db, auth_token, auth_user_id, tenants
    ):
        own = tenants["own"]
        self._set_role(admin_db, auth_user_id, own, "president")
        rows = [*ENTRY_ROWS, ["2026.09.13", "サンプル工業", "ピン", "クグシ", 10, 0]]
        _replace_entries(admin_db, own, rows, "2026-09-13T18:00:00+09:00")
        client = TestClient(app)
        headers = {"Authorization": f"Bearer {auth_token}", "x-tenant-id": own["id"]}

        res = client.post(
            "/untracked-process-names",
            json={"process_name": " クグシ "},
            headers=headers,
        )
        assert res.status_code == 201, res.text
        setting_id = res.json()["id"]
        duplicate = client.post(
            "/untracked-process-names", json={"process_name": "クグシ"}, headers=headers
        )
        assert duplicate.status_code == 409
        recompute_tenant_allocation(admin_db, own["id"], COMPUTED_AT)

        # クグシの進捗の行は作られず、実績は untracked_process で未割当に残る
        assert {name for _, name in _progress(admin_db, own)} == {
            "プレス",
            "洗浄",
            "カシメ",
        }
        assert ("クグシ", "2026-09-13", 10, "untracked_process") in _unallocated(
            admin_db, own
        )
        res = client.get("/daily-reports/coverage", headers=headers)
        assert "untracked_process" in {g["category"] for g in res.json()["groups"]}
        res = client.get("/untracked-process-names", headers=headers)
        assert [r["process_name"] for r in res.json()] == ["クグシ"]

        # 設定を外すと、次の再計算でクグシの実績が割り付く
        res = client.delete(f"/untracked-process-names/{setting_id}", headers=headers)
        assert res.status_code == 204
        recompute_tenant_allocation(
            admin_db, own["id"], COMPUTED_AT + timedelta(minutes=1)
        )
        assert _progress(admin_db, own)[("early", "クグシ")]["good_qty"] == 10
        assert all(r[3] != "untracked_process" for r in _unallocated(admin_db, own))

    def test_order_handler_cannot_change_setting(self, auth_token, tenants):
        # tenants フィクスチャのログインユーザーは order_handler
        own = tenants["own"]
        client = TestClient(app)
        headers = {"Authorization": f"Bearer {auth_token}", "x-tenant-id": own["id"]}

        res = client.post(
            "/untracked-process-names", json={"process_name": "検査"}, headers=headers
        )

        assert res.status_code == 403

    def test_member_reads_and_writes_own_tenant_only(
        self, admin_db, real_supabase_client, auth_user_id, tenants
    ):
        own, other = tenants["own"], tenants["other"]
        for tenant in (own, other):
            admin_db.table("untracked_process_names").insert(
                {
                    "tenant_id": tenant["id"],
                    "process_name": "検査",
                    "created_by": auth_user_id,
                }
            ).execute()

        visible = _rows(
            real_supabase_client.table("untracked_process_names")
            .select("tenant_id")
            .in_("tenant_id", [own["id"], other["id"]])
            .execute()
        )
        assert {r["tenant_id"] for r in visible} == {own["id"]}

        with pytest.raises(APIError):
            real_supabase_client.table("untracked_process_names").insert(
                {
                    "tenant_id": other["id"],
                    "process_name": "洗浄",
                    "created_by": auth_user_id,
                }
            ).execute()
        # 他テナントの行は消せない（0 行）
        real_supabase_client.table("untracked_process_names").delete().eq(
            "tenant_id", other["id"]
        ).execute()
        assert _rows(
            admin_db.table("untracked_process_names")
            .select("id")
            .eq("tenant_id", other["id"])
            .execute()
        )


@pytest.mark.integration
class TestUnorderedApi:
    """③の行き先（#740）: 受注・進捗・出荷日の列を実 DB から読んで判定できること。"""

    def _get(self, auth_token, tenant) -> dict[str, Any]:
        res = TestClient(app).get(
            "/daily-reports/unordered",
            headers={
                "Authorization": f"Bearer {auth_token}",
                "x-tenant-id": tenant["id"],
            },
        )
        assert res.status_code == 200
        return res.json()

    def test_allocate_later_reads_order_date_deadline_and_progress(
        self, admin_db, auth_token, tenants
    ):
        own = tenants["own"]
        _replace_entries(admin_db, own, ENTRY_ROWS, "2026-09-12T18:00:00+09:00")
        recompute_tenant_allocation(admin_db, own["id"], COMPUTED_AT)
        # 受注日より前のプレス 40 は作り置きの推定が出る。推定が無い場合の行き先を見る
        admin_db.table("daily_report_stock_estimates").delete().eq(
            "tenant_id", own["id"]
        ).execute()

        items = self._get(auth_token, own)["items"]

        assert [(i["destination"], i["qty"]) for i in items] == [("allocate_later", 40)]
        item = items[0]
        assert (item["product_id"], item["customer_id"]) == (
            own["product_id"],
            own["customer_id"],
        )
        assert item["customer_name"] == "株式会社サンプル工業"
        assert item["product_raws"] == ["ピン"]
        assert item["customer_raws"] == ["サンプル工業"]
        assert item["processes"] == [
            {"process_name": "プレス", "row_count": 1, "qty": 40}
        ]
        # 早い受注はプレスの残りが無い（良品数 100）。後の受注だけが候補
        [order] = item["candidate_orders"]
        assert order["id"] == own["orders"]["late"]
        # order_date（timestamptz）の JST 暦日・希望納期は deadline_date
        assert order["order_date"] == "2026-09-01"
        assert order["desired_deadline"] == "2026-10-20"
        assert order["quantity"] == 100
        assert order["processes"] == [
            {"process_name": "プレス", "good_qty": 50, "remaining": 50},
            {"process_name": "洗浄", "good_qty": 0, "remaining": 100},
            {"process_name": "カシメ", "good_qty": 0, "remaining": 100},
            {"process_name": "クグシ", "good_qty": 0, "remaining": 100},
        ]

    def test_ref_shipped_uses_jst_date_of_shipped_at(
        self, admin_db, auth_token, tenants
    ):
        own = tenants["own"]
        for label in ("early", "late"):
            admin_db.table("orders").update({"status": "completed"}).eq(
                "id", own["orders"][label]
            ).execute()
        # ステータスを変えない更新ではトリガーが動かないので、送品日時を直接書ける。
        # UTC 9/10 16:00 ＝ JST 9/11 01:00（最後の出荷日は 9/11）
        admin_db.table("orders").update({"shipped_at": "2026-09-10T16:00:00+00:00"}).eq(
            "tenant_id", own["id"]
        ).execute()
        _replace_entries(
            admin_db,
            own,
            [*ENTRY_ROWS, ["2026.09.12", "サンプル工業", "ピン", "クグシ", 7, 0]],
            "2026-09-12T18:00:00+09:00",
        )
        recompute_tenant_allocation(admin_db, own["id"], COMPUTED_AT)

        items = self._get(auth_token, own)["items"]

        assert [
            (i["destination"], i["qty"], [p["process_name"] for p in i["processes"]])
            for i in items
        ] == [
            # 9/11 のカシメも出荷日以前（UTC の暦日で比べると 9/10 になり外れる）
            ("ref_shipped", 190, ["プレス", "カシメ"]),
            ("register", 7, ["クグシ"]),
        ]
        assert items[1]["forecasts"] == []
        assert items[1]["candidate_orders"] == []

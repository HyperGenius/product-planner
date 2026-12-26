"""日報の実績の割り付けと進捗の DB 入出力のテスト (Issue #490, #681)。"""

from datetime import UTC, date, datetime
from typing import Any
from unittest.mock import MagicMock

import pytest
from app.services import daily_report_allocation_service as service
from app.services.daily_report_allocator import TradeFlow
from app.services.daily_report_stock_estimator import ShippedOrderRef
from app.services.shipment_matching_service import FullShipment

TENANT = "tenant-1"
OTHER_TENANT = "tenant-2"
COMPUTED_AT = datetime(2026, 10, 1, 3, 0, tzinfo=UTC)


class _FakeQuery:
    """PostgREST のクエリチェーンを受け、絞り込みを行に適用して `.range()` の範囲を返す。"""

    def __init__(self, rows: list[dict[str, Any]]):
        self._rows = list(rows)
        self._range: tuple[int, int] | None = None
        self._negated = False

    @property
    def not_(self):
        self._negated = True
        return self

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, column, value):
        self._rows = [r for r in self._rows if r.get(column) == value]
        return self

    def gt(self, column, value):
        self._rows = [r for r in self._rows if (r.get(column) or 0) > value]
        return self

    def in_(self, column, values):
        self._rows = [r for r in self._rows if r.get(column) in values]
        return self

    def is_(self, column, value):
        assert value == "null"
        negated, self._negated = self._negated, False
        self._rows = [r for r in self._rows if (r.get(column) is None) != negated]
        return self

    def or_(self, filters):
        # `work_date.gte.<日付>,work_date.is.null` のみ使う
        gte, is_null = filters.split(",")
        column, op, value = gte.split(".", 2)
        assert (op, is_null) == ("gte", f"{column}.is.null")
        self._rows = [
            r for r in self._rows if r.get(column) is None or r[column] >= value
        ]
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, count):
        self._range = (0, count - 1)
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        assert self._range is not None, "全件読み込みは range() でページングする"
        start, end = self._range
        return MagicMock(data=self._rows[start : end + 1])


def _fake_db(tables: dict[str, list[dict[str, Any]]], rpc_result: str = "replaced"):
    db = MagicMock()
    db.table.side_effect = lambda name: _FakeQuery(tables.get(name, []))
    db.rpc.return_value.execute.return_value = MagicMock(data=rpc_result)
    return db


def _entry(entry_id, qty, process, product="ピン", customer="顧客A", **extra):
    return {
        "id": entry_id,
        "tenant_id": TENANT,
        "work_date": "2026-09-10",
        "customer_raw": customer,
        "product_raw": product,
        "process_raw": process,
        # 不良なし（加工数＝良品数）。不良のある明細は extra で上書きする
        "processed_qty": qty,
        "good_qty": qty,
        **extra,
    }


def _tables(**overrides) -> dict[str, list[dict[str, Any]]]:
    tables: dict[str, list[dict[str, Any]]] = {
        "customers": [
            {
                "id": 10,
                "tenant_id": TENANT,
                "name": "顧客A",
                "alias": None,
                "status": None,
            }
        ],
        "products": [
            {
                "id": 100,
                "tenant_id": TENANT,
                "name": "ピン",
                "code": None,
                "is_active": True,
            },
            {
                "id": 900,
                "tenant_id": OTHER_TENANT,
                "name": "ピン",
                "code": None,
                "is_active": True,
            },
        ],
        "process_routings": [
            {
                "id": 11,
                "tenant_id": TENANT,
                "product_id": 100,
                "sequence_order": 1,
                "process_name": "プレス",
            },
            {
                "id": 12,
                "tenant_id": TENANT,
                "product_id": 100,
                "sequence_order": 2,
                "process_name": "カシメ",
            },
            {
                "id": 13,
                "tenant_id": TENANT,
                "product_id": 100,
                "sequence_order": 3,
                "process_name": "クグシ",
            },
            {
                "id": 91,
                "tenant_id": OTHER_TENANT,
                "product_id": 900,
                "sequence_order": 1,
                "process_name": "プレス",
            },
        ],
        "orders": [
            {
                "id": 1,
                "tenant_id": TENANT,
                "status": "confirmed",
                "product_id": 100,
                "customer_id": 10,
                "quantity": 100,
                "deadline_date": None,
                "confirmed_deadline": "2026-10-10",
                # JST では 9/10（UTC の 9/9 夜）
                "order_date": "2026-09-09T20:00:00+00:00",
            },
            {
                "id": 2,
                "tenant_id": TENANT,
                "status": "in_progress",
                "product_id": 100,
                "customer_id": 10,
                "quantity": 100,
                "deadline_date": "2026-10-20",
                "confirmed_deadline": None,
                "order_date": "2026-09-01T00:00:00+00:00",
            },
            # 候補外: ステータス・製品未照合・他テナント
            {
                "id": 3,
                "tenant_id": TENANT,
                "status": "shipped",
                "product_id": 100,
                "customer_id": 10,
                "quantity": 100,
                "deadline_date": "2026-09-01",
                "confirmed_deadline": None,
                "order_date": None,
            },
            {
                "id": 4,
                "tenant_id": TENANT,
                "status": "draft",
                "product_id": 100,
                "customer_id": 10,
                "quantity": 100,
                "deadline_date": "2026-09-01",
                "confirmed_deadline": None,
                "order_date": None,
            },
            {
                "id": 5,
                "tenant_id": TENANT,
                "status": "confirmed",
                "product_id": None,
                "customer_id": 10,
                "quantity": 100,
                "deadline_date": "2026-09-01",
                "confirmed_deadline": None,
                "order_date": None,
            },
            {
                "id": 9,
                "tenant_id": OTHER_TENANT,
                "status": "confirmed",
                "product_id": 900,
                "customer_id": None,
                "quantity": 100,
                "deadline_date": "2026-09-01",
                "confirmed_deadline": None,
                "order_date": None,
            },
        ],
        "daily_report_entries": [
            _entry(1, 120, "プレス"),
            _entry(2, 30, "カシメ、仕上げ加工"),
            # 良品数0・空は読まない
            _entry(3, 0, "プレス"),
            _entry(4, None, "プレス"),
            # 製品が照合できない
            _entry(5, 10, "プレス", product="謎の部品"),
            {**_entry(6, 999, "プレス"), "tenant_id": OTHER_TENANT},
        ],
    }
    tables.update(overrides)
    return tables


def _rpc_params(db: MagicMock) -> dict[str, Any]:
    name, params = db.rpc.call_args_list[0].args
    assert name == "replace_daily_report_allocation"
    return params


def _manufactured_params(db: MagicMock) -> dict[str, Any]:
    name, params = db.rpc.call_args_list[1].args
    assert name == "apply_manufactured_orders"
    return params


def _lead_time_params(db: MagicMock) -> dict[str, Any]:
    name, params = db.rpc.call_args_list[2].args
    assert name == "replace_product_lead_times"
    return params


class TestRecomputeTenantAllocation:
    def test_replaces_allocation_with_matched_entries(self):
        db = _fake_db(_tables())

        summary = service.recompute_tenant_allocation(db, TENANT, COMPUTED_AT)

        params = _rpc_params(db)
        assert params["p_tenant_id"] == TENANT
        assert params["p_computed_at"] == COMPUTED_AT.isoformat()
        progress = {
            (p["order_id"], p["process_routing_id"]): p for p in params["p_progress"]
        }
        # 候補は同じテナントの confirmed / in_progress の受注だけ（全工程の行を持つ）
        assert set(progress) == {(o, r) for o in (1, 2) for r in (11, 12, 13)}
        # 受注1（confirmed_deadline 10/10）→ 受注2（deadline_date 10/20）の順に充当
        assert progress[(1, 11)] == {
            "order_id": 1,
            "process_routing_id": 11,
            "good_qty": 100,
            "first_actual_date": "2026-09-10",
            "last_actual_date": "2026-09-10",
            "status": "completed",
            "completed_by": "quantity",
        }
        assert progress[(2, 11)]["good_qty"] == 20
        # 「カシメ、仕上げ加工」は辞書が無いので照合できず、割り付けに使わない
        assert progress[(1, 12)]["status"] == "not_started"
        assert params["p_unallocated"] == []
        # 照合状況（#542）: 照合済み 120、照合できない「カシメ、仕上げ加工」30 と「謎の部品」10
        assert params["p_coverage"] == [
            {
                "work_month": "2026-09-01",
                "matched_rows": 1,
                "matched_qty": 120,
                "unmatched_rows": 2,
                "unmatched_qty": 40,
            }
        ]
        assert summary == {
            "status": "replaced",
            "entries": 1,
            "unmatched_entries": 2,
            "progress": 6,
            "unallocated": 0,
            "stock_estimates": 0,
            "manufactured": 0,
        }
        # 受注に割り付いた仕掛かりは作り置きにしない（120 のうち 100 が受注1、20 が受注2）
        assert params["p_stock"] == []

    def test_inspection_sheet_entries_are_marked_as_inspection(self):
        # シート名で検査部門の明細を見分ける（一部検査で前の工程を完了にしないため。Issue #817）
        tables = _tables(
            daily_report_entries=[
                _entry(1, 5, "プレス", sheet_name="2609製造"),
                _entry(2, 5, "プレス", sheet_name="26年9月検査部門用不良率管理"),
            ]
        )
        db = _fake_db(tables)

        entries, _ = service.load_actual_entries(
            db, TENANT, service.load_matcher(db, TENANT)
        )

        assert [e.is_inspection for e in entries] == [False, True]

    def test_alias_change_is_reflected_by_recomputation(self):
        tables = _tables()
        before = _fake_db(tables)
        service.recompute_tenant_allocation(before, TENANT, COMPUTED_AT)

        tables["process_name_aliases"] = [
            {
                "id": "a",
                "tenant_id": TENANT,
                "raw_text": "カシメ、仕上げ加工",
                "process_names": ["カシメ", "クグシ"],
            }
        ]
        after = _fake_db(tables)
        summary = service.recompute_tenant_allocation(after, TENANT, COMPUTED_AT)

        progress = {
            (p["order_id"], p["process_routing_id"]): p
            for p in _rpc_params(after)["p_progress"]
        }
        assert progress[(1, 12)]["good_qty"] == 30
        assert progress[(1, 13)]["good_qty"] == 30
        assert progress[(1, 12)]["status"] == "completed"
        assert progress[(1, 12)]["completed_by"] == "later_process"
        assert summary["unmatched_entries"] == 1

    def test_untracked_process_names_of_the_tenant_are_applied(self):
        # 日報で追わない工程（#681）。クグシ（13）の進捗の行は作らず、実績は untracked_process
        tables = _tables(
            untracked_process_names=[
                {"id": 1, "tenant_id": TENANT, "process_name": "クグシ"},
                # 他テナントの設定は効かない
                {"id": 2, "tenant_id": OTHER_TENANT, "process_name": "プレス"},
            ]
        )
        tables["daily_report_entries"].append(_entry(7, 10, "クグシ"))
        db = _fake_db(tables)

        service.recompute_tenant_allocation(db, TENANT, COMPUTED_AT)

        params = _rpc_params(db)
        assert {p["process_routing_id"] for p in params["p_progress"]} == {11, 12}
        assert [(u["entry_id"], u["reason"]) for u in params["p_unallocated"]] == [
            (7, "untracked_process")
        ]
        # 作り置きの推定の工程の並びにも入れない
        assert all(s["process_name"] != "クグシ" for s in params["p_stock"])

    def test_trade_flows_of_the_tenant_are_loaded(self):
        # 商流（#744）。他テナントの行は読まない
        row = {"product_id": 100, "report_customer_id": 1, "order_customer_id": 2}
        db = _fake_db(
            _tables(
                customer_trade_flows=[
                    {"id": "a", "tenant_id": TENANT, **row},
                    {"id": "b", "tenant_id": OTHER_TENANT, **row, "product_id": 200},
                ]
            )
        )
        assert service.load_trade_flows(db, TENANT) == {TradeFlow(100, 1, 2)}

    def test_unallocated_actuals_are_sent_with_reason(self):
        tables = _tables()
        tables["daily_report_entries"].append(_entry(7, 500, "プレス"))
        db = _fake_db(tables)

        service.recompute_tenant_allocation(db, TENANT, COMPUTED_AT)

        assert _rpc_params(db)["p_unallocated"] == [
            {
                "entry_id": 7,
                "product_id": 100,
                "customer_id": 10,
                "process_name": "プレス",
                "work_date": "2026-09-10",
                # 1件目の 120 で残り 80、500 のうち 80 を充当して 420 があふれる
                "qty": 420,
                "reason": "exceeds_order_qty",
            }
        ]

    def test_order_date_is_compared_as_jst_date(self):
        tables = _tables()
        # 受注1の受注日は JST 9/10。9/9 の実績は受注1に充当せず受注2へ
        tables["daily_report_entries"] = [
            {**_entry(1, 10, "プレス"), "work_date": "2026-09-09"}
        ]
        db = _fake_db(tables)

        service.recompute_tenant_allocation(db, TENANT, COMPUTED_AT)

        progress = {
            (p["order_id"], p["process_routing_id"]): p
            for p in _rpc_params(db)["p_progress"]
        }
        assert progress[(1, 11)]["good_qty"] == 0
        assert progress[(2, 11)]["good_qty"] == 10

    def test_returns_stale_from_rpc(self):
        db = _fake_db(_tables(), rpc_result="stale")

        summary = service.recompute_tenant_allocation(db, TENANT, COMPUTED_AT)

        assert summary["status"] == "stale"


class TestRecomputeAllTenants:
    def test_targets_tenants_with_sheets_or_previous_runs(self):
        db = _fake_db(
            {
                "daily_report_sheets": [
                    {"tenant_id": TENANT, "sheet_name": "2609製造"},
                    {"tenant_id": TENANT, "sheet_name": "2610製造"},
                ],
                # 明細が無くなったテナントも前回の結果を空で置き換える
                "daily_report_allocation_runs": [{"tenant_id": OTHER_TENANT}],
            }
        )

        assert service.list_target_tenants(db) == [TENANT, OTHER_TENANT]

    def test_one_tenant_failure_does_not_stop_others(self, monkeypatch):
        monkeypatch.setattr(
            service, "list_target_tenants", lambda _db: ["t1", "t2", "t3"]
        )
        results = {
            "t1": {
                "status": "replaced",
                "entries": 3,
                "unmatched_entries": 1,
                "progress": 5,
                "unallocated": 2,
                "stock_estimates": 4,
                "manufactured": 6,
            },
            "t3": {
                "status": "stale",
                "entries": 0,
                "unmatched_entries": 0,
                "progress": 0,
                "unallocated": 0,
                "stock_estimates": 0,
                "manufactured": 0,
            },
        }

        def recompute(_db, tenant_id):
            if tenant_id == "t2":
                raise RuntimeError("boom")
            return results[tenant_id]

        monkeypatch.setattr(service, "recompute_tenant_allocation", recompute)

        assert service.recompute_all_tenants(MagicMock()) == {
            "tenants": 3,
            "replaced": 1,
            "stale": 1,
            "failed": 1,
            "progress": 5,
            "unallocated": 2,
            "unmatched_entries": 1,
            "stock_estimates": 4,
            "manufactured": 6,
        }


class TestStockEstimates:
    """作り置きの推定（#591）を割り付けと同じ再計算で求め、同じ RPC で送る。"""

    @staticmethod
    def _without_shipped(tables):
        """出荷済みの受注（受注3、納期 9/1）を外す。日報の最後の工程の後の作り置きをその数量で減らすため"""
        tables["orders"] = [o for o in tables["orders"] if o["status"] != "shipped"]
        return tables

    def _stock(self, tables) -> list[dict[str, Any]]:
        db = _fake_db(tables)
        summary = service.recompute_tenant_allocation(db, TENANT, COMPUTED_AT)
        params = _rpc_params(db)
        assert summary["stock_estimates"] == len(params["p_stock"])
        return params["p_stock"]

    def test_actuals_before_order_date_are_sent_as_stock(self):
        tables = self._without_shipped(
            _tables(
                daily_report_entries=[
                    # 受注日（9/10・9/1）より前のプレス 80 は作り置き
                    {**_entry(1, 80, "プレス"), "work_date": "2026-08-20"},
                ]
            )
        )

        assert self._stock(tables) == [
            {
                "product_id": 100,
                "process_name": "プレス",
                "next_process_name": None,
                "qty": 80,
                "last_movement_date": "2026-08-20",
            }
        ]

    def test_entries_without_good_qty_still_consume_previous_process(self):
        tables = _tables(
            daily_report_entries=[
                {**_entry(1, 80, "プレス"), "work_date": "2026-08-20"},
                # カシメで 30 加工して全部不良。作り置きのプレス 30 を使っている
                {
                    **_entry(2, 0, "カシメ"),
                    "work_date": "2026-08-21",
                    "processed_qty": 30,
                },
            ]
        )

        stock = self._stock(tables)

        assert [
            (s["process_name"], s["next_process_name"], s["qty"]) for s in stock
        ] == [("プレス", "カシメ", 50)]

    def test_shipped_orders_reduce_last_process_by_shipped_date(self):
        tables = _tables(
            daily_report_entries=[
                {**_entry(1, 150, "プレス"), "work_date": "2026-08-20"},
            ]
        )
        # 受注3（出荷済み 100）: shipped_at の JST 暦日（8/22）に減る
        tables["orders"][2] = {
            **tables["orders"][2],
            "shipped_at": "2026-08-21T16:00:00+00:00",
        }

        stock = self._stock(tables)

        assert [(s["qty"], s["last_movement_date"]) for s in stock] == [
            (50, "2026-08-22")
        ]

    def test_feedback_not_stocked_hides_estimate(self):
        tables = _tables(
            daily_report_entries=[
                {**_entry(1, 80, "プレス"), "work_date": "2026-08-20"},
            ],
            daily_report_stock_feedback=[
                {
                    "id": "f1",
                    "tenant_id": TENANT,
                    "product_id": 100,
                    "kind": "not_stocked",
                    "process_name": None,
                    "baseline_qty": None,
                    "baseline_date": None,
                },
                # 他テナントの指摘は読まない
                {
                    "id": "f2",
                    "tenant_id": OTHER_TENANT,
                    "product_id": 100,
                    "kind": "stock_process",
                    "process_name": "プレス",
                    "baseline_qty": 999,
                    "baseline_date": "2026-09-01",
                },
            ],
        )

        assert self._stock(tables) == []

    def test_feedback_baseline_is_used(self):
        tables = self._without_shipped(
            _tables(
                daily_report_entries=[
                    {**_entry(1, 80, "プレス"), "work_date": "2026-08-20"},
                ],
                daily_report_stock_feedback=[
                    {
                        "id": "f1",
                        "tenant_id": TENANT,
                        "product_id": 100,
                        "kind": "stock_process",
                        "process_name": "プレス",
                        "baseline_qty": 30,
                        "baseline_date": "2026-08-25",
                    },
                ],
            )
        )

        assert [(s["qty"], s["last_movement_date"]) for s in self._stock(tables)] == [
            (30, "2026-08-25")
        ]

    def test_load_shipped_orders_falls_back_to_deadline(self):
        db = _fake_db(
            {
                "orders": [
                    {
                        "id": 1,
                        "tenant_id": TENANT,
                        "status": "shipped",
                        "product_id": 100,
                        "quantity": 10,
                        "shipped_at": None,
                        "deadline_date": None,
                        "confirmed_deadline": "2026-09-30",
                    },
                    {
                        "id": 2,
                        "tenant_id": TENANT,
                        "status": "completed",
                        "product_id": 100,
                        "quantity": 20,
                        "shipped_at": "2026-09-01T01:00:00+00:00",
                        "deadline_date": "2026-09-30",
                    },
                    # 候補外: 生産中・修理（製品なし）・他テナント
                    {
                        "id": 3,
                        "tenant_id": TENANT,
                        "status": "in_progress",
                        "product_id": 100,
                    },
                    {
                        "id": 4,
                        "tenant_id": TENANT,
                        "status": "shipped",
                        "product_id": None,
                    },
                    {
                        "id": 5,
                        "tenant_id": OTHER_TENANT,
                        "status": "shipped",
                        "product_id": 100,
                    },
                ]
            }
        )

        assert service.load_shipped_orders(db, TENANT) == [
            ShippedOrderRef(product_id=100, quantity=10, shipped_on=date(2026, 9, 30)),
            ShippedOrderRef(product_id=100, quantity=20, shipped_on=date(2026, 9, 1)),
        ]


class TestParsing:
    @pytest.mark.parametrize(
        ("value", "expected"),
        [
            ("2026-09-09T15:00:00+00:00", date(2026, 9, 10)),
            ("2026-09-09T14:59:59Z", date(2026, 9, 9)),
            # オフセット無しは JST とみなす
            ("2026-09-09T23:00:00", date(2026, 9, 9)),
            (None, None),
            ("not-a-date", None),
        ],
    )
    def test_order_date_to_jst_date(self, value, expected):
        assert service._to_jst_date(value) == expected

    def test_invalid_date_only_value_is_none(self):
        assert service._parse_date("2026-02-30") is None
        assert service._parse_date("2026-09-10") == date(2026, 9, 10)


class TestFetch:
    def test_fetch_order_progress_flattens_routing_and_sorts_by_sequence(self):
        rows = [
            {
                "tenant_id": TENANT,
                "order_id": 1,
                "process_routing_id": 13,
                "good_qty": 0,
                "status": "not_started",
                "process_routings": {"sequence_order": 2, "process_name": "カシメ"},
                "orders": {"quantity": 100},
            },
            {
                "tenant_id": TENANT,
                "order_id": 1,
                "process_routing_id": 14,
                "good_qty": 5,
                "status": "in_progress",
                "process_routings": {"sequence_order": 1, "process_name": "プレス"},
                "orders": {"quantity": 100},
            },
            {
                "tenant_id": TENANT,
                "order_id": 2,
                "process_routing_id": 14,
                "good_qty": 0,
                "status": "not_started",
                "process_routings": None,
            },
        ]
        db = _fake_db({"order_process_progress": rows})

        result = service.fetch_order_progress(db, TENANT, [1])

        assert [
            (
                r["process_routing_id"],
                r["sequence_order"],
                r["process_name"],
                r["order_quantity"],
            )
            for r in result
        ] == [
            (14, 1, "プレス", 100),
            (13, 2, "カシメ", 100),
        ]
        assert "process_routings" not in result[0]
        assert "orders" not in result[0]
        assert result[0]["planned_end_datetime"] is None

    def test_fetch_order_progress_attaches_latest_planned_end_per_routing(self):
        progress = [
            {
                "tenant_id": TENANT,
                "order_id": 1,
                "process_routing_id": 14,
                "good_qty": 5,
                "status": "in_progress",
                "process_routings": {"sequence_order": 1, "process_name": "プレス"},
                "orders": {"quantity": 100},
            },
            {
                "tenant_id": TENANT,
                "order_id": 1,
                "process_routing_id": 13,
                "good_qty": 0,
                "status": "not_started",
                "process_routings": {"sequence_order": 2, "process_name": "カシメ"},
                "orders": {"quantity": 100},
            },
        ]

        def schedule(schedule_id, routing_id, end, tenant=TENANT, order_id=1):
            return {
                "id": schedule_id,
                "tenant_id": tenant,
                "order_id": order_id,
                "process_routing_id": routing_id,
                "end_datetime": end,
            }

        schedules = [
            # 日をまたぐ工程は複数のセグメントに分かれる。最後のセグメントの終了を使う
            schedule(1, 14, "2026-09-10T08:00:00+00:00"),
            schedule(2, 14, "2026-09-11T03:00:00Z"),
            schedule(3, 14, "2026-09-09T08:00:00+00:00"),
            # 他テナント・他の受注のスケジュールは使わない
            schedule(4, 13, "2026-12-31T08:00:00+00:00", tenant=OTHER_TENANT),
            schedule(5, 13, "2026-12-31T08:00:00+00:00", order_id=2),
        ]
        db = _fake_db(
            {"order_process_progress": progress, "production_schedules": schedules}
        )

        result = service.fetch_order_progress(db, TENANT, [1])

        assert {r["process_routing_id"]: r["planned_end_datetime"] for r in result} == {
            14: datetime(2026, 9, 11, 3, 0, tzinfo=UTC),
            13: None,
        }

    def test_fetch_unallocated_actuals_attaches_entry_columns(self):
        rows = [
            {
                "tenant_id": TENANT,
                "id": 1,
                "work_date": "2026-09-01",
                "daily_report_entries": {
                    "sheet_name": "2609製造",
                    "row_no": 5,
                    "customer_raw": "顧客A",
                    "product_raw": "ピン",
                    "process_raw": "プレス",
                },
            },
            {
                "tenant_id": TENANT,
                "id": 2,
                "work_date": "2026-09-03",
                "daily_report_entries": None,
            },
        ]
        db = _fake_db({"daily_report_unallocated_actuals": rows})

        result = service.fetch_unallocated_actuals(db, TENANT)

        assert [r["id"] for r in result] == [2, 1]
        assert result[1]["sheet_name"] == "2609製造"
        assert result[1]["row_no"] == 5
        assert result[0]["product_raw"] is None
        assert "daily_report_entries" not in result[0]

    def test_fetch_unallocated_actuals_filters_group_and_period(self):
        def row(row_id, work_date, **extra):
            return {
                "tenant_id": TENANT,
                "id": row_id,
                "product_id": 100,
                "process_name": "プレス",
                "reason": "no_candidate_order",
                "work_date": work_date,
                "daily_report_entries": None,
                **extra,
            }

        rows = [
            row(1, "2026-09-01"),
            row(2, "2026-08-31"),
            row(3, None),
            row(4, "2026-09-05"),
            row(5, "2026-09-02", product_id=200),
            row(6, "2026-09-02", process_name="カシメ"),
            row(7, "2026-09-02", reason="before_order_date"),
        ]
        db = _fake_db({"daily_report_unallocated_actuals": rows})

        result = service.fetch_unallocated_actuals(
            db,
            TENANT,
            product_id=100,
            process_name="プレス",
            reason="no_candidate_order",
            since=date(2026, 9, 1),
        )

        # 加工日の新しい順、加工日の無い行は期間にかかわらず含めて最後
        assert [r["id"] for r in result] == [4, 1, 3]
        assert [
            r["id"]
            for r in service.fetch_unallocated_actuals(
                db, TENANT, product_id=100, limit=2
            )
        ] == [4, 6]

    def test_fetch_last_computed_at(self):
        db = _fake_db(
            {
                "daily_report_allocation_runs": [
                    {"tenant_id": TENANT, "computed_at": "2026-10-01T03:00:00+00:00"}
                ]
            }
        )

        assert service.fetch_last_computed_at(db, TENANT) == "2026-10-01T03:00:00+00:00"
        assert service.fetch_last_computed_at(db, OTHER_TENANT) is None


INSPECTION_SHEET = "26年9月検査部門用不良率管理"


class TestManufactured:
    """製造完了（推定）の反映 (Issue #823)。クグシを検査の工程として使う。"""

    def _run(self, rpc_result="replaced", **overrides):
        tables = _tables(
            daily_report_entries=[
                _entry(1, 100, "カシメ"),
                _entry(
                    2,
                    100,
                    "クグシ",
                    work_date="2026-09-12",
                    sheet_name=INSPECTION_SHEET,
                ),
            ],
            **overrides,
        )
        db = _fake_db(tables, rpc_result)
        service.recompute_tenant_allocation(db, TENANT, COMPUTED_AT)
        return db

    def test_inspected_order_is_sent_with_evidence(self):
        params = _manufactured_params(self._run())

        assert params["p_computed_at"] == COMPUTED_AT.isoformat()
        assert params["p_estimates"] == [
            {
                "order_id": 1,
                "manufactured_on": "2026-09-12",
                "inspection_process_name": "クグシ",
                "inspection_first_on": "2026-09-12",
                "inspection_last_on": "2026-09-12",
                "inspection_qty": 100,
                "assembly_process_name": "カシメ",
                "assembly_on": "2026-09-10",
                "assembly_qty": 100,
            }
        ]

    def test_recomputation_keeps_manufactured_order(self):
        # 製造完了になった注文を候補から外すと、次の再計算で生産中に戻る
        orders = [
            {**o, "status": "manufactured"} if o["id"] == 1 else o
            for o in _tables()["orders"]
        ]
        params = _manufactured_params(self._run(orders=orders))

        assert [m["order_id"] for m in params["p_estimates"]] == [1]

    def test_stale_result_does_not_change_statuses(self):
        db = self._run(rpc_result="stale")

        assert [c.args[0] for c in db.rpc.call_args_list] == [
            "replace_daily_report_allocation"
        ]

    def test_correction_is_applied_and_canceled_one_is_ignored(self):
        row = {
            "id": 1,
            "tenant_id": TENANT,
            "order_id": 1,
            "reassigned_order_id": 2,
            "manufactured_on": "2026-09-12",
            "inspection_from": "2026-09-12",
            "inspection_to": "2026-09-12",
            "canceled_at": None,
        }
        table = "order_manufactured_corrections"

        active = _manufactured_params(self._run(**{table: [row]}))
        canceled = _manufactured_params(
            self._run(**{table: [{**row, "canceled_at": "2026-09-13T00:00:00Z"}]})
        )

        assert [m["order_id"] for m in active["p_estimates"]] == [2]
        assert [m["order_id"] for m in canceled["p_estimates"]] == [1]

    def test_order_shipped_in_yayoi_does_not_receive_later_inspection(
        self, monkeypatch
    ):
        monkeypatch.setattr(
            service,
            "load_full_shipments",
            lambda *_: {1: FullShipment(date(2026, 9, 11), date(2026, 9, 11))},
        )

        assert _manufactured_params(self._run())["p_estimates"] == []

    def test_last_correction_wins(self):
        def row(row_id, order_id, reassigned):
            return {
                "id": row_id,
                "order_id": order_id,
                "reassigned_order_id": reassigned,
                "manufactured_on": "2026-09-12",
                "inspection_from": "2026-09-10",
                "inspection_to": "2026-09-12",
            }

        # 1 → 2 に付け替えた後、2 も違うとして 3 に付け替えた
        resolved = service.resolve_manufactured_corrections(
            [row(2, 2, 3), row(1, 1, 2)]
        )

        assert {c.order_id: c.kind for c in resolved} == {
            1: "rejected",
            2: "rejected",
            3: "assigned",
        }


class TestLeadTimes:
    """受注から完了までの実績の日数を、割り付けの再計算の最後に置き換える (Issue #824)。"""

    def _run(self, monkeypatch=None, shipped=None, **overrides):
        if monkeypatch is not None:
            monkeypatch.setattr(
                service, "load_full_shipments", lambda *_: shipped or {}
            )
        db = _fake_db(_tables(**overrides))
        service.recompute_tenant_allocation(db, TENANT, COMPUTED_AT)
        params = _lead_time_params(db)
        assert params["p_computed_at"] == COMPUTED_AT.isoformat()
        return {o["order_id"]: o for o in params["p_orders"]}

    def test_shipped_order_keeps_process_dates_of_previous_result(self, monkeypatch):
        # 受注3は送品済みで割り付けの候補でない。前回の結果から工程の日付を引き継ぐ
        previous = {
            "order_id": 3,
            "tenant_id": TENANT,
            "first_process_on": "2026-09-03",
            "next_process_on": None,
            "next_process_name": None,
        }
        orders = _tables()["orders"]
        next(o for o in orders if o["id"] == 3)["order_date"] = "2026-09-01"

        result = self._run(
            monkeypatch,
            {3: FullShipment(date(2026, 9, 20), date(2026, 9, 10))},
            orders=orders,
            order_lead_times=[previous],
        )

        # 最新の売上日ではなく、数量がそろった日まで
        assert result[3]["source"] == "shipped"
        assert result[3]["completed_on"] == "2026-09-10"
        assert (result[3]["lead_days"], result[3]["process_days"]) == (9, 7)

    def test_override_is_read_and_other_tenants_are_ignored(self, monkeypatch):
        result = self._run(
            monkeypatch,
            order_lead_time_overrides=[
                {
                    "order_id": 2,
                    "tenant_id": TENANT,
                    "excluded": True,
                    "completed_on": "2026-09-21",
                },
                {
                    "order_id": 9,
                    "tenant_id": OTHER_TENANT,
                    "excluded": True,
                    "completed_on": None,
                },
            ],
        )

        assert result[2]["excluded"] is True
        assert result[2]["source"] == "corrected"
        assert 9 not in result

    def test_stale_allocation_does_not_replace(self):
        db = _fake_db(_tables(), rpc_result="stale")
        service.recompute_tenant_allocation(db, TENANT, COMPUTED_AT)
        assert db.rpc.call_count == 1

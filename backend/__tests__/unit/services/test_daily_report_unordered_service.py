"""③「受注の無い製造を確かめる」の行き先の参照のテスト (Issue #740)。"""

from datetime import UTC, date, datetime
from typing import Any
from unittest.mock import MagicMock

import pytest
from app.services import daily_report_unordered_service as service

TENANT = "tenant-1"
OTHER_TENANT = "tenant-2"
TODAY = date(2026, 10, 21)


class _FakeNot:
    def __init__(self, query: _FakeQuery):
        self._query = query

    def is_(self, column, value):
        assert value == "null"
        self._query._rows = [r for r in self._query._rows if r.get(column) is not None]
        return self._query


class _FakeQuery:
    """PostgREST のクエリチェーンを受け、絞り込みを行に適用して `.range()` の範囲を返す。"""

    def __init__(self, rows: list[dict[str, Any]]):
        self._rows = list(rows)
        self._range: tuple[int, int] | None = None
        self.not_ = _FakeNot(self)

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, column, value):
        self._rows = [r for r in self._rows if r.get(column) == value]
        return self

    def in_(self, column, values):
        self._rows = [r for r in self._rows if r.get(column) in values]
        return self

    def gte(self, column, value):
        self._rows = [r for r in self._rows if (r.get(column) or "") >= value]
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


def _fake_db(tables: dict[str, list[dict[str, Any]]]):
    db = MagicMock()
    db.table.side_effect = lambda name: _FakeQuery(tables.get(name, []))
    return db


def _unallocated(row_id, qty, reason, work_date, **extra):
    return {
        "tenant_id": TENANT,
        "id": row_id,
        "product_id": 100,
        "customer_id": 10,
        "process_name": "プレス",
        "work_date": work_date,
        "qty": qty,
        "reason": reason,
        "daily_report_entries": {"product_raw": "ピン", "customer_raw": "A社"},
        **extra,
    }


def _order(order_id, status, **extra):
    return {
        "tenant_id": TENANT,
        "id": order_id,
        "order_number": f"R-{order_id}",
        "product_id": 100,
        "customer_id": 10,
        "status": status,
        "quantity": 100,
        "order_date": "2026-09-01T00:00:00+09:00",
        "deadline_date": None,
        "confirmed_deadline": None,
        "shipped_at": None,
        **extra,
    }


def _tables() -> dict[str, list[dict[str, Any]]]:
    return {
        "daily_report_allocation_runs": [
            {"tenant_id": TENANT, "computed_at": "2026-10-21T03:00:00+00:00"},
            {"tenant_id": OTHER_TENANT, "computed_at": "x"},
        ],
        "daily_report_unallocated_actuals": [
            # 出荷日（JST の暦日 9/30）以前 → 参考・出荷した受注の分
            _unallocated(1, 40, "no_candidate_order", "2026-09-30", product_id=200),
            # 受注日（JST 10/2）より前で、同じ顧客の後の受注にプレスの残りがある
            _unallocated(2, 70, "before_order_date", "2026-09-25"),
            _unallocated(
                3,
                60,
                "before_order_date",
                "2026-09-26",
                process_name="カシメ",
                daily_report_entries={"product_raw": "ピン ", "customer_raw": "Ａ社"},
            ),
            # 期間外（7月）。行き先の判定には使うが、まとまりには含めない
            _unallocated(4, 5, "no_candidate_order", "2026-07-10", product_id=300),
            # 期間内で受注の無い製品 → 受注を起票する
            _unallocated(5, 15, "no_candidate_order", "2026-10-10", product_id=300),
            # 加工日が空欄は期間にかかわらず含める
            _unallocated(6, 8, "no_work_date", None, customer_id=None),
            # 工程に関する未割当は②で扱う
            _unallocated(7, 999, "no_routing_process", "2026-10-01"),
            {
                **_unallocated(8, 999, "no_candidate_order", "2026-10-01"),
                "tenant_id": OTHER_TENANT,
            },
        ],
        "orders": [
            # shipped_at は UTC。JST では 9/30
            _order(
                1,
                "shipped",
                product_id=200,
                shipped_at="2026-09-29T16:00:00+00:00",
            ),
            # order_date は UTC 10/1 17:00 ＝ JST 10/2
            _order(
                2,
                "in_progress",
                order_date="2026-10-01T17:00:00+00:00",
                deadline_date="2026-11-30",
            ),
            _order(3, "canceled"),
        ],
        "order_process_progress": [
            {
                "tenant_id": TENANT,
                "order_id": 2,
                "process_routing_id": 21,
                "good_qty": 30,
                "process_routings": {"sequence_order": 1, "process_name": "プレス"},
            },
            {
                "tenant_id": TENANT,
                "order_id": 2,
                "process_routing_id": 22,
                "good_qty": 40,
                "process_routings": {"sequence_order": 2, "process_name": "カシメ"},
            },
        ],
        "process_routings": [
            {
                "tenant_id": TENANT,
                "id": 21,
                "product_id": 100,
                "sequence_order": 1,
                "process_name": "プレス",
            },
            {
                "tenant_id": TENANT,
                "id": 22,
                "product_id": 100,
                "sequence_order": 2,
                "process_name": "カシメ",
            },
        ],
        "daily_report_stock_estimates": [],
        "customers": [
            {"tenant_id": TENANT, "id": 10, "name": "株式会社A", "alias": "A"},
        ],
        "products": [
            {"tenant_id": TENANT, "id": 100, "name": "ピン", "code": "12345"},
            {"tenant_id": TENANT, "id": 200, "name": "カラー", "code": None},
            {"tenant_id": TENANT, "id": 300, "name": "シャフト", "code": None},
        ],
    }


@pytest.fixture()
def forecast_marks(monkeypatch):
    marks = {
        300: [
            {"forecast_id": 1, "customer_id": 99, "customer_name": "Z"},
            {"forecast_id": 2, "customer_id": 10, "customer_name": "A"},
        ]
    }
    loader = MagicMock(return_value=marks)
    monkeypatch.setattr(service, "load_product_forecast_marks", loader)
    return loader


def test_get_unordered(forecast_marks):
    result = service.get_unordered(_fake_db(_tables()), TENANT, months=3, today=TODAY)

    assert result["computed_at"] == "2026-10-21T03:00:00+00:00"
    assert result["since"] == date(2026, 8, 1)
    items = result["items"]
    assert [(i["product_id"], i["destination"], i["qty"]) for i in items] == [
        # プレス 70・カシメ 60 の最大
        (100, "allocate_later", 70),
        (200, "ref_shipped", 40),
        (300, "register", 15),
        (100, "fix_report", 8),
    ]

    later = items[0]
    assert later["customer_id"] == 10
    assert later["customer_name"] == "A"
    assert later["product_code"] == "12345"
    assert later["processes"] == [
        {"process_name": "プレス", "row_count": 1, "qty": 70},
        {"process_name": "カシメ", "row_count": 1, "qty": 60},
    ]
    assert later["product_raws"] == ["ピン"]
    assert later["customer_raws"] == ["A社", "Ａ社"]
    assert later["first_work_date"] == "2026-09-25"
    assert later["last_work_date"] == "2026-09-26"
    assert later["forecasts"] == []
    # 行の説明に使う同じ顧客の確定済み・生産中の受注（#741）
    assert (later["open_order_count"], later["open_order_quantity"]) == (1, 100)
    assert later["last_shipped_on"] is None
    assert later["candidate_orders"] == [
        {
            "id": 2,
            "order_number": "R-2",
            "product_name": "ピン",
            "product_code": "12345",
            "customer_id": 10,
            "customer_name": "A",
            "order_date": "2026-10-02",
            "desired_deadline": "2026-11-30",
            "quantity": 100,
            "processes": [
                {"process_name": "プレス", "good_qty": 30, "remaining": 70},
                {"process_name": "カシメ", "good_qty": 40, "remaining": 60},
            ],
        }
    ]

    register = items[2]
    assert register["row_count"] == 1
    assert (register["open_order_count"], register["open_order_quantity"]) == (0, 0)
    # 出荷日は JST の暦日
    assert items[1]["last_shipped_on"] == "2026-09-30"
    # 日報の顧客先と同じ顧客の内示が先
    assert [m["forecast_id"] for m in register["forecasts"]] == [2, 1]
    assert register["candidate_orders"] == []

    fix = items[3]
    assert fix["customer_id"] is None
    assert fix["customer_name"] is None
    assert items[1]["forecasts"] == []


def test_get_unordered_offers_order_confirmed_before_recompute(forecast_marks):
    """再計算の前に確定した受注（進捗の行が無い）も、日報で追う工程で引き当ての候補になる (Issue #743)。"""
    tables = _tables()
    # ③から今日起票して確定した受注（製品 300 は受注が無く「受注を起票する」だった）
    tables["orders"].append(
        _order(
            9,
            "confirmed",
            product_id=300,
            quantity=20,
            order_date="2026-10-21T01:00:00+00:00",
        )
    )
    tables["process_routings"] += [
        {
            "tenant_id": TENANT,
            "id": 31,
            "product_id": 300,
            "sequence_order": 1,
            "process_name": "プレス",
        },
        {
            "tenant_id": TENANT,
            "id": 32,
            "product_id": 300,
            "sequence_order": 2,
            "process_name": " 検査 ",
        },
    ]
    tables["untracked_process_names"] = [
        {"tenant_id": TENANT, "id": 1, "process_name": "検査"},
        {"tenant_id": OTHER_TENANT, "id": 2, "process_name": "プレス"},
    ]
    result = service.get_unordered(_fake_db(tables), TENANT, months=3, today=TODAY)

    row = next(i for i in result["items"] if i["product_id"] == 300)
    assert row["destination"] == "allocate_later"
    assert [o["id"] for o in row["candidate_orders"]] == [9]
    assert row["candidate_orders"][0]["processes"] == [
        {"process_name": "プレス", "good_qty": 0, "remaining": 20},
    ]
    assert row["forecasts"] == []


def test_get_unordered_skips_forecasts_without_register(forecast_marks):
    tables = _tables()
    tables["daily_report_unallocated_actuals"] = [
        _unallocated(6, 8, "no_work_date", None)
    ]
    result = service.get_unordered(_fake_db(tables), TENANT, months=None, today=TODAY)

    assert result["since"] is None
    assert [i["destination"] for i in result["items"]] == ["fix_report"]
    forecast_marks.assert_not_called()


def test_get_unordered_without_run(forecast_marks):
    tables = _tables()
    tables["daily_report_allocation_runs"] = []
    tables["daily_report_unallocated_actuals"] = []
    result = service.get_unordered(_fake_db(tables), TENANT, months=3, today=TODAY)

    assert result["computed_at"] is None
    assert result["items"] == []


# --- 反映待ちの引き当て・③からの引き当て (Issue #742) ---

NOW = datetime(2026, 10, 21, 4, 0, tzinfo=UTC)


def _stock_assignment(order_id, process_name, qty, updated_at, **extra):
    return {
        "tenant_id": TENANT,
        "id": f"a-{order_id}-{process_name}",
        "order_id": order_id,
        "process_name": process_name,
        "qty": qty,
        "assigned_on": "2026-10-21",
        "updated_at": updated_at,
        **extra,
    }


def _unordered_assignment(assignment_id, created_at, **extra):
    return {
        "tenant_id": TENANT,
        "id": assignment_id,
        "order_id": 2,
        "customer_id": 10,
        "destination": "allocate_later",
        "processes": [{"process_name": "プレス", "qty": 50, "previous_qty": 0}],
        "product_raws": ["ピン"],
        "customer_raws": ["A社"],
        "first_work_date": "2026-09-25",
        "last_work_date": "2026-09-25",
        "row_count": 1,
        "created_at": created_at,
        "canceled_at": None,
        "replaced_by": None,
        **extra,
    }


def test_get_unordered_subtracts_pending_assignments(forecast_marks):
    """反映待ちの引き当ては未割当の実績から引き、受注の良品数に足す。0 になった工程は③の行から消える。"""
    tables = _tables()
    tables["daily_report_stock_assignments"] = [
        # 計算の後に足した（反映待ち）。前回の割り付けで 10 を充当済みなので増えたのは 60
        _stock_assignment(2, "カシメ", 70, "2026-10-21T03:30:00+00:00"),
        # 計算の前（反映済み）は差し引かない
        _stock_assignment(2, "プレス", 5, "2026-10-21T02:00:00+00:00"),
    ]
    tables["daily_report_stock_assignment_sources"] = [
        {
            "tenant_id": TENANT,
            "order_id": 2,
            "process_name": "カシメ",
            "entry_id": 1,
            "qty": 10,
        }
    ]
    tables["daily_report_unordered_assignments"] = [
        _unordered_assignment(
            "u-1",
            "2026-10-21T03:30:00+00:00",
            processes=[{"process_name": "カシメ", "qty": 60, "previous_qty": 10}],
        ),
        # 8日前（反映済み）は並べない
        _unordered_assignment("u-old", "2026-10-13T03:30:00+00:00"),
    ]
    result = service.get_unordered(
        _fake_db(tables), TENANT, months=3, today=TODAY, now=NOW
    )

    later = result["items"][0]
    assert later["destination"] == "allocate_later"
    # カシメの実績 60 はすべて引き当て済み
    assert later["processes"] == [{"process_name": "プレス", "row_count": 1, "qty": 70}]
    assert later["candidate_orders"][0]["processes"] == [
        {"process_name": "プレス", "good_qty": 30, "remaining": 70},
        {"process_name": "カシメ", "good_qty": 100, "remaining": 0},
    ]

    [assignment] = result["assignments"]
    assert assignment["id"] == "u-1"
    assert assignment["status"] == "pending"
    assert assignment["order"]["id"] == 2
    assert assignment["customer_name"] == "A"
    assert assignment["processes"] == [
        {"process_name": "カシメ", "qty": 60, "previous_qty": 10}
    ]
    assert assignment["qty"] == 60


def _row(**extra):
    return {
        "order_id": 2,
        "processes": [{"process_name": "プレス", "qty": 5}],
        "created_at": "2026-10-21T03:30:00+00:00",
        "canceled_at": None,
        "replaced_by": None,
        **extra,
    }


COMPUTED = datetime(2026, 10, 21, 3, 0, tzinfo=UTC)
KEYS = {(2, "プレス")}


@pytest.mark.parametrize(
    ("row", "keys", "expected"),
    [
        (_row(), KEYS, "pending"),
        (_row(created_at="2026-10-21T02:00:00+00:00"), KEYS, "applied"),
        # 受注詳細で工程ごと取り消した
        (_row(), set(), None),
        # 反映前に元に戻した
        (_row(canceled_at="2026-10-21T03:40:00+00:00"), set(), None),
        # 反映済みを取り消した
        (
            _row(
                created_at="2026-10-21T02:00:00+00:00",
                canceled_at="2026-10-21T03:40:00+00:00",
            ),
            set(),
            "cancel_pending",
        ),
        # 取り消しも反映済み
        (
            _row(
                created_at="2026-10-21T01:00:00+00:00",
                canceled_at="2026-10-21T02:00:00+00:00",
            ),
            set(),
            None,
        ),
        # 引き当て先を変えた元の記録
        (
            _row(
                created_at="2026-10-21T02:00:00+00:00",
                canceled_at="2026-10-21T03:40:00+00:00",
                replaced_by="u-2",
            ),
            set(),
            None,
        ),
    ],
)
def test_assignment_status(row, keys, expected):
    assert service.assignment_status(row, COMPUTED, keys) == expected


def _rpc_db(tables, rpc_row):
    db = _fake_db(tables)
    db.rpc.return_value.execute.return_value = MagicMock(data=rpc_row)
    return db


def test_add_assignment_computes_quantities():
    """引き当てる数は工程ごとに min(実績の数, 受注の残り)。画面からは受け取らない。"""
    rpc_row = {
        "id": "u-1",
        "order_id": 2,
        "processes": [
            {"process_name": "プレス", "qty": 70, "previous_qty": 0},
            {"process_name": "カシメ", "qty": 60, "previous_qty": 0},
        ],
    }
    db = _rpc_db(_tables(), rpc_row)
    result = service.add_assignment(
        db,
        TENANT,
        order_id=2,
        product_id=100,
        customer_id=10,
        destination="allocate_later",
    )

    assert result == rpc_row
    name, params = db.rpc.call_args.args
    assert name == "add_daily_report_unordered_assignment"
    assert params["p_processes"] == [
        {"process_name": "プレス", "qty": 70},
        {"process_name": "カシメ", "qty": 60},
    ]
    assert params["p_customer_id"] == 10
    assert params["p_product_raws"] == ["ピン"]
    assert params["p_customer_raws"] == ["A社", "Ａ社"]
    assert params["p_first_work_date"] == "2026-09-25"
    assert params["p_row_count"] == 2
    assert params["p_replaces"] is None


@pytest.mark.parametrize(
    "kwargs",
    [
        # 行き先が違う（取り直す前の画面）
        {"order_id": 2, "customer_id": 10, "destination": "allocate_other"},
        # 引き当てられる受注でない
        {"order_id": 1, "customer_id": 10, "destination": "allocate_later"},
    ],
)
def test_add_assignment_rejects_stale(kwargs):
    db = _rpc_db(_tables(), {})
    with pytest.raises(service.UnorderedAssignmentError) as exc:
        service.add_assignment(db, TENANT, product_id=100, **kwargs)
    assert exc.value.status_code == 409
    db.rpc.assert_not_called()


def test_add_assignment_rejects_pending_double_assignment():
    """反映待ちで受注の残りが無くなったら、同じ実績をもう一度引き当てられない。"""
    tables = _tables()
    tables["daily_report_stock_assignments"] = [
        _stock_assignment(2, "プレス", 70, "2026-10-21T03:30:00+00:00"),
        _stock_assignment(2, "カシメ", 60, "2026-10-21T03:30:00+00:00"),
    ]
    db = _rpc_db(tables, {})
    with pytest.raises(service.UnorderedAssignmentError):
        service.add_assignment(
            db,
            TENANT,
            order_id=2,
            product_id=100,
            customer_id=10,
            destination="allocate_later",
        )
    db.rpc.assert_not_called()


def test_retarget_assignment():
    tables = _tables()
    tables["orders"].append(
        _order(4, "confirmed", customer_id=20, deadline_date="2026-11-10")
    )
    tables["order_process_progress"].append(
        {
            "tenant_id": TENANT,
            "order_id": 4,
            "process_routing_id": 21,
            "good_qty": 80,
            "process_routings": {"sequence_order": 1, "process_name": "プレス"},
        }
    )
    tables["daily_report_unordered_assignments"] = [
        _unordered_assignment(
            "u-1",
            "2026-10-21T03:30:00+00:00",
            processes=[{"process_name": "プレス", "qty": 50, "previous_qty": 0}],
        )
    ]
    rpc_row = {"id": "u-2", "order_id": 4, "processes": []}
    db = _rpc_db(tables, [rpc_row])
    result = service.retarget_assignment(db, TENANT, "u-1", 4)

    assert result == {"id": "u-2", "order_id": 4, "processes": []}
    _, params = db.rpc.call_args.args
    assert params["p_order_id"] == 4
    # 受注4の残りは 20
    assert params["p_processes"] == [{"process_name": "プレス", "qty": 20}]
    assert params["p_destination"] == "allocate_other"
    assert params["p_replaces"] == "u-1"


def test_retarget_assignment_rejects_unknown_order():
    tables = _tables()
    tables["daily_report_unordered_assignments"] = [
        _unordered_assignment("u-1", "2026-10-21T03:30:00+00:00")
    ]
    db = _rpc_db(tables, {})
    # 今の受注には付け替えられない
    with pytest.raises(service.UnorderedAssignmentError) as exc:
        service.retarget_assignment(db, TENANT, "u-1", 2)
    assert exc.value.status_code == 409
    with pytest.raises(service.UnorderedAssignmentError) as exc:
        service.retarget_assignment(db, TENANT, "missing", 2)
    assert exc.value.status_code == 404


# --- 確かめた結果 (Issue #745) ---


def _review_row(qty, **extra):
    return {
        "tenant_id": TENANT,
        "id": "r-1",
        "product_id": 300,
        "customer_id": 10,
        "kind": "speculative",
        "qty": qty,
        "recorded_at": "2026-10-20T03:00:00+00:00",
        **extra,
    }


def test_get_unordered_moves_reviewed_rows_out_of_items(forecast_marks):
    """今の行の数量（すべての期間）が記録した数量以下なら items から外して reviewed に並べる。"""
    tables = _tables()
    # 製品 300 の受注を起票する行は、期間内 15・期間外 5 ですべての期間では 20
    tables["daily_report_unordered_reviews"] = [
        _review_row(20),
        {**_review_row(999), "id": "r-x", "tenant_id": OTHER_TENANT},
    ]
    result = service.get_unordered(_fake_db(tables), TENANT, months=3, today=TODAY)

    assert [i["product_id"] for i in result["items"]] == [100, 200, 100]
    [reviewed] = result["reviewed"]
    assert (reviewed["product_id"], reviewed["destination"]) == (300, "register")
    # 表示は期間で絞った数量
    assert reviewed["qty"] == 15
    assert reviewed["review"] == {
        "id": "r-1",
        "kind": "speculative",
        "qty": 20,
        "recorded_at": "2026-10-20T03:00:00+00:00",
    }
    assert all(i["review"] is None for i in result["items"])


def test_get_unordered_reopens_row_when_qty_increased(forecast_marks):
    """記録した後に数量が増えたら items に戻し、前の記録を添える（期間内の数量 15 でなく、すべての期間の 20 で比べる）。"""
    tables = _tables()
    tables["daily_report_unordered_reviews"] = [_review_row(15)]
    result = service.get_unordered(_fake_db(tables), TENANT, months=3, today=TODAY)

    assert result["reviewed"] == []
    register = next(i for i in result["items"] if i["destination"] == "register")
    assert register["review"]["qty"] == 15


def test_add_review_records_all_period_qty():
    rpc_row = _review_row(20, kind="spare")
    db = _rpc_db(_tables(), [rpc_row])
    result = service.add_review(
        db, TENANT, product_id=300, customer_id=10, kind="spare"
    )

    assert result == {
        "id": "r-1",
        "kind": "spare",
        "qty": 20,
        "recorded_at": "2026-10-20T03:00:00+00:00",
    }
    name, params = db.rpc.call_args.args
    assert name == "record_daily_report_unordered_review"
    assert params == {
        "p_tenant_id": TENANT,
        "p_product_id": 300,
        "p_customer_id": 10,
        "p_kind": "spare",
        # 期間にかかわらずすべての実績（7月の 5 と 10月の 15）
        "p_qty": 20,
    }


def test_add_review_rejects_rows_other_than_register():
    db = _rpc_db(_tables(), [])
    # 製品 100 は引き当ての行・日報を直してもらう行だけ
    for customer_id in (10, None):
        with pytest.raises(service.UnorderedAssignmentError) as exc:
            service.add_review(
                db, TENANT, product_id=100, customer_id=customer_id, kind="spare"
            )
        assert exc.value.status_code == 409
    db.rpc.assert_not_called()


def test_delete_review():
    db = MagicMock()
    query = db.table.return_value.delete.return_value.eq.return_value.eq.return_value
    query.execute.return_value = MagicMock(data=[{"id": "r-1"}])
    service.delete_review(db, TENANT, "r-1")
    db.table.assert_called_once_with("daily_report_unordered_reviews")
    db.table.return_value.delete.return_value.eq.assert_called_once_with(
        "tenant_id", TENANT
    )

    query.execute.return_value = MagicMock(data=[])
    with pytest.raises(service.UnorderedAssignmentError) as exc:
        service.delete_review(db, TENANT, "r-1")
    assert exc.value.status_code == 404

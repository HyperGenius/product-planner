"""③「受注の無い製造を確かめる」の行き先とまとまりのテスト (Issue #740)。"""

from datetime import date

from app.services.daily_report_allocator import TradeFlow
from app.services.daily_report_unordered import (
    SPARE_RATIO,
    OrderInfo,
    OrderProcessProgress,
    PendingAssignment,
    ProcessQty,
    RoutingProcess,
    UnorderedActual,
    UnorderedGroup,
    UnorderedReview,
    apply_pending_assignments,
    assignable_quantities,
    decide_destinations,
    fill_uncomputed_progress,
    group_unordered,
    review_states,
)

PRODUCT = 100
CUSTOMER = 10
OTHER_CUSTOMER = 20


def _row(row_id, reason, work_date, qty=10, **extra) -> UnorderedActual:
    values = {
        "id": row_id,
        "product_id": PRODUCT,
        "customer_id": CUSTOMER,
        "process_name": "プレス",
        "work_date": work_date,
        "qty": qty,
        "reason": reason,
        **extra,
    }
    return UnorderedActual(**values)


def _order(order_id, status="confirmed", **extra) -> OrderInfo:
    values = {
        "id": order_id,
        "product_id": PRODUCT,
        "customer_id": CUSTOMER,
        "status": status,
        "quantity": 100,
        "order_date": date(2026, 9, 1),
        **extra,
    }
    return OrderInfo(**values)


def _progress(order_id, good_qty, process_name="プレス", sequence_order=1):
    return OrderProcessProgress(
        order_id=order_id,
        process_name=process_name,
        sequence_order=sequence_order,
        good_qty=good_qty,
    )


def _destination(row, orders=(), progress=(), stocked=()):
    return decide_destinations([row], orders, progress, stocked)[row.id]


class TestDecideDestinations:
    def test_no_work_date_is_fix_report(self):
        # 加工日の無い実績は、受注が無い（no_candidate_order）理由でも日報を直してもらう
        assert _destination(_row(1, "no_work_date", None)) == ("fix_report", [])
        assert _destination(_row(2, "no_candidate_order", None))[0] == "fix_report"

    def test_shipped_order_before_or_on_last_shipped_date_is_ref_shipped(self):
        orders = [
            _order(1, status="shipped", shipped_on=date(2026, 9, 10)),
            _order(2, status="completed", shipped_on=date(2026, 9, 30)),
        ]
        on_last = _row(1, "no_candidate_order", date(2026, 9, 30))
        after = _row(2, "no_candidate_order", date(2026, 10, 1))
        result = decide_destinations([on_last, after], orders, [])
        assert result[1] == ("ref_shipped", [])
        # 最後の出荷日より後に作ったものは出荷した受注の分ではない
        assert result[2] == ("register", [])

    def test_ref_shipped_takes_priority_over_approve(self):
        orders = [
            _order(1, status="shipped", shipped_on=date(2026, 9, 30)),
            _order(2, status="draft"),
        ]
        row = _row(1, "no_candidate_order", date(2026, 9, 1))
        assert _destination(row, orders)[0] == "ref_shipped"

    def test_ref_shipped_only_for_no_candidate_order(self):
        # 受注数を超えた実績は、出荷済みの受注があっても出荷した受注の分にしない
        orders = [_order(1, status="shipped", shipped_on=date(2026, 9, 30))]
        row = _row(1, "exceeds_order_qty", date(2026, 9, 1))
        assert _destination(row, orders)[0] == "register"

    def test_before_order_date_with_stock_estimate_is_ref_stock(self):
        orders = [_order(1, order_date=date(2026, 10, 1))]
        progress = [_progress(1, 0)]
        row = _row(1, "before_order_date", date(2026, 9, 20))
        assert _destination(row, orders, progress, stocked=[PRODUCT]) == (
            "ref_stock",
            [],
        )
        # 作り置きの推定が無ければ、後の受注に引き当てる
        assert _destination(row, orders, progress) == ("allocate_later", [1])

    def test_allocate_later_needs_remaining_of_the_process(self):
        orders = [
            _order(1, order_date=date(2026, 10, 1)),
            _order(2, order_date=date(2026, 10, 5)),
        ]
        row = _row(1, "exceeds_order_qty", date(2026, 9, 20))
        # 受注1は良品数が受注数に達している。受注2は残りがある
        progress = [_progress(1, 100), _progress(2, 30)]
        assert _destination(row, orders, progress) == ("allocate_later", [2])

    def test_allocate_later_ignores_orders_received_before_the_work_date(self):
        orders = [_order(1, order_date=date(2026, 9, 1))]
        row = _row(1, "exceeds_order_qty", date(2026, 9, 20), qty=50)
        progress = [_progress(1, 50)]
        # 受注日が加工日より前の受注は後の受注ではない（割り付けで充当しきれなかった＝超過）
        assert _destination(row, orders, progress)[0] == "register"

    def test_order_without_progress_of_the_process_is_not_a_candidate(self):
        orders = [_order(1, order_date=date(2026, 10, 1))]
        row = _row(1, "before_order_date", date(2026, 9, 20), process_name="カシメ")
        # 受注にカシメの進捗の行が無い（日報で追わない工程・計算前）
        assert _destination(row, orders, [_progress(1, 0)])[0] == "register"

    def test_allocate_other_for_other_customers_order_with_remaining(self):
        orders = [
            _order(1, order_date=date(2026, 9, 1)),
            _order(2, customer_id=OTHER_CUSTOMER, order_date=date(2026, 9, 1)),
            _order(3, customer_id=OTHER_CUSTOMER, order_date=date(2026, 9, 1)),
        ]
        progress = [_progress(1, 100), _progress(2, 10), _progress(3, 100)]
        row = _row(1, "exceeds_order_qty", date(2026, 9, 20))
        assert _destination(row, orders, progress) == ("allocate_other", [2])

    def test_allocate_later_takes_priority_over_allocate_other(self):
        orders = [
            _order(1, order_date=date(2026, 10, 1)),
            _order(2, customer_id=OTHER_CUSTOMER),
        ]
        progress = [_progress(1, 0), _progress(2, 0)]
        row = _row(1, "before_order_date", date(2026, 9, 20))
        assert _destination(row, orders, progress) == ("allocate_later", [1])

    def test_unmatched_customer_treats_every_order_as_same_customer(self):
        orders = [
            _order(1, customer_id=OTHER_CUSTOMER, order_date=date(2026, 10, 1)),
            _order(2, customer_id=OTHER_CUSTOMER, order_date=date(2026, 9, 1)),
        ]
        progress = [_progress(1, 0), _progress(2, 0)]
        row = _row(1, "before_order_date", date(2026, 9, 20), customer_id=None)
        # 顧客先を照合できていない実績は、割り付けと同じくどの顧客の受注も同じ顧客とみなす
        assert _destination(row, orders, progress) == ("allocate_later", [1])
        late = _row(
            2, "exceeds_order_qty", date(2026, 10, 20), qty=50, customer_id=None
        )
        assert _destination(late, orders, progress)[0] == "register"

    def test_unapproved_order_is_approve(self):
        orders = [_order(1, status="pending_approval", customer_id=OTHER_CUSTOMER)]
        row = _row(1, "no_candidate_order", date(2026, 9, 20))
        assert _destination(row, orders) == ("approve", [])

    def test_spare_within_ratio_of_same_customer_open_orders(self):
        orders = [_order(1, quantity=60), _order(2, quantity=40)]
        progress = [_progress(1, 60), _progress(2, 40)]
        limit = int(100 * SPARE_RATIO)
        # 同じ顧客・製品・工程の超えた分は合計で判定する（2行で5個 ≦ 100個の5%）
        rows = [
            _row(1, "exceeds_order_qty", date(2026, 9, 20), qty=limit - 2),
            _row(2, "exceeds_order_qty", date(2026, 9, 21), qty=2),
        ]
        result = decide_destinations(rows, orders, progress)
        assert {d for d, _ in result.values()} == {"ref_spare"}

        over = [*rows, _row(3, "exceeds_order_qty", date(2026, 9, 22), qty=1)]
        result = decide_destinations(over, orders, progress)
        assert {d for d, _ in result.values()} == {"register"}

    def test_spare_counts_only_same_customer_open_orders(self):
        orders = [
            _order(1, quantity=20),
            _order(2, customer_id=OTHER_CUSTOMER, quantity=1000),
        ]
        progress = [_progress(1, 20), _progress(2, 1000)]
        row = _row(1, "exceeds_order_qty", date(2026, 9, 20), qty=2)
        # 別の顧客の受注は数えない（2 > 20 × 5%）
        assert _destination(row, orders, progress)[0] == "register"

    def test_spare_ignores_excess_taken_by_earlier_destinations(self):
        orders = [_order(1, quantity=100), _order(2, order_date=date(2026, 10, 1))]
        progress = [_progress(1, 100), _progress(2, 0)]
        rows = [
            # 受注2（受注日が後）に引き当てる。予備の判定の「超えた分」には入れない
            _row(1, "exceeds_order_qty", date(2026, 9, 20), qty=90),
            _row(2, "exceeds_order_qty", date(2026, 10, 20), qty=3),
        ]
        result = decide_destinations(rows, orders, progress)
        assert result[1] == ("allocate_later", [2])
        # 受注2は受注日より後の加工なので後の受注ではない。3 ≦ 200 × 5%
        assert result[2] == ("ref_spare", [])

    def test_spare_only_for_exceeds_order_qty(self):
        row = _row(1, "no_candidate_order", date(2026, 9, 20), qty=1)
        assert _destination(row)[0] == "register"

    def test_process_reasons_are_excluded(self):
        rows = [
            _row(1, "no_routing_process", date(2026, 9, 20)),
            _row(2, "untracked_process", date(2026, 9, 20)),
        ]
        assert decide_destinations(rows, [], []) == {}

    def test_same_product_splits_into_destinations(self):
        orders = [_order(1, status="completed", shipped_on=date(2026, 9, 15))]
        rows = [
            _row(1, "no_candidate_order", date(2026, 9, 10)),
            _row(2, "no_candidate_order", date(2026, 9, 20)),
            _row(3, "no_work_date", None),
        ]
        result = decide_destinations(rows, orders, [])
        assert [result[i][0] for i in (1, 2, 3)] == [
            "ref_shipped",
            "register",
            "fix_report",
        ]


class TestNonOrderProducts:
    """①の「受注以外の生産」の印がある製品は、受注を起票する行を参考にする (Issue #794)。"""

    def test_register_becomes_ref_non_order(self):
        rows = [_row(1, "no_candidate_order", date(2026, 10, 1), product_id=100)]
        result = decide_destinations(rows, [], [], non_order_product_ids=[100])
        assert result[1] == ("ref_non_order", [])

    def test_other_products_stay_register(self):
        rows = [_row(1, "no_candidate_order", date(2026, 10, 1), product_id=200)]
        result = decide_destinations(rows, [], [], non_order_product_ids=[100])
        assert result[1] == ("register", [])

    def test_earlier_destinations_win_over_the_mark(self):
        rows = [_row(1, "no_candidate_order", date(2026, 9, 20))]
        orders = [_order(1, status="pending_approval")]
        result = decide_destinations(rows, orders, [], non_order_product_ids=[PRODUCT])
        assert result[1] == ("approve", [])


class TestGroupUnordered:
    def test_groups_by_product_customer_and_destination_with_max_process_qty(self):
        rows = [
            _row(1, "no_candidate_order", date(2026, 9, 10), qty=100),
            _row(2, "no_candidate_order", date(2026, 9, 11), qty=50),
            _row(
                3,
                "no_candidate_order",
                date(2026, 9, 12),
                qty=120,
                process_name="カシメ",
            ),
            _row(4, "no_candidate_order", date(2026, 9, 13), qty=30, customer_id=None),
        ]
        groups = group_unordered(
            rows,
            [],
            [],
            process_sequence={(PRODUCT, "プレス"): 1, (PRODUCT, "カシメ"): 2},
        )

        assert [(g.customer_id, g.destination, g.qty) for g in groups] == [
            # 工程の合計（270）ではなく最大の工程（プレス 150）
            (CUSTOMER, "register", 150),
            (None, "register", 30),
        ]
        group = groups[0]
        assert group.row_count == 3
        assert [(p.process_name, p.row_count, p.qty) for p in group.processes] == [
            ("プレス", 2, 150),
            ("カシメ", 1, 120),
        ]
        assert group.first_work_date == date(2026, 9, 10)
        assert group.last_work_date == date(2026, 9, 12)

    def test_processes_without_routing_follow_routed_processes(self):
        rows = [
            _row(1, "no_candidate_order", date(2026, 9, 10), process_name="洗浄"),
            _row(2, "no_candidate_order", date(2026, 9, 10), process_name="カシメ"),
            _row(3, "no_candidate_order", date(2026, 9, 10), process_name="プレス"),
        ]
        groups = group_unordered(
            rows, [], [], process_sequence={(PRODUCT, "カシメ"): 2}
        )
        assert [p.process_name for p in groups[0].processes] == [
            "カシメ",
            "プレス",
            "洗浄",
        ]

    def test_report_notations_are_deduplicated(self):
        rows = [
            _row(
                1,
                "no_candidate_order",
                date(2026, 9, 10),
                product_raw="ピンA ",
                customer_raw="A社",
            ),
            _row(
                2,
                "no_candidate_order",
                date(2026, 9, 11),
                product_raw="ピンA",
                customer_raw="Ａ社",
            ),
            _row(
                3,
                "no_candidate_order",
                date(2026, 9, 12),
                product_raw=None,
                customer_raw="A社",
            ),
        ]
        group = group_unordered(rows, [], [])[0]
        assert group.product_raws == ["ピンA"]
        assert group.customer_raws == ["A社", "Ａ社"]

    def test_period_filter_keeps_rows_without_work_date(self):
        rows = [
            _row(1, "no_candidate_order", date(2026, 7, 31)),
            _row(2, "no_candidate_order", date(2026, 8, 1)),
            _row(3, "no_work_date", None),
        ]
        groups = group_unordered(rows, [], [], since=date(2026, 8, 1))
        assert sorted((g.destination, g.row_count) for g in groups) == [
            ("fix_report", 1),
            ("register", 1),
        ]

    def test_destination_is_decided_with_rows_outside_the_period(self):
        orders = [_order(1, quantity=100)]
        progress = [_progress(1, 100)]
        rows = [
            # 期間外の超過も「超えた分」に数える（期間を変えても行き先が変わらない）
            _row(1, "exceeds_order_qty", date(2026, 6, 1), qty=4),
            _row(2, "exceeds_order_qty", date(2026, 9, 1), qty=4),
        ]
        groups = group_unordered(rows, orders, progress, since=date(2026, 8, 1))
        assert [(g.destination, g.qty) for g in groups] == [("register", 4)]

    def test_candidate_orders_are_sorted_by_desired_deadline(self):
        orders = [
            _order(1, customer_id=OTHER_CUSTOMER, desired_deadline=None),
            _order(2, customer_id=OTHER_CUSTOMER, desired_deadline=date(2026, 11, 30)),
            _order(3, customer_id=OTHER_CUSTOMER, desired_deadline=date(2026, 11, 1)),
        ]
        progress = [
            _progress(1, 0),
            _progress(2, 0),
            _progress(3, 0, process_name="カシメ", sequence_order=2),
        ]
        rows = [
            _row(1, "no_candidate_order", date(2026, 9, 10)),
            _row(2, "no_candidate_order", date(2026, 9, 10), process_name="カシメ"),
        ]
        groups = group_unordered(rows, orders, progress)
        assert len(groups) == 1
        assert groups[0].destination == "allocate_other"
        # 工程ごとの候補をまとめ、希望納期の早い順（希望納期の無い受注は最後）
        assert groups[0].candidate_order_ids == [3, 2, 1]

    def test_items_are_sorted_by_qty_desc(self):
        rows = [
            _row(1, "no_candidate_order", date(2026, 9, 10), qty=10, product_id=1),
            _row(2, "no_candidate_order", date(2026, 9, 10), qty=30, product_id=2),
            _row(3, "no_work_date", None, qty=20, product_id=3),
        ]
        groups = group_unordered(rows, [], [])
        assert [g.product_id for g in groups] == [2, 3, 1]

    def test_group_has_same_customer_open_orders_and_last_shipped_date(self):
        # 行の説明（「受注2件（…個）を作り終えた後も作っています」等）に使う (#741)
        orders = [
            _order(1, quantity=100),
            _order(2, quantity=50),
            _order(3, customer_id=OTHER_CUSTOMER, quantity=70),
            _order(5, status="shipped", shipped_on=date(2026, 9, 5)),
            _order(6, status="completed", shipped_on=date(2026, 9, 20)),
        ]
        progress = [_progress(1, 100), _progress(2, 50), _progress(3, 70)]
        rows = [
            _row(1, "exceeds_order_qty", date(2026, 9, 25), qty=40),
            _row(2, "exceeds_order_qty", date(2026, 9, 25), qty=40, customer_id=None),
        ]
        groups = {g.customer_id: g for g in group_unordered(rows, orders, progress)}
        same = groups[CUSTOMER]
        assert same.destination == "register"
        # 同じ顧客の確定済み・生産中の受注だけ（出荷済み・別の顧客の受注は数えない）
        assert (same.open_order_count, same.open_order_quantity) == (2, 150)
        assert same.last_shipped_on == date(2026, 9, 20)
        # 顧客先が照合できていなければ、どの顧客の受注も数える
        unknown = groups[None]
        assert (unknown.open_order_count, unknown.open_order_quantity) == (3, 220)


def _pending(order_id, qty, process_name="プレス", assigned_on=date(2026, 10, 21)):
    return PendingAssignment(
        order_id=order_id, process_name=process_name, qty=qty, assigned_on=assigned_on
    )


class TestApplyPendingAssignments:
    """反映待ちの引き当て (Issue #742)。割り付けの作り置きの引き当てと同じ順・上限で差し引く。"""

    def test_takes_newest_actuals_first_regardless_of_customer(self):
        rows = [
            _row(1, "exceeds_order_qty", date(2026, 10, 1), qty=30),
            _row(
                2,
                "no_candidate_order",
                date(2026, 10, 5),
                qty=30,
                customer_id=OTHER_CUSTOMER,
            ),
            _row(3, "exceeds_order_qty", date(2026, 10, 5), qty=30, entry_id=9),
        ]
        orders = [_order(1)]
        adjusted, progress = apply_pending_assignments(
            rows, orders, [_progress(1, 20)], [_pending(1, 50)]
        )
        # 加工日・明細の新しい順: 3 (entry 9) → 2 → 1
        assert [(r.id, r.qty) for r in adjusted] == [(1, 30), (2, 10)]
        assert progress[0].good_qty == 70

    def test_caps_by_order_remaining_and_available(self):
        rows = [_row(1, "exceeds_order_qty", date(2026, 10, 1), qty=500)]
        adjusted, progress = apply_pending_assignments(
            rows, [_order(1)], [_progress(1, 90)], [_pending(1, 400)]
        )
        assert [(r.id, r.qty) for r in adjusted] == [(1, 490)]
        assert progress[0].good_qty == 100

    def test_skips_non_open_orders_untracked_processes_and_later_actuals(self):
        rows = [
            _row(1, "exceeds_order_qty", date(2026, 10, 1)),
            # 引き当てた日より後の加工日・加工日の無い実績は充てない
            _row(2, "exceeds_order_qty", date(2026, 10, 25)),
            _row(3, "no_work_date", None),
        ]
        orders = [_order(1), _order(2, status="shipped")]
        adjusted, _ = apply_pending_assignments(
            rows,
            orders,
            [_progress(1, 0), _progress(2, 0)],
            [
                _pending(2, 10),
                # 進捗の行が無い工程（日報で追わない工程）
                _pending(1, 10, process_name="検査"),
                _pending(1, 10, assigned_on=date(2026, 10, 20)),
            ],
        )
        assert [(r.id, r.qty) for r in adjusted] == [(2, 10), (3, 10)]


class TestAssignableQuantities:
    def test_min_of_actual_and_remaining_in_routing_order(self):
        order = _order(1, quantity=2000)
        progress = [
            _progress(1, 1200, "仕上げ", sequence_order=2),
            _progress(1, 1200, "カシメ", sequence_order=1),
            _progress(2, 0, "カシメ", sequence_order=1),
        ]
        assert assignable_quantities(
            {"カシメ": 4202, "仕上げ": 700, "検査": 50}, order, progress
        ) == [("カシメ", 800), ("仕上げ", 700)]

    def test_skips_processes_without_remaining_or_actuals(self):
        order = _order(1, quantity=100)
        progress = [
            _progress(1, 100, "カシメ", sequence_order=1),
            _progress(1, 0, "仕上げ", sequence_order=2),
        ]
        assert assignable_quantities({"カシメ": 50}, order, progress) == []


class TestFillUncomputedProgress:
    """割り付けの再計算の前に確定した受注を引き当ての候補にする (Issue #743)。"""

    ROUTINGS = [
        RoutingProcess(product_id=PRODUCT, process_name="カシメ", sequence_order=2),
        RoutingProcess(product_id=PRODUCT, process_name="プレス", sequence_order=1),
        # 同じ工程名は sequence_order の最小の行だけ
        RoutingProcess(product_id=PRODUCT, process_name="プレス", sequence_order=3),
        RoutingProcess(product_id=PRODUCT, process_name="検査", sequence_order=4),
        RoutingProcess(product_id=200, process_name="切断", sequence_order=1),
    ]

    def test_adds_tracked_processes_to_open_orders_without_progress(self):
        orders = [
            # 進捗の行が1つも無い確定済みの受注 → 日報で追う工程を良品数0で足す
            _order(1, quantity=500),
            # 進捗の行がある受注には足さない（日報で追わない工程が抜けているのは意図どおり）
            _order(2, status="in_progress"),
            # 承認前・出荷済みの受注は割り付けの候補でないので足さない
            _order(3, status="draft"),
            _order(4, status="shipped"),
        ]
        filled = fill_uncomputed_progress(
            orders,
            [_progress(2, 30)],
            self.ROUTINGS,
            untracked_process_names=frozenset({"検査"}),
        )
        assert filled == [
            _progress(2, 30),
            _progress(1, 0, "プレス", sequence_order=1),
            _progress(1, 0, "カシメ", sequence_order=2),
        ]

    def test_new_order_becomes_allocate_later_candidate(self):
        """③から今日起票した受注は、それより前の加工の行き先を「後の受注に引き当てる」にする。"""
        row = _row(1, "no_candidate_order", date(2026, 10, 1), qty=70)
        orders = [_order(1, order_date=date(2026, 10, 21))]
        assert _destination(row, orders) == ("register", [])

        progress = fill_uncomputed_progress(orders, [], self.ROUTINGS)
        assert _destination(row, orders, progress) == ("allocate_later", [1])
        assert assignable_quantities({"プレス": 70}, orders[0], progress) == [
            ("プレス", 70)
        ]


class TestReviewStates:
    """確かめた結果の記録と今の行の数量 (Issue #745)。"""

    @staticmethod
    def _group(qty, destination="register", customer_id=CUSTOMER, product_id=PRODUCT):
        group = UnorderedGroup(
            product_id=product_id, customer_id=customer_id, destination=destination
        )
        group.processes = [ProcessQty(process_name="プレス", row_count=1, qty=qty)]
        return group

    @staticmethod
    def _review(qty, customer_id=CUSTOMER, product_id=PRODUCT, kind="spare"):
        return UnorderedReview(
            id=f"r-{product_id}-{customer_id}",
            product_id=product_id,
            customer_id=customer_id,
            kind=kind,
            qty=qty,
        )

    def test_closed_while_qty_is_at_most_recorded(self):
        review = self._review(100)
        assert review_states([self._group(100)], [review]) == {
            (PRODUCT, CUSTOMER): (review, True)
        }
        assert review_states([self._group(60)], [review])[(PRODUCT, CUSTOMER)][1]

    def test_reopens_when_qty_increases(self):
        review = self._review(100)
        assert review_states([self._group(101)], [review]) == {
            (PRODUCT, CUSTOMER): (review, False)
        }

    def test_customer_none_is_its_own_key(self):
        review = self._review(10, customer_id=None, kind="speculative")
        states = review_states(
            [self._group(10, customer_id=None), self._group(10)], [review]
        )
        assert states == {(PRODUCT, None): (review, True)}

    def test_ignores_rows_other_than_register(self):
        # 引き当て・起票で行き先が変わった行には記録を当てない
        review = self._review(100)
        assert (
            review_states([self._group(10, destination="allocate_later")], [review])
            == {}
        )
        assert review_states([], [review]) == {}


class TestTradeFlowDestinations:
    """商流 (Issue #744) の顧客の受注も、割り付けと同じく日報の顧客先の受注として扱う。"""

    FLOWS = [TradeFlow(PRODUCT, CUSTOMER, OTHER_CUSTOMER)]

    def _decide(self, rows, orders, progress=()):
        return decide_destinations(rows, orders, progress, trade_flows=self.FLOWS)

    def test_later_order_of_trade_flow_customer_is_allocate_later(self):
        order = _order(1, customer_id=OTHER_CUSTOMER, order_date=date(2026, 9, 20))
        row = _row(1, "before_order_date", date(2026, 9, 10))
        assert self._decide([row], [order], [_progress(1, 0)])[1] == (
            "allocate_later",
            [1],
        )

    def test_before_recompute_stays_allocate_other(self):
        # 商流を登録した直後（再計算の前）に「受注を起票する」にならない
        order = _order(1, customer_id=OTHER_CUSTOMER)
        row = _row(1, "no_candidate_order", date(2026, 9, 10))
        assert self._decide([row], [order], [_progress(1, 0)])[1] == (
            "allocate_other",
            [1],
        )

    def test_spare_counts_trade_flow_orders(self):
        order = _order(1, customer_id=OTHER_CUSTOMER)
        row = _row(1, "exceeds_order_qty", date(2026, 9, 10), qty=5)
        assert self._decide([row], [order], [_progress(1, 100)])[1][0] == "ref_spare"

    def test_group_counts_trade_flow_orders(self):
        order = _order(1, customer_id=OTHER_CUSTOMER)
        row = _row(1, "exceeds_order_qty", date(2026, 9, 10), qty=50)
        [group] = group_unordered(
            [row], [order], [_progress(1, 100)], trade_flows=self.FLOWS
        )
        assert group.destination == "register"
        assert (group.open_order_count, group.open_order_quantity) == (1, 100)

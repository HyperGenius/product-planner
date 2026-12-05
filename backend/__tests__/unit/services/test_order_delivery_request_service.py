from datetime import date
from typing import Any
from unittest.mock import MagicMock

import pytest
from app.services.order_delivery_request_service import (
    DeliveryRequestEntry,
    find_target_order_id,
    is_order_change_suspected,
    parse_requested_date,
    pick_target_order_id,
    record_delivery_requests,
    record_order_change_request,
)

TODAY = date(2026, 11, 1)


@pytest.mark.unit
class TestPickTargetOrderId:
    def test_single_candidate_is_chosen(self):
        assert (
            pick_target_order_id([{"id": 5, "deadline_date": "2026-12-01"}], TODAY) == 5
        )

    def test_no_candidate_is_unlinked(self):
        assert pick_target_order_id([], TODAY) is None

    def test_multiple_candidates_prefer_the_only_overdue_one(self):
        candidates = [
            {"id": 1, "deadline_date": "2026-10-01"},
            {"id": 2, "deadline_date": "2026-12-01"},
        ]
        assert pick_target_order_id(candidates, TODAY) == 1

    def test_multiple_overdue_candidates_are_not_decided(self):
        candidates = [
            {"id": 1, "deadline_date": "2026-10-01"},
            {"id": 2, "deadline_date": "2026-10-15"},
        ]
        assert pick_target_order_id(candidates, TODAY) is None

    def test_multiple_candidates_without_overdue_are_not_decided(self):
        candidates: list[dict[str, Any]] = [
            {"id": 1, "deadline_date": "2026-12-01"},
            {"id": 2, "deadline_date": None},
        ]
        assert pick_target_order_id(candidates, TODAY) is None


@pytest.mark.unit
class TestPickTargetByOrderNo:
    def test_narrows_to_the_order_with_the_mentioned_order_no(self):
        candidates = [
            {"id": 1, "deadline_date": "2026-12-01", "customer_order_no": "C1871"},
            {"id": 2, "deadline_date": "2026-12-01", "customer_order_no": "C1880"},
        ]
        assert pick_target_order_id(candidates, TODAY, " C1880 ") == 2

    def test_unmatched_order_no_does_not_narrow(self):
        candidates = [
            {"id": 1, "deadline_date": "2026-12-01", "customer_order_no": "A"},
            {"id": 2, "deadline_date": "2026-12-01", "customer_order_no": "B"},
        ]
        assert pick_target_order_id(candidates, TODAY, "C1880") is None


@pytest.mark.unit
class TestParseRequestedDate:
    def test_iso_date(self):
        assert parse_requested_date("2026-11-03") == date(2026, 11, 3)

    @pytest.mark.parametrize("raw", [None, "", "11/3", 20261103])
    def test_unreadable_is_none(self, raw):
        assert parse_requested_date(raw) is None


@pytest.mark.unit
class TestFindTargetOrderId:
    def test_unknown_customer_or_product_is_not_queried(self):
        db = MagicMock()
        assert find_target_order_id(db, "t1", None, 3) is None
        assert find_target_order_id(db, "t1", 7, None) is None
        db.table.assert_not_called()

    def test_queries_only_open_production_orders_of_the_tenant(self):
        db = MagicMock()
        query = db.table.return_value
        for name in ("select", "eq", "in_", "is_"):
            getattr(query, name).return_value = query
        query.execute.return_value = MagicMock(data=[{"id": 9, "deadline_date": None}])

        assert find_target_order_id(db, "t1", 7, 3) == 9

        in_args = query.in_.call_args.args
        assert in_args[0] == "status"
        assert "shipped" not in in_args[1] and "completed" not in in_args[1]
        assert "draft" in in_args[1]
        eq_calls = [c.args for c in query.eq.call_args_list]
        assert ("tenant_id", "t1") in eq_calls
        assert ("order_type", "production") in eq_calls


@pytest.mark.unit
class TestRecordDeliveryRequests:
    def _db(self, existing=()):
        db = MagicMock()
        tables: dict[str, MagicMock] = {}

        def table(name):
            if name not in tables:
                q = MagicMock()
                for method in ("select", "eq", "in_", "is_"):
                    getattr(q, method).return_value = q
                q.execute.return_value = MagicMock(data=[])
                tables[name] = q
            return tables[name]

        db.table.side_effect = table
        table("order_delivery_requests").execute.return_value = MagicMock(
            data=[{"line_index": i} for i in existing]
        )
        table("orders").execute.return_value = MagicMock(
            data=[{"id": 42, "deadline_date": "2026-10-01"}]
        )
        return db, tables

    def test_records_each_line_with_linked_order(self):
        db, tables = self._db()
        entries = [
            DeliveryRequestEntry(0, "製品A", 500, date(2026, 11, 3), 3),
            DeliveryRequestEntry(1, "製品B", None, None, None),
        ]
        linked = record_delivery_requests(
            db, "t1", "att-1", 7, "delivery_chase", entries, "本文" * 200
        )
        assert linked == [42, None]
        inserts = [
            c.args[0] for c in tables["order_delivery_requests"].insert.call_args_list
        ]
        assert inserts[0]["order_id"] == 42
        assert inserts[0]["requested_date"] == "2026-11-03"
        assert inserts[0]["tenant_id"] == "t1"
        assert inserts[1]["order_id"] is None
        assert len(inserts[0]["body_snippet"]) == 200

    def test_without_lines_records_one_unlinked_row(self):
        db, tables = self._db()
        linked = record_delivery_requests(
            db, "t1", "att-1", 7, "split_delivery", [], "本文"
        )
        assert linked == [None]
        insert = tables["order_delivery_requests"].insert.call_args.args[0]
        assert insert["kind"] == "split_delivery"
        assert insert["line_index"] == 0

    def test_reprocessing_does_not_duplicate_recorded_lines(self):
        db, tables = self._db(existing=[0])
        entries = [
            DeliveryRequestEntry(0, "製品A", 500, None, 3),
            DeliveryRequestEntry(1, "製品B", 10, None, 3),
        ]
        linked = record_delivery_requests(
            db, "t1", "att-1", 7, "delivery_chase", entries, "本文"
        )
        assert len(linked) == 1
        inserts = tables["order_delivery_requests"].insert.call_args_list
        assert [c.args[0]["line_index"] for c in inserts] == [1]

    def test_identical_lines_in_one_email_are_recorded_once(self):
        db, tables = self._db()
        entries = [
            DeliveryRequestEntry(0, "製品A", 500, date(2026, 11, 3), 3),
            DeliveryRequestEntry(1, "製品A", 500, date(2026, 11, 3), 3),
            DeliveryRequestEntry(2, "製品A", 100, date(2026, 11, 3), 3),
        ]
        linked = record_delivery_requests(
            db, "t1", "att-1", 7, "delivery_chase", entries, "本文"
        )
        assert len(linked) == 2
        inserts = tables["order_delivery_requests"].insert.call_args_list
        assert [c.args[0]["line_index"] for c in inserts] == [0, 2]


@pytest.mark.unit
class TestIsOrderChangeSuspected:
    """承認依頼以降の受注と製品・納期が同じで、数量・注文番号の違う明細（Issue #734）。"""

    _ORDER = {
        "order_type": "production",
        "status": "confirmed",
        "quantity": 60,
        "customer_order_no": "PO-1",
    }

    def test_different_quantity_is_suspected(self):
        assert is_order_change_suspected(self._ORDER, 40, "PO-2") is True

    def test_different_quantity_without_order_no_is_suspected(self):
        assert is_order_change_suspected(self._ORDER, 40, None) is True

    def test_same_quantity_different_order_no_is_suspected(self):
        assert is_order_change_suspected(self._ORDER, 60, "PO-2") is True

    def test_same_quantity_and_order_no_is_not_suspected(self):
        assert is_order_change_suspected(self._ORDER, 60, " PO-1 ") is False

    def test_same_quantity_without_order_no_is_not_suspected(self):
        """注文番号が片方にしか無いときは、番号では比べない（読み取れなかっただけかもしれない）。"""
        assert is_order_change_suspected(self._ORDER, 60, None) is False
        order = {**self._ORDER, "customer_order_no": None}
        assert is_order_change_suspected(order, 60, "PO-2") is False

    def test_unknown_quantity_is_compared_by_order_no_only(self):
        assert is_order_change_suspected(self._ORDER, None, "PO-1") is False
        assert is_order_change_suspected(self._ORDER, None, "PO-2") is True

    @pytest.mark.parametrize("status", ["pending_approval", "in_progress"])
    def test_open_statuses_are_targets(self, status):
        order = {**self._ORDER, "status": status}
        assert is_order_change_suspected(order, 40, None) is True

    @pytest.mark.parametrize("status", ["draft", "shipped", "completed", "canceled"])
    def test_other_statuses_are_not_targets(self, status):
        order = {**self._ORDER, "status": status}
        assert is_order_change_suspected(order, 40, None) is False

    def test_repair_order_is_not_target(self):
        order = {**self._ORDER, "order_type": "repair"}
        assert is_order_change_suspected(order, 40, None) is False


@pytest.mark.unit
class TestRecordOrderChangeRequest:
    def _db(self, existing: list[dict[str, Any]] | None = None):
        db = MagicMock()
        q = MagicMock()
        for method in ("select", "eq", "limit"):
            getattr(q, method).return_value = q
        q.execute.return_value = MagicMock(data=existing or [])
        db.table.return_value = q
        return db, q

    def test_records_request_linked_to_order(self):
        db, q = self._db()
        recorded = record_order_change_request(
            db, "t1", "att-1", 42, 2, "製品A", 40, date(2027, 1, 8), " PO-2 "
        )
        assert recorded is True
        db.table.assert_called_with("order_delivery_requests")
        insert = q.insert.call_args.args[0]
        assert insert == {
            "tenant_id": "t1",
            "order_id": 42,
            "order_attachment_id": "att-1",
            "line_index": 2,
            "kind": "order_change",
            "extracted_product_name": "製品A",
            "quantity": 40,
            "requested_date": "2027-01-08",
            "customer_order_no": "PO-2",
        }

    def test_reprocessing_does_not_duplicate(self):
        db, q = self._db(existing=[{"id": "req-1"}])
        recorded = record_order_change_request(
            db, "t1", "att-1", 42, 2, "製品A", 40, None, None
        )
        assert recorded is False
        q.insert.assert_not_called()

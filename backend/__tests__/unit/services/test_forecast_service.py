from datetime import date
from typing import Any

import pytest
from app.services.forecast_service import (
    is_past_forecast,
    order_in_forecast_period,
    ordered_summary,
    pending_document_value,
    rank_candidate_orders,
    summarize_documents,
)

_EDITED = {"id": 1, "status": "open", "manually_edited_at": "2026-11-10T00:00:00+00:00"}


def _not_applied(created_at: str, quantity: int, event_id: int = 1, forecast_id=1):
    return {
        "id": event_id,
        "forecast_id": forecast_id,
        "kind": "document_not_applied",
        "after": {
            "quantity": quantity,
            "desired_deadline": None,
            "certainty": "forecast",
        },
        "created_at": created_at,
    }


@pytest.mark.unit
class TestPendingDocumentValue:
    def test_latest_document_after_manual_edit(self):
        events = [
            _not_applied("2026-11-05T00:00:00+00:00", 100, 1),  # 直す前
            _not_applied("2026-11-12T00:00:00+00:00", 200, 2),
            _not_applied("2026-11-20T00:00:00+00:00", 300, 3),
            _not_applied("2026-11-25T00:00:00+00:00", 999, 4, forecast_id=2),
        ]
        assert pending_document_value(_EDITED, events) == {
            "quantity": 300,
            "desired_deadline": None,
            "certainty": "forecast",
            "received_at": "2026-11-20T00:00:00+00:00",
        }

    def test_none_when_no_document_after_edit(self):
        events = [_not_applied("2026-11-05T00:00:00+00:00", 100)]
        assert pending_document_value(_EDITED, events) is None

    def test_none_when_not_edited_or_canceled(self):
        events = [_not_applied("2026-11-12T00:00:00+00:00", 200)]
        assert (
            pending_document_value({**_EDITED, "manually_edited_at": None}, events)
            is None
        )
        assert pending_document_value({**_EDITED, "status": "canceled"}, events) is None

    def test_ignores_other_event_kinds(self):
        events = [
            {
                **_not_applied("2026-11-12T00:00:00+00:00", 200),
                "kind": "manually_updated",
            }
        ]
        assert pending_document_value(_EDITED, events) is None


@pytest.mark.unit
class TestSummarizeDocuments:
    def test_groups_lines_by_document_newest_first(self):
        attachments = {
            "a1": {
                "original_filename": "1.pdf",
                "created_at": "2026-10-01T00:00:00+00:00",
                "storage_path": "t/1.pdf",
            },
            "a2": {
                "original_filename": "2.pdf",
                "created_at": "2026-11-01T00:00:00+00:00",
                "storage_path": "t/2.pdf",
            },
        }
        lines: list[dict[str, Any]] = [
            {
                "source_attachment_id": "a1",
                "quantity": 100,
                "delivery_date": "2026-12-14",
            },
            {
                "source_attachment_id": "a1",
                "quantity": 50,
                "delivery_date": "2026-12-07",
            },
            {"source_attachment_id": "a2", "quantity": 300, "delivery_date": None},
            {"source_attachment_id": "a2", "quantity": None, "delivery_date": None},
        ]

        assert summarize_documents(lines, attachments) == [
            {
                "attachment_id": "a2",
                "original_filename": "2.pdf",
                "received_at": "2026-11-01T00:00:00+00:00",
                "storage_path": "t/2.pdf",
                "quantity": None,
                "delivery_date": None,
            },
            {
                "attachment_id": "a1",
                "original_filename": "1.pdf",
                "received_at": "2026-10-01T00:00:00+00:00",
                "storage_path": "t/1.pdf",
                "quantity": 150,
                "delivery_date": "2026-12-07",
            },
        ]

    def test_missing_attachment_keeps_line(self):
        [doc] = summarize_documents(
            [{"source_attachment_id": "gone", "quantity": 1, "delivery_date": None}], {}
        )
        assert (doc["attachment_id"], doc["original_filename"], doc["quantity"]) == (
            "gone",
            None,
            1,
        )


@pytest.mark.unit
class TestIsPastForecast:
    @pytest.mark.parametrize(
        ("period_end", "expected"),
        [
            ("2026-11-01", True),
            ("2026-12-01", False),
            ("2027-01-01", False),
            (None, False),
        ],
    )
    def test_compares_with_current_month(self, period_end, expected):
        assert (
            is_past_forecast({"period_end": period_end}, date(2026, 12, 3)) is expected
        )


@pytest.mark.unit
class TestOrderedSummary:
    """受注済み数量・状態（Issue #730）。"""

    def test_no_linked_order_is_none(self):
        assert ordered_summary(36000, []) == (0, "none")

    def test_partial_and_ordered(self):
        weekly = [
            {"status": "confirmed", "quantity": 9000},
            {"status": "draft", "quantity": 9000},
        ]
        assert ordered_summary(36000, weekly) == (18000, "partial")
        assert ordered_summary(18000, weekly) == (18000, "ordered")
        assert ordered_summary(10000, weekly) == (18000, "ordered")

    def test_canceled_orders_are_not_counted(self):
        orders = [
            {"status": "canceled", "quantity": 36000},
            {"status": "shipped", "quantity": 1000},
        ]
        assert ordered_summary(36000, orders) == (1000, "partial")
        assert ordered_summary(36000, orders[:1]) == (0, "none")

    @pytest.mark.parametrize("quantity", [None, 0])
    def test_unknown_quantity_is_ordered_when_linked(self, quantity):
        assert ordered_summary(
            quantity, [{"status": "confirmed", "quantity": None}]
        ) == (
            0,
            "ordered",
        )


_QUARTER: dict[str, Any] = {"period_start": "2027-01-01", "period_end": "2027-03-01"}


@pytest.mark.unit
class TestCandidateOrders:
    @pytest.mark.parametrize(
        ("deadline", "expected"),
        [
            ("2026-12-31", False),
            ("2027-01-01", True),
            ("2027-03-31", True),
            ("2027-04-01", False),
            (None, False),
        ],
    )
    def test_in_period_by_month_of_deadline(self, deadline, expected):
        assert (
            order_in_forecast_period(_QUARTER, {"deadline_date": deadline}) is expected
        )

    def test_unknown_period_is_not_in_period(self):
        forecast = {"period_start": None, "period_end": None}
        assert (
            order_in_forecast_period(forecast, {"deadline_date": "2027-01-10"}) is False
        )

    def test_orders_in_period_come_first_then_by_deadline(self):
        orders: list[dict[str, Any]] = [
            {"id": 1, "deadline_date": "2027-05-01"},
            {"id": 2, "deadline_date": None},
            {"id": 3, "deadline_date": "2027-02-14"},
            {"id": 4, "deadline_date": "2027-01-10"},
            {"id": 5, "deadline_date": "2026-11-01"},
        ]

        ranked = rank_candidate_orders(_QUARTER, orders)

        assert [(o["id"], o["in_period"]) for o in ranked] == [
            (4, True),
            (3, True),
            (5, False),
            (1, False),
            (2, False),
        ]

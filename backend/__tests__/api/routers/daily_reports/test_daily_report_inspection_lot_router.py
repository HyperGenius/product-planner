"""自動検査機と外観検査の数が合わないロットの API のテスト (Issue #820)。"""

from datetime import date
from unittest.mock import MagicMock, patch

import pytest
from app.dependencies import get_current_tenant_id, get_supabase_client
from app.main import app
from app.services import daily_report_inspection_lot_service as service
from fastapi.testclient import TestClient

client = TestClient(app)
URL = "/daily-reports/inspection-lot-differences"

AUTO = {
    "sheet_name": "2612自動検査機結果",
    "row_no": 5,
    "work_date": "2026-12-01",
    "homeworker_raw": "内職A",
    "drawing_date": "2026-10-01",
    "lot_raw": "A-6",
    "good_qty": 6000,
}
VISUAL = {
    "sheet_name": "2612検査部門X100",
    "row_no": 8,
    "work_date": "2026-12-02",
    "product_raw": "X100",
    "homeworker_raw": "内職A",
    "note": "9/30~10/5 A-6",
    "processed_qty": 5000,
}


@pytest.fixture
def tables():
    """テーブルごとに返す行を持つモック。"""
    rows: dict[str, list[dict]] = {}
    db = MagicMock()

    def table(name: str) -> MagicMock:
        query = MagicMock()
        for method in ("select", "eq", "like", "order", "range"):
            getattr(query, method).return_value = query
        query.execute.return_value.data = rows.get(name, [])
        return query

    db.table.side_effect = table
    app.dependency_overrides[get_current_tenant_id] = lambda: "tenant-1"
    app.dependency_overrides[get_supabase_client] = lambda: db
    with patch("app.routers.daily_reports.inspection_lots.datetime") as clock:
        clock.now.return_value.date.return_value = date(2026, 12, 25)
        yield rows
    app.dependency_overrides.clear()


@pytest.mark.api
class TestInspectionLotDifferences:
    def test_returns_lots_over_the_threshold(self, tables):
        tables["daily_report_auto_inspections"] = [AUTO]
        # 製品をまたぐシートの備考はロットの欄ではないので読まない
        tables["daily_report_entries"] = [
            VISUAL,
            {**VISUAL, "sheet_name": "26年12月検査部門用不良率管理", "row_no": 9},
        ]

        res = client.get(URL)

        assert res.status_code == 200
        assert res.json() == [
            {
                "lot": "A-6",
                "product": "X100",
                "homeworker": "内職A",
                "auto_date": "2026-12-01",
                "visual_date": "2026-12-02",
                "auto_good_qty": 6000,
                "visual_qty": 5000,
                "difference": -1000,
                "auto_rows": [{"sheet_name": "2612自動検査機結果", "row_no": 5}],
                "visual_rows": [{"sheet_name": "2612検査部門X100", "row_no": 8}],
            }
        ]

    def test_no_auto_inspections(self, tables):
        tables["daily_report_entries"] = [VISUAL]
        assert client.get(URL).json() == []

    def test_old_lots_are_not_returned(self, tables):
        tables["daily_report_auto_inspections"] = [AUTO]
        tables["daily_report_entries"] = [VISUAL]
        with patch.object(service, "LOOKBACK_DAYS", 10):
            assert client.get(URL).json() == []

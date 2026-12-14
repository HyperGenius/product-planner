"""計算サービスとのシャドー比較のテスト（Epic #762 / Issue #779）。

Go のサーバーは ``httpx.MockTransport`` の偽物で置き換える（本物の Go との突き合わせは
``test_calc_shadow_e2e.py``）。
"""

import json
import re
import threading
import time
from collections.abc import Callable
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import httpx
import pytest
from app.models.common.scheduling_settings import SchedulingParams
from app.scheduler_logic import schedule_order
from app.services import calc_service_client, calc_shadow_service
from app.services.calc_shadow_service import (
    ProcessFact,
    ShadowRecorder,
    build_request,
    compare,
)
from app.utils.calendar import JST, CalendarConfig

SCHEMA_DIR = (
    Path(__file__).resolve().parents[4] / "docs" / "features" / "go-compute-service"
)
MONDAY_9 = datetime(2026, 12, 14, 9, 0, tzinfo=JST)
CONFIG = calc_service_client.CalcServiceConfig(
    url="https://calc.example.invalid", secret="s" * 32, sample_rate=1.0
)


@pytest.fixture(autouse=True)
def _reset(monkeypatch: pytest.MonkeyPatch):
    for name in (
        "CALC_SHADOW_ENABLED",
        "CALC_SERVICE_URL",
        "CALC_SERVICE_SECRET",
        "CALC_SHADOW_SAMPLE_RATE",
    ):
        monkeypatch.delenv(name, raising=False)
    calc_shadow_service.reset_state_for_tests()
    monkeypatch.setattr(calc_service_client, "_client", None)
    yield
    calc_shadow_service.reset_state_for_tests()


def _enable(monkeypatch: pytest.MonkeyPatch, rate: str = "1") -> None:
    monkeypatch.setenv("CALC_SHADOW_ENABLED", "true")
    monkeypatch.setenv("CALC_SERVICE_URL", "https://calc.example.invalid/")
    monkeypatch.setenv("CALC_SERVICE_SECRET", "s" * 32)
    monkeypatch.setenv("CALC_SHADOW_SAMPLE_RATE", rate)


def _client(
    monkeypatch: pytest.MonkeyPatch, handler: Callable[[httpx.Request], httpx.Response]
) -> list[httpx.Request]:
    """偽の Go サーバーを差し込み、受け取ったリクエストの一覧を返す。"""
    seen: list[httpx.Request] = []

    def wrapped(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return handler(req)

    monkeypatch.setattr(
        calc_service_client,
        "_client",
        httpx.Client(transport=httpx.MockTransport(wrapped)),
    )
    return seen


def _fact(
    machine: int | None = 1,
    segments: list[tuple[datetime, datetime]] | None = None,
    placement: str = "append",
    standalone: bool = False,
) -> ProcessFact:
    fact = ProcessFact(
        process_start=MONDAY_9,
        duration_minutes=120.0,
        standalone=standalone,
        calendar_config=None,
    )
    fact.done = True
    fact.machine_id = machine
    fact.segments = segments or [(MONDAY_9, MONDAY_9 + timedelta(hours=2))]
    fact.placement = placement
    if machine is not None:
        fact.candidates.append(
            {
                "machine_id": machine,
                "params": SchedulingParams(guard_time_minutes=10),
                "existing": [
                    {
                        "start_datetime": "2026-12-14T00:00:00+00:00",
                        "end_datetime": "2026-12-14T01:00:00+00:00",
                    }
                ],
                "last_end": MONDAY_9 + timedelta(hours=1),
            }
        )
    return fact


def _ok_body(fact: ProcessFact, **override: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "machine_id": fact.machine_id,
        "placement": fact.placement,
        "start": fact.segments[0][0].isoformat(),
        "completion": fact.segments[-1][1].isoformat(),
        "segments": [
            {"start": s.isoformat(), "end": e.isoformat()} for s, e in fact.segments
        ],
        "candidates": [],
    }
    body.update(override)
    return body


# --- 設定 --------------------------------------------------------------------


class TestConfig:
    def test_disabled_by_default(self) -> None:
        assert calc_service_client.load_config() is None
        assert calc_shadow_service.start_recording() is None

    @pytest.mark.parametrize("missing", ["CALC_SERVICE_URL", "CALC_SERVICE_SECRET"])
    def test_disabled_when_url_or_secret_missing(
        self, monkeypatch: pytest.MonkeyPatch, missing: str
    ) -> None:
        _enable(monkeypatch)
        monkeypatch.delenv(missing)
        assert calc_service_client.load_config() is None

    def test_enabled_strips_trailing_slash_and_clamps_rate(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _enable(monkeypatch, rate="5")
        cfg = calc_service_client.load_config()
        assert cfg is not None
        assert cfg.url == "https://calc.example.invalid"
        assert cfg.sample_rate == 1.0

    def test_unreadable_rate_disables_sampling(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _enable(monkeypatch, rate="abc")
        assert calc_shadow_service.start_recording() is None

    def test_sample_rate_zero_never_records(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _enable(monkeypatch, rate="0")
        assert all(calc_shadow_service.start_recording() is None for _ in range(50))


# --- リクエストの組み立て -------------------------------------------------------


def _check_against_schema(body: dict[str, Any]) -> None:
    """docs の JSON Schema の主要な制約（必須・未知のキー・日時のオフセット）を確かめる。"""
    schema = json.loads((SCHEMA_DIR / "place-process.request.schema.json").read_text())
    defs = schema["$defs"]
    pattern = re.compile(defs["datetime"]["pattern"])
    assert set(schema["required"]) <= set(body)
    assert set(body) <= set(schema["properties"])
    assert pattern.search(body["process_start"])
    assert body["duration_minutes"] > 0
    assert len(body.get("request_id", "")) <= 64
    for cand in body["candidates"]:
        assert set(cand) <= set(defs["candidate"]["properties"])
        assert "machine_id" in cand
        if "params" in cand:
            assert set(cand["params"]) <= set(defs["params"]["properties"])
        for row in cand.get("existing", []):
            assert set(row) == {"start", "end"}
            assert pattern.search(row["start"]) and pattern.search(row["end"])
        if cand.get("last_end") is not None:
            assert pattern.search(cand["last_end"])
    if "calendar" in body:
        assert set(body["calendar"]) <= {"holidays", "workdays"}


class TestBuildRequest:
    def test_matches_schema_and_uses_python_facts(self) -> None:
        fact = _fact()
        body = build_request(fact, "abc-0")
        _check_against_schema(body)
        assert body["process_start"] == "2026-12-14T09:00:00+09:00"
        assert body["duration_minutes"] == 120.0  # Python の値をそのまま
        cand = body["candidates"][0]
        assert cand["params"] == {
            "guard_time_minutes": 10,
            "min_slot_minutes": 0,
            "max_fragments": 10,
        }
        # repo の値（UTC）は同じ時刻のままオフセット付きで渡す
        assert cand["existing"] == [
            {"start": "2026-12-14T00:00:00+00:00", "end": "2026-12-14T01:00:00+00:00"}
        ]
        assert cand["last_end"] == "2026-12-14T10:00:00+09:00"
        assert "calendar" not in body

    def test_no_equipment_has_empty_candidates(self) -> None:
        fact = _fact(machine=None, placement="no_equipment")
        body = build_request(fact, "x")
        _check_against_schema(body)
        assert body["candidates"] == []

    def test_standalone_sends_only_machine_ids(self) -> None:
        body = build_request(_fact(standalone=True), "x")
        _check_against_schema(body)
        assert body["standalone"] is True
        assert body["candidates"] == [{"machine_id": 1}]

    def test_calendar_sorted_isoformat(self) -> None:
        fact = _fact()
        fact.calendar_config = CalendarConfig(
            holidays={date(2026, 12, 25), date(2026, 12, 9)},
            workdays={date(2026, 12, 12)},
        )
        body = build_request(fact, "x")
        _check_against_schema(body)
        assert body["calendar"] == {
            "holidays": ["2026-12-09", "2026-12-25"],
            "workdays": ["2026-12-12"],
        }

    def test_naive_datetime_gets_jst_offset(self) -> None:
        fact = _fact()
        fact.process_start = datetime(2026, 12, 14, 9, 0)
        assert build_request(fact, "x")["process_start"].endswith("+09:00")

    def test_request_id_is_truncated_to_limit(self) -> None:
        assert len(build_request(_fact(), "a" * 200)["request_id"]) == 64

    def test_does_not_contain_names_or_tenant(self) -> None:
        raw = json.dumps(build_request(_fact(), "x"))
        for key in ("tenant", "order", "customer", "product", "name"):
            assert key not in raw


# --- 比較 --------------------------------------------------------------------


class TestCompare:
    def test_match(self) -> None:
        fact = _fact()
        assert compare(fact, _ok_body(fact)) is None

    def test_same_instant_in_other_timezone_is_a_match(self) -> None:
        fact = _fact()  # 2026-12-14 09:00〜11:00 JST
        utc = [{"start": "2026-12-14T00:00:00Z", "end": "2026-12-14T02:00:00Z"}]
        assert compare(fact, _ok_body(fact, segments=utc)) is None

    def test_machine_mismatch(self) -> None:
        fact = _fact()
        assert compare(fact, _ok_body(fact, machine_id=2)) == "machine_mismatch"

    def test_no_equipment_both_null_matches(self) -> None:
        fact = _fact(machine=None, placement="no_equipment")
        assert compare(fact, _ok_body(fact)) is None

    def test_start_mismatch(self) -> None:
        fact = _fact()
        seg = [
            {
                "start": (MONDAY_9 + timedelta(minutes=1)).isoformat(),
                "end": (MONDAY_9 + timedelta(hours=2)).isoformat(),
            }
        ]
        assert compare(fact, _ok_body(fact, segments=seg)) == "start_mismatch"

    def test_end_mismatch_is_segment_mismatch(self) -> None:
        fact = _fact()
        seg = [
            {
                "start": MONDAY_9.isoformat(),
                "end": (MONDAY_9 + timedelta(hours=3)).isoformat(),
            }
        ]
        assert compare(fact, _ok_body(fact, segments=seg)) == "segment_mismatch"

    def test_segment_count_mismatch(self) -> None:
        fact = _fact()
        seg = _ok_body(fact)["segments"] * 2
        assert compare(fact, _ok_body(fact, segments=seg)) == "segment_count_mismatch"

    def test_placement_mismatch_only_when_everything_else_matches(self) -> None:
        fact = _fact(placement="gap_fill")
        assert compare(fact, _ok_body(fact, placement="append")) == "placement_mismatch"

    def test_malformed_body_is_bad_response(self) -> None:
        fact = _fact()
        assert compare(fact, {"machine_id": 1, "segments": [{"start": "x"}]}) == (
            "bad_response"
        )


# --- 実行（偽の Go サーバー） -------------------------------------------------


def _recorder(*facts: ProcessFact, milestones: int = 0) -> ShadowRecorder:
    rec = ShadowRecorder(CONFIG)
    rec.processes.extend(facts)
    rec.milestones = milestones
    return rec


def _echo_handler(req: httpx.Request) -> httpx.Response:
    """リクエストの process_start から、Python の結果と同じ応答を返す偽の Go。"""
    return httpx.Response(200, json=_ok_body(_fact()))


class TestRun:
    def test_all_match(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        seen = _client(monkeypatch, _echo_handler)
        caplog.set_level("INFO")
        summary = calc_shadow_service.run(_recorder(_fact(), _fact(), milestones=1))
        assert summary["match"] == 2
        assert summary["diff"] == 0
        assert summary["milestones"] == 1
        assert summary["by_placement"] == {"append": 2}
        assert len(seen) == 2  # マイルストーンは送らない
        assert seen[0].headers[calc_service_client.SECRET_HEADER] == "s" * 32
        assert seen[0].url.path == "/v1/scheduler/place-process"
        lines = [r.getMessage() for r in caplog.records]
        assert sum("calc_shadow summary" in m for m in lines) == 1
        assert not any("calc_shadow diff" in m for m in lines)

    def test_diff_is_logged_with_request_body(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        _client(
            monkeypatch,
            lambda r: httpx.Response(200, json=_ok_body(_fact(), machine_id=9)),
        )
        caplog.set_level("INFO")
        summary = calc_shadow_service.run(_recorder(_fact()))
        assert summary["diff"] == 1
        diff_lines = [
            r.getMessage()
            for r in caplog.records
            if "calc_shadow diff" in r.getMessage()
        ]
        assert len(diff_lines) == 1
        assert "kind=machine_mismatch" in diff_lines[0]
        assert "py_machine=1 go_machine=9" in diff_lines[0]
        assert '"candidates"' in diff_lines[0]  # 再現のためのボディ

    def test_large_request_is_logged_as_hash_only(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        _client(
            monkeypatch,
            lambda r: httpx.Response(200, json=_ok_body(_fact(), machine_id=9)),
        )
        fact = _fact()
        fact.candidates[0]["existing"] = [
            {
                "start_datetime": f"2026-12-14T{h:02d}:00:00+09:00",
                "end_datetime": f"2026-12-14T{h:02d}:30:00+09:00",
            }
            for h in range(24)
        ] * 40
        caplog.set_level("INFO")
        calc_shadow_service.run(_recorder(fact))
        line = next(
            r.getMessage()
            for r in caplog.records
            if "calc_shadow diff" in r.getMessage()
        )
        assert "request_sha256=" in line and "request_bytes=" in line
        assert '"candidates"' not in line

    def test_go_422_is_a_diff_when_python_succeeded(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _client(monkeypatch, lambda r: httpx.Response(422, json={"error": {}}))
        summary = calc_shadow_service.run(_recorder(_fact()))
        assert summary["diff"] == 1 and summary["match"] == 0

    def test_python_failed_process_is_counted_not_sent(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        seen = _client(monkeypatch, _echo_handler)
        failed = ProcessFact(MONDAY_9, 60.0, False, None)  # done=False
        rec = _recorder(_fact(), failed)
        rec.mark_python_failed()
        summary = calc_shadow_service.run(rec)
        assert summary["python_error"] == 1
        assert summary["python_failed"] is True
        assert len(seen) == 1

    @pytest.mark.parametrize(
        ("handler", "kind"),
        [
            (lambda r: (_ for _ in ()).throw(httpx.ReadTimeout("t")), "go_timeout"),
            (lambda r: (_ for _ in ()).throw(httpx.ConnectError("c")), "go_connection"),
            (lambda r: httpx.Response(401, json={}), "go_unauthorized"),
            (lambda r: httpx.Response(400, json={}), "go_invalid_request"),
            (lambda r: httpx.Response(413, json={}), "go_payload_too_large"),
            (lambda r: httpx.Response(503, text="x"), "go_server_error"),
            (lambda r: httpx.Response(200, text="not json"), "go_bad_response"),
        ],
    )
    def test_failures_are_counted_and_never_raise(
        self, monkeypatch: pytest.MonkeyPatch, handler: Any, kind: str
    ) -> None:
        _client(monkeypatch, handler)
        summary = calc_shadow_service.run(_recorder(_fact()))
        assert summary["counts"][kind] == 1
        assert summary["go_failures"] == 1
        assert summary["diff"] == 0

    @pytest.mark.parametrize(
        "handler",
        [
            lambda r: (_ for _ in ()).throw(httpx.ReadTimeout("t")),
            lambda r: httpx.Response(401, json={}),
        ],
    )
    def test_remaining_processes_are_skipped_after_a_transport_failure(
        self, monkeypatch: pytest.MonkeyPatch, handler: Any
    ) -> None:
        seen = _client(monkeypatch, handler)
        summary = calc_shadow_service.run(_recorder(_fact(), _fact(), _fact()))
        assert len(seen) == 1
        assert summary["aborted"] == 2

    def test_logs_do_not_contain_secret_or_url(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        _client(monkeypatch, lambda r: httpx.Response(401, json={}))
        caplog.set_level("DEBUG")
        calc_shadow_service.run(_recorder(_fact()))
        text = "\n".join(r.getMessage() for r in caplog.records)
        assert "s" * 32 not in text
        assert "calc.example.invalid" not in text


# --- 応答の経路を守る --------------------------------------------------------


class TestSubmit:
    def test_never_raises_even_if_run_blows_up(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        done = threading.Event()

        def boom(_rec: ShadowRecorder) -> None:
            done.set()
            raise RuntimeError("boom")

        monkeypatch.setattr(calc_shadow_service, "run", boom)
        calc_shadow_service.submit(_recorder(_fact()))
        assert done.wait(5)
        _wait_idle()

    def test_queue_full_drops_instead_of_blocking(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        release = threading.Event()
        monkeypatch.setattr(
            calc_shadow_service, "run", lambda _r: release.wait(10) and None
        )
        started = time.perf_counter()
        for _ in range(calc_shadow_service.MAX_PENDING_SIMULATIONS + 5):
            calc_shadow_service.submit(_recorder(_fact()))
        assert time.perf_counter() - started < 1.0  # 待たない
        assert (
            calc_shadow_service._pending == calc_shadow_service.MAX_PENDING_SIMULATIONS
        )
        assert calc_shadow_service._dropped == 5
        release.set()
        _wait_idle()

    def test_breaker_opens_after_consecutive_failures(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        seen = _client(monkeypatch, lambda r: httpx.Response(503, text="x"))
        # 失敗した呼び出しが続くと、以降は送らない
        for _ in range(calc_shadow_service._BREAKER_THRESHOLD):
            calc_shadow_service.run(_recorder(_fact()))
        assert len(seen) == calc_shadow_service._BREAKER_THRESHOLD
        summary = calc_shadow_service.run(_recorder(_fact()))
        assert summary["aborted"] == 1
        assert len(seen) == calc_shadow_service._BREAKER_THRESHOLD

    def test_empty_recorder_is_not_submitted(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        called = []
        monkeypatch.setattr(calc_shadow_service, "run", lambda r: called.append(r))
        calc_shadow_service.submit(_recorder())
        _wait_idle()
        assert called == []


def _wait_idle() -> None:
    deadline = time.monotonic() + 5
    while calc_shadow_service._pending and time.monotonic() < deadline:
        time.sleep(0.01)
    assert calc_shadow_service._pending == 0


# --- schedule_order との結合 -------------------------------------------------


def _repos(existing: list[dict[str, str]] | None = None) -> tuple[MagicMock, MagicMock]:
    product_repo = MagicMock()
    product_repo.get_routings_by_product.return_value = [
        {
            "id": 1,
            "equipment_group_id": 100,
            "setup_time_seconds": 0,
            "unit_time_seconds": 3600,
            "is_confirmed": True,
        },
        {  # 設備なし
            "id": 2,
            "equipment_group_id": None,
            "setup_time_seconds": 0,
            "unit_time_seconds": 1800,
            "is_confirmed": True,
        },
        {  # マイルストーン
            "id": 3,
            "equipment_group_id": None,
            "setup_time_seconds": 0,
            "unit_time_seconds": 0,
            "is_confirmed": True,
        },
    ]
    product_repo.client.table.return_value.select.return_value.eq.return_value.execute.return_value.data = [
        {"equipment_id": 1}
    ]
    schedule_repo = MagicMock()
    schedule_repo.get_schedules_by_equipment.return_value = existing or []
    schedule_repo.get_last_end_time.return_value = None
    return product_repo, schedule_repo


def _run_schedule(**kwargs: Any) -> tuple[list[dict[str, Any]], MagicMock, MagicMock]:
    product_repo, schedule_repo = _repos(kwargs.pop("existing", None))
    result = schedule_order(
        order_id=None,
        product_id=1,
        quantity=2,
        product_repo=product_repo,
        schedule_repo=schedule_repo,
        tenant_id="tenant-x",
        start_time=MONDAY_9,
        dry_run=kwargs.pop("dry_run", True),
        **kwargs,
    )
    return result, product_repo, schedule_repo


class TestScheduleOrderIntegration:
    def test_enabled_does_not_change_result_or_db_calls(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        baseline, p0, s0 = _run_schedule()
        _enable(monkeypatch)
        captured: list[ShadowRecorder] = []
        monkeypatch.setattr(calc_shadow_service, "submit", captured.append)
        shadowed, p1, s1 = _run_schedule()
        assert shadowed == baseline  # 応答は Python の結果のまま
        assert s1.get_schedules_by_equipment.call_count == (
            s0.get_schedules_by_equipment.call_count
        )
        assert s1.get_last_end_time.call_count == s0.get_last_end_time.call_count
        assert p1.client.table.call_count == p0.client.table.call_count
        assert len(captured) == 1
        rec = captured[0]
        assert rec.milestones == 1
        assert [f.placement for f in rec.processes] == ["append", "no_equipment"]
        assert all(f.done for f in rec.processes)
        # 候補の事実は Python が実際に読んだ値
        assert rec.processes[0].candidates[0]["machine_id"] == 1
        assert rec.processes[0].candidates[0]["existing"] == []
        assert rec.processes[1].candidates == []

    def test_gap_fill_records_existing_and_skips_last_end(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _enable(monkeypatch)
        captured: list[ShadowRecorder] = []
        monkeypatch.setattr(calc_shadow_service, "submit", captured.append)
        existing = [
            {
                "start_datetime": "2026-12-14T09:00:00+09:00",
                "end_datetime": "2026-12-14T10:00:00+09:00",
            },
            {
                "start_datetime": "2026-12-15T09:00:00+09:00",
                "end_datetime": "2026-12-15T17:00:00+09:00",
            },
        ]
        _run_schedule(existing=existing)
        fact = captured[0].processes[0]
        assert fact.placement == "gap_fill"
        assert fact.candidates[0]["existing"] == existing
        assert (
            fact.candidates[0]["last_end"] is None
        )  # ギャップに入ったので読んでいない

    def test_dry_run_false_is_not_recorded(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _enable(monkeypatch)
        captured: list[ShadowRecorder] = []
        monkeypatch.setattr(calc_shadow_service, "submit", captured.append)
        _run_schedule(dry_run=False)
        assert captured == []

    def test_python_exception_still_propagates_and_is_submitted(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _enable(monkeypatch)
        captured: list[ShadowRecorder] = []
        monkeypatch.setattr(calc_shadow_service, "submit", captured.append)
        product_repo, schedule_repo = _repos()
        schedule_repo.get_last_end_time.side_effect = ValueError("python failed")
        with pytest.raises(ValueError, match="python failed"):
            schedule_order(
                order_id=None,
                product_id=1,
                quantity=2,
                product_repo=product_repo,
                schedule_repo=schedule_repo,
                tenant_id="t",
                start_time=MONDAY_9,
                dry_run=True,
            )
        assert captured[0].python_failed is True
        assert captured[0].processes[0].done is False

    def test_shadow_failure_never_breaks_schedule_order(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        baseline, _, _ = _run_schedule()
        _enable(monkeypatch)
        monkeypatch.setattr(calc_service_client, "load_config", lambda: 1 / 0)
        result, _, _ = _run_schedule()
        assert result == baseline

    def test_end_to_end_with_fake_go_matches(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """schedule_order → 記録 → 送信 → 比較。偽の Go が Python と同じ区間を返せば、すべて一致。"""
        _enable(monkeypatch)
        captured: list[ShadowRecorder] = []
        monkeypatch.setattr(calc_shadow_service, "submit", captured.append)
        _run_schedule()
        rec = captured[0]

        def handler(req: httpx.Request) -> httpx.Response:
            sent = json.loads(req.content)
            fact = rec.processes[int(sent["request_id"].rsplit("-", 1)[1])]
            return httpx.Response(200, json=_ok_body(fact))

        _client(monkeypatch, handler)
        summary = calc_shadow_service.run(rec)
        assert summary["match"] == 2 and summary["diff"] == 0

"""計算サービス（backend-go）とのシャドー比較（Epic #762 / Issue #779）。

``schedule_order``（``dry_run=True``）の各工程で Python が使った事実（候補設備・既存スケジュール・
パラメータ・最後の終了時刻）と Python の結果を記録し、**応答を返した後に**計算サービスへ送って
結果を突き合わせる。応答は Python の結果のまま。食い違いはログに残すだけで、本体に影響させない。

- 無効（環境変数が未設定）のときは何もしない。記録係は作られず、挙動も DB の呼び出し回数も変わらない
- ここから例外を出さない（``start_recording`` / ``submit`` は何があっても呼び出し元に例外を投げない）
- **計算サービスに送る値は、設備の ID・日時・所要時間・パラメータだけ**（顧客名・製品名・注文の中身・
  テナント ID・受注 ID は送らない。ログにも書かない）
- 食い違いのときだけ、リクエストのボディ（上の値だけ）をログに残す（再現のため。大きいときはハッシュと大きさだけ）
"""

import hashlib
import json
import random
import threading
import time
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from app.services import calc_service_client
from app.services.calc_service_client import CalcServiceConfig
from app.utils.calendar import JST, CalendarConfig
from app.utils.logger import get_logger

logger = get_logger(__name__)

# 同時に抱えるシミュレーションの数と、並列度。溢れたら捨てる（Cloud Run が止まっていても、
# Render のメモリ・スレッド・ログが膨らまないようにする）
MAX_PENDING_SIMULATIONS = 20
_WORKERS = 2

# 連続でこれだけ呼び出しが失敗したら、一定時間は送らない（簡単な遮断）
_BREAKER_THRESHOLD = 5
_BREAKER_PAUSE_SECONDS = 60.0

# 食い違いのときにログに残すリクエストのボディの大きさの上限（バイト）。超えたらハッシュと大きさだけ
MAX_LOGGED_REQUEST_BYTES = 32_000

# 計算サービスの `request_id` の上限（backend-go の MaxRequestIDLength）
_MAX_REQUEST_ID = 64


@dataclass
class ProcessFact:
    """1 工程ぶんの「Python が使った事実」と「Python の結果」。"""

    process_start: datetime
    duration_minutes: float
    standalone: bool
    calendar_config: CalendarConfig | None
    # 候補設備ごとの事実（`_select_best_machine` が積む）。空なら設備なし
    candidates: list[dict[str, Any]] = field(default_factory=list)
    # Python の結果（`finish_process` が入れる。入っていない工程は、Python が例外で終わった）
    done: bool = False
    machine_id: int | None = None
    segments: list[tuple[datetime, datetime]] = field(default_factory=list)
    placement: str = ""


class ShadowRecorder:
    """1 回の ``schedule_order`` の工程ごとの事実と結果を溜める（呼び出しの間だけ生きる）。"""

    def __init__(self, config: CalcServiceConfig) -> None:
        self.config = config
        self.simulation_id = uuid.uuid4().hex[:12]
        self.processes: list[ProcessFact] = []
        self.milestones = 0
        self.python_failed = False

    def start_process(
        self,
        process_start: datetime,
        duration_minutes: float,
        standalone: bool,
        calendar_config: CalendarConfig | None,
    ) -> ProcessFact:
        fact = ProcessFact(
            process_start=process_start,
            duration_minutes=duration_minutes,
            standalone=standalone,
            calendar_config=calendar_config,
        )
        self.processes.append(fact)
        return fact

    def add_milestone(self) -> None:
        """所要時間 0 の工程。Go には移植していないので送らない（対象外として数える）。"""
        self.milestones += 1

    def finish_process(
        self,
        fact: ProcessFact,
        machine_id: int | None,
        segments: list[tuple[datetime, datetime]],
        has_gap_segments: bool,
    ) -> None:
        fact.done = True
        fact.machine_id = machine_id
        fact.segments = list(segments)
        if machine_id is None:
            fact.placement = "no_equipment"
        elif has_gap_segments:
            fact.placement = "gap_fill"
        else:
            fact.placement = "append"

    def mark_python_failed(self) -> None:
        """``schedule_order`` が例外で終わった。結果の無い工程は「Python が失敗」として扱う。"""
        self.python_failed = True


def start_recording() -> ShadowRecorder | None:
    """有効で、サンプリングに当たったときだけ記録係を返す。例外は出さない。"""
    try:
        config = calc_service_client.load_config()
        if config is None:
            return None
        if random.random() >= config.sample_rate:
            return None
        return ShadowRecorder(config)
    except Exception:  # noqa: BLE001
        return None


# --- リクエストの組み立て -----------------------------------------------------


def _iso(dt: datetime) -> str:
    """RFC3339（オフセット必須）にする。naive な日時は JST とみなす。"""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=JST)
    return dt.isoformat()


def _parse_iso(s: str) -> datetime:
    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=JST)


def build_request(fact: ProcessFact, request_id: str) -> dict[str, Any]:
    """``place-process`` のリクエストのボディ（docs/features/go-compute-service/ のスキーマ）。

    ``existing`` は Python が repo から読んだ値をそのまま渡す（絞り込みも Python が行った後の値）。
    """
    body: dict[str, Any] = {
        "request_id": request_id[:_MAX_REQUEST_ID],
        "process_start": _iso(fact.process_start),
        "duration_minutes": fact.duration_minutes,
        "standalone": fact.standalone,
        "candidates": [],
    }
    cfg = fact.calendar_config
    if cfg is not None:
        body["calendar"] = {
            "holidays": sorted(d.isoformat() for d in cfg.holidays),
            "workdays": sorted(d.isoformat() for d in cfg.workdays),
        }
    for cand in fact.candidates:
        item: dict[str, Any] = {"machine_id": cand["machine_id"]}
        if not fact.standalone:
            params = cand.get("params")
            if params is not None:
                item["params"] = {
                    "guard_time_minutes": params.guard_time_minutes,
                    "min_slot_minutes": params.min_slot_minutes,
                    "max_fragments": params.max_fragments,
                }
            item["existing"] = [
                {
                    "start": _iso(_parse_iso(r["start_datetime"])),
                    "end": _iso(_parse_iso(r["end_datetime"])),
                }
                for r in cand.get("existing") or []
            ]
            last_end = cand.get("last_end")
            item["last_end"] = _iso(last_end) if last_end is not None else None
        body["candidates"].append(item)
    return body


# --- 比較 -------------------------------------------------------------------


def compare(fact: ProcessFact, body: dict[str, Any]) -> str | None:
    """Python の結果と計算サービスの結果を比べる。同じなら None、違えば食い違いの種類。

    日時は同一時刻かで比べる（表記の違い（+09:00 と UTC）は食い違いにしない）。
    """
    if body.get("machine_id") != fact.machine_id:
        return "machine_mismatch"
    try:
        go_segments = [
            (_parse_iso(s["start"]), _parse_iso(s["end"])) for s in body["segments"]
        ]
    except KeyError, TypeError, ValueError:
        return "bad_response"
    if len(go_segments) != len(fact.segments):
        return "segment_count_mismatch"
    if go_segments[0][0] != fact.segments[0][0]:
        return "start_mismatch"
    for (gs, ge), (ps, pe) in zip(go_segments, fact.segments, strict=True):
        if gs != ps or ge != pe:
            return "segment_mismatch"
    if body.get("placement") != fact.placement:
        return "placement_mismatch"
    return None


# --- 実行 -------------------------------------------------------------------

_executor = ThreadPoolExecutor(max_workers=_WORKERS, thread_name_prefix="calc-shadow")
_state_lock = threading.Lock()
_pending = 0
_dropped = 0
_last_drop_log = 0.0
_consecutive_failures = 0
_breaker_until = 0.0


def _breaker_open(now: float) -> bool:
    with _state_lock:
        return now < _breaker_until


def _record_call(failed: bool, now: float) -> None:
    global _consecutive_failures, _breaker_until
    with _state_lock:
        if not failed:
            _consecutive_failures = 0
            return
        _consecutive_failures += 1
        if _consecutive_failures >= _BREAKER_THRESHOLD:
            _breaker_until = now + _BREAKER_PAUSE_SECONDS
            _consecutive_failures = 0


def _drop(reason: str) -> None:
    """捨てた数を数え、ログは 1 分に 1 回までにする。"""
    global _dropped, _last_drop_log
    now = time.monotonic()
    with _state_lock:
        _dropped += 1
        total = _dropped
        should_log = now - _last_drop_log >= 60.0
        if should_log:
            _last_drop_log = now
    if should_log:
        logger.warning("calc_shadow dropped reason=%s total=%d", reason, total)


def submit(recorder: ShadowRecorder) -> None:
    """記録を応答の後に実行する枠へ渡す。待たない。溢れたら捨てる。例外は出さない。"""
    global _pending
    try:
        if not recorder.processes and not recorder.milestones:
            return
        if _breaker_open(time.monotonic()):
            _drop("breaker_open")
            return
        with _state_lock:
            if _pending >= MAX_PENDING_SIMULATIONS:
                full = True
            else:
                full = False
                _pending += 1
        if full:
            _drop("queue_full")
            return
        _executor.submit(_run_guarded, recorder)
    except Exception:  # noqa: BLE001
        try:
            logger.warning("calc_shadow submit failed", exc_info=True)
        except Exception:  # noqa: BLE001, S110
            pass


def _run_guarded(recorder: ShadowRecorder) -> None:
    global _pending
    try:
        run(recorder)
    except Exception:  # noqa: BLE001
        logger.warning("calc_shadow run failed", exc_info=True)
    finally:
        with _state_lock:
            _pending -= 1


def _placement_key(fact: ProcessFact) -> str:
    """集計用の種類。standalone は別に数える（基準: 全種類を含む）。"""
    return "standalone" if fact.standalone else fact.placement


def run(recorder: ShadowRecorder) -> dict[str, Any]:
    """記録された工程を順に計算サービスへ送って比べ、要約と食い違いをログに残す。

    返り値は要約（テスト用）。ネットワークの失敗は結果の種類として数え、例外にしない。
    """
    counts: Counter[str] = Counter()
    by_placement: Counter[str] = Counter()
    elapsed: list[float] = []
    aborted = False
    cfg = recorder.config

    for idx, fact in enumerate(recorder.processes):
        # Python が例外で終わった工程は送らない。候補の事実が途中までしか揃っておらず、そのまま送ると
        # Go が成功して「食い違い」に見える（誤検知）ため。数えるだけにする
        if not fact.done:
            counts["python_error"] += 1
            continue
        if aborted:
            counts["aborted"] += 1
            continue
        if _breaker_open(time.monotonic()):
            counts["aborted"] += 1
            aborted = True
            continue

        request_id = f"{recorder.simulation_id}-{idx}"
        try:
            body = build_request(fact, request_id)
        except Exception:  # noqa: BLE001
            counts["request_build_failed"] += 1
            logger.warning(
                "calc_shadow request build failed sim=%s process=%d",
                recorder.simulation_id,
                idx,
                exc_info=True,
            )
            continue

        resp = calc_service_client.place_process(cfg, body)
        elapsed.append(resp.elapsed_ms)
        _record_call(resp.is_failure, time.monotonic())

        if resp.is_failure:
            counts[f"go_{resp.kind}"] += 1
            # 接続・認証・タイムアウトの失敗は、残りの工程も同じ理由で失敗するので送らない
            if resp.kind in ("timeout", "connection", "unauthorized", "unexpected"):
                aborted = True
            continue

        if resp.kind == "calculation_failed":
            counts["diff"] += 1
            _log_diff(recorder, idx, fact, "go_calculation_failed", body, None)
            continue

        assert resp.body is not None
        kind = compare(fact, resp.body)
        by_placement[_placement_key(fact)] += 1
        if kind is None:
            counts["match"] += 1
        else:
            counts["diff"] += 1
            _log_diff(recorder, idx, fact, kind, body, resp.body)

    summary: dict[str, Any] = {
        "processes": len(recorder.processes),
        "milestones": recorder.milestones,
        "match": counts["match"],
        "python_error": counts["python_error"],
        "diff": counts["diff"],
        "aborted": counts["aborted"],
        "go_failures": sum(v for k, v in counts.items() if k.startswith("go_")),
        "python_failed": recorder.python_failed,
        "by_placement": dict(by_placement),
        "go_ms_min": round(min(elapsed), 1) if elapsed else None,
        "go_ms_max": round(max(elapsed), 1) if elapsed else None,
        "counts": dict(counts),
    }
    logger.info(
        "calc_shadow summary sim=%s processes=%d milestones=%d match=%d python_error=%d "
        "diff=%d go_failures=%d aborted=%d python_failed=%s gap_fill=%d append=%d "
        "no_equipment=%d standalone=%d go_ms_min=%s go_ms_max=%s failures=%s",
        recorder.simulation_id,
        summary["processes"],
        summary["milestones"],
        summary["match"],
        summary["python_error"],
        summary["diff"],
        summary["go_failures"],
        summary["aborted"],
        summary["python_failed"],
        by_placement["gap_fill"],
        by_placement["append"],
        by_placement["no_equipment"],
        by_placement["standalone"],
        summary["go_ms_min"],
        summary["go_ms_max"],
        json.dumps(
            {k: v for k, v in counts.items() if k.startswith("go_")},
            sort_keys=True,
        ),
    )
    return summary


def _log_diff(
    recorder: ShadowRecorder,
    idx: int,
    fact: ProcessFact,
    kind: str,
    request_body: dict[str, Any],
    go_body: dict[str, Any] | None,
) -> None:
    """食い違った工程の詳細を 1 行で残す。入力の値は、再現のためリクエストのボディだけを残す。

    ボディは設備の ID・日時・所要時間・パラメータだけ（名前を含まない）。大きいときはハッシュと大きさだけ。
    """
    raw = json.dumps(request_body, separators=(",", ":"), sort_keys=True)
    size = len(raw.encode("utf-8"))
    if size <= MAX_LOGGED_REQUEST_BYTES:
        request_part = f"request={raw}"
    else:
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
        request_part = f"request_sha256={digest} request_bytes={size}"
    logger.warning(
        "calc_shadow diff sim=%s process=%d kind=%s py_machine=%s go_machine=%s "
        "py_segments=%d go_segments=%s py_placement=%s go_placement=%s standalone=%s %s",
        recorder.simulation_id,
        idx,
        kind,
        fact.machine_id,
        go_body.get("machine_id") if go_body else None,
        len(fact.segments),
        len(go_body.get("segments", [])) if go_body else None,
        fact.placement or None,
        go_body.get("placement") if go_body else None,
        fact.standalone,
        request_part,
    )


def reset_state_for_tests() -> None:
    """テスト用: 遮断・捨てた数・待ちの数を初期化する。"""
    global _pending, _dropped, _last_drop_log, _consecutive_failures, _breaker_until
    with _state_lock:
        _pending = 0
        _dropped = 0
        _last_drop_log = 0.0
        _consecutive_failures = 0
        _breaker_until = 0.0


__all__ = [
    "MAX_LOGGED_REQUEST_BYTES",
    "MAX_PENDING_SIMULATIONS",
    "ProcessFact",
    "ShadowRecorder",
    "build_request",
    "compare",
    "reset_state_for_tests",
    "run",
    "start_recording",
    "submit",
]

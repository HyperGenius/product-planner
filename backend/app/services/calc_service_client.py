"""計算サービス（backend-go。Cloud Run）の HTTP クライアント（Epic #762 / Issue #779）。

シャドー比較専用。呼び出しの失敗（タイムアウト・接続失敗・認証・5xx 等）で**例外を投げない**
（結果の種類として返す）。本体の応答の経路では使わない（``calc_shadow_service`` が応答の後に呼ぶ）。

環境変数（未設定・無効なら何もしない）:
- ``CALC_SERVICE_URL``: 計算サービスの URL（秘密ではないが、ログ・Issue・docs には書かない）
- ``CALC_SERVICE_SECRET``: 共有シークレット（Secret Manager の ``calc-service-secret`` と同じ値）
- ``CALC_SHADOW_ENABLED``: ``true`` / ``1`` で有効（既定は無効）
- ``CALC_SHADOW_SAMPLE_RATE``: 比べるシミュレーションの割合（0〜1。既定 1）
"""

import logging
import os
import threading
import time
from dataclasses import dataclass
from http.cookiejar import CookieJar, DefaultCookiePolicy
from typing import Any

import httpx

SECRET_HEADER = "X-Internal-Secret"
PLACE_PROCESS_PATH = "/v1/scheduler/place-process"

# タイムアウト（#773 の実測: 冷間起動は約 2 秒、温まった往復は約 0.12 秒）。
# 冷間起動の約 3.5 倍の 10 秒を、応答（read）の上限にする。**再試行しない**
# （シャドー比較は応答の後に呼ぶので、比べる対象が増えるだけで本体に影響しない）。
# httpx のタイムアウトは段階ごとの上限（全体の上限ではない）なので、接続・待ち行列は短くする。
_TIMEOUT = httpx.Timeout(10.0, connect=3.0, write=5.0, pool=2.0)

_TRUE = {"1", "true", "yes", "on"}


class _SuppressPlaceProcessLog(logging.Filter):
    """httpx は、リクエストごとに URL を INFO で出す（``HTTP Request: POST https://…``）。

    計算サービスの URL はログに残さない方針なので、この呼び出しの行だけを落とす
    （Supabase など他の呼び出しのログは変えない）。
    """

    def filter(self, record: logging.LogRecord) -> bool:
        return PLACE_PROCESS_PATH not in record.getMessage()


logging.getLogger("httpx").addFilter(_SuppressPlaceProcessLog())


@dataclass(frozen=True)
class CalcServiceConfig:
    url: str
    secret: str
    sample_rate: float


def load_config() -> CalcServiceConfig | None:
    """有効で、URL とシークレットが揃っているときだけ設定を返す（それ以外は None）。

    環境変数はその都度読む（Render の環境変数の変更・テストでの差し替えに追従する）。
    """
    if os.environ.get("CALC_SHADOW_ENABLED", "").strip().lower() not in _TRUE:
        return None
    url = os.environ.get("CALC_SERVICE_URL", "").strip().rstrip("/")
    secret = os.environ.get("CALC_SERVICE_SECRET", "")
    if not url or not secret:
        return None
    try:
        rate = float(os.environ.get("CALC_SHADOW_SAMPLE_RATE", "1"))
    except ValueError:
        rate = 0.0  # 読めない値は無効側に倒す
    return CalcServiceConfig(
        url=url, secret=secret, sample_rate=min(max(rate, 0.0), 1.0)
    )


# プロセスで 1 つを使い回す（リクエストごとに作らない。Issue #660 の SSL コンテキストの増加と同じ落とし穴）。
# Cookie は保持しない・HTTP/2 にしない（Supabase 用の共有クライアントと同じ方針）。
_client: httpx.Client | None = None
_client_lock = threading.Lock()


def _get_client() -> httpx.Client:
    global _client
    if _client is None:
        with _client_lock:
            if _client is None:
                _client = httpx.Client(
                    timeout=_TIMEOUT,
                    follow_redirects=False,
                    limits=httpx.Limits(max_connections=4, max_keepalive_connections=2),
                    cookies=CookieJar(policy=DefaultCookiePolicy(allowed_domains=[])),
                )
    return _client


@dataclass(frozen=True)
class PlaceProcessResponse:
    """``place_process`` の結果。``failure`` が None でなければ、呼び出しの失敗。

    - ``ok``: 200 で、本文が読めた（``body`` に入る）
    - ``calculation_failed``: 422（Python の ``ValueError`` に当たる。メッセージは比べない）
    - 失敗: ``timeout`` / ``connection`` / ``unauthorized`` / ``invalid_request`` /
      ``payload_too_large`` / ``server_error`` / ``bad_response`` / ``unexpected``
    """

    kind: str
    body: dict[str, Any] | None = None
    elapsed_ms: float = 0.0

    @property
    def is_failure(self) -> bool:
        return self.kind not in ("ok", "calculation_failed")


_STATUS_KIND = {
    401: "unauthorized",
    400: "invalid_request",
    413: "payload_too_large",
}


def place_process(
    config: CalcServiceConfig, request_body: dict[str, Any]
) -> PlaceProcessResponse:
    """``POST /v1/scheduler/place-process`` を 1 回呼ぶ。例外は投げない。"""
    started = time.perf_counter()

    def elapsed() -> float:
        return (time.perf_counter() - started) * 1000

    try:
        resp = _get_client().post(
            config.url + PLACE_PROCESS_PATH,
            json=request_body,
            headers={SECRET_HEADER: config.secret},
        )
    except httpx.TimeoutException:
        return PlaceProcessResponse("timeout", elapsed_ms=elapsed())
    except httpx.TransportError:
        return PlaceProcessResponse("connection", elapsed_ms=elapsed())
    except Exception:  # noqa: BLE001 - 本体に例外を出さない
        return PlaceProcessResponse("unexpected", elapsed_ms=elapsed())

    status = resp.status_code
    if status == 200:
        try:
            body = resp.json()
        except ValueError:
            return PlaceProcessResponse("bad_response", elapsed_ms=elapsed())
        if not isinstance(body, dict):
            return PlaceProcessResponse("bad_response", elapsed_ms=elapsed())
        return PlaceProcessResponse("ok", body=body, elapsed_ms=elapsed())
    if status == 422:
        return PlaceProcessResponse("calculation_failed", elapsed_ms=elapsed())
    kind = _STATUS_KIND.get(status)
    if kind is None:
        kind = "server_error" if status >= 500 else "unexpected"
    return PlaceProcessResponse(kind, elapsed_ms=elapsed())

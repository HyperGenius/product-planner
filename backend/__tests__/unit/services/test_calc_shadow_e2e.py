"""本物の計算サービス（backend-go）との突き合わせ（Epic #762 / Issue #779）。

Go のサーバーを手元でビルドして起動し、``schedule_order``（偽のリポジトリ）が記録した事実を送って、
**4 種類の配置（gap_fill / append / no_equipment / standalone）がすべて一致する**ことを確かめる。
Python が作るリクエストが、Go の実装で受け付けられる形であることの確認も兼ねる。

Go のツールチェーンが要るので、``CALC_E2E_GO=1`` のときだけ動かす（backend の Python の CI では飛ばす）。
CI は ``ci-backend-go.yml`` の ``test`` ジョブで動かす。手元: ``cd backend && CALC_E2E_GO=1 pytest __tests__/unit/services/test_calc_shadow_e2e.py``
"""

import os
import shutil
import socket
import subprocess
import time
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import httpx
import pytest
from app.scheduler_logic import schedule_order
from app.services import calc_service_client, calc_shadow_service
from app.services.calc_shadow_service import ShadowRecorder
from app.utils.calendar import JST

GO_DIR = Path(__file__).resolve().parents[4] / "backend-go"
SECRET = "e2e-" + "x" * 40
START = datetime(2026, 12, 14, 9, 0, tzinfo=JST)  # 月曜

pytestmark = pytest.mark.skipif(
    os.environ.get("CALC_E2E_GO") != "1" or shutil.which("go") is None,
    reason="CALC_E2E_GO=1 で、go コマンドがあるときだけ動かす",
)


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture(scope="module")
def go_server(tmp_path_factory: pytest.TempPathFactory) -> Iterator[str]:
    binary = tmp_path_factory.mktemp("go") / "server"
    subprocess.run(
        ["go", "build", "-o", str(binary), "./cmd/server"],
        cwd=GO_DIR,
        check=True,
        capture_output=True,
    )
    port = _free_port()
    env = {
        **os.environ,
        "CALC_SERVICE_SECRET": SECRET,
        "PORT": str(port),
    }
    proc = subprocess.Popen(  # noqa: S603
        [str(binary)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    url = f"http://127.0.0.1:{port}"
    try:
        for _ in range(100):
            try:
                if httpx.get(f"{url}/health", timeout=1).status_code == 200:
                    break
            except httpx.HTTPError:
                time.sleep(0.1)
        else:
            pytest.fail("Go のサーバーが起動しなかった")
        yield url
    finally:
        proc.terminate()
        proc.wait(timeout=10)


@pytest.fixture(autouse=True)
def _enable(monkeypatch: pytest.MonkeyPatch, go_server: str) -> None:
    monkeypatch.setenv("CALC_SHADOW_ENABLED", "true")
    monkeypatch.setenv("CALC_SERVICE_URL", go_server)
    monkeypatch.setenv("CALC_SERVICE_SECRET", SECRET)
    monkeypatch.setenv("CALC_SHADOW_SAMPLE_RATE", "1")
    monkeypatch.setattr(calc_service_client, "_client", None)
    calc_shadow_service.reset_state_for_tests()


def _routing(rid: int, group: int | None, minutes: float) -> dict[str, Any]:
    return {
        "id": rid,
        "equipment_group_id": group,
        "setup_time_seconds": 0,
        "unit_time_seconds": minutes * 60,
        "is_confirmed": True,
    }


def _run(
    routings: list[dict[str, Any]],
    machines: list[int],
    existing: dict[int, list[dict[str, str]]] | None = None,
    last_end: dict[int, datetime | None] | None = None,
    standalone: bool = False,
) -> dict[str, Any]:
    product_repo = MagicMock()
    product_repo.get_routings_by_product.return_value = routings
    product_repo.client.table.return_value.select.return_value.eq.return_value.execute.return_value.data = [
        {"equipment_id": m} for m in machines
    ]
    schedule_repo = MagicMock()
    schedule_repo.get_schedules_by_equipment.side_effect = lambda m, *_: (
        existing or {}
    ).get(m, [])
    schedule_repo.get_last_end_time.side_effect = lambda m: (last_end or {}).get(m)

    captured: list[ShadowRecorder] = []
    original = calc_shadow_service.submit
    calc_shadow_service.submit = captured.append  # type: ignore[assignment]
    try:
        schedule_order(
            order_id=None,
            product_id=1,
            quantity=1,
            product_repo=product_repo,
            schedule_repo=schedule_repo,
            tenant_id="t",
            start_time=START,
            dry_run=True,
            standalone=standalone,
        )
    finally:
        calc_shadow_service.submit = original  # type: ignore[assignment]
    assert len(captured) == 1
    return calc_shadow_service.run(captured[0])


def _busy(day: int, start_h: int, end_h: int) -> dict[str, str]:
    return {
        "start_datetime": f"2026-12-{day:02d}T{start_h:02d}:00:00+09:00",
        "end_datetime": f"2026-12-{day:02d}T{end_h:02d}:00:00+09:00",
    }


class TestAgainstRealGoServer:
    def test_gap_fill(self) -> None:
        # 月曜 9-10 と 火曜 9-17 が埋まっている設備の、月曜 10 時以降のギャップに 2 時間の工程を詰める
        summary = _run(
            [_routing(1, 100, 120)],
            machines=[1],
            existing={1: [_busy(14, 9, 10), _busy(15, 9, 17)]},
            last_end={1: datetime(2026, 12, 15, 17, 0, tzinfo=JST)},
        )
        assert summary["diff"] == 0 and summary["go_failures"] == 0
        assert summary["by_placement"] == {"gap_fill": 1}

    def test_append_across_days(self) -> None:
        # 既存が無く last_end だけがある。日またぎ（17 時で打ち切って翌営業日へ）になる長さ
        summary = _run(
            [_routing(1, 100, 600)],
            machines=[1, 2],
            last_end={1: datetime(2026, 12, 14, 15, 0, tzinfo=JST), 2: None},
        )
        assert summary["diff"] == 0 and summary["go_failures"] == 0
        assert summary["by_placement"] == {"append": 1}

    def test_no_equipment_and_milestone(self) -> None:
        summary = _run(
            [_routing(1, None, 90), _routing(2, None, 0), _routing(3, 100, 60)],
            machines=[],  # グループにメンバーが無い → 設備なし扱い
        )
        assert summary["diff"] == 0 and summary["go_failures"] == 0
        assert summary["milestones"] == 1
        assert summary["by_placement"] == {"no_equipment": 2}

    def test_standalone(self) -> None:
        summary = _run(
            [_routing(1, 100, 120)],
            machines=[1, 2],
            existing={1: [_busy(14, 9, 17)]},
            last_end={1: datetime(2026, 12, 14, 17, 0, tzinfo=JST)},
            standalone=True,
        )
        assert summary["diff"] == 0 and summary["go_failures"] == 0
        assert summary["by_placement"] == {"standalone": 1}

    def test_multi_process_chain(self) -> None:
        # 工程をまたいで process_start が進む。2 つの設備から早く終わるほうが選ばれる
        summary = _run(
            [_routing(1, 100, 240), _routing(2, 100, 300), _routing(3, 100, 120)],
            machines=[1, 2],
            existing={2: [_busy(14, 9, 12)]},
            last_end={2: datetime(2026, 12, 14, 12, 0, tzinfo=JST)},
        )
        assert summary["match"] == 3
        assert summary["diff"] == 0 and summary["go_failures"] == 0

    def test_wrong_secret_is_reported_as_unauthorized_not_diff(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("CALC_SERVICE_SECRET", "wrong-" + "y" * 40)
        summary = _run([_routing(1, 100, 60)], machines=[1])
        assert summary["counts"]["go_unauthorized"] == 1
        assert summary["diff"] == 0

# 稼働カレンダー計算の Go 移植（Issue #758）

学習と、将来の計算専用サービス切り出しの検証を兼ねて、`backend/app/utils/calendar.py` と
`scheduler_logic.py` の DB に触れない計算部分を Go（`backend-go/`）で再実装した。
**本番のバックエンドは Python のまま**で、この変更は本番の挙動に影響しない。

この移植を Cloud Run の計算サービスとして段階的に使う計画（Epic #762）は [go-compute-service-design.md](go-compute-service-design.md)。

## 範囲

| Go | 移植元 |
| --- | --- |
| `backend-go/calendar/` | `utils/calendar.py`（稼働日判定・次の稼働開始・日またぎ分割・窓内詰め込み・稼働分数・稼働日加算） |
| `backend-go/scheduler/` | `scheduler_logic.py` の `_build_gaps` / `_greedy_fill_gaps`、および `_resolve_placement` / `_select_best_machine` / `_try_gap_fill` のうち repo に触れない判断（`PlaceProcess`。Issue #765） |

`schedule_order` の工程ループ・設備 ID の解決（`_get_equipment_ids_by_group`）・パラメータ解決（`_resolve_params`）・保存は I/O が混ざるため Python に残る。
`_select_best_machine` は、既存スケジュール・パラメータ・最後の終了時刻を呼び出し側が事実として渡す形（`PlaceProcess`）にして移した。

## Python との突き合わせ

Python 実装の結果を正とする。

1. `backend-go/testdata/gen_golden.py` が入力と期待値を `golden.json` に書き出す（固定の組み合わせと固定シードの乱数）
2. `backend-go/golden_test.go` が読み込み、Go の結果と比べる（時刻は同一時刻かで比べ、例外はメッセージでなく有無で比べる）

```bash
backend/.venv/bin/python backend-go/testdata/gen_golden.py   # リポジトリルートから
cd backend-go && go test ./...
```

`golden.json`（約 7MB）は Git に入れない。無いと突き合わせのテストは skip される。
Python 側の計算を変えたら再生成して Go が通ることを確かめる。

## 移植で合わせた点

- 日時は JST で判定する。コンテナには tzdata が無いので `time/tzdata` を埋め込む
- 所要時間（分）は Python の `timedelta(minutes=x)` と同じくマイクロ秒に丸める（`RoundToEven`）。切り捨てると結果がずれる
- 許容誤差 0.01 分と演算順を Python と揃える
- 休日の優先順位は 稼働日の上書き → 休日 → 土日

## 既知の挙動（Python 側の仕様か不具合か未確認）

`calculate_remaining_work_minutes` は、開始が休憩中（12:00〜13:00）だと休憩 60 分を引かず、残りが 60 分多く出る。
通常は `get_next_available_start_time` が先に 13:00 へ寄せるため表に出にくい。Go でもそのまま再現している。

## Lint / Format（Issue #760）

`backend-go/` に、Python の ruff・mypy に当たるものを手元（pre-commit）と CI の両方で動かす。

| Python | Go |
| --- | --- |
| `ruff format` | `golangci-lint fmt`（gofmt + goimports） |
| `ruff check` | `golangci-lint run`（standard: errcheck / govet / ineffassign / staticcheck / unused） |
| `mypy` | Go のコンパイラと `go vet` |

- 設定: `backend-go/.golangci.yml`（`testdata/` は対象外）
- 版: `backend-go/.golangci-lint-version` の 1 か所だけ。pre-commit のラッパー `scripts/run-backend-go-tool.sh` と CI が読み、
  手元の版が違うとラッパーは失敗する（Issue #606 と同じ方針）
- pre-commit: `go-fmt`（自動整形）と `golangci-lint`（`backend-go/` 全体）
- CI: `.github/workflows/ci-backend-go.yml`。`backend-go/**` の PR と `main` への push で `gofmt -l`・`go vet`・`golangci-lint` を実行。
  Go の版は `go.mod` から取る
- CI で `go test ./...` は動かさない。`golden.json` の生成に Python 環境が要るため、別 Issue で検討する

## 今後

計算専用の HTTP サービス（Python が DB を読み、Go が区間を返す）に仕立てる案は、必要になった時点で別 Issue にする。

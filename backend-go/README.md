# backend-go

Python バックエンドの計算部分を Go で再実装する学習用の場所（Issue #758）。本番のバックエンドはまだ Python のまま。

| パッケージ | 移植元 |
| --- | --- |
| `calendar/` | `backend/app/utils/calendar.py`（稼働カレンダー・稼働時間の分割） |
| `scheduler/` | `backend/app/scheduler_logic.py` の `_build_gaps` / `_greedy_fill_gaps` と、`_select_best_machine` のうち repo に触れない判断（`PlaceProcess`。入出力は `docs/features/go-compute-service/` のスキーマ） |

## HTTP サーバー（Issue #767）

`PlaceProcess` を `POST /v1/scheduler/place-process` で公開する（Cloud Run 向け。仕様は `docs/features/go-compute-service/`）。

```bash
cd backend-go
CALC_SERVICE_SECRET=$(python3 -c "print('k'*40)") go run ./cmd/server   # PORT 未設定なら 8080
curl -s localhost:8080/healthz
curl -s -X POST localhost:8080/v1/scheduler/place-process \
  -H "Content-Type: application/json" -H "X-Internal-Secret: <CALC_SERVICE_SECRET の値>" \
  --data-binary @../docs/features/go-compute-service/examples/gap-fill.request.json
```

| 環境変数 | 内容 |
| --- | --- |
| `CALC_SERVICE_SECRET` | 共有シークレット（必須・32 文字以上。無い・短いと起動に失敗する） |
| `CALC_SERVICE_SECRET_NEXT` | ローテーション用の次の値（任意。どちらに一致しても通す） |
| `PORT` | 待ち受けるポート（Cloud Run が渡す。既定 8080） |

### コンテナ（Issue #769）

```bash
docker build -t calc-service:dev backend-go        # ビルドの文脈は backend-go/
docker run --rm -p 8080:8080 -e CALC_SERVICE_SECRET=$(python3 -c "print('k'*40)") calc-service:dev
```

静的な実行ファイル 1 つだけの distroless（`static-debian13:nonroot`、uid 65532）。シークレットはイメージに入れず、起動時に渡す。
Apple Silicon で build すると arm64 になる。Cloud Run 向けは amd64（`deploy-backend-go.yml` が ubuntu で build する）。手元で合わせるなら `--platform linux/amd64`。

## テスト

Python 実装の結果を正として突き合わせる。`golden.json` は Git に入れず、手元で作る。

```bash
backend/.venv/bin/python backend-go/testdata/gen_golden.py   # リポジトリルートから
# CI（ci-backend-go.yml の test ジョブ）も同じ。golden.json を先に作る（backend-go/CLAUDE.md）
cd backend-go && go test ./...
```

`golden.json` が無いと突き合わせのテストは skip される。Python 側の計算を変えたら再生成して Go が通ることを確かめる。

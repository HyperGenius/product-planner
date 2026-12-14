# CLAUDE.md — `backend-go/` での作業ガイドライン

Python バックエンドの計算部分を Go で再実装する場所（Issue #758）。**本番のバックエンドは Python のまま**。Cloud Run の計算サービスとしてデプロイ済みで、Python（Render）が結果の突き合わせ（シャドー比較。応答には使わない）のために呼ぶ（Issue #779。有効にするまでは呼ばれない）。
経緯と範囲は [docs/features/go-calendar-port.md](../docs/features/go-calendar-port.md)。
Cloud Run の計算サービスとして段階的に使う計画（Epic #762）の設計は [docs/features/go-compute-service-design.md](../docs/features/go-compute-service-design.md)。

## 移植の基本方針

- **Python 実装を正とする**。Go 側で「直す」のでなく、まず同じ結果にする。Python の挙動が仕様か不具合か分からないときも
  そのまま再現し、差を直すかどうかは別 Issue で決める（例: 開始が休憩中のときの `calculate_remaining_work_minutes`）
- 移すのは **DB に触れない計算**だけ。リポジトリ（`schedule_repo` / `product_repo` 等）を呼ぶ関数は対象外。
  ただし repo 呼び出しを外に出せる判断は移す: `_select_best_machine` は、既存スケジュール・パラメータ・最後の終了時刻を
  **呼び出し側が事実として渡す**形の `scheduler.PlaceProcess` にした（入出力は [docs/features/go-compute-service/](../docs/features/go-compute-service/) の JSON スキーマ。Issue #765）。
  `existing` の期間（90 日）での絞り込みは呼び出し側が行い、Go は絞り直さない
- Python 側の計算を変えたら、Go にも同じ変更を入れ、`golden.json` を作り直して通ることを確かめる（二重実装なので片方だけ変えない）。
  `_select_best_machine` / `_try_gap_fill` / `_resolve_placement` を変えたときは `PlaceProcess` と `gen_golden.py` の `build_place_cases()` も同じように変える

## 突き合わせテスト

- 期待値は Python が作る。`golden.json` は Git に入れず、リポジトリルートから次で生成してから `go test ./...` を実行する
  ```bash
  backend/.venv/bin/python -I backend-go/testdata/gen_golden.py
  cd backend-go && go test ./...
  ```
  `golden.json` が無いと突き合わせのテストは skip されるので、**通ったと言う前に生成してあるか確かめる**
- 移植したロジックを足したら `gen_golden.py` にもケースを足す。**足したケースがテストの検出力を持つか**は、Go のコードをわざと
  壊して落ちるかで確かめる（許容誤差 0.01→0.02 は最初のケースでは検出できず、境界の値を足して検出できた）
- `scheduler/place_test.go` は `docs/features/go-compute-service/examples/`（期待値は Python が作ってリポジトリに入れてある）を読むので、
  `golden.json` が無くても動く。`standalone` が「`existing` を空・`last_end` を null にした場合」と同じ結果になること、完了時刻が同じ候補は
  リクエストの並びで先を選ぶこと（Python の `min()`）もここで確かめる
- 比べ方: 時刻は同一時刻か（`Equal`）で比べ、`isoformat` と RFC3339 の表記差は問わない。例外はメッセージでなく有無で比べる
  （メッセージは言語で違う）。浮動小数点は `1e-9` 以内で比べる
- `gen_golden.py` の入力は固定の組み合わせと固定シードの乱数だけにし、再生成しても同じ出力にする
- `gen_golden.py` は `backend/pyproject.toml` の ruff 設定に従う。変えたらリポジトリルートから
  `backend/.venv/bin/ruff check --config=backend/pyproject.toml backend-go/testdata/gen_golden.py` と `ruff format` を通す
  （pre-commit の Go のフックは `.py` を見ない）

## Python と合わせるときの落とし穴

- **タイムゾーン**: 稼働時間（9:00-17:00）と休憩（12:00-13:00）は JST。入力は `In(JST)` で変換してから判定する。
  distroless / scratch のイメージには tzdata が無いので `time/tzdata` を埋め込んである（外さない）。
  Python の naive な日時は JST の壁時計時刻として扱われるが、Go の入力は RFC3339（オフセット付き）に統一する
- **所要時間（分）→ `time.Duration`**: Python の `timedelta(minutes=x)` はマイクロ秒に丸める（偶数丸め）。Go で
  `time.Duration(x * float64(time.Minute))` と切り捨てると結果がずれる（`minutes()` を使う）。`total_seconds()` も
  マイクロ秒を `1e6` で割る形で合わせる（`totalSeconds()`）
- **許容誤差と演算順**: 残り時間の判定は `0.01` 分の許容誤差（`epsilon`）で、境界の `<` / `<=` と足し引きの順まで Python と揃える。
  変えると 420.005 分のような境界の所要時間で結果が変わる
- **曜日**: Python の `weekday() >= 5` は土日。Go の `time.Weekday` は日曜が 0 なので `Saturday` / `Sunday` を明示して比べる
- **休日の優先順位**: 稼働日の上書き → 休日 → 土日。日付は JST の暦日 `"2006-01-02"` をキーにする

## HTTP サーバー（`cmd/server/`・`internal/server/`。Issue #767）

- 依存は標準ライブラリだけ。`go.mod` に外部の依存を足さない
- **認証はボディを読む前**に行う（`X-Internal-Secret`。現在・次の 2 値。ハッシュしてから定数時間で比べ、長さの違いを時間に出さない）。
  シークレットが無い・短い（32 文字未満）と**起動に失敗させる**（認証なしで公開されないように）。シークレットの値はエラーにもログにも入れない
- **ログ・エラーの `message` に入力の値を出さない**（実データ・顧客情報をログに出さない方針）。ログに出してよいのは route・status・処理時間・
  `request_id`・候補数・`placement`・`machine_id`・`error_code` だけで、`TestLogsContainNoInputValues` が許可リストで検査する。
  キーを足すときは、入力の値でないことを確かめてテストの許可リストに足す。デコードの失敗は、値を含む標準のメッセージを返さず、固定の文に直す
- カレンダー計算の失敗（422）はメッセージを返さず・ログにも出さない（開始日時・所要時間が入る）。panic は recover して 500 にし、panic の値は出さない
- タイムアウトは `server.go` の定数（`ReadHeaderTimeout` 5 秒など）。ボディの上限は 1 MiB（`MaxBodyBytes`）。変えるときは設計メモの根拠も更新する
- 入力のスキーマを変えたら、`docs/features/go-compute-service/` のスキーマ・例と `PlaceRequest` の JSON タグ、`Validate` を揃える
  （`DisallowUnknownFields` なので、足したフィールドを Go の型に足さないと 400 になる）

## コンテナ（`Dockerfile`・`.dockerignore`。Issue #769）

- **Go の版は `go.mod` を正にする**。`Dockerfile` の `FROM golang:<版>-<OS のコード名>` を合わせ、タグはコード名まで固定する
  （`latest`・タグなしは不可。実行用イメージも同じ）。食い違いは `scripts/check-backend-go-dockerfile.sh` が pre-commit（`backend-go-dockerfile`）と
  CI で検出する。Go の版を上げるときは `go.mod` と `Dockerfile` を一緒に変える
- `.dockerignore` は許可リスト方式（`backend/.dockerignore` と同じ）。ビルドに要るのは `go.mod`・`go.sum`・`cmd/`・`internal/`・`calendar/`・`scheduler/` だけで、
  `testdata/`（`golden.json` は約 7 MB）・`*_test.go`・ドキュメントは持ち込まない。**パッケージのディレクトリを足したら、`.dockerignore` と
  `Dockerfile` の `COPY` の両方に足す**（足さないと、ローカルの `go build` は通るのにイメージのビルドだけが落ちる）
- `ENTRYPOINT` は **exec 形式**（シェルを挟むと SIGTERM が届かず graceful shutdown が効かない）。`USER nonroot`。`HEALTHCHECK` は付けない
  （Cloud Run は使わず、distroless にはシェルも `curl` も無い）。シークレットは `ENV` / `ARG` / `LABEL` に入れず、起動時の環境変数で渡す
- `time/tzdata` は `calendar` が埋め込んでいるので、実行用イメージに tzdata は要らない（`FROM scratch` でも JST の判定が合うことを確かめた）。外さない
- イメージを変えたら、`docker build` して例のリクエストが通ること・`docker stop` が終了コード 0（137 でない）で終わることを確かめる

## 開発ツール

Python の ruff（lint・format）と mypy に当たるものを、手元（pre-commit）と CI の両方で動かす（Issue #760）。

| Python | Go | 設定 |
| --- | --- | --- |
| `ruff format` | `golangci-lint fmt`（gofmt + goimports） | `.golangci.yml` の `formatters` |
| `ruff check` | `golangci-lint run`（standard: errcheck / govet / ineffassign / staticcheck / unused） | `.golangci.yml` の `linters` |
| `mypy` | Go のコンパイラと `go vet` | — |

- Go のバージョンは `go.mod` に従う（CI は `actions/setup-go` の `go-version-file`）
- **`golangci-lint` の版は `.golangci-lint-version` だけで持つ**。pre-commit のラッパー（`scripts/run-backend-go-tool.sh`）と
  CI（`.github/workflows/ci-backend-go.yml`）が同じファイルを読む。PATH 上の版が違うと、ラッパーは黙って通さず失敗させる。
  版を上げるときはこのファイルを変え、`brew upgrade golangci-lint`（または `go install ...@v<版>`）で手元も揃える
- pre-commit は `backend-go/` の変更で `go-fmt`（自動整形。直したら `git add` して再コミット）と `golangci-lint` を動かす。
  `golangci-lint` は渡したファイルでなく `backend-go/` 全体を見る（他のファイルへの影響を見落とさないため）
- 手で動かすとき: `cd backend-go && golangci-lint run && gofmt -l . && go vet ./...`（出力が空・0 issues）。
  goimports は gofmt が通す import の空行（`_` の import の前など）も指摘するので、gofmt だけで済ませない
- `testdata/` は生成物・スクリプトを含むので lint・format の対象外
- `go test` は CI（`ci-backend-go.yml` の `test` ジョブ）でも動く（Issue #773）。CI は Python で `golden.json` を作ってから `go test -race -v` を実行し、
  **skip が 1 つでもあれば失敗**にする（`golden.json` を読めないと突き合わせが skip され、成功に見えるため）。
  トリガーの `paths` に `backend/app/scheduler_logic.py`・`backend/app/utils/calendar.py`・`backend/app/models/common/scheduling_settings.py` を入れてある:
  **`gen_golden.py` が新しい Python のモジュールを読むようになったら、ここにも足す**（足さないと、そのファイルだけを変えた PR で突き合わせが走らない）
- `main` への push（`backend-go/**`）で `deploy-backend-go.yml` が、同じテスト → build → push → `--no-traffic` のデプロイ → スモークテスト → トラフィックの切り替えを行う。
  **イメージ以外の設定（環境変数・シークレット・リソース）は Terraform が持つ**ので、`gcloud run deploy` には渡さない。手順・ロールバックは `docs/infra/go-compute-service-gcp.md`
- **ヘルスチェックのパスに `/healthz` を使わない**（`/health`）。Cloud Run の手前（Google Front End）が `/healthz` を奪い、コンテナに届かず HTML の 404 になる（Issue #773 の初回デプロイで、スモークテストが 404 で落ちて分かった）。同じ理由で、`/healthz` を外から叩く設計は避ける
- 手元の確認は `backend-go/` から `go test ./...`（`golden.json` を先に作る）

# CLAUDE.md — `backend/` での作業ガイドライン

FastAPI + supabase-py のバックエンド全体に効く規約。業務領域ごとの注意は `.claude/rules/` にある（該当するファイルを開くと読み込まれる。一覧はルートの `CLAUDE.md`）。

## 開発ツール（ruff / mypy / pytest / pre-commit）

- `ruff` / `mypy` / `pytest` は venv 前提。PATH に無い環境（新規 worktree 等）では
  `cd backend && uv pip install -q -r requirements-dev.txt` 後に `uv run --no-sync <cmd>` で実行する
- `ruff check .` はリポジトリ全体だと既存の未修正エラーが多数ある（主に `scripts/`）。
  自分の変更が増やしていないかは変更ファイルを指定して確認する（例: `uv run --no-sync ruff check path/to/file.py`）
- **ruff の実行はリポジトリルートから行う**: `cd backend` して `ruff check` すると isort の
  first-party 判定が変わり、`app` / サードパーティのインポートグループ分けが pre-commit / CI
  （どちらもルートから `ruff check --config=backend/pyproject.toml backend/` で実行）と食い違う。
  自分の変更が I001 を増やしていないかは
  `ruff check --config=backend/pyproject.toml backend/path/to/file.py` で確認する
- pre-commit のフックは `repo: local` で、`scripts/run-backend-dev-tool.sh` が `backend/.venv`（無ければ有効な venv）の
  ruff / mypy を呼ぶ（Issue #606）。**版は `requirements-dev.txt` だけで持ち、フックに `rev` を足さない**（`rev` の版と
  CI の版がずれ、mirrors-mypy は独立環境で anthropic 等の型を見ずに通っていた）。venv の版が `requirements-dev.txt` と
  違うとフックが失敗するので、ツールの版を上げたら `cd backend && uv pip install -r requirements-dev.txt` で入れ直す。
  新しい worktree では先に `backend/.venv` を作らないとコミットできない。mypy は CI と同じく `backend/` で `mypy .`
  （変更ファイルだけを渡すと、それを import する別ファイルの型エラーを見落とす）。CI では `ruff format --check` も実行する。
  詳細は [docs/features/backend-dev-tools.md](../docs/features/backend-dev-tools.md)

## Supabase クライアントと権限

- **Supabase クライアントを作るときは共有の httpx クライアントを渡す（Issue #660）**: `create_client()` は
  サブクライアントごとに httpx クライアント（SSL コンテキスト1個約0.85MB の C 側メモリ）を作り、リクエストごとに作ると
  循環 GC まで解放されずヒープも断片化して RSS が増え続ける（本番 512MB で OOM 再起動していた）。新しく
  `create_client()` を呼ぶ箇所を作らず `get_supabase_client()` / `get_supabase_admin_client()` を使い、どうしても作るときは
  `ClientOptions(httpx_client=get_shared_httpx_client())` を渡す。`ClientOptions` 自体は共有しない（サインインで
  `options.headers` が書き換わる）。タイムアウトは共有クライアントの 120 秒が全サブクライアントに効く（`storage_client_timeout`
  等は効かない）。共有クライアントには Cookie を保持させない・HTTP/2 にしない。メモリの調査は本番と同じイメージを
  `docker run -m 512m --memory-swap 512m` で動かし、`/proc/1/status` の VmRSS を見る（本番と同じ Linux の glibc で
  確かめる。`tracemalloc` は C 側のメモリを数えないので、Python オブジェクトが増えていなくても RSS は増えうる）。手順は [docs/features/supabase-client-memory.md](../docs/features/supabase-client-memory.md)
- **Service Role Key 禁止**: アプリコード内で `SUPABASE_SERVICE_ROLE_KEY` を使用しない。必ずユーザー JWT を使用
  - **例外**: ユーザー JWT を持たないリクエストだけは `get_supabase_admin_client()`（service role）を使う。
    cron（`CRON_SECRET` で認可）、共有端末の PIN ログイン（`routers/auth/device.py`）、日報取り込みエージェント
    （`routers/agent/`、Issue #470）が該当する。service role は RLS をバイパスするため、**`tenant_id` は必ずサーバー側で
    検証済みの値（エージェントならトークン → `agent_tokens` の行）から解決し、リクエストのボディ・ヘッダ・クエリの
    `tenant_id` は使わない**。以降のクエリはすべて `.eq("tenant_id", tenant_id)` でアプリ側から明示的に絞り込む。
    エージェント API は `Depends(get_agent_context)` で `AgentContext` を受け取り、その値だけを使うこと。
    詳細は [docs/features/daily-report-agent.md](../docs/features/daily-report-agent.md)
  - **admin クライアントでセッションを作ると以降はユーザー権限になる**: `admin_client.auth.verify_otp()` 等で
    サインインすると supabase-py が `SIGNED_IN` を受けてクライアントの `Authorization` をそのユーザーのトークンに
    差し替える（2.26.0 / 2.31.0 とも。2.31.0 からは `auth` の admin API 呼び出しも同様）。同じクライアントで後から
    DB を書くと RLS が効き、ポリシーの無いテーブルでは 0件更新のまま黙って成功する。サインイン後に service role で
    書くときは `get_supabase_admin_client()` で別のクライアントを作る（Issue #430 の調査で判明）

## 依存・ランタイム・イメージ

- **依存はすべて `==` で固定する（Issue #604）**: `backend/requirements.txt` は推移的な依存まで全行 `==` にする
  （`>=` や版なしの行があると、イメージを作った日・venv を作った日で版が変わり、手元では通るのに CI だけ落ちる）。
  依存を足す・上げるときは、クリーンな venv（`uv venv -p 3.14`）に `-r requirements.txt` を入れた `uv pip freeze` と
  ファイルを突き合わせ、増えた推移的な依存も依存元のコメントの下に追加する。`requirements-dev.txt` の開発用ツールも
  トップレベルは固定する（本番に入らないので推移的な依存は固定しない）。anthropic 2.x の HTTP クライアントは `httpx2`
  なので、テストで anthropic の例外を作るときは `httpx2.Request` / `httpx2.Response` を渡す
- **supabase-py のバージョンを上げるとき（Issue #430）**: `requirements.txt` は推移的依存まで固定しているので、
  一式（`supabase`/`postgrest`/`storage3`/`realtime`/`supabase-auth`/`supabase-functions`）と、それらが要求する
  下限（例: `supabase-auth` 2.31.0 → `PyJWT>=2.12.0`）をクリーンな venv（`uv venv -p 3.14`）で解決して確かめる。
  使わなくなった依存を消すときは `uv pip tree --invert --package <name>` で他に依存元が無いか見る
  （`pyparsing` は `httplib2` 経由で必要）
- **Python のバージョンを上げるとき（Issue #570）**: 指定は `backend/Dockerfile`（Render は Dockerfile Path でこれを使う）・
  `.github/workflows/ci-backend.yml`・`backend/pyproject.toml`（mypy `python_version` / ruff `target-version`）に散っているので揃える。
  ベースイメージはタグを変えると Debian も変わるので `python:3.x-slim-<コード名>` まで固定する。互換性は、クリーンな venv に
  `uv pip install --no-build` で wheel だけで入るか（本番向けは `--python-platform x86_64-manylinux_2_28 --target <dir>`）、
  unit / api / integration を旧版と並べて結果が一致するかで確かめる。ruff の `target-version` は `UP` ルールの書き換えが
  大量に出るのでランタイムの変更と別 PR にする
- **Docker イメージに入るのは `backend/app/` と `requirements.txt` だけ**（`backend/.dockerignore` が許可リスト方式）。
  実行時に `app/` の外のファイル（`data/` 等）を読むようにしたら `.dockerignore` に `!` で追加する（しないと本番だけ
  ファイルが無くて落ちる）

## Storage とアップロード

- **Storage の「上書きしない」アップロード**: `upload(..., file_options={"upsert": "false"})` で既存キーに書くと
  storage3 は `StorageApiError` を投げ、実 Storage では `status == "409"`（文字列）/ `code == "Duplicate"` になる
  （ローカル Supabase で確認済み。既存オブジェクトは上書きされない）。重複を正常系として扱う場合はこれで判定し、
  それ以外の `StorageApiError` は再送出する（`daily_report_service._upload_if_absent()`、Issue #471）
- **Storage のオブジェクトキーと content-type**: 日本語ファイル名をキーに使わない場合でも、ダウンロードしてそのまま
  開けるよう元ファイル名の拡張子（ASCII 英数字のみ・小文字化）はキー末尾に付ける。content-type は `mimetypes` で
  推測しない（本番の `python:3.14-slim-trixie` は `/etc/mime.types` が無く、Python バージョンによって `.xlsx` を解決できない）。
  扱う拡張子を明示した対応表で持つ（`daily_report_service.storage_extension()` / `content_type_for()`）
- **raw body（octet-stream）を受けるエンドポイント**: `UploadFile` を使わずボディを直接受ける場合は
  `async def` にして `request.stream()` で読みながらサイズ上限（`Content-Length` 省略のチャンク転送に備えて
  宣言値と実測値の両方）とハッシュを検証し、同期の supabase-py 呼び出しは `run_in_threadpool` で実行する。
  認証 dependency（同期 `def`）はボディを読む前に走るので、未認証リクエストで上限まで読むことはない。
  前例は `routers/agent/daily_reports.py`。上限定数はルーターが `from ... import` しているため、テストでは
  ルーターモジュール側を `monkeypatch.setattr()` する。API テストでチャンク転送を再現するには
  `TestClient.post(..., content=iter([...]))`（httpx が `Content-Length` 無しで送る）

## 実装の注意

- **計算サービス（backend-go）とのシャドー比較（Issue #779）**: `schedule_order(dry_run=True)` は、環境変数（`CALC_SHADOW_ENABLED` 等）が
  有効なときだけ、工程ごとの事実と結果を記録して、別スレッドで計算サービスに送って比べる。**応答は常に Python の結果**で、
  比較の失敗・遅れを本体に出さない（`calc_shadow_service` / `calc_service_client` から例外を出さない・応答の経路で待たない）。
  守ること: ① `_select_best_machine` / `_try_gap_fill` を変えたら、**記録している事実（`fact` / `cand`）と Go の `PlaceProcess` も同じ変更を入れ**、
  `CALC_E2E_GO=1 pytest __tests__/unit/services/test_calc_shadow_e2e.py` で 4 種類の配置が一致することを確かめる（CI は `ci-backend-go.yml`）
  ② 記録のために repo を**追加で呼ばない**（Python が読んだ値を記録するだけ。DB の呼び出し回数が変わらないことはテストで見ている）
  ③ 計算サービスに送る値に、顧客名・製品名・テナント ID・受注 ID を入れない（ログにも書かない）。httpx の URL のログは抑えてある
  ④ httpx のクライアントはプロセスで 1 つ（リクエストごとに作らない。#660）。手順・ログ・集計は `docs/infra/go-compute-service-gcp.md`
- **外部入力（PDF・メール本文）に当てる正規表現**: `[ \t]*-?[ \t]*` のように可変長の繰り返しを任意の記号を挟んで
  隣接させると、長い空白列の後にマッチが失敗する行で分け方を総当たりして O(N²) の後戻りになる（空白2万文字で約7秒）。
  2つ目の繰り返しは記号があるときだけ置く（`[ \t]*(?:-[ \t]*)?`）。cron が全テナント横断で回すので CPU を浪費する
  （PR #525 Copilotレビュー指摘、`customer_matching_service._PHONE_SEP`）
- **日付の「今日」判定（Backend）**: `date.today()` / `datetime.now()` は**実行ホストのTZ依存**（Cloud Run は UTC 想定）で、JST日付境界（深夜〜朝9時頃）付近で「今日」が1日ずれうる。納期超過判定・残バッファ計算・着手日判定など、業務上の暦日はすべて JST 基準で判定する方針のため、`app/utils/calendar.py` の `JST`（`ZoneInfo("Asia/Tokyo")`）を使って `datetime.now(JST).date()` を使うこと（`date.today()` 単体は使わない）。既存の踏襲元は `scheduling_start_service` / `order_auto_transition_service.py`。Issue #376 PR (#431) の Copilot レビューで `routers/transaction/orders/routing_queue.py` と `approval_workflow.py` の2箇所がこれで指摘・修正された
- **FastAPI ルーターのパッケージ分割**: `routers/transaction/orders/`（Issue #376）を前例とする。分割時の注意点:
  - `parent_router.include_router(child_router)` は **`include_router()` に渡した `prefix` 引数のみ**を子ルーターへ適用する。親の `APIRouter(prefix=...)` コンストラクタ引数は、親に直接登録したルートにしか効かず、`include_router()` 経由で足したルートには自動で乗らない（乗ると誤解して素朴に分割すると `FastAPIError: Prefix and path cannot be both empty` になる）。必要な prefix は毎回明示的に `include_router(child, prefix="/orders")` のように渡す
  - `/{id}` のような単一動的セグメントの静的パス（例: `/unconfirmed-routing-queue`）は、Starlette がパステンプレートを**登録順**に評価するため、動的ルートを持つサブルーターより**先に** `include_router()` すること。route 衝突は HTTP メソッド・パスのセグメント数が同じ場合のみ起こるので、全組み合わせを気にする必要はない
  - 上記の回帰はテストで担保する（`test_orders.py` の `test_unconfirmed_routing_queue_route_resolves_before_order_id` 参照）
  - サブモジュールを跨いで `monkeypatch.setattr()` する既存テストがある場合、パッチ対象は**実際にその関数を呼び出しているモジュール**を import すること。パッケージの `__init__.py` で再エクスポートした名前をパッチしても、各サブモジュール自身の名前空間で解決される呼び出しには影響しない

# CLAUDE.md — このプロジェクトでの作業ガイドライン

このファイルは、Claude Code がこのリポジトリで作業する際の規約・構造・判断基準を記述します。

---

## プロジェクト概要

中小製造業向けの生産計画 SaaS。受注入力 → シミュレーション → 確定 のワークフローで、設備ごとのガントチャート表示・手動調整まで対応するマルチテナントシステム。(詳細は[product_planner_knowledge.md](docs/product_planner_knowledge.md) 参照)

- **Backend**: FastAPI (Python) + Supabase (PostgreSQL)、Cloud Run 上で uvicorn により稼働
- **Frontend**: Next.js 14+ (App Router) + TanStack Query + shadcn/ui
- **Multi-tenancy**: Supabase Auth + Row Level Security (RLS)

詳細なシステム設計は [Agent.md](Agent.md) および [docs/](docs/) を参照してください。

---

## ディレクトリ構造

```
backend/app/
  routers/master/       # マスタデータ API (製品・設備・カレンダー等)
  routers/transaction/  # 業務データ API (注文・スケジュール)
    orders/             # 受注 API はパッケージ化済み（責務別ファイル、Issue #376）
  routers/tenant/       # テナントメンバー管理 API
  routers/daily_reports/  # 日報の名寄せ・別名辞書・未照合キュー・進捗参照 API（Issue #488 / #489 / #490）
  repositories/         # Supabase データアクセス層
  scheduler_logic.py    # コアスケジューリングアルゴリズム
  services/             # カレンダー・シミュレーションサービス

frontend/src/
  app/                  # Next.js App Router ページ
  components/           # React コンポーネント
  hooks/                # TanStack Query カスタムフック
  gantt/                # カスタムガントチャート実装 (gantt-task-react は削除済み)
  types/                # TypeScript 型定義

supabase/migrations/    # DB スキーマ変更は必ずここで管理
tools/daily-report-agent/  # 共有PC上で動く日報取り込みエージェント (PowerShell 5.1、Issue #472)
docs/                   # 設計・仕様ドキュメント
docs/features/          # 機能別ドキュメント (PR 完了後に更新)
```

---

## 主要コマンド

```bash
# Backend 起動
cd backend && uvicorn app.main:app --reload --port 8000

# Frontend 起動
cd frontend && npm run dev

# ローカル Supabase 起動
supabase start

# テスト
cd backend && pytest __tests__/unit/           # Unit (DB不要)
cd backend && pytest __tests__/api/            # API Functional (DB不要)
cd backend && pytest __tests__/integration/    # Integration (Supabase必要)
cd frontend && npm run test                    # Frontend Unit (Vitest, DB/サーバー不要)
cd frontend && npm run test:e2e                # Frontend E2E (Playwright, Supabase+両サーバー必要)
cd frontend && npm run shots -- before 831 product-master  # 画面の変更前後の撮影 (ローカルの Supabase だけ必要)

# Lint / 型チェック
cd backend && ruff check . && mypy .
```

- CI（`.github/workflows/ci-*.yml`）のキャッシュ: PR の run で保存したキャッシュはその PR からしか復元できないので、
  他の PR でも効かせたいキャッシュは `main` への push の run で作る（両ワークフローを `push: main` でも走らせているのはこのため）。
  Next.js 16 の `next build`（Turbopack）は `.next/cache` にコンパイル結果を残さないので、キャッシュしてもビルドは速くならない
- コミット時に pre-commit（`ruff` / `ruff-format` / `mypy`）が走り、`ruff-format` は自動整形して
  コミットを一旦中断する。整形後に `git add` して再コミットする
  - フックの中身・venv の版の揃え方は `backend/CLAUDE.md`、`supabase/config.toml` のフックは `supabase/CLAUDE.md`

---

## 規約の置き場所

このファイルにはリポジトリ全体に効く規約だけを置く。ほかは作業するファイルに近い場所にあり、Claude Code がそのファイルを開いたときに読み込まれる。

| 置き場所 | 中身 |
| --- | --- |
| [backend/CLAUDE.md](backend/CLAUDE.md) | 開発ツール・Supabase クライアントと service role・依存の固定・Storage・raw body・JST・ルーターの分割 |
| [frontend/CLAUDE.md](frontend/CLAUDE.md) | データ取得・日付のパース・Vitest・一覧/表/ダイアログの部品 |
| [backend-go/CLAUDE.md](backend-go/CLAUDE.md) | Python の計算部分の Go 移植（Python との突き合わせテスト・移植の落とし穴。本番の応答にはまだ使われない） |
| [supabase/CLAUDE.md](supabase/CLAUDE.md) | マイグレーション（制約名・履歴・RPC の最新の定義）・本番への適用の確認・Edge Function |
| [tools/CLAUDE.md](tools/CLAUDE.md) | 共有PC用の PowerShell 5.1 スクリプト |
| `backend/__tests__/{integration,e2e}/CLAUDE.md`・`frontend/e2e/CLAUDE.md` | テストの tier ごとの書き方 |

業務領域ごとの注意は `.claude/rules/` に置く（frontmatter の `paths` に当たるファイルを開くと読み込まれる。backend と frontend にまたがる注意を1か所にまとめるため）。`paths` に当たらないファイルから作業を始めるときは、該当する領域のファイルを先に読む。

| ファイル | 領域 |
| --- | --- |
| [daily-reports.md](.claude/rules/daily-reports.md) | 日報の実績（取り込み・名寄せ・ハブ・①②③・割り付け・進捗・作り置き） |
| [shipments.md](.claude/rules/shipments.md) | 送品の消し込み（弥生の取り込み・名寄せ・突合・ハブ） |
| [order-intake.md](.claude/rules/order-intake.md) | 受注の取り込み（Gmail・PDF・メール本文・督促/分納・社内転送者） |
| [forecasts.md](.claude/rules/forecasts.md) | 内示（注文書の内示・内々示、`forecasts`、受注との結び付け） |
| [customers.md](.claude/rules/customers.md) | 顧客（担当者・顧客不明の紐づけ・重複顧客の統合） |
| [products.md](.claude/rules/products.md) | 製品マスタ（重複製品の統合・類似製品の警告） |
| [equipments.md](.claude/rules/equipments.md) | 設備マスタ（設備台帳・呼称・設備グループ） |
| [orders.md](.claude/rules/orders.md) | 受注（ステータス・修理等・確度・納期・重複・注文の画面と行操作） |
| [gantt.md](.claude/rules/gantt.md) | ガントチャート・生産スケジュール画面 |
| [dashboard.md](.claude/rules/dashboard.md) | ダッシュボード（トップページ） |
| [cron.md](.claude/rules/cron.md) | 定期実行（cron）と失敗の通知 |

---

## 重要な実装ルール

- **RLS 必須**: 新規テーブルには必ず `ENABLE ROW LEVEL SECURITY` と `is_tenant_member(tenant_id)` ポリシーを設定
- **Service Role Key 禁止**: アプリコード内で `SUPABASE_SERVICE_ROLE_KEY` を使用しない。必ずユーザー JWT を使用。例外（cron・PIN ログイン・日報取り込みエージェント）と、その場合の `tenant_id` の解決のしかたは `backend/CLAUDE.md`
- **DB 変更**: `supabase/migrations/` に SQL ファイルを追加すること。直接スキーマ変更禁止
  - DB を変える PR をマージしたら Actions の `Deploy Migrations` が成功したかを見る（`supabase/CLAUDE.md`）
- **型安全**: Backend の Pydantic スキーマと Frontend の TypeScript interface を一致させること（TypeScript 側の型の書き方は `frontend/CLAUDE.md`）
- **PATCH で任意項目を空欄にして消すとき**: 更新系のルーターは `model_dump(exclude_unset=True)` で送られたキーだけを
  更新するので、フロントで `value || undefined` と組むと空欄のキーが `JSON.stringify` で落ち、**更新されないまま 200（成功トースト）**
  になる。編集フォームの任意項目は `value.trim() || null` で送り、更新用の型も `string | null` にする（作成時の `undefined` は可）。
  顧客マスタ（Issue #517）・受注の編集ダイアログ（Issue #518）で修正済み。受注側は `desired_deadline` /
  `customer_id`（`orders_dedupe_key` の列）も含め3項目とも空に戻せる方針（DB列がNOT NULLでなく、
  メール起票の下書き等で元々未設定の受注があり既存の「情報不足」運用と整合するため）。
  詳細は [docs/features/order-edit-clear-optional-fields.md](docs/features/order-edit-clear-optional-fields.md)
- **メンバーロール**: `organization_members.role` は `president`（社長）/ `iso_officer`（ISO担当）/ `order_handler`（受注担当）/ `platform_admin`（プラットフォーム管理者）の四値（Issue #323）。旧 `admin`/`member` は廃止済み。メンバー管理系エンドポイントは `president`/`platform_admin` に開放し、承認操作（工程確定 `is_confirmed` 等）は `platform_admin` を含めず `president` 限定とする方針。詳細は [docs/features/member-roles.md](docs/features/member-roles.md) 参照
- **担当者に気づかせる手段（Issue #621）**: アプリ内の通知ベル（`notifications`）は廃止した（既読がテナント共通・ロールで
  出し分けない・バッジと重複するため）。**今やるべき作業はサイドバーの件数バッジ（`useSidebarBadgeCounts()`）、出来事の通知は
  Slack（`email_intake_slack_service`）、取り込みの結果は受信メール処理結果**に置き、ベルのような横断の通知テーブルを作り直さない。
  取り込みで新しい結果を残すときは `order_parse_log.reason` に記録し、`email_intake_outcome` の分類集合に登録する

## UI文言

- 画面に表示するテキストを追加・変更するときは [docs/ui-writing-guidelines.md](docs/ui-writing-guidelines.md) に従う
- 説明文を足したくなったら、まずUIの振る舞い(ボタンを置かない・並び順・トースト)で表現できないかを検討する
- 仕組み・判定条件・抽出条件・状態の移り変わりは画面に書かない。必要ならページのヘルプに書く
- 「〜しません」という否定形でシステムの振る舞いを説明しない
- 同じ説明を2か所以上に書かない

- UI を変えるときは、Issue の起票後（着手前）に変更前、PR の作成前に変更後を `/ui-shots` で撮って見せる。
  手元の撮影で確かめるのは **Issue の意図が反映されているか**だけで、実際のデータをともなう確認は本番環境（相当）で行う
  （[docs/features/ui-shots.md](docs/features/ui-shots.md)）

## 本番 Supabase への接続（マイグレーション適用・一時的なSQL実行）

- このプロジェクトの本番DBは **direct connection (`db.<ref>.supabase.co`) が名前解決できない**（IPv4アドオン未設定等の理由と推測）。`supabase db push --linked` は Management API 経由で一時ログインロールを作成する際に `permission denied to alter role` で失敗することがある
- 代わりに **セッションプーラー経由の `--db-url`** を使うこと。リージョンは `ap-northeast-1`（Tokyo）で、`aws-0-...` ではなく `aws-1-ap-northeast-1.pooler.supabase.com` が有効だった（`aws-0` は `tenant/user not found` で失敗）
  ```bash
  # プロジェクトref・パスワードは backend/.env の SUPABASE_PROJECT_ID / SUPABASE_DB_PASSWORD を利用
  # パスワードは percent-encode が必要
  supabase db push --db-url "postgresql://postgres.<project-ref>:<url-encoded-password>@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres"

  # 一時的なSQL実行（本番データの確認・単発の手動UPDATE等）
  supabase db query --db-url "postgresql://postgres.<project-ref>:<url-encoded-password>@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres" "SELECT ..."
  ```
- VS Code のタスク「Supabase db push (production) dry-run」→「Supabase db push (production)」で、同じ手順を `scripts/supabase-db-push-prod.sh`
  経由で実行できる（`backend/.env` を読み、パスワードを percent-encode して `--db-url` を組む）。先に dry-run で対象の版を確かめる。
  `--include-all` 付きのタスクは、古い日付の版が後から入ったときだけ使う（履歴に無い版を順序を問わず流す）
- 本番への `db push` / 直接SQL実行は不可逆な操作のため、必ず `--dry-run`（push の場合）や `SELECT` での事前確認を行い、ユーザーの明示的な承認を得てから実行すること


## Git ワークフロー

### Issueの起票ルール
- Issueは必ず `.github/ISSUE_TEMPLATE/` ディレクトリにあるテンプレートを参照してから起票すること

### 実データ（PII・顧客情報）の取り扱い
- **Issue・PR・コミットメッセージ・`docs/` に実データを書かないこと。** 具体的には、実在の
  メールアドレス（例: 社長・顧客・仕入先のアドレス）、顧客企業名・担当者名・電話番号・住所、
  本番の `gmail_message_id` 等
- 調査で実データを参照する必要がある場合は、手元の作業に留め、公開物には次のように書き換える:
  - メールアドレス・氏名 → 役割で表現（「社長（社内の共通メールアカウント）」「顧客担当者」等）
  - 企業名 → 「顧客A社 / B社」等の記号
  - 例示が必要な場合は `example.com` ドメイン等のダミー値を使う
- テストのフィクスチャに実データを埋め込まないこと（ダミー値 or 匿名化した値を使う）

### Issueの作業ルール
- Issueに着手する前に必ずブランチを作成すること
- ブランチ命名規則: `feature/issue-{番号}-{概要}` または `fix/issue-{番号}-{概要}`

### Pull Requestのルール
- 作業が完了したらプルリクエストを作成すること
- プルリクエストを作成したら必ず `docs/features` ディレクトリ内の該当ドキュメントを更新すること
- PR作成後・Copilotレビュー対応後は、その作業で得た再利用可能な知見（設計判断・落とし穴・レビュー指摘とその対応方針等）を、適用範囲がいちばん狭い置き場所に追記すること（「規約の置き場所」の表。業務領域の注意は `.claude/rules/` の該当ファイル、backend・frontend・supabase 全体に効く規約はその直下の `CLAUDE.md`、リポジトリ全体に効くものだけこのファイル）。新しい領域のファイルを `.claude/rules/` に作るときは `paths` を付け、「規約の置き場所」の表にも足す。`docs/features` は機能仕様・実装詳細の置き場、`CLAUDE.md` は「次にこの領域で作業する Claude が踏まえるべき規約・注意点」の置き場という役割分担を意識し、コード自体から読み取れる内容や一時的な作業メモは書かない

### ドキュメントの配置方針（`docs/features` と Wiki の使い分け）
- `docs/features/`: 開発者向けドキュメント。実装（エンドポイント・ファイルパス・データモデル等）と結びつく内容はここに書き、コード変更と同じPRでレビュー・更新する
- [Wiki](https://github.com/HyperGenius/product-planner/wiki): 顧客・現場担当者向けの運用マニュアル（操作手順書等）。`docs/features` は開発者が読むには数が多くなりすぎるため、対象読者が非エンジニアの手順書はWikiに分離する。PRレビュー対象外のため、コードと無関係に随時更新してよい
- 機能追加時に両方の対象読者向けドキュメントが必要な場合は、`docs/features/` 側に該当Wikiページへのリンクを記載すること（例: [docs/features/device-trust-pin-auth.md](docs/features/device-trust-pin-auth.md)）

# CLAUDE.md — `supabase/` での作業ガイドライン

マイグレーション・Edge Function・`config.toml` の規約。RLS 必須・スキーマはマイグレーションでだけ変える・本番への接続手順はルートの `CLAUDE.md` にある。

## マイグレーション

- **マイグレーションの CHECK 制約名**: 列の CHECK（`status text CHECK (...)`）には Postgres が `<table>_<column>_check` という名前を
  自動で付けるので、表の制約に同じ形の名前（例: `CONSTRAINT order_process_progress_completed_by_check`）を付けると
  `already exists` で失敗する。ローカル DB へ手で適用するときは `psql --single-transaction -v ON_ERROR_STOP=1` で流す
  （付けないと途中まで作られたテーブルが残る）
- **ローカル DB のマイグレーション履歴**: 通常は `supabase migration up --local` で当てる。`psql` で手で流したら
  `supabase migration repair --local --status applied <版>` で履歴（`supabase_migrations.schema_migrations`）にも記録する。
  記録しないと、以降の `migration up` が「最後の版より前に未記録のファイルがある」と止まる。そこで `--include-all` を付けると
  適用済みのものまで流し直して `already exists` で失敗するので、未記録の版は中身（列・テーブル・関数）が DB にあるかを1本ずつ確かめ、
  適用済みだけを repair してから `--include-all` で残りを当てる（PR #545 の作業時に、手動適用済み13本・未適用2本が混在していた）
- **`upsert_order_by_dedupe_key` の再定義**: このRPCは何度も `CREATE OR REPLACE` で更新されており、
  DEFAULT 付き引数の追加でシグネチャが変わっている。**必ず最新シグネチャの本文をベースにする**
  （現在は `20260902000000_add_customer_order_extraction_prompt.sql` の11引数版＝`p_customer_order_no` 付き）。
  古いマイグレーションの本文をコピーすると廃止済みの引数少ないオーバーロードが復活し、アプリが実際に
  呼ぶ関数に変更が入らない。旧シグネチャは冒頭で `DROP FUNCTION IF EXISTS upsert_order_by_dedupe_key(...)`
  してから作り直す。ローカルで `supabase db reset` 後に `pg_proc` のオーバーロードが1つだけか確認すること
- **`merge_products` / `merge_customers` の最新の定義は `20261225000000_add_customer_trade_flows.sql`**（商流の付け替えを追加）。
  作り直すときはこの本文をベースにする
- `set_updated_at()` は `updated_at` を無条件に `now()` にするので、統合などで付け替えても「最後に書いた日時」を残したいテーブル
  （`daily_report_stock_feedback`）には付けず、API で `updated_at` を書く

## 本番へのマイグレーションの適用

- **本番のマイグレーション未適用に気づく（Issue #633 / #636）**: `Deploy Migrations to Supabase`（`.github/workflows/supabase-deploy.yml`）は
  以前 `supabase/setup-cli` の `version: latest` で `supabase db push` を流していたが、最新の CLI は既定でローカルの DB を向き、
  CI では `connect ECONNREFUSED 127.0.0.1:54322` で失敗した（2026-11-02 から連続で失敗。本番には手で当てていた）。
  症状は「特定の操作の後だけ API が 500 になる」形で出る（引き当てを登録すると、引き当て元の新テーブルが無く GET が失敗し
  「引き当てを取得できませんでした」。同じ RPC を呼ぶ cron も、引数が増えた新しい RPC が無く失敗しうる）。
  - 修正後は **CLI を固定**（`version: 2.113.0`）し、手元の手順と同じセッションプーラーへ `--db-url` でつなぎ（パスワードは percent-encode）、
    `--dry-run` を先に流してから本番へ push する。**CLI の版を上げるときは、手元の `supabase --version` と dry-run で確かめてから
    `supabase-deploy.yml` を書き換える**（`latest` に戻さない。向き先のような既定値の変更で再び壊れる。ワークフロー自体の変更でも走る）。
    `--include-all` は付けない（古い日付の版が後から入ったときだけ手で流す）
  - 失敗したら `if: failure()` で Slack に通知する（リポジトリ Secret `SLACK_WEBHOOK_URL`。未設定なら何もしない。実行 URL とコミットだけ載せる）
  - それでも **DB を変える PR をマージしたら Actions の `Deploy Migrations` が成功したかを見る**。バックエンドの unit / API テストは
    Supabase をモックするので未適用では気づけない。疑うときは `supabase db push --dry-run --db-url ...` で未適用の版を確認する
    （読み取りのみ）

## `config.toml`

- `supabase/config.toml` を変えるとフック `supabase-config`（`scripts/check-supabase-config.sh`）が CLI に設定を読ませ、`WARN:` も失敗にする。
  CI の `supabase db push` は最新の CLI で非推奨のセクション（`[inbucket]` → `[local_smtp]`）を拒否して Deploy Migrations が失敗するが、
  手元の CLI は警告だけで通るため（#627）。CLI が無い・Docker が動いていない環境ではスキップする

## Edge Function

- **Edge Function でリクエストを中継するとき**（`supabase/functions/agent-gateway/`、Issue #468）: エージェントは
  `agent-gateway` 経由で Render の `/api/agent/*` を叩く。独自トークンを `Authorization` に載せる関数は
  `verify_jwt = false` が必要だが、Terraform provider に属性が無いので CLI（`--no-verify-jwt`）でデプロイする。
  Edge Runtime は**クライアントのボディを読み切らずに応答すると 504（約60秒）になる**ため、ボディ付きリクエストを
  中継・拒否するときは必ず最後まで読んでから応答する（ストリーム中継すると、上流がボディを読む前に返す 401/413 で踏む）

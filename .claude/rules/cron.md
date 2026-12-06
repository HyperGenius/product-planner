---
paths:
  - "backend/app/routers/cron/**"
  - "backend/app/services/cron_alert_service.py"
  - "backend/app/services/slack_notify_service.py"
  - "backend/app/services/email_intake_slack_service.py"
  - "backend/__tests__/**/*cron*"
  - "supabase/functions/parse-order-pdfs-trigger/**"
  - "infra/terraform/**"
---

# 定期実行（cron）と失敗の通知

- 経路は3段: **pg_cron（Supabase、手動登録）→ Edge Function `supabase/functions/parse-order-pdfs-trigger/index.ts` → バックエンドの `GET /api/cron/*`**（`CRON_SECRET` の Bearer 認証、`routers/cron/_auth.py` の `validate_cron_secret`）。Edge Function は1回の起動で全 `/api/cron/*` を順に叩く薄いプロキシ。詳細は [docs/infra/supabase-pgcron-parse-order-pdfs.md](../../docs/infra/supabase-pgcron-parse-order-pdfs.md)
- **新しい定期処理を足すとき**: (1) `backend/app/routers/cron/` にルーターを追加し `cron/__init__.py` と `app/main.py` に登録、(2) `parse-order-pdfs-trigger/index.ts` に `callCronEndpoint(...)` 呼び出しを1行追加。**新しい pg_cron ジョブの登録は不要**（既存トリガーに相乗りする）
- **`parse-order-pdfs-trigger/index.ts` を変えたら、マージ後に手で再デプロイする**。マイグレーションは GitHub Actions で自動適用されるが、
  この Edge Function は `infra/terraform` の `terraform apply` でしか本番に出ない。漏れると、バックエンドに cron を足しても本番では
  一度も呼ばれない（#400 の `advance-order-status`、#487 / #490 の日報パース・進捗が本番で動いていなかった）。デプロイ済みの中身は
  `supabase functions download parse-order-pdfs-trigger --project-ref <ref> --use-api` で取得して確認できる
  - GCS の state を読むので先に `gcloud auth application-default login`（VS Code タスク「GCloud Auth Application Login Product Planner」。
    `backend/.env` の `PRODUCT_PLANNER_GCP_PJ_ID` を使う）。Supabase provider は `SUPABASE_ACCESS_TOKEN` が必要で、
    ログイン済みの CLI のトークンは `security find-generic-password -s 'Supabase CLI' -w`（`sbp_...` の平文。base64 デコードしない）で取れる
  - apply で `Provider produced inconsistent result after apply`（`version` / `checksum` / `updated_at`）が出るが provider の不具合で、
    デプロイ自体は成功している。もう一度 `terraform plan` して `No changes` なら state も一致している
- cron は高頻度（10〜15分間隔）で回るため、処理は**冪等**に作る。全テナント横断で動くので `get_supabase_admin_client()` を使う（権限チェックは `CRON_SECRET` で代替）
- エラー時のレスポンスに例外メッセージ（`{exc}`）をそのまま入れない。詳細は `logger.error(..., exc_info=True)` でログにのみ残し、レスポンスは固定文言にする
- **外部へ通知する cron（Slack、Issue #574）**: 通知済みは送信に成功してから行に記録し（失敗時は次回に再送）、通知の判定は
  画面と同じ関数を使う（メール起票は `services/email_intake_outcome.derive_email_intake_outcome()`。`order_parse_log.reason` を
  足したらここの分類集合に登録すると画面と Slack の両方に効く）。httpx の例外文言には送信先 URL（webhook のトークン）が入るので、
  ステータスコードだけをログに残し、独自の例外を `from None` で送出する（ルーターの `exc_info=True` に連鎖させない）。
  受信メールのステージング行のうち、Gmail から来たものは `gmail_message_id` あり、手入力の「メール起票」は NULL で見分ける
- **cron の失敗の Slack 通知（Issue #636）**: バックエンドの cron ルーター（`gmail-poll` / `parse-order-pdfs` / `advance-order-status` /
  `parse-daily-reports` / `compute-daily-report-progress`）は失敗時に `routers/cron/_alert.py` の `alert_cron_failure()`、成功時に
  `alert_cron_success()` を呼ぶ。状態は `cron_alert_state`（cron 名ごと、service role のみ）で、**失敗し始めた回に1回・復旧した回に1回**だけ
  `SLACK_WEBHOOK_URL`（`services/cron_alert_service.py`）へ送る。連続失敗の間は繰り返さない。送信に成功してから状態を書く。通知の失敗は握り、
  cron 本体を壊さない。載せるのは cron 名と件数だけ（例外文言・顧客名・URL は載せない）。新しい cron ルーターを足すときは同じ2つを呼ぶ。
  Slack 送信は `services/slack_notify_service.post_to_slack()`（#574 と共通。例外は `from None`）。`recompute_all_tenants()` はテナント単位の失敗を
  握りつぶす設計のままだが、ルーターが `failed > 0` を 502 にして通知する。**バックエンド自体が落ちているときは通知できない**
  （Edge Function からの通知は未実装。必要なら `parse-order-pdfs-trigger` に追加し `terraform apply` で再デプロイ）

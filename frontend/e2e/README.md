# E2E テスト (Playwright)

ローカル実行専用。CI には組み込まれていない。

## 前提

以下がすべてローカルで起動していること:

```bash
supabase start
cd backend && uvicorn app.main:app --host 0.0.0.0 --port 8000
cd frontend && npm run dev
```

`supabase/config.toml` の変更は、起動中の Supabase には反映されない。変更を取り込んだら `supabase stop` → `supabase start` で起動し直す
（データは残る）。`passkey-login.spec.ts` が「登録済みの端末を取得できませんでした」で失敗するのは、パスキーの設定が反映されていないとき。

`E2E_USER_EMAIL` / `E2E_USER_PASSWORD` (未指定時は `backend/.env` の `TEST_USER_EMAIL` / `TEST_USER_PASS` と同じデフォルト値) で指定するテストユーザーが admin ロールを持つこと。工程の確定操作は admin のみ可能なため。

## 実行

```bash
cd frontend
npx playwright install chromium  # 初回のみ
npm run test:e2e
```

# パスキーでのログイン（Issue #836）

自分のスマートフォンから、メールアドレスもパスワードも入力せずに、顔認証・指紋認証でログインできるようにする。
OS 標準の保存先（iCloud キーチェーン / Google パスワードマネージャー）を使うので、管理アプリの導入は要らない。

## 全体の流れ

1. パスワードでログインし、設定 > 顔・指紋認証（`/settings/passkeys`）で「この端末を登録する」を押す
2. 次からは、ログイン画面の「顔認証・指紋認証でログイン」を押す

Supabase Auth のパスキー機能（ベータ版）を使う。発行されるのは通常の Supabase のセッションなので、バックエンド・RLS・DB の変更は無い。
パスワードでのログインと、共有端末の PIN ログイン（[device-trust-pin-auth.md](device-trust-pin-auth.md)）はそのまま残す。

## 実装

| ファイル（`frontend/`） | 役割 |
|---|---|
| `src/utils/supabase/client.ts` | `auth.experimental.passkey` を有効にする |
| `src/lib/passkey.ts` | 対応ブラウザの判定・キャンセルの判定・エラーの文言 |
| `src/hooks/use-passkeys.ts` | 登録・一覧・削除・共有端末の判定 |
| `src/app/login/page.tsx` | パスキーでのログイン |
| `src/app/settings/passkeys/page.tsx` | 登録・一覧・削除の画面（ロール制限なし） |

- **共有端末では登録のボタンを出さない**: 端末のロックを解除できる人が、登録した本人としてログインできてしまうため。
  `localStorage` の `deviceId` を `GET /auth/device/status` で調べ、信頼済みのとき・調べられないときは出さない。
  画面での誤操作を防ぐもので、サーバー側で登録を拒否するものではない
- 対応していないブラウザでは、ログイン・登録のどちらのボタンも出さない
- 認証をやめたとき（`NotAllowedError`）は何も表示しない。ブラウザは、時間切れや使えるパスキーが無いときも同じエラーを返す
- 登録を削除した端末でログインすると、公式の表にある `webauthn_credential_not_found` ではなく
  `webauthn_verification_failed` が返る。原因を絞れないので「登録を確認できませんでした」と出す
- アプリで登録を削除しても、端末側のパスキーは残る

## Supabase の設定

| | ローカル（`supabase/config.toml`） | 本番（管理画面の Authentication → Passkeys） |
|---|---|---|
| Relying Party ID | `localhost` | `product-planner.liber-biz.com` |
| Relying Party Origins | `http://localhost:3000` | `https://product-planner.liber-biz.com` |

- **本番の設定を先に済ませてからマージする**。設定が無いままだと、ボタンは出るがログイン・登録に失敗する
- `config.toml` の値は本番に反映されない。ローカルは `supabase stop` → `supabase start` で反映する
- パスキーは Relying Party ID に結び付く。ドメインを変えると、登録済みのパスキーはすべて使えなくなる
- Vercel の `*.vercel.app` の URL（プレビューを含む）と `127.0.0.1` では使えない

## テスト

- 単体: `src/app/login/page.test.tsx`・`src/app/settings/passkeys/page.test.tsx`
- 通し: `e2e/passkey-login.spec.ts`。Chromium の仮想認証器で、登録 → ログイン → 削除 → 削除後のログインの失敗を確かめる
  （ローカルの Supabase と `next dev` だけ必要。バックエンドは要らない）
- 仮想認証器では、実機の Safari / Chrome と、ホーム画面に追加したアイコンから開いたときの動きは確かめられない

## 端末に登録する前に確かめること

- 画面ロックが設定されている
- iPhone: iCloud キーチェーンがオンで、Apple Account が2ファクタ認証になっている
- Android: Google アカウントでログインしている
- Safari か Chrome で開く（メッセージアプリの中のブラウザでは動かないことがある）
- 初回に使うパスワードが分かる

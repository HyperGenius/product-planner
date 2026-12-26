/** パスキー（顔認証・指紋認証でのログイン）の共通処理（Issue #836） */

const NOT_VERIFIED = "この端末の登録を確認できませんでした。パスワードでログインしてください"

const ERROR_MESSAGES: Record<string, string> = {
  // 登録を削除した端末でログインすると、実際には webauthn_verification_failed が返る
  webauthn_credential_not_found: NOT_VERIFIED,
  webauthn_verification_failed: NOT_VERIFIED,
  webauthn_credential_exists: "この端末はすでに登録されています",
  ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED: "この端末はすでに登録されています",
  webauthn_challenge_expired: "時間切れになりました。もう一度お試しください",
  webauthn_challenge_not_found: "時間切れになりました。もう一度お試しください",
  too_many_passkeys: "登録できる数の上限です。使っていない端末を削除してください",
}

export function isPasskeySupported(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function"
}

/** 利用者が認証をやめたか。ブラウザは、時間切れや使えるパスキーが無いときも同じエラーを返す */
export function isPasskeyCancelled(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === "NotAllowedError" || errorCode(error) === "ERROR_CEREMONY_ABORTED"
}

/** SDK のエラーは英語なので、利用者が次の行動を選べる文言に直す */
export function passkeyErrorMessage(error: unknown, fallback: string): string {
  return ERROR_MESSAGES[errorCode(error) ?? ""] ?? fallback
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

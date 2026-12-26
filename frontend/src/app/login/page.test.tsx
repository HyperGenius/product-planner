import { beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { render, screen, userEvent, waitFor } from "@/test-utils/render"
import { passkeyAuth } from "@/test-utils/supabase"
import LoginPage from "./page"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const PASSKEY_LOGIN = { name: "顔認証・指紋認証でログイン" }

/** ログイン後の画面の移動までは e2e/passkey-login.spec.ts で確かめる */
describe("LoginPage のパスキー", () => {
  beforeEach(() => {
    localStorage.clear()
    vi.stubGlobal("PublicKeyCredential", class {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    return () => vi.unstubAllGlobals()
  })

  it("対応していないブラウザではボタンを出さず、パスワードでログインできる", () => {
    vi.stubGlobal("PublicKeyCredential", undefined)
    render(<LoginPage />)

    expect(screen.queryByRole("button", PASSKEY_LOGIN)).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "ログイン" })).toBeEnabled()
  })

  it("認証をやめたときはエラーを出さず、ログイン画面に留まる", async () => {
    const cancelled = Object.assign(new Error("cancelled"), { name: "NotAllowedError" })
    passkeyAuth.signInWithPasskey.mockResolvedValue({ data: null, error: cancelled })
    render(<LoginPage />)

    await userEvent.click(screen.getByRole("button", PASSKEY_LOGIN))

    await waitFor(() => expect(screen.getByRole("button", PASSKEY_LOGIN)).toBeEnabled())
    expect(passkeyAuth.signInWithPasskey).toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("登録を削除した端末では、パスワードでのログインを促す", async () => {
    const failed = Object.assign(new Error("failed"), { code: "webauthn_verification_failed" })
    passkeyAuth.signInWithPasskey.mockResolvedValue({ data: null, error: failed })
    render(<LoginPage />)

    await userEvent.click(screen.getByRole("button", PASSKEY_LOGIN))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("ログイン失敗", {
        description: expect.stringContaining("パスワードでログインしてください"),
      }),
    )
  })
})

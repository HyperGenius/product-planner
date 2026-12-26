import { beforeEach, describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { toast } from "sonner"
import { DEVICE_ID_STORAGE_KEY } from "@/lib/device-auth-client"
import { API_BASE } from "@/test-utils/msw/handlers"
import { server } from "@/test-utils/msw/server"
import { render, screen, userEvent, waitFor } from "@/test-utils/render"
import { passkeyAuth } from "@/test-utils/supabase"
import PasskeysPage from "./page"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const PASSKEY = { id: "passkey-1", friendly_name: "テストの端末", created_at: "2026-12-26T03:00:00Z" }
const REGISTER = { name: "この端末を登録する" }

function mockDeviceStatus(trusted: boolean) {
  localStorage.setItem(DEVICE_ID_STORAGE_KEY, "device-1")
  server.use(
    http.get(`${API_BASE}/auth/device/status`, () => HttpResponse.json({ trusted, tenant_id: null, members: [] })),
  )
}

describe("PasskeysPage", () => {
  beforeEach(() => {
    localStorage.clear()
    vi.stubGlobal("PublicKeyCredential", class {})
    passkeyAuth.list.mockResolvedValue({ data: [], error: null })
    return () => vi.unstubAllGlobals()
  })

  it("登録すると一覧に出る", async () => {
    passkeyAuth.registerPasskey.mockImplementation(async () => {
      passkeyAuth.list.mockResolvedValue({ data: [PASSKEY], error: null })
      return { data: PASSKEY, error: null }
    })
    render(<PasskeysPage />)

    await userEvent.click(await screen.findByRole("button", REGISTER))

    expect(await screen.findByText("テストの端末")).toBeInTheDocument()
    expect(toast.success).toHaveBeenCalled()
  })

  it("認証をやめたときはエラーを出さない", async () => {
    const cancelled = Object.assign(new Error("cancelled"), { name: "NotAllowedError" })
    passkeyAuth.registerPasskey.mockResolvedValue({ data: null, error: cancelled })
    render(<PasskeysPage />)

    await userEvent.click(await screen.findByRole("button", REGISTER))

    await waitFor(() => expect(screen.getByRole("button", REGISTER)).toBeEnabled())
    expect(passkeyAuth.registerPasskey).toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("登録済みの端末では、そのことを伝える", async () => {
    const exists = Object.assign(new Error("exists"), { code: "webauthn_credential_exists" })
    passkeyAuth.registerPasskey.mockResolvedValue({ data: null, error: exists })
    render(<PasskeysPage />)

    await userEvent.click(await screen.findByRole("button", REGISTER))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("この端末はすでに登録されています"))
  })

  it("信頼済みの共有端末では登録のボタンを出さない", async () => {
    mockDeviceStatus(true)
    const { queryClient } = render(<PasskeysPage />)

    await waitFor(() => expect(queryClient.getQueryData(["is-shared-device"])).toBe(true))
    expect(screen.queryByRole("button", REGISTER)).not.toBeInTheDocument()
  })

  it("信頼が失効した端末では登録できる", async () => {
    mockDeviceStatus(false)
    render(<PasskeysPage />)

    expect(await screen.findByRole("button", REGISTER)).toBeInTheDocument()
  })

  it("確認してから削除する", async () => {
    passkeyAuth.list.mockResolvedValue({ data: [PASSKEY], error: null })
    passkeyAuth.delete.mockResolvedValue({ data: null, error: null })
    render(<PasskeysPage />)

    await userEvent.click(await screen.findByRole("button", { name: "テストの端末を削除する" }))
    expect(passkeyAuth.delete).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole("button", { name: "削除する" }))

    await waitFor(() => expect(passkeyAuth.delete).toHaveBeenCalledWith({ passkeyId: "passkey-1" }))
  })
})

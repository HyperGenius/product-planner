import { beforeEach, describe, expect, it, vi } from "vitest"
import { logout } from "./auth-server-actions"

const jar = vi.hoisted(() => new Map<string, string>())

vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    // 空の値は Cookie の削除にあたる
    set: (name: string, value: string) => (value ? jar.set(name, value) : jar.delete(name)),
  }),
}))
const redirect = vi.hoisted(() => vi.fn())
vi.mock("next/navigation", () => ({ redirect }))

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")

/** Supabase のクライアントは本物を使い、ログアウトの API の応答だけを差し替える */
describe("logout", () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://auth.example.com")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "dummy")
    vi.stubGlobal("fetch", fetchMock)
    vi.spyOn(console, "error").mockImplementation(() => {})
    const exp = Math.floor(Date.now() / 1000) + 3600
    jar.clear()
    jar.set(
      "sb-auth-auth-token",
      `base64-${encode({
        access_token: `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: "user-1", exp })}.c2ln`,
        refresh_token: "refresh-1",
        token_type: "bearer",
        expires_in: 3600,
        expires_at: exp,
        user: { id: "user-1" },
      })}`
    )
    return () => {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })

  it.each<[string, () => Promise<Response>]>([
    ["成功", async () => new Response(null, { status: 204 })],
    ["429", async () => Response.json({ msg: "x" }, { status: 429 })],
    ["500", async () => Response.json({ msg: "x" }, { status: 500 })],
    ["通信エラー", async () => { throw new TypeError("fetch failed") }],
  ])("API の応答が%sでも、この端末のセッションだけを消してログイン画面へ移る", async (_, respond) => {
    fetchMock.mockImplementation(respond)

    await logout()

    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/logout\?scope=local$/)
    expect(jar.size).toBe(0)
    expect(redirect).toHaveBeenCalledWith("/login")
  })
})

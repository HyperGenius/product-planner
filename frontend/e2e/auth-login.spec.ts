import { expect, test, type Page } from "@playwright/test"

/**
 * メール・PIN でのログインとログアウトの通し確認（Issue #847）。パスキーは passkey-login.spec.ts。
 * Supabase Auth は実際のローカルのものを使い、backend の API は固定応答にする（backend は要らない）。
 * PIN の応答には、直前のパスワードログインで発行された本物のトークンを返す。
 * ログアウトの対象はその端末だけなので、ほかの端末のログインが残ることも確かめる（Issue #863）。
 */
const EMAIL = process.env.E2E_USER_EMAIL ?? "test@example.com"
const PASSWORD = process.env.E2E_USER_PASSWORD ?? "Test123!"

async function loginWithPassword(page: Page) {
  await page.goto("/login")
  await page.getByLabel("メールアドレス").fill(EMAIL)
  await page.getByLabel("パスワード").fill(PASSWORD)
  const token = page.waitForResponse(/\/auth\/v1\/token\?grant_type=password/)
  await page.getByRole("button", { name: "ログイン", exact: true }).click()
  const { access_token, refresh_token } = await (await token).json()
  await leaveLogin(page)
  return { access_token, refresh_token }
}

const leaveLogin = (page: Page) => page.waitForURL((url) => !url.pathname.startsWith("/login"))

async function logout(page: Page) {
  await page.getByRole("button", { name: "ログアウト" }).click()
  await page.waitForURL(/\/login$/)
  // セッションが残っていれば、/login からトップへ戻される
  await page.goto("/orders")
  await expect(page).toHaveURL(/\/login$/)
}

test("パスワードと PIN でログインでき、ログアウトするとログイン画面に戻る", async ({ page, context, browser }) => {
  let tokens = {}
  const mockApi = (target: Page) => target.route(/^http:\/\/localhost:8000\//, (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/tenant/members/me")
      return route.fulfill({
        json: { user_id: "user-1", email: EMAIL, full_name: "テスト", role: "president" },
      })
    if (path === "/auth/device/status")
      return route.fulfill({
        json: {
          trusted: true,
          tenant_id: "tenant-1",
          members: [{ user_id: "user-1", full_name: "テスト" }],
        },
      })
    if (path === "/auth/device/pin-login") return route.fulfill({ json: tokens })
    return route.fulfill({ json: [] })
  })
  await mockApi(page)

  const otherDevice = await browser.newContext()
  const otherPage = await otherDevice.newPage()
  await mockApi(otherPage)
  await loginWithPassword(otherPage)

  await loginWithPassword(page)
  await logout(page)

  await otherPage.goto("/orders")
  await expect(otherPage).toHaveURL(/\/orders$/)
  await logout(otherPage)
  await otherDevice.close()

  // もう一度ログインしてトークンを得てから、信頼済みの端末でログアウトした状態にする
  tokens = await loginWithPassword(page)
  await context.clearCookies()
  await page.evaluate(() => localStorage.setItem("deviceId", "device-1"))
  await page.goto("/login")
  await page.getByRole("button", { name: "テスト" }).click()
  await page.getByLabel("テスト のPIN").fill("1234")
  await page.getByRole("button", { name: "ログイン", exact: true }).click()
  await leaveLogin(page)
  await logout(page)
})

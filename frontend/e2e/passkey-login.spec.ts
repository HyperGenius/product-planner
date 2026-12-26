import { expect, test } from "@playwright/test"

/**
 * パスキーの登録 → ログイン → 削除の通し確認（Issue #836）。
 * 認証器は Chromium の仮想認証器で代用し、Supabase Auth は実際のローカルのものを使う。backend は要らない。
 * パスキーは IP アドレスでは使えないので、baseURL は http://localhost:... にする（`rp_origins` と同じポート）。
 */
const EMAIL = process.env.E2E_USER_EMAIL ?? "test@example.com"
const PASSWORD = process.env.E2E_USER_PASSWORD ?? "Test123!"
const PASSKEY_LOGIN = { name: "顔認証・指紋認証でログイン" }

test("登録した端末では、メールアドレスもパスワードも入力せずにログインできる", async ({ page, context }) => {
  const cdp = await context.newCDPSession(page)
  await cdp.send("WebAuthn.enable")
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  await page.route(/^http:\/\/localhost:8000\//, (route) => {
    const isMe = new URL(route.request().url()).pathname === "/tenant/members/me"
    return route.fulfill({
      json: isMe ? { user_id: "user-1", email: EMAIL, full_name: "テスト", role: "president" } : [],
    })
  })
  const leaveLogin = () => page.waitForURL((url) => !url.pathname.startsWith("/login"))

  await page.goto("/login")
  await page.getByLabel("メールアドレス").fill(EMAIL)
  await page.getByLabel("パスワード").fill(PASSWORD)
  await page.getByRole("button", { name: "ログイン", exact: true }).click()
  await leaveLogin()

  await page.goto("/settings/passkeys")
  const items = page.getByRole("main").getByRole("listitem")
  await expect(page.getByText("登録済みの端末はありません")).toBeVisible()
  await page.getByRole("button", { name: "この端末を登録する" }).click()
  await expect(items).toHaveCount(1)

  // ログアウトした状態に戻す
  await context.clearCookies()
  await page.evaluate(() => localStorage.clear())
  await page.goto("/login")
  await page.getByRole("button", PASSKEY_LOGIN).click()
  await leaveLogin()

  await page.goto("/settings/passkeys")
  await expect(items).toContainText("最後のログイン")
  await items.getByRole("button").click()
  await page.getByRole("alertdialog").getByRole("button", { name: "削除する" }).click()
  await expect(page.getByText("登録済みの端末はありません")).toBeVisible()

  // 削除した端末ではログインできず、ログイン画面に留まる
  await context.clearCookies()
  await page.goto("/login")
  await page.getByRole("button", PASSKEY_LOGIN).click()
  await expect(page.getByText("この端末の登録を確認できませんでした")).toBeVisible()
  expect(new URL(page.url()).pathname).toBe("/login")
})

import path from "node:path"
import { chromium, type FullConfig } from "@playwright/test"

/** 最初に1回だけローカルの Supabase にログインし、全シナリオで使い回す */
export default async function login(config: FullConfig) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ baseURL: config.projects[0].use.baseURL })
    // ログイン後の画面が呼ぶ API も外へ出さない
    await page.route(`${process.env.UI_SHOTS_API_URL}/**`, (route) => route.fulfill({ json: [] }))
    await page.goto("/login")
    await page.fill('input[type="email"]', process.env.E2E_USER_EMAIL ?? "")
    await page.fill('input[type="password"]', process.env.E2E_USER_PASSWORD ?? "")
    await page.click('button[type="submit"]')
    await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 30_000 })
    await page.context().storageState({ path: path.join(process.env.UI_SHOTS_WORK ?? "", "auth.json") })
  } catch {
    // 入力した値がログに出ないよう、元のエラーは出さない
    throw new Error("ログインできませんでした（E2E_USER_EMAIL / E2E_USER_PASSWORD のユーザーがローカルにあるか確認）")
  } finally {
    await browser.close()
  }
}

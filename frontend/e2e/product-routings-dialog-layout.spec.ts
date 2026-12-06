import { test, expect, type Page } from "@playwright/test"

/**
 * 工程管理ダイアログ（ProductRoutingsDialog）の表が圧縮されず読めることの確認（Issue #717）
 *
 * 前提: Supabase / backend / frontend がローカルで起動していること（ログインのため）。
 * 製品・工程・設備グループの API 応答は page.route() で固定する（描画だけを見るため）。
 * スクリーンショットは test-results/product-routings-dialog/ に保存する。
 */
const email = process.env.E2E_USER_EMAIL ?? "test@example.com"
const password = process.env.E2E_USER_PASSWORD ?? "Test123!"

const API_PORT = "8000"
const PRODUCT = {
  id: 990001,
  name: "E2E-ブラケット取付板（右）",
  code: "E2E-10001",
  is_active: true,
  has_process: true,
  has_unconfirmed_process: true,
  tenant_id: "tenant-e2e",
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
}

const GROUPS = [
  { id: 1, name: "200tプレス 3号機", member_names: ["200tプレス 3号機"], member_count: 1 },
  { id: 2, name: "手仕上げ作業台", member_names: ["作業台A", "作業台B"], member_count: 2 },
  { id: 3, name: "外注（メッキ・表面処理）", member_names: ["外注メッキ"], member_count: 1 },
].map((g) => ({
  ...g,
  organization_id: "tenant-e2e",
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
  routing_count: 1,
}))

const ROUTINGS = [
  ["プレス（順送）", 1, 1800, 4],
  ["バリ取り・面取り", 2, 300, 12],
  ["外注メッキ（三価クロメート）", 3, 0, 0],
  ["最終検査・梱包", null, 0, 6],
].map(([process_name, equipment_group_id, setup, unit], i) => ({
  id: 9100 + i,
  product_id: PRODUCT.id,
  process_name,
  equipment_group_id,
  sequence_order: i + 1,
  setup_time_seconds: setup,
  unit_time_seconds: unit,
  is_confirmed: i < 2,
  confirmed_by: null,
  confirmed_at: null,
  tenant_id: "tenant-e2e",
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
}))

const isApi = (pathname: string) => (url: URL) => url.port === API_PORT && url.pathname === pathname

async function login(page: Page) {
  await page.goto("/login")
  await page.fill('input[type="email"]', email)
  await page.fill('input[type="password"]', password)
  await page.click('button[type="submit"]')
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 15000 })
  await page.waitForLoadState("networkidle")
}

async function openDialog(page: Page) {
  await page.route(isApi("/products"), (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: [PRODUCT] }) : route.continue(),
  )
  await page.route(isApi("/process-routings"), (route) => route.fulfill({ json: ROUTINGS }))
  await page.route(isApi("/equipment-groups"), (route) => route.fulfill({ json: GROUPS }))
  await page.route(isApi("/daily-reports/process-names"), (route) =>
    route.fulfill({ json: [...new Set(ROUTINGS.map((r) => r.process_name))] }),
  )
  await page.route(isApi("/orders/simulate"), (route) =>
    route.fulfill({
      json: {
        process_schedules: [
          { start_time: "2026-12-01T09:00:00+09:00", end_time: "2026-12-01T17:00:00+09:00" },
          { start_time: "2026-12-03T09:00:00+09:00", end_time: "2026-12-04T15:00:00+09:00" },
        ],
      },
    }),
  )
  await page.route(isApi("/tenant/members/me"), (route) =>
    route.fulfill({ json: { user_id: "u-e2e", email: "member@example.com", full_name: "E2E", role: "president" } }),
  )

  await login(page)
  await page.goto("/master/products")
  await page.waitForLoadState("networkidle")
  const row = page.locator("tr", { hasText: PRODUCT.name })
  await row.getByRole("button").last().click()
  await page.getByRole("menuitem", { name: "工程管理" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("cell", { name: "プレス（順送）", exact: true }).waitFor()
  await expect(dialog.getByText("4日")).toBeVisible()
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" })
  return dialog
}

const VIEWPORTS = [
  { label: "desktop", width: 1440, height: 900 },
  { label: "tablet-landscape", width: 1024, height: 768 },
  { label: "tablet-portrait", width: 768, height: 1024 },
]

for (const vp of VIEWPORTS) {
  test.describe(`工程管理ダイアログ（${vp.label}）`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height }, timezoneId: "Asia/Tokyo" })

    test("工程名・設備グループが1文字ずつ縦に並ばない", async ({ page }) => {
      const dialog = await openDialog(page)
      await page.screenshot({ path: `test-results/product-routings-dialog/${vp.label}.png` })

      // 見出しは1行（「設備グループ」「1個あたり」等を折り返さない）
      for (const th of await dialog.locator("thead th").all()) {
        expect((await th.boundingBox())!.height).toBeLessThanOrEqual(44)
      }
      // 工程名・設備グループの列は数文字の幅にならない
      const headers = dialog.locator("thead th")
      for (const name of ["工程名", "設備グループ"]) {
        const box = await headers.filter({ hasText: name }).boundingBox()
        expect(box!.width).toBeGreaterThanOrEqual(120)
      }
      // 表はダイアログの横幅を（追加のフォームと分け合わず）使う
      const tableBox = (await dialog.locator("table").boundingBox())!
      const dialogBox = (await dialog.boundingBox())!
      expect(tableBox.width).toBeGreaterThanOrEqual(dialogBox.width - 64)
      // ダイアログは画面からはみ出さない
      expect(dialogBox.y).toBeGreaterThanOrEqual(0)
      expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(vp.height)
    })

    test("工程を編集するとき（撮影のみ）", async ({ page }) => {
      const dialog = await openDialog(page)
      // 行を押すと表の下のフォームが編集に切り替わり、削除もそこに出る
      await dialog.getByRole("cell", { name: "バリ取り・面取り", exact: true }).click()
      const form = dialog.getByRole("region", { name: "工程を編集" })
      await expect(form.getByLabel("工程名")).toHaveText("バリ取り・面取り")
      await expect(form.getByRole("button", { name: "削除" })).toBeVisible()
      await page.mouse.move(0, 0)
      await page.waitForTimeout(300) // 行のホバーの色（transition）が消えるのを待つ
      await page.screenshot({ path: `test-results/product-routings-dialog/${vp.label}-editing.png` })
    })
  })
}

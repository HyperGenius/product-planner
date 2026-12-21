import { test, type Page, type Route } from "@playwright/test"

/**
 * 社長ダッシュボード（Issue #803）の見た目を撮る。
 *
 * 前提: Supabase (supabase start) と frontend (npm run dev) がローカルで起動していること。
 * バックエンドの API（localhost:8000）はすべて page.route() で固定応答にするので、backend は起動しなくてよい。
 * 顧客名・品名はダミー値。スクリーンショットは test-results/president-dashboard/ に保存する（gitignore 済み）。
 */
const email = process.env.E2E_USER_EMAIL ?? "test@example.com"
const password = process.env.E2E_USER_PASSWORD ?? "Test123!"

const NOW = new Date("2026-12-21T10:00:00+09:00")
test.use({ timezoneId: "Asia/Tokyo", viewport: { width: 1440, height: 900 } })

const CUSTOMERS = ["A社", "B社", "C社", "D社", "E社", "F社", "G社"].map((alias, i) => ({
  id: i + 1,
  name: `顧客${alias}株式会社`,
  alias: `顧客${alias}`,
}))
const PRODUCTS = [
  "ブラケットA-120", "シャフトS-45", "フランジF-80", "カバーC-300", "ピンP-10", "ガイドG-22", "プレートP-60",
].map((name, i) => ({ id: 101 + i, name, code: `DW-${101 + i}` }))

function order(id: number, f: Record<string, unknown>) {
  return {
    id,
    order_no: `S-${String(id).padStart(4, "0")}`,
    product_id: 101 + (id % 7),
    customer_id: 1 + (id % 7),
    quantity: 100,
    status: "confirmed",
    customer_certainty: "confirmed",
    is_scheduled: true,
    source_type: "manual",
    tenant_id: "t1",
    created_at: "2026-12-10T00:00:00Z",
    updated_at: null,
    ...f,
  }
}

const ORDERS = [
  // 承認待ち（うち3件がシミュ納期超過）
  order(11, { status: "pending_approval", desired_deadline: "2026-12-26", simulated_deadline: "2026-12-31" }),
  order(12, { status: "pending_approval", desired_deadline: "2026-12-28", simulated_deadline: "2026-12-31" }),
  order(13, { status: "pending_approval", desired_deadline: "2027-01-06", simulated_deadline: "2027-01-07" }),
  order(14, { status: "pending_approval", desired_deadline: "2027-01-10", simulated_deadline: "2027-01-08" }),
  order(15, { status: "pending_approval", desired_deadline: "2027-01-12", simulated_deadline: "2027-01-12" }),
  // 承認済みで確定納期が超過
  order(21, { desired_deadline: "2026-12-25", confirmed_deadline: "2026-12-28" }),
  order(22, { desired_deadline: "2026-12-26", confirmed_deadline: "2026-12-28" }),
  order(23, {
    desired_deadline: "2026-12-24",
    confirmed_deadline: "2026-12-27",
    deadline_risk_response: "customer_negotiating",
  }),
  // 進捗遅れ
  order(31, { status: "in_progress", desired_deadline: "2026-12-30", confirmed_deadline: "2026-12-29" }),
  order(32, { status: "in_progress", desired_deadline: "2026-12-28", confirmed_deadline: "2026-12-28" }),
  // 送品済みにする（7件）
  ...[41, 42, 43, 44, 45, 46, 47].map((id, i) =>
    order(id, { desired_deadline: `2026-12-${String(10 + i * 2).padStart(2, "0")}`, confirmed_deadline: `2026-12-${String(10 + i * 2).padStart(2, "0")}` }),
  ),
]

function progress(orderId: number, status: string, plannedEnd: string | null, name = "曲げ") {
  return {
    order_id: orderId,
    process_routing_id: 1,
    sequence_order: 1,
    process_name: name,
    good_qty: status === "completed" ? 100 : 20,
    order_quantity: 100,
    first_actual_date: "2026-12-10",
    last_actual_date: "2026-12-18",
    status,
    completed_by: status === "completed" ? "quantity" : null,
    planned_end_datetime: plannedEnd,
  }
}
const PROGRESS = [
  progress(31, "in_progress", "2026-12-18T09:00:00+09:00", "旋削"),
  progress(32, "not_started", "2026-12-19T09:00:00+09:00", "研磨"),
  ...[41, 42, 43, 44, 45, 46, 47].map((id) => progress(id, "completed", null)),
]
const MATCHES = [41, 42, 43, 44, 45, 46, 47].map((id) => ({
  order_id: id,
  shipped_qty: 100,
  order_quantity: 100,
  is_fully_shipped: true,
  last_sales_date: "2026-12-19",
  entries: [],
  ambiguous_entries: [],
}))

async function mockApi(page: Page) {
  await page.route(/^http:\/\/localhost:8000\//, (route: Route) => {
    const url = new URL(route.request().url())
    const path = url.pathname
    const json = (body: unknown) => route.fulfill({ json: body })
    if (path === "/tenant/members/me")
      return json({ user_id: "u-1", email: "member@example.com", full_name: "テスト", role: "president" })
    if (path === "/orders") return json(ORDERS)
    if (path === "/customers") return json(CUSTOMERS)
    if (path === "/products") return json(PRODUCTS)
    if (path === "/daily-reports/order-progress") {
      const ids = url.searchParams.getAll("order_id").map(Number)
      return json({ computed_at: "2026-12-21T00:15:00Z", items: PROGRESS.filter((p) => ids.includes(p.order_id)) })
    }
    if (path === "/shipments/order-matches") {
      const ids = url.searchParams.getAll("order_id").map(Number)
      return json({ latest_sales_date: "2026-12-19", items: MATCHES.filter((m) => ids.includes(m.order_id)) })
    }
    if (path.endsWith("/deadline-risk-response")) return json({})
    return json([])
  })
}

async function login(page: Page) {
  await page.goto("/login")
  await page.fill('input[type="email"]', email)
  await page.fill('input[type="password"]', password)
  await page.click('button[type="submit"]')
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 15000 })
}

async function shot(page: Page, name: string) {
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" })
  await page.screenshot({ path: `test-results/president-dashboard/${name}.png`, fullPage: true })
}

test("社長ダッシュボード（Issue #803）", async ({ page }) => {
  await page.clock.setFixedTime(NOW)
  await mockApi(page)
  await login(page)
  await page.goto("/")
  await page.getByText("納期に間に合わない注文").first().waitFor()
  await page.waitForTimeout(800)
  await shot(page, "dashboard-1440")

  await page.getByRole("button", { name: /^進捗遅れ/ }).click()
  await shot(page, "dashboard-tab-delay")
  await page.getByRole("button", { name: /^すべて \d/ }).click()

  await page.getByRole("button", { name: "承認する" }).first().click()
  await page.waitForTimeout(300)
  await shot(page, "approve-dialog")
  await page.keyboard.press("Escape")

  await page.getByRole("button", { name: "ヘルプを開く" }).click()
  await page.waitForTimeout(300)
  await shot(page, "help-dialog")
  await page.keyboard.press("Escape")

  await page.setViewportSize({ width: 1180, height: 820 })
  await page.waitForTimeout(300)
  await shot(page, "dashboard-tablet")
})

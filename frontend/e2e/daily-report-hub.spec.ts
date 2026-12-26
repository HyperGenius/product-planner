import { test, expect, type Page, type Route } from "@playwright/test"

/**
 * 日報の実績のハブと各ページ（Issue #707）・製品の工程の比較（Issue #708）の見た目を撮る。
 *
 * 前提:
 * - Supabase (supabase start) と frontend (npm run dev) がローカルで起動していること
 * - E2E_USER_EMAIL / E2E_USER_PASSWORD のユーザーでログインできること
 *
 * バックエンドの API（`NEXT_PUBLIC_API_URL` の localhost:8000）はすべて page.route() で固定応答にするので、
 * backend は起動しなくてよい。顧客・製品・日報の表記はダミー値。
 *
 * スクリーンショットは test-results/daily-report-hub/ に保存する（gitignore 済み）。
 * 1920×1080 とタブレット横向き（1180×820）で撮る。
 */
const email = process.env.E2E_USER_EMAIL ?? "test@example.com"
const password = process.env.E2E_USER_PASSWORD ?? "Test123!"

test.use({ timezoneId: "Asia/Tokyo" })

const PRODUCTS = [
  { id: 101, name: "ブラケットA", code: "DW-101", is_active: true, has_process: true },
  { id: 102, name: "シャフトB", code: "DW-102", is_active: true, has_process: false },
  { id: 103, name: "カバーC", code: "DW-103", is_active: true, has_process: true },
  { id: 104, name: "ピンD", code: "DW-104", is_active: true, has_process: true },
]

/** 自動検査機と外観検査の数が合わないロット（Issue #820） */
const INSPECTION_LOTS = [
  {
    lot: "C-9",
    product: "DW-101",
    homeworker: "内職A",
    auto_date: "2026-11-20",
    visual_date: "2026-11-24",
    auto_good_qty: 6060,
    visual_qty: 5900,
    difference: -160,
    auto_rows: [{ sheet_name: "2611自動検査機結果", row_no: 65 }],
    visual_rows: [{ sheet_name: "2611検査部門DW-101", row_no: 67 }],
  },
]

function unmatched(kind: string, raw_text: string, fields: Record<string, unknown> = {}) {
  return {
    kind,
    raw_text,
    customer_raw: null,
    customer_id: null,
    entry_count: 3,
    last_work_date: "2026-11-21",
    ...fields,
  }
}

const UNMATCHED_NAMES = [
  unmatched("customer", "見本商事", { entry_count: 12 }),
  unmatched("customer", "テスト工業(株)", { entry_count: 4 }),
  // 顧客先が決まっていない製品（前提）
  unmatched("product", "ブラケット改", { customer_raw: "見本商事", entry_count: 8 }),
  unmatched("product", "試作品", { entry_count: 1 }),
  // ① 顧客先が決まっている製品
  unmatched("product", "ﾌﾞﾗｹｯﾄA", { customer_raw: "サンプル", customer_id: 1, entry_count: 20 }),
  unmatched("product", "シャフト B-2", { customer_raw: "サンプル", customer_id: 1, entry_count: 9 }),
  unmatched("product", "カバー(C)", { customer_raw: "テスト精機", customer_id: 2, entry_count: 2 }),
  // ② 工程名
  unmatched("process", "ﾌﾟﾚｽ加工", { entry_count: 15 }),
  // 設備（ハブに出さない）
  unmatched("equipment", "200t 3号機", { entry_count: 6 }),
]

function group(fields: Record<string, unknown>) {
  return {
    product_id: 101,
    product_name: "ブラケットA",
    product_code: "DW-101",
    product_has_routings: true,
    process_name: "プレス",
    reason: "no_candidate_order",
    category: "no_order",
    row_count: 2,
    qty: 100,
    first_work_date: "2026-11-01",
    last_work_date: "2026-11-20",
    customer_names: ["サンプル"],
    other_customer_orders: [],
    forecasts: [],
    review: null,
    ...fields,
  }
}

const COVERAGE = {
  computed_at: "2026-11-25T00:15:00Z",
  since: "2026-09-01",
  summary: {
    total_qty: 12000,
    allocated_qty: 8400,
    unallocated_qty: 2600,
    unmatched_rows: 40,
    unmatched_qty: 1000,
    unallocated: [],
  },
  groups: [
    // ② 工程ルートが無い製品
    group({ product_id: 102, product_name: "シャフトB", product_code: "DW-102", product_has_routings: false, process_name: "旋盤", reason: "no_routing_process", category: "no_routing_process", qty: 900, row_count: 12 }),
    group({ product_id: 102, product_name: "シャフトB", product_code: "DW-102", product_has_routings: false, process_name: "研磨", reason: "no_routing_process", category: "no_routing_process", qty: 300, row_count: 4 }),
    // ② 工程ルートに無い工程・日報で追わない工程
    group({ product_id: 103, product_name: "カバーC", product_code: "DW-103", process_name: "溶接", reason: "no_routing_process", category: "no_routing_process", qty: 400, row_count: 5 }),
    group({ product_id: 103, product_name: "カバーC", product_code: "DW-103", process_name: "検査", reason: "untracked_process", category: "untracked_process", qty: 60, row_count: 2 }),
    // ③
    group({ qty: 500, row_count: 6 }),
    group({ product_id: 104, product_name: "ピンD", product_code: "DW-104", category: "other_customer_order", qty: 240, other_customer_orders: [{ id: 7, order_number: "S-0007", customer_name: "テスト精機" }] }),
    group({ product_id: 104, product_name: "ピンD", product_code: "DW-104", process_name: "カシメ", reason: "before_order_date", category: "stocked", qty: 120 }),
    group({ product_id: 103, product_name: "カバーC", product_code: "DW-103", category: "closed_order_only", qty: 80, forecasts: [{ forecast_id: 21, customer_id: 1, customer_name: "サンプル", period_start: "2026-12-01", period_end: "2026-12-01", quantity: 600, ordered_quantity: 200, order_state: "partial" }] }),
  ],
}

function unorderedItem(fields: Record<string, unknown>) {
  return {
    product_id: 101,
    product_name: "ブラケットA",
    product_code: "DW-101",
    customer_id: 1,
    customer_name: "サンプル",
    destination: "register",
    row_count: 2,
    qty: 100,
    first_work_date: "2026-11-01",
    last_work_date: "2026-11-20",
    processes: [{ process_name: "プレス", row_count: 2, qty: 100 }],
    product_raws: ["ﾌﾞﾗｹｯﾄA"],
    customer_raws: ["サンプル"],
    open_order_count: 0,
    open_order_quantity: 0,
    last_shipped_on: null,
    candidate_orders: [],
    forecasts: [],
    ...fields,
  }
}

function candidateOrder(fields: Record<string, unknown>) {
  return {
    id: 2047,
    order_number: null,
    product_name: "ブラケットA",
    product_code: "DW-101",
    customer_id: 1,
    customer_name: "サンプル",
    order_date: "2026-12-02",
    desired_deadline: "2027-01-13",
    quantity: 2000,
    processes: [{ process_name: "プレス", good_qty: 0, remaining: 2000 }],
    ...fields,
  }
}

// ③ 受注の無い製造の行き先（Issue #741）。作業は4製品、確かめなくてよい実績は3製品
const UNORDERED = {
  computed_at: "2026-11-25T00:15:00Z",
  since: "2026-09-01",
  assignments: [] as unknown[],
  items: [
    unorderedItem({
      destination: "allocate_later",
      qty: 4202,
      row_count: 4,
      first_work_date: "2026-10-15",
      last_work_date: "2026-11-18",
      processes: [
        { process_name: "カシメ加工", row_count: 2, qty: 4202 },
        { process_name: "仕上げ", row_count: 2, qty: 4187 },
      ],
      candidate_orders: [candidateOrder({})],
    }),
    unorderedItem({
      product_id: 104,
      product_name: "ピンD",
      product_code: "DW-104",
      customer_name: "見本商事",
      destination: "allocate_other",
      qty: 3545,
      candidate_orders: [candidateOrder({ id: 7, order_number: "S-0007", customer_id: 2, customer_name: "テスト精機" })],
    }),
    unorderedItem({
      product_id: 103,
      product_name: "カバーC",
      product_code: "DW-103",
      qty: 610,
      open_order_count: 2,
      open_order_quantity: 20000,
      forecasts: [{ forecast_id: 21, customer_id: 1, customer_name: "サンプル", period_start: "2026-12-01", period_end: "2026-12-01", quantity: 600, ordered_quantity: 200, order_state: "partial" }],
    }),
    unorderedItem({ product_id: 102, product_name: "シャフトB", product_code: "DW-102", customer_id: null, customer_name: null, customer_raws: [], destination: "fix_report", qty: 80, first_work_date: null, last_work_date: null }),
    unorderedItem({ product_id: 103, product_name: "カバーC", product_code: "DW-103", destination: "ref_shipped", qty: 200, last_shipped_on: "2026-11-15" }),
    unorderedItem({ product_id: 104, product_name: "ピンD", product_code: "DW-104", destination: "ref_stock", qty: 120 }),
    unorderedItem({ destination: "ref_spare", qty: 33, open_order_count: 1, open_order_quantity: 2000 }),
  ],
}

// ② 工程ルートと日報の工程が合わない製品（Issue #708）
const PRODUCT_PROCESSES = [
  { product_id: 102, product_name: "シャフトB", product_code: "DW-102", has_routings: false, mismatch_count: 2, entry_count: 16 },
  { product_id: 103, product_name: "カバーC", product_code: "DW-103", has_routings: true, mismatch_count: 3, entry_count: 9 },
]

const COMPARISON = {
  product_id: 103,
  product_name: "カバーC",
  product_code: "DW-103",
  has_routings: true,
  mismatch_count: 3,
  routings: [
    { routing_id: 1, sequence_order: 1, process_name: "プレス", untracked: false, raws: [{ raw_text: "ﾌﾟﾚｽ加工", entry_count: 15, last_work_date: "2026-11-21" }, { raw_text: "プレス", entry_count: 2, last_work_date: "2026-11-02" }] },
    { routing_id: 2, sequence_order: 2, process_name: "曲げ", untracked: false, raws: [] },
    { routing_id: 3, sequence_order: 3, process_name: "検査", untracked: true, raws: [{ raw_text: "検査", entry_count: 2, last_work_date: "2026-11-20" }] },
  ],
  off_routing: [
    { process_name: "溶接", untracked: false, raws: [{ raw_text: "溶接", entry_count: 5, last_work_date: "2026-11-19" }] },
  ],
  unmatched: [
    { raw_text: "ﾊﾞﾚﾙ研磨", entry_count: 2, last_work_date: "2026-11-15", other_product_count: 3 },
  ],
}

const STOCK = {
  computed_at: "2026-11-25T00:15:00Z",
  items: [
    { product_id: 104, product_name: "ピンD", product_code: "DW-104", process_name: "カシメ", next_process_name: "検査", qty: 120, last_movement_date: "2026-11-20", forecasts: [{ forecast_id: 22, customer_id: 1, customer_name: "テスト精機", period_start: "2027-01-01", period_end: "2027-03-01", quantity: 900, ordered_quantity: 0, order_state: "none" }] },
    { product_id: 101, product_name: "ブラケットA", product_code: "DW-101", process_name: "プレス", next_process_name: null, qty: 300, last_movement_date: "2026-11-18", forecasts: [] },
  ],
  feedback: [],
}

/** localhost:8000 の API をすべて固定応答にする（知らないパスは空の一覧） */
async function mockApi(
  page: Page,
  overrides: { names?: unknown[]; coverage?: unknown; productProcesses?: unknown[]; unordered?: unknown } = {},
) {
  await page.route(/^http:\/\/localhost:8000\//, (route: Route) => {
    const path = new URL(route.request().url()).pathname
    const json = (body: unknown) => route.fulfill({ json: body })
    if (path === "/tenant/members/me")
      return json({ user_id: "u-1", email: "member@example.com", full_name: "テスト", role: "president" })
    if (path === "/products") return json(PRODUCTS)
    if (path === "/daily-reports/unmatched-names") return json(overrides.names ?? UNMATCHED_NAMES)
    if (path === "/daily-reports/coverage") return json(overrides.coverage ?? COVERAGE)
    if (path === "/daily-reports/stock-estimates") return json(STOCK)
    if (path === "/daily-reports/unordered") return json(overrides.unordered ?? UNORDERED)
    if (path === "/daily-reports/product-processes") return json(overrides.productProcesses ?? PRODUCT_PROCESSES)
    if (path === "/daily-reports/product-processes/103") return json(COMPARISON)
    if (path === "/daily-reports/process-names") return json(["プレス", "曲げ", "溶接", "検査", "研磨"])
    if (path === "/daily-reports/inspection-lot-differences") return json(INSPECTION_LOTS)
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

async function screenshot(page: Page, name: string) {
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" })
  await page.screenshot({ path: `test-results/daily-report-hub/${name}.png` })
}

async function open(page: Page, path: string, overrides?: Parameters<typeof mockApi>[1]) {
  await mockApi(page, overrides)
  await login(page)
  await page.goto(path)
}

test.describe("日報の実績のハブと各ページ（Issue #707）", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 })
  })

  test("ハブ: 前提バナー・作業のキュー・参考", async ({ page }) => {
    await open(page, "/master/daily-reports")
    await expect(page.getByRole("link", { name: "① 日報の製品をつなぐ 3品名" })).toBeVisible({ timeout: 30000 })
    await expect(page.getByRole("link", { name: "② 製品の工程を日報に合わせる 2製品" })).toBeVisible()
    await expect(page.getByRole("link", { name: "③ 日報の実績を受注に引き当てる 3製品" })).toBeVisible()
    await expect(page.getByRole("link", { name: "④ 受注を起票するか作り置きにするか決める 1製品" })).toBeVisible()
    await expect(page.getByRole("region", { name: "先に片付けること" })).toContainText(
      "日報の顧客先のうち2顧客先がアプリに未登録です",
    )
    await expect(page.getByRole("link", { name: "作り置き（推定） 2製品" })).toBeVisible()
    // マスタのタブは1つにまとまり、選択中になる
    await expect(page.getByRole("link", { name: "日報の名寄せ" })).toHaveCount(0)
    await screenshot(page, "hub-1920")
  })

  test("ハブ: 作業が無くなったキューは小さく「済み」と出す", async ({ page }) => {
    await open(page, "/master/daily-reports", {
      names: [unmatched("equipment", "200t 3号機")],
      coverage: { ...COVERAGE, groups: COVERAGE.groups.filter((g) => g.category !== "no_routing_process" && g.category !== "untracked_process") },
      productProcesses: [],
    })
    await expect(page.getByRole("link", { name: "① 日報の製品をつなぐ 済み" })).toBeVisible({ timeout: 30000 })
    await expect(page.getByRole("link", { name: "② 製品の工程を日報に合わせる 済み" })).toBeVisible()
    await expect(page.getByRole("region", { name: "先に片付けること" })).toHaveCount(0)
    await screenshot(page, "hub-done-1920")
  })

  test("前提: 日報の顧客先（バナーから開く）", async ({ page }) => {
    await open(page, "/master/daily-reports")
    await page.getByRole("link", { name: "顧客を選ぶ" }).click({ timeout: 30000 })
    await expect(page).toHaveURL(/\/master\/daily-reports\/customers$/)
    await expect(page.getByRole("heading", { level: 1 })).toContainText("2顧客先")
    // 未登録の顧客先ごとに製品をまとめる（#703）
    const group = page.getByRole("region", { name: "顧客先「見本商事」" })
    await expect(group).toContainText("1品名")
    await expect(group.getByRole("list", { name: "日報の製品" })).toContainText("ブラケット改")
    await expect(page.getByRole("region", { name: "顧客先「テスト工業(株)」" })).toContainText("0品名")
    await expect(page.getByRole("region", { name: "顧客先が空欄", exact: true })).toContainText("試作品")
    await screenshot(page, "customers-1920")
  })

  test("① 日報の製品をつなぐ（ハブから開く）", async ({ page }) => {
    await open(page, "/master/daily-reports")
    await page.getByRole("link", { name: /^① 日報の製品をつなぐ/ }).click({ timeout: 30000 })
    await expect(page).toHaveURL(/\/master\/daily-reports\/products$/)
    await expect(page.getByRole("group", { name: "進み具合" })).toContainText("0 / 3 品名 完了")
    // 先頭の1行だけが開き、残りは閉じている（#792）
    await expect(page.getByRole("region", { name: "「ﾌﾞﾗｹｯﾄA」" })).toBeVisible()
    await expect(page.getByRole("button", { name: /^「.+」を開く$/ })).toContainText(["シャフト B-2", "カバー(C)"])
    await screenshot(page, "products-1920")
  })

  test("② 製品の工程を日報に合わせる", async ({ page }) => {
    await open(page, "/master/daily-reports/processes")
    await expect(page.getByTestId("product-process-row")).toHaveCount(2, { timeout: 30000 })
    await expect(page.getByRole("heading", { level: 1 })).toContainText("2製品")
    await screenshot(page, "processes-1920")
  })

  test("② 製品の工程の比較（一覧から開く、#708 / #716）", async ({ page }) => {
    await open(page, "/master/daily-reports/processes")
    await page.getByTestId("product-process-row").filter({ hasText: "カバーC" }).click({ timeout: 30000 })
    await expect(page).toHaveURL(/\/master\/daily-reports\/processes\/103$/)
    await expect(page.getByRole("heading", { level: 1 })).toContainText("カバーC（DW-103）")
    const press = page.getByRole("listitem", { name: "1 プレス" })
    await expect(press).toContainText("ﾌﾟﾚｽ加工")
    // 左右に並ぶ（工程マスタの工程と、それに結び付く日報の表記が同じ行の高さにある）
    // 日報の表記にも「プレス」があるので、左（工程マスタ）の1つ目を取る
    const left = await press.getByText("プレス", { exact: true }).first().boundingBox()
    const right = await press.getByText("ﾌﾟﾚｽ加工").boundingBox()
    expect(left && right && Math.abs(left.y - right.y) < 8 && right.x > left.x).toBeTruthy()
    // 日報で追うかはチェックの列（#716）
    await expect(page.getByRole("listitem", { name: "2 曲げ" }).getByRole("checkbox", { name: "「曲げ」を日報で追う" })).toBeChecked()
    await expect(page.getByRole("listitem", { name: "3 検査" }).getByRole("checkbox", { name: "「検査」を日報で追う" })).not.toBeChecked()
    // 最終報告日は日報の工程名と別の列で、同じ行の高さに並ぶ
    const pressDate = await press.getByText("2026/11/21").boundingBox()
    expect(pressDate && right && Math.abs(pressDate.y - right.y) < 8 && pressDate.x > right.x + 40).toBeTruthy()
    await expect(page.getByRole("listitem", { name: "溶接" }).getByRole("button", { name: "この製品の工程に足す" })).toBeVisible()
    await screenshot(page, "process-comparison-1920")
    // 工程を選ぶには、この製品の工程マスタの工程だけを出す（#716）
    await page.getByRole("combobox", { name: "「ﾊﾞﾚﾙ研磨」に結び付ける工程を選ぶ" }).click()
    await expect(page.getByRole("option")).toHaveText(["1プレス", "2曲げ", "3検査"])
    await screenshot(page, "process-comparison-picker-1920")
  })

  test("③ 日報の実績を受注に引き当てる（#741）", async ({ page }) => {
    await open(page, "/master/daily-reports/unordered")
    await expect(page.getByRole("heading", { level: 1 })).toContainText("3製品", { timeout: 30000 })
    await expect(page.getByTestId("unordered-row")).toHaveCount(3)
    await expect(page.getByRole("navigation", { name: "区分" }).getByRole("link")).toHaveText([
      "後の受注1",
      "別の顧客1",
      "日報を直してもらう1",
    ])
    await screenshot(page, "unordered-1920")
    await page.getByRole("button", { name: /確かめなくてよい実績/ }).click()
    await expect(page.getByRole("region", { name: "確かめなくてよい実績" }).getByRole("heading", { level: 3 })).toHaveCount(3)
    await screenshot(page, "unordered-references-1920")
    await page.setViewportSize({ width: 1180, height: 820 })
    await screenshot(page, "unordered-1180")
  })

  test("③ 行から受注に引き当てるダイアログ・引き当てた実績（#742）", async ({ page }) => {
    // 工程が多い受注でも、表が切れず警告欄も出ない（#799）
    const nineProcessOrder = candidateOrder({
      processes: [
        "リング抜絞り", "リングフチ切り", "リング中抜き", "リングバレル", "アミ抜絞り",
        "アミ下洗い", "内職", "カシメ加工", "仕上げ洗浄",
      ].map((process_name) => ({ process_name, good_qty: 0, remaining: 2000 })),
    })
    const unordered = {
      ...UNORDERED,
      items: UNORDERED.items.map((item) =>
        item.destination === "allocate_later"
          ? {
              ...item,
              processes: [
                { process_name: "カシメ加工", row_count: 2, qty: 4202 },
                { process_name: "仕上げ", row_count: 2, qty: 700 },
              ],
              candidate_orders: [nineProcessOrder],
            }
          : item.destination === "allocate_other"
            ? {
                ...item,
                candidate_orders: [
                  candidateOrder({ id: 7, order_number: "S-0007", customer_id: 2, customer_name: "テスト精機", quantity: 3000, processes: [{ process_name: "プレス", good_qty: 0, remaining: 3000 }] }),
                  candidateOrder({ id: 8, order_number: "S-0008", customer_id: 3, customer_name: "サンプル工業", desired_deadline: "2027-02-01", quantity: 5000, processes: [{ process_name: "プレス", good_qty: 1000, remaining: 4000 }] }),
                ],
              }
            : item,
      ),
      assignments: [
        {
          id: "u-1",
          order_id: 2040,
          order: candidateOrder({ id: 2040, order_number: "R-2040" }),
          product_id: 101,
          product_name: "ブラケットA",
          product_code: "DW-101",
          customer_id: 1,
          customer_name: "サンプル",
          destination: "allocate_later",
          product_raws: ["ﾌﾞﾗｹｯﾄA"],
          customer_raws: ["サンプル"],
          first_work_date: "2026-10-01",
          last_work_date: "2026-10-12",
          row_count: 3,
          processes: [{ process_name: "プレス", qty: 500, previous_qty: 0 }],
          qty: 500,
          status: "pending",
          created_at: "2026-11-25T01:05:00Z",
          canceled_at: null,
          retarget_orders: [candidateOrder({})],
        },
      ],
    }
    await open(page, "/master/daily-reports/unordered", { unordered })
    await expect(page.getByRole("region", { name: "引き当てた実績" })).toBeVisible({ timeout: 30000 })
    await screenshot(page, "unordered-assigned-1920")
    await page
      .getByRole("region", { name: "引き当てた実績" })
      .screenshot({ path: "test-results/daily-report-hub/unordered-assigned-region.png" })

    // 受注1件でも足りない工程があるので、確認のダイアログを開く。既定のフォーカスは「やめる」
    await page.getByRole("button", { name: "#2047 に引き当てる" }).click()
    const dialog = page.getByRole("dialog")
    await expect(dialog.getByRole("heading", { name: "#2047 に引き当てますか？" })).toBeVisible()
    await expect(dialog.getByRole("button", { name: "やめる" })).toBeFocused()
    await expect(dialog.getByRole("button", { name: "足りないまま引き当てる" })).toBeVisible()
    await expect(dialog.getByRole("list", { name: "足りない工程" })).toHaveCount(0)
    await screenshot(page, "unordered-assign-single-1920")
    await page.setViewportSize({ width: 1180, height: 820 })
    await screenshot(page, "unordered-assign-single-1180")
    // 本文が狭いと引き当て元と引き当て先を上下に並べる
    await page.setViewportSize({ width: 600, height: 820 })
    await screenshot(page, "unordered-assign-single-600")
    await dialog.getByRole("button", { name: "やめる" }).click()

    // 受注が複数なら受注ごとに「引き当てる」を並べる。別の顧客は橙で見比べる（#797）
    await page.setViewportSize({ width: 1180, height: 820 })
    await expect(page.getByRole("button", { name: "S-0007 に引き当てる" })).toBeVisible()
    await expect(page.getByRole("button", { name: "S-0008 に引き当てる" })).toBeVisible()
    await screenshot(page, "unordered-allocate-1180")
    await page.setViewportSize({ width: 600, height: 900 })
    await screenshot(page, "unordered-allocate-600")
  })

  test("④ 受注を起票するか作り置きにするか決める・作り置き（推定）", async ({ page }) => {
    await open(page, "/master/daily-reports/stock")
    await expect(page.getByRole("heading", { level: 1 })).toContainText("1製品", { timeout: 30000 })
    // その製品のまだ受注になっていない内示（#732）
    await expect(page.getByRole("link", { name: "サンプル・2026年12月・600個（受注済み 200個）" })).toHaveAttribute(
      "href",
      "/orders/forecasts/21",
    )
    await expect(page.getByRole("link", { name: "テスト精機・2027年1月〜3月・900個" })).toHaveAttribute(
      "href",
      "/orders/forecasts/22",
    )
    await screenshot(page, "stock-1920")
  })

  test("検査の数が合わないロット（ハブから開く、#820）", async ({ page }) => {
    await open(page, "/master/daily-reports")
    const banner = page.getByRole("region", { name: "検査の数が合わないロット" })
    await banner.getByRole("link", { name: "確かめる" }).click({ timeout: 30000 })
    await expect(page.getByRole("heading", { level: 1 })).toContainText("1ロット", { timeout: 30000 })
    await expect(page.getByText("2611自動検査機結果 65行目")).toBeVisible()
    await screenshot(page, "inspections-1920")
    await page.setViewportSize({ width: 1180, height: 820 })
    await screenshot(page, "inspections-1180")
  })

  test("登録済みの対応付け・対象外（日報の設備）", async ({ page }) => {
    await open(page, "/master/daily-reports/aliases")
    await page.getByRole("tab", { name: "日報の設備" }).click({ timeout: 30000 })
    await expect(page.getByRole("button", { name: "200t 3号機", exact: true })).toBeVisible()
    await screenshot(page, "aliases-equipment-1920")
  })

  test("旧 URL: 照合状況の #routing は②へ、名寄せはハブへ移る", async ({ page }) => {
    await open(page, "/master/daily-report-coverage#routing")
    await expect(page).toHaveURL(/\/master\/daily-reports\/processes$/, { timeout: 30000 })
    await page.goto("/master/daily-report-names")
    await expect(page).toHaveURL(/\/master\/daily-reports$/, { timeout: 30000 })
  })

  test("ハブ・前提・②・製品の工程の比較をタブレット横向き（1180×820）で", async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 820 })
    await open(page, "/master/daily-reports")
    await expect(page.getByRole("link", { name: /^① 日報の製品をつなぐ/ })).toBeVisible({ timeout: 30000 })
    await screenshot(page, "hub-tablet")
    await page.goto("/master/daily-reports/customers")
    await expect(page.getByRole("region", { name: "顧客先「見本商事」" })).toBeVisible({ timeout: 30000 })
    await screenshot(page, "customers-tablet")
    await page.goto("/master/daily-reports/processes")
    await expect(page.getByTestId("product-process-row")).toHaveCount(2, { timeout: 30000 })
    await screenshot(page, "processes-tablet")
    await page.goto("/master/daily-reports/processes/103")
    await expect(page.getByRole("listitem", { name: "1 プレス" })).toBeVisible({ timeout: 30000 })
    await screenshot(page, "process-comparison-tablet")
  })
})

import { beforeEach, describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { toast } from "sonner"
import { render, screen, userEvent, waitFor, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import type { MemberRole } from "@/types/member"
import type { EmailIntakeResult, Order } from "@/types/order"
import OrdersIntakePage from "./page"

vi.mock("sonner", () => ({ toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() } }))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/orders/intake",
}))

function makeOrder(overrides: Partial<Order>): Order {
  return {
    id: 1,
    order_no: "O-1",
    product_id: 1,
    customer_id: 1,
    quantity: 10,
    desired_deadline: "2099-09-30",
    status: "draft",
    customer_certainty: null,
    is_scheduled: false,
    has_no_routings: false,
    source_type: "manual",
    tenant_id: "t1",
    created_at: null,
    updated_at: null,
    ...overrides,
  }
}

function makeEmailResult(overrides: Partial<EmailIntakeResult>): EmailIntakeResult {
  return {
    id: "att-1",
    received_at: new Date().toISOString(),
    customer_id: null,
    customer_name: null,
    original_filename: "order.pdf",
    has_attachment: true,
    content_type: "application/pdf",
    parse_status: "failed_image",
    gmail_message_id: null,
    gmail_url: null,
    signed_url: null,
    created_order_count: 0,
    forecast_count: 0,
    created_order_ids: [],
    parse_log_reasons: [],
    outcome: "failed",
    needs_attention: false,
    empty_draft: false,
    ...overrides,
  }
}

function mockOrders(orders: Order[]): void {
  server.use(http.get(`${API_BASE}/orders`, () => HttpResponse.json(orders)))
}

function mockRole(role: MemberRole): void {
  server.use(
    http.get(`${API_BASE}/tenant/members/me`, () =>
      HttpResponse.json({ user_id: "u-1", email: "member@example.com", full_name: "テスト", role }),
    ),
  )
}

function mockEmailResults(results: EmailIntakeResult[]): void {
  server.use(
    http.get(`${API_BASE}/orders/email-intake-results`, () => HttpResponse.json(results)),
  )
}

/** 区分のカードを押して、その区分の一覧を返す */
async function openCategory(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
): Promise<HTMLElement> {
  await user.click(await screen.findByRole("button", { name: new RegExp(`^${label} \\d+件$`) }))
  return screen.findByRole("region", { name: new RegExp(`^${label}`) })
}

const ordersOfAllCategories: Order[] = [
  makeOrder({ id: 1, order_no: "NO-PRODUCT", product_id: null, has_no_routings: true }),
  makeOrder({ id: 2, order_no: "NO-ROUTING", has_no_routings: true }),
  makeOrder({ id: 3, order_no: "NO-CUSTOMER", customer_id: undefined }),
  makeOrder({ id: 10, order_no: "NO-DEADLINE", desired_deadline: undefined }),
  // 工程が無ければ、顧客が欠けていても工程の登録待ちにだけ入れる
  makeOrder({
    id: 11,
    order_no: "ROUTING-NO-CUSTOMER",
    customer_id: undefined,
    has_no_routings: true,
  }),
  makeOrder({ id: 4, order_no: "UNSIMULATED" }),
  makeOrder({ id: 5, order_no: "SIMULATED", is_scheduled: true, simulated_deadline: "2099-09-20" }),
  makeOrder({
    id: 6,
    order_no: "REPAIR",
    order_type: "repair",
    product_id: null,
    quantity: null,
    has_no_routings: true,
  }),
  makeOrder({ id: 7, order_no: "PENDING", status: "pending_approval", is_scheduled: true }),
  makeOrder({ id: 8, order_no: "CONFIRMED", status: "confirmed", is_scheduled: true }),
  makeOrder({
    id: 9,
    order_no: "REJECTED",
    has_no_routings: true,
    rejection_reason: "納期を確認してください",
  }),
]

describe("OrdersIntakePage（Issue #555 / #654 / #756）", () => {
  beforeEach(() => {
    window.location.hash = ""
    mockRole("order_handler")
    mockEmailResults([])
    vi.mocked(toast.info).mockClear()
  })

  it("下書きを6区分のいずれか1つにだけ入れ、選んだ区分の一覧だけを出す", async () => {
    mockOrders(ordersOfAllCategories)
    const user = userEvent.setup()
    render(<OrdersIntakePage />)

    // 件数カード
    for (const name of [
      "差し戻し 1件",
      "製品を選ぶ 1件",
      "顧客を選ぶ 1件",
      "納期を入力する 1件",
      "承認依頼を送る 3件",
      "工程の登録待ち 2件",
    ]) {
      expect(await screen.findByRole("button", { name })).toBeInTheDocument()
    }

    // 最初は件数のある最初の区分（差し戻し）を出す
    expect(screen.getByRole("button", { name: "差し戻し 1件" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getAllByRole("region")).toHaveLength(1)

    const expected: Record<string, { orderNos: string[]; extraRows: number }> = {
      // 差し戻しは工程が無くても差し戻しに入れる
      差し戻し: { orderNos: ["REJECTED"], extraRows: 0 },
      製品を選ぶ: { orderNos: ["NO-PRODUCT"], extraRows: 0 },
      顧客を選ぶ: { orderNos: ["NO-CUSTOMER"], extraRows: 0 },
      納期を入力する: { orderNos: ["NO-DEADLINE"], extraRows: 0 },
      // 修理等は製品・工程を持たないので製品を選ぶ・工程の登録待ちに入れない
      承認依頼を送る: { orderNos: ["UNSIMULATED", "SIMULATED", "REPAIR"], extraRows: 0 },
      // 製品の見出し行が1行入る
      工程の登録待ち: { orderNos: ["NO-ROUTING", "ROUTING-NO-CUSTOMER"], extraRows: 1 },
    }
    for (const [name, { orderNos, extraRows }] of Object.entries(expected)) {
      const section = await openCategory(user, name)
      // 見出し行を除いた行数が区分の件数と一致する（他の区分の注文が混ざらない）
      expect(within(section).getAllByRole("row")).toHaveLength(orderNos.length + extraRows + 1)
      for (const orderNo of orderNos) {
        expect(within(section).getByText(orderNo)).toBeInTheDocument()
      }
      // 選択中の区分以外の一覧は出さない
      expect(screen.getAllByRole("region")).toHaveLength(1)
    }
    expect(screen.queryByText("PENDING")).not.toBeInTheDocument()
    expect(screen.queryByText("CONFIRMED")).not.toBeInTheDocument()
  })

  it("選んだ区分を URL のハッシュに残し、ハッシュから復元する", async () => {
    mockOrders(ordersOfAllCategories)
    const user = userEvent.setup()
    const { unmount } = render(<OrdersIntakePage />)

    await openCategory(user, "工程の登録待ち")
    expect(window.location.hash).toBe("#waiting_routing")
    unmount()

    render(<OrdersIntakePage />)
    expect(await screen.findByRole("region", { name: /^工程の登録待ち/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "工程の登録待ち 2件" })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
  })

  it("差し戻しが0件なら差し戻しのカードを出さず、ハッシュで指しても件数のある区分を出す", async () => {
    window.location.hash = "#rejected"
    mockOrders(ordersOfAllCategories.filter((o) => o.order_no !== "REJECTED"))
    render(<OrdersIntakePage />)

    expect(await screen.findByRole("region", { name: /^製品を選ぶ/ })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /^差し戻し/ })).toBeNull()
  })

  it("区分ごとに次の操作を出す", async () => {
    mockOrders(ordersOfAllCategories)
    const user = userEvent.setup()
    render(<OrdersIntakePage />)

    const rejected = await screen.findByRole("region", { name: /^差し戻し/ })
    expect(within(rejected).getByRole("button", { name: "編集" })).toBeInTheDocument()
    expect(within(rejected).getByText("納期を確認してください")).toBeInTheDocument()
    expect(within(rejected).queryByRole("checkbox")).toBeNull()

    const needsProduct = await openCategory(user, "製品を選ぶ")
    const noProductRow = within(needsProduct).getByText("NO-PRODUCT").closest("tr")!
    expect(within(noProductRow).getByRole("button", { name: "製品を選ぶ" })).toBeInTheDocument()
    expect(within(noProductRow).getByRole("link", { name: "製品マスタに登録" })).toHaveAttribute(
      "href",
      "/master/products",
    )
    // 製品が無いのでシミュは出さない
    expect(within(needsProduct).queryByRole("button", { name: "シミュレーション実行" })).toBeNull()
    // 一括操作の対象にしない区分には選択欄を出さない
    expect(within(needsProduct).queryByRole("checkbox")).toBeNull()

    for (const [label, orderNo] of [
      ["顧客を選ぶ", "NO-CUSTOMER"],
      ["納期を入力する", "NO-DEADLINE"],
    ]) {
      const section = await openCategory(user, label)
      const row = within(section).getByText(orderNo).closest("tr")!
      expect(within(row).getByRole("button", { name: "編集" })).toBeInTheDocument()
      expect(within(section).queryByRole("checkbox")).toBeNull()
    }

    const ready = await openCategory(user, "承認依頼を送る")
    // 修理等はシミュレーションせず、詳細ページで日付を入力する（Issue #494）
    expect(within(ready).getAllByRole("button", { name: "シミュレーション実行" })).toHaveLength(1)
    expect(within(ready).getByRole("button", { name: "日付を入力" })).toBeInTheDocument()
    expect(within(ready).getByRole("button", { name: "承認依頼を送信" })).toBeInTheDocument()
    expect(
      within(ready).getByRole("checkbox", { name: "承認依頼を送るをすべて選択" }),
    ).toBeInTheDocument()
  })

  it("工程の登録待ちは製品ごとにまとめ、受注担当には工程の登録の操作を出さない", async () => {
    mockOrders([
      makeOrder({ id: 1, order_no: "A-1", product_id: 1, has_no_routings: true }),
      makeOrder({ id: 2, order_no: "B-1", product_id: 2, has_no_routings: true }),
      makeOrder({ id: 3, order_no: "A-2", product_id: 1, has_no_routings: true }),
    ])
    render(<OrdersIntakePage />)

    const section = await screen.findByRole("region", { name: /^工程の登録待ち/ })
    expect(screen.getByRole("button", { name: "工程の登録待ち 3件" })).toHaveTextContent("2製品")
    expect(within(section).getAllByText("社長の工程登録待ち")).toHaveLength(2)
    expect(within(section).queryByRole("link", { name: "製品マスタで工程を登録" })).toBeNull()
    // 同じ製品の注文は同じ見出しの下に並ぶ
    const rows = within(section).getAllByRole("row").map((row) => row.textContent ?? "")
    const indexOf = (text: string) => rows.findIndex((row) => row.includes(text))
    expect(indexOf("A-2")).toBe(indexOf("A-1") + 1)
    expect(within(section).getAllByText(/^注文 \d+件$/).map((el) => el.textContent)).toEqual([
      "注文 2件",
      "注文 1件",
    ])
  })

  it("社長には工程の登録待ちの製品から製品マスタへのリンクを出す", async () => {
    mockRole("president")
    mockOrders([makeOrder({ id: 1, order_no: "A-1", product_id: 7, has_no_routings: true })])
    render(<OrdersIntakePage />)

    const section = await screen.findByRole("region", { name: /^工程の登録待ち/ })
    expect(
      await within(section).findByRole("link", { name: "製品マスタで工程を登録" }),
    ).toHaveAttribute("href", "/master/products?highlight=7")
  })

  it("差し戻された下書きは差し戻しバッジと理由を出す", async () => {
    mockOrders([
      makeOrder({
        id: 5,
        order_no: "REJECTED",
        is_scheduled: true,
        rejection_reason: "納期を確認してください",
      }),
    ])
    render(<OrdersIntakePage />)

    const rejected = await screen.findByRole("region", { name: /^差し戻し/ })
    expect(within(rejected).getByText("REJECTED")).toBeInTheDocument()
    expect(within(rejected).getAllByText("差し戻し").length).toBeGreaterThan(0)
    expect(within(rejected).getByText("納期を確認してください")).toBeInTheDocument()
    // 完成見込みがあるので依頼し直せる
    expect(within(rejected).getByRole("button", { name: "承認依頼を送信" })).toBeInTheDocument()
  })

  it("操作で区分が変わった下書きは、移った先の区分をトーストで知らせる", async () => {
    mockOrders([
      makeOrder({ id: 1, order_no: "A", customer_id: undefined, desired_deadline: undefined }),
      makeOrder({ id: 2, order_no: "B", product_id: null }),
      makeOrder({ id: 3, order_no: "C", is_scheduled: true }),
    ])
    const { queryClient } = render(<OrdersIntakePage />)
    await screen.findByRole("button", { name: "顧客を選ぶ 1件" })
    // 初回の読み込みでは知らせない
    expect(toast.info).not.toHaveBeenCalled()

    // A は顧客を入力して納期へ、B は製品を選んで顧客へ、C は承認依頼で下書きでなくなる
    mockOrders([
      makeOrder({ id: 1, order_no: "A", desired_deadline: undefined }),
      makeOrder({ id: 2, order_no: "B", customer_id: undefined }),
      makeOrder({ id: 3, order_no: "C", status: "pending_approval", is_scheduled: true }),
    ])
    await queryClient.invalidateQueries({ queryKey: ["orders"] })

    await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(2))
    expect(toast.info).toHaveBeenCalledWith("納期を入力する に移りました")
    expect(toast.info).toHaveBeenCalledWith("顧客を選ぶ に移りました")
  })

  it("承認依頼を出した注文は画面から外れる", async () => {
    let orders = [makeOrder({ id: 5, order_no: "SIMULATED", is_scheduled: true })]
    server.use(
      http.get(`${API_BASE}/orders`, () => HttpResponse.json(orders)),
      http.post(`${API_BASE}/orders/5/request-approval`, () => {
        orders = orders.map((o) => ({ ...o, status: "pending_approval" as const }))
        return HttpResponse.json(orders[0])
      }),
    )
    const user = userEvent.setup()
    render(<OrdersIntakePage />)

    await user.click(await screen.findByRole("button", { name: "承認依頼を送信" }))
    await user.click(await screen.findByRole("button", { name: "承認依頼を送信する" }))
    await user.click(await screen.findByRole("button", { name: "閉じる" }))

    await waitFor(() => expect(screen.queryByText("SIMULATED")).not.toBeInTheDocument())
    expect(screen.getByText("確認待ちの下書きはありません")).toBeInTheDocument()
  })

  it("直近7日に起票に失敗したメールの件数と受信メール処理結果へのリンクを出す", async () => {
    mockOrders([])
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
    mockEmailResults([
      makeEmailResult({ id: "a" }),
      makeEmailResult({ id: "b" }),
      makeEmailResult({ id: "c", received_at: eightDaysAgo }),
      makeEmailResult({ id: "d", outcome: "created" }),
    ])
    render(<OrdersIntakePage />)

    const notice = await screen.findByRole("status")
    expect(notice).toHaveTextContent("直近7日に受信したメールのうち2件が起票に失敗しています")
    expect(within(notice).getByRole("link", { name: /受信メール処理結果を見る/ })).toHaveAttribute(
      "href",
      "/orders/email-intake",
    )
  })

  it("起票に失敗したメールが無くても受信メール処理結果へのリンクは置く", async () => {
    mockOrders([])
    render(<OrdersIntakePage />)

    expect(await screen.findByText("確認待ちの下書きはありません")).toBeInTheDocument()
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.getByRole("link", { name: "受信メール処理結果を見る" })).toHaveAttribute(
      "href",
      "/orders/email-intake",
    )
  })

  it("納期超過の下書きの一括送品は社長・プラットフォーム管理者にだけ出す", async () => {
    mockOrders([makeOrder({ id: 4, order_no: "OVERDUE", desired_deadline: "2020-01-01" })])
    mockRole("president")
    const user = userEvent.setup()
    render(<OrdersIntakePage />)

    await user.click(await screen.findByRole("button", { name: "その他の操作" }))
    expect(
      await screen.findByRole("menuitem", { name: "納期超過の下書きを送品済みにする（1件）" }),
    ).toBeInTheDocument()
  })

  it("受注担当には納期超過の下書きの一括送品を出さない", async () => {
    mockOrders([makeOrder({ id: 4, order_no: "OVERDUE", desired_deadline: "2020-01-01" })])
    render(<OrdersIntakePage />)

    await screen.findByText("OVERDUE")
    expect(screen.queryByRole("button", { name: "その他の操作" })).toBeNull()
  })
})

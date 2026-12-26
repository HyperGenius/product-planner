import { beforeEach, describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { toast } from "sonner"
import { fireEvent, render, screen, userEvent, waitFor, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import { FORBIDDEN_UI_TEXT } from "@/test-utils/shipping"
import type { MemberRole } from "@/types/member"
import type {
  OrderLeadTime,
  ProductLeadTimeDetail,
  ProductLeadTimeStat,
  ProductLeadTimeSummary,
} from "@/types/product-lead-time"
import ProductLeadTimePage from "./page"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "1" }),
}))

function summary(overrides: Partial<ProductLeadTimeSummary>): ProductLeadTimeSummary {
  return {
    product_id: 1,
    includes_stock: false,
    basis: "actual",
    days: 24,
    p80_days: 35,
    order_count: 6,
    shipped_count: 2,
    manufactured_count: 4,
    corrected_count: 0,
    stock_order_count: 1,
    routing_days: 40,
    routing_quantity: 1000,
    computed_at: "2026-12-26T00:00:00Z",
    ...overrides,
  }
}

function stat(overrides: Partial<ProductLeadTimeStat>): ProductLeadTimeStat {
  return {
    includes_stock: false,
    segment: "order_to_completion",
    month: null,
    sample_count: 6,
    median_days: 24,
    p80_days: 35,
    min_days: 12,
    max_days: 71,
    stddev_days: 20.5,
    ...overrides,
  }
}

function order(overrides: Partial<OrderLeadTime>): OrderLeadTime {
  return {
    order_id: 5,
    order_no: "O-5",
    quantity: 1000,
    ordered_on: "2026-10-01",
    source: "manufactured",
    completed_on: "2026-10-25",
    first_process_on: "2026-10-20",
    next_process_on: "2026-10-20",
    next_process_name: "カシメ",
    lead_days: 24,
    process_days: 5,
    next_process_days: 19,
    is_stock: false,
    excluded: false,
    corrected_completed_on: null,
    is_pending: false,
    ...overrides,
  }
}

function setup(detail: Partial<ProductLeadTimeDetail> = {}, role: MemberRole = "order_handler") {
  const puts: unknown[] = []
  server.use(
    http.get(`${API_BASE}/products/1/lead-time`, () =>
      HttpResponse.json({
        product_id: 1,
        summaries: [summary({}), summary({ includes_stock: true, days: 22, order_count: 7 })],
        stats: [stat({}), stat({ includes_stock: true, median_days: 22, min_days: 0 })],
        orders: [order({})],
        ...detail,
      }),
    ),
    http.put(`${API_BASE}/products/1/lead-time/orders/5`, async ({ request }) => {
      puts.push(await request.json())
      return new HttpResponse(null, { status: 204 })
    }),
    http.get(`${API_BASE}/tenant/members/me`, () =>
      HttpResponse.json({ user_id: "u-1", email: "m@example.com", full_name: "テスト", role }),
    ),
  )
  render(<ProductLeadTimePage />)
  return puts
}

function figure(label: string): HTMLElement {
  return screen.getByText(label, { selector: "dt" }).parentElement as HTMLElement
}

beforeEach(() => vi.clearAllMocks())

describe("完了までの日数", () => {
  it("代表の日数・計算の種類・工程の積み上げとの差を出す", async () => {
    setup()
    await screen.findByText("真ん中の値", { selector: "dt" })

    expect(figure("真ん中の値")).toHaveTextContent("24日")
    expect(figure("真ん中の値")).toHaveTextContent("送品の実績 2件・製造完了（推定） 4件")
    expect(figure("8割が収まる日数")).toHaveTextContent("35日")
    expect(figure("8割が収まる日数")).toHaveTextContent("12〜71日")
    expect(figure("工程の積み上げ")).toHaveTextContent("−16日")
    expect(screen.getByText(/作り置きの可能性がある注文 1件を除いた日数/)).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent(FORBIDDEN_UI_TEXT)
  })

  it("作り置きを含めた値に切り替える", async () => {
    setup()
    await userEvent.click(await screen.findByRole("switch", { name: "作り置きを含める" }))

    await waitFor(() => expect(figure("真ん中の値")).toHaveTextContent("22日"))
    expect(figure("8割が収まる日数")).toHaveTextContent("0〜71日")
    expect(screen.queryByText(/を除いた日数/)).toBeNull()
  })

  it("5件未満は8割が収まる日数を出さない", async () => {
    setup({
      summaries: [summary({ order_count: 2, p80_days: null, shipped_count: 0 })],
      stats: [stat({ sample_count: 2, p80_days: null, stddev_days: null })],
    })
    await screen.findByText("真ん中の値", { selector: "dt" })

    expect(figure("8割が収まる日数")).toHaveTextContent("－")
    expect(figure("8割が収まる日数")).toHaveTextContent("件数が少ない")
  })

  it.each([
    ["report", "約18日", "日報から推定"],
    ["routing", "約18日", "計算値"],
  ] as const)("実績でない値（%s）は約を付けて種類を出す", async (basis, value, label) => {
    setup({ summaries: [summary({ basis, days: 18, p80_days: null, order_count: 0 })], stats: [] })
    await screen.findByText("真ん中の値", { selector: "dt" })

    expect(figure("真ん中の値")).toHaveTextContent(value)
    expect(figure("真ん中の値")).toHaveTextContent(label)
  })

  it("作り置きらしい注文しか無い製品は日数を出さない", async () => {
    setup({ summaries: [summary({ basis: "stock_only", days: null, p80_days: null })], stats: [] })
    await screen.findByText("真ん中の値", { selector: "dt" })

    expect(figure("真ん中の値")).toHaveTextContent("－")
    expect(figure("真ん中の値")).toHaveTextContent("作り置きのみ")
  })

  it("月ごとの推移を新しい月から並べる", async () => {
    setup({
      stats: [
        stat({}),
        stat({ month: "2026-10-01", median_days: 30 }),
        stat({ month: "2026-11-01", median_days: 21 }),
      ],
    })
    const table = await screen.findByRole("table", { name: "月ごとの推移" })

    const rows = within(table).getAllByRole("row").slice(1)
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("2026年11月"),
      expect.stringContaining("2026年10月"),
    ])
  })

  it("注文を集計から外す。直した完了日は残す", async () => {
    const puts = setup({ orders: [order({ corrected_completed_on: "2026-10-22" })] })
    await userEvent.click(await screen.findByRole("button", { name: "O-5 を集計から外す" }))

    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(puts).toEqual([{ excluded: true, completed_on: "2026-10-22" }])
  })

  it("完了日を直し、元の日付に戻せる", async () => {
    const puts = setup({ orders: [order({ corrected_completed_on: "2026-10-22" })] })
    const user = userEvent.setup()
    await user.click(await screen.findByRole("button", { name: "O-5 の完了日を直す" }))
    fireEvent.change(screen.getByLabelText("完了日"), { target: { value: "2026-10-21" } })
    await user.click(screen.getByRole("button", { name: "保存する" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

    await user.click(screen.getByRole("button", { name: "O-5 の完了日を直す" }))
    await user.click(screen.getByRole("button", { name: "元の日付に戻す" }))

    await waitFor(() => expect(puts).toHaveLength(2))
    expect(puts).toEqual([
      { excluded: false, completed_on: "2026-10-21" },
      { excluded: false, completed_on: null },
    ])
  })

  it("作り置き・反映待ちの印を出し、直せないロールには操作を出さない", async () => {
    setup({ orders: [order({ is_stock: true, is_pending: true })] }, "iso_officer")
    const table = await screen.findByRole("table", { name: "元になった注文" })

    expect(table).toHaveTextContent("作り置きの可能性")
    expect(table).toHaveTextContent("反映待ち")
    expect(within(table).queryByRole("button")).toBeNull()
  })
})

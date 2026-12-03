import { describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { render, screen, userEvent, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import { makeForecast, mockForecasts } from "@/test-utils/forecast"
import ForecastsPage from "./page"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/orders/forecasts",
}))

const bodyRows = () => screen.getAllByRole("row").slice(1)

describe("ForecastsPage", () => {
  it("今月以降の内示を並べ、製品から詳細へ移れる", async () => {
    mockForecasts([
      makeForecast({ id: 1 }),
      makeForecast({
        id: 2,
        customer_name: "顧客B",
        product_id: null,
        product_name: null,
        product_code: null,
        extracted_product_name: "UNKNOWN PART",
        period_start: "2027-01-01",
        period_end: "2027-03-01",
        certainty: "forecast_tentative",
        quantity: null,
        desired_deadline: "2027-01-15",
      }),
      makeForecast({ id: 3, is_past: true, product_name: "過去の製品" }),
    ])
    render(<ForecastsPage />)

    const link = await screen.findByRole("link", { name: "フィルター（FC-1）" })
    expect(link).toHaveAttribute("href", "/orders/forecasts/1")
    const [first, second] = bodyRows()
    expect(within(first).getByText("2026年12月")).toBeInTheDocument()
    expect(within(first).getByText("36,000")).toBeInTheDocument()
    expect(within(second).getByText("2027年1月〜3月")).toBeInTheDocument()
    expect(within(second).getByText("内々示")).toBeInTheDocument()
    expect(within(second).getByText("製品が未登録")).toBeInTheDocument()
    expect(within(second).getByText("1月15日")).toBeInTheDocument()
    expect(screen.queryByText("過去の製品（FC-1）")).not.toBeInTheDocument()
  })

  it("手で直した後に届いた注文書の値を並べる", async () => {
    mockForecasts([
      makeForecast({
        quantity: 30000,
        manually_edited_at: "2026-11-05T00:00:00+00:00",
        pending_document: {
          quantity: 32000,
          desired_deadline: null,
          certainty: "forecast",
          received_at: "2026-11-10T00:00:00+00:00",
        },
      }),
    ])
    render(<ForecastsPage />)

    expect(await screen.findByText("30,000")).toBeInTheDocument()
    expect(screen.getByText("注文書 32,000")).toBeInTheDocument()
  })

  it("結び付いた受注があれば受注済みの数量と状態を出す（Issue #730）", async () => {
    mockForecasts([
      makeForecast({ id: 1, ordered_quantity: 18000, order_state: "partial" }),
      makeForecast({ id: 2, ordered_quantity: 40000, order_state: "ordered" }),
      makeForecast({ id: 3 }),
    ])
    render(<ForecastsPage />)

    await screen.findAllByRole("link", { name: "フィルター（FC-1）" })
    const [partial, ordered, none] = bodyRows()
    expect(within(partial).getByText("18,000")).toBeInTheDocument()
    expect(within(partial).getByText("一部受注")).toBeInTheDocument()
    expect(within(ordered).getByText("受注済み")).toBeInTheDocument()
    expect(within(none).queryByText("未受注")).not.toBeInTheDocument()
  })

  it("表示を切り替えると過去・取り消した内示を出す", async () => {
    mockForecasts([
      makeForecast({ id: 1 }),
      makeForecast({ id: 2, is_past: true, product_name: "過去の製品" }),
      makeForecast({ id: 3, status: "canceled", product_name: "取り消した製品" }),
    ])
    const user = userEvent.setup()
    render(<ForecastsPage />)
    await screen.findByText("フィルター（FC-1）")

    await user.click(screen.getByRole("tab", { name: "過去" }))
    expect(screen.getByText("過去の製品（FC-1）")).toBeInTheDocument()
    expect(screen.queryByText("フィルター（FC-1）")).not.toBeInTheDocument()

    await user.click(screen.getByRole("tab", { name: "取り消し" }))
    expect(screen.getByText("取り消した製品（FC-1）")).toBeInTheDocument()
  })

  it("該当が無ければその旨、取得に失敗したらエラーを出す", async () => {
    mockForecasts([])
    const { unmount } = render(<ForecastsPage />)
    expect(await screen.findByText("該当する内示はありません")).toBeInTheDocument()
    unmount()

    server.use(http.get(`${API_BASE}/forecasts`, () => new HttpResponse(null, { status: 500 })))
    render(<ForecastsPage />)
    expect(await screen.findByText("取得できませんでした")).toBeInTheDocument()
  })
})

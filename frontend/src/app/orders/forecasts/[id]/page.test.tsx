import { describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { render, screen, userEvent, waitFor, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import { makeForecastDetail } from "@/test-utils/forecast"
import { mockRole } from "@/test-utils/shipping"
import type { ForecastDetail } from "@/types/forecast"
import ForecastDetailPage from "./page"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/orders/forecasts/1",
  useParams: () => ({ id: "1" }),
}))

function mockDetail(detail: ForecastDetail): void {
  server.use(http.get(`${API_BASE}/forecasts/1`, () => HttpResponse.json(detail)))
}

const DETAIL = makeForecastDetail({
  desired_deadline: "2026-12-14",
  documents: [
    {
      attachment_id: "a1",
      original_filename: "order.pdf",
      received_at: "2026-11-01T00:00:00+00:00",
      quantity: 36000,
      delivery_date: null,
      signed_url: "https://storage.example.com/order.pdf",
    },
  ],
  events: [
    {
      id: 2,
      kind: "manually_updated",
      before: { quantity: 36000, desired_deadline: null },
      after: { quantity: 30000, desired_deadline: null },
      source_attachment_id: null,
      by_user: true,
      created_at: "2026-11-02T00:00:00+00:00",
    },
    {
      id: 1,
      kind: "created_from_document",
      before: null,
      after: { quantity: 36000, desired_deadline: null, certainty: "forecast" },
      source_attachment_id: "a1",
      by_user: false,
      created_at: "2026-11-01T00:00:00+00:00",
    },
  ],
})

describe("ForecastDetailPage", () => {
  it("内示の値・注文書・履歴を出し、受注にするは初期値付きの受注の作成へ移る", async () => {
    mockRole("order_handler")
    mockDetail(DETAIL)
    render(<ForecastDetailPage />)

    expect(await screen.findByRole("heading", { name: "フィルター（FC-1）" })).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "order.pdf" })).toHaveAttribute(
      "href",
      "https://storage.example.com/order.pdf",
    )
    expect(screen.getByText("手で変更")).toBeInTheDocument()
    expect(screen.getByText("数量 36,000 → 30,000")).toBeInTheDocument()
    expect(screen.getByText("注文書から作成")).toBeInTheDocument()

    const toOrder = await screen.findByRole("link", { name: "受注にする" })
    const url = new URL(toOrder.getAttribute("href") ?? "", "http://localhost")
    expect(url.pathname).toBe("/orders/new")
    expect(Object.fromEntries(url.searchParams)).toEqual({
      customer_id: "7",
      product_id: "100",
      quantity: "36000",
      desired_deadline: "2026-12-14",
      return_to: "/orders/forecasts",
    })
  })

  it("数量・希望納期を直すと両方の値を送る", async () => {
    mockRole("president")
    mockDetail(DETAIL)
    let sent: unknown = null
    server.use(
      http.patch(`${API_BASE}/forecasts/1`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ ...DETAIL, quantity: 30000, desired_deadline: null })
      }),
    )
    const user = userEvent.setup()
    render(<ForecastDetailPage />)

    await user.click(await screen.findByRole("button", { name: "数量・希望納期を直す" }))
    const dialog = await screen.findByRole("dialog")
    const quantity = within(dialog).getByLabelText("数量")
    await user.clear(quantity)
    await user.type(quantity, "30000")
    await user.clear(within(dialog).getByLabelText("希望納期"))
    await user.click(within(dialog).getByRole("button", { name: "保存する" }))

    await waitFor(() => expect(sent).toEqual({ quantity: 30000, desired_deadline: null }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
  })

  it("注文書の新しい値で直すダイアログを開ける", async () => {
    mockRole("order_handler")
    mockDetail({
      ...DETAIL,
      quantity: 30000,
      manually_edited_at: "2026-11-02T00:00:00+00:00",
      pending_document: {
        quantity: 32000,
        desired_deadline: "2026-12-20",
        certainty: "forecast",
        received_at: "2026-11-10T00:00:00+00:00",
      },
    })
    const user = userEvent.setup()
    render(<ForecastDetailPage />)

    await user.click(await screen.findByRole("button", { name: "注文書の値で直す" }))
    const dialog = await screen.findByRole("dialog")
    expect(within(dialog).getByLabelText("数量")).toHaveValue("32000")
    expect(within(dialog).getByLabelText("希望納期")).toHaveValue("2026-12-20")
  })

  it("取り消すと確認の後に取り消しの API を呼ぶ", async () => {
    mockRole("order_handler")
    mockDetail(DETAIL)
    let called = false
    server.use(
      http.post(`${API_BASE}/forecasts/1/cancel`, () => {
        called = true
        return HttpResponse.json({ ...DETAIL, status: "canceled" })
      }),
    )
    const user = userEvent.setup()
    render(<ForecastDetailPage />)

    await user.click(await screen.findByRole("button", { name: "取り消す" }))
    const dialog = await screen.findByRole("alertdialog")
    await user.click(within(dialog).getByRole("button", { name: "取り消す" }))

    await waitFor(() => expect(called).toBe(true))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
  })

  it("取り消した内示は解除だけを出す", async () => {
    mockRole("order_handler")
    mockDetail({ ...DETAIL, status: "canceled" })
    render(<ForecastDetailPage />)

    expect(await screen.findByRole("button", { name: "取り消しを解除する" })).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "受注にする" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "数量・希望納期を直す" })).not.toBeInTheDocument()
  })

  it("直せないロールには操作を出さない", async () => {
    mockRole("iso_officer")
    mockDetail(DETAIL)
    render(<ForecastDetailPage />)

    await screen.findByRole("heading", { name: "フィルター（FC-1）" })
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "取り消す" })).not.toBeInTheDocument(),
    )
    expect(screen.queryByRole("link", { name: "受注にする" })).not.toBeInTheDocument()
  })
})

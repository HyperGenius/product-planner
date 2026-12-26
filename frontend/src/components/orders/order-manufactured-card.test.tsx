import { describe, expect, it } from "vitest"
import { http, HttpResponse } from "msw"
import { render, screen, userEvent, waitFor } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import { FORBIDDEN_UI_TEXT } from "@/test-utils/shipping"
import type { Order } from "@/types/order"
import type { ManufacturedCorrection, OrderManufactured } from "@/types/order-manufactured"
import { OrderManufacturedCard } from "./order-manufactured-card"

function makeOrder(overrides: Partial<Order>): Order {
  return {
    id: 1,
    order_no: "O-1",
    product_id: 1,
    quantity: 100,
    desired_deadline: "2026-12-20",
    status: "manufactured",
    manufactured_on: "2026-12-03",
    customer_certainty: null,
    is_scheduled: true,
    source_type: "manual",
    tenant_id: "t1",
    created_at: null,
    updated_at: null,
    ...overrides,
  }
}

const EVIDENCE: OrderManufactured["evidence"] = {
  inspection_process_name: "外観検査",
  inspection_first_on: "2026-12-02",
  inspection_last_on: "2026-12-03",
  inspection_qty: 100,
  assembly_process_name: "カシメ",
  assembly_on: "2026-12-01",
  assembly_qty: 90,
}

const ORDERS = [
  makeOrder({}),
  makeOrder({ id: 2, order_no: "O-2", status: "in_progress" }),
  makeOrder({ id: 3, order_no: "O-3", status: "confirmed", desired_deadline: "2026-11-30" }),
  makeOrder({ id: 4, order_no: "O-4", status: "in_progress", product_id: 9 }),
  makeOrder({ id: 5, order_no: "O-5", status: "shipped" }),
]

function correction(overrides: Partial<ManufacturedCorrection>): ManufacturedCorrection {
  return {
    id: 7,
    order_id: 1,
    reassigned_order_id: 2,
    manufactured_on: "2026-12-03",
    created_at: "2026-12-04T00:00:00Z",
    ...overrides,
  }
}

function setup(manufactured: Partial<OrderManufactured>, role = "order_handler") {
  server.use(
    http.get(`${API_BASE}/orders/1/manufactured`, () =>
      HttpResponse.json({
        order_id: 1,
        manufactured_on: "2026-12-03",
        evidence: null,
        correction: null,
        ...manufactured,
      }),
    ),
    http.get(`${API_BASE}/orders`, () => HttpResponse.json(ORDERS)),
    http.get(`${API_BASE}/tenant/members/me`, () =>
      HttpResponse.json({ user_id: "u-1", email: "m@example.com", full_name: "テスト", role }),
    ),
  )
}

describe("OrderManufacturedCard", () => {
  it("根拠のカシメ・検査の日と数量を出す", async () => {
    setup({ evidence: EVIDENCE })
    render(<OrderManufacturedCard order={makeOrder({})} />)

    const table = await screen.findByRole("table", { name: "製造完了の根拠" })
    expect(table).toHaveTextContent("カシメ")
    expect(table).toHaveTextContent("90 個")
    expect(table).toHaveTextContent("外観検査")
    expect(table).toHaveTextContent("100 個")
    expect(table.textContent).toMatch(/12.02.*〜.*12.03/)
    expect(document.body).not.toHaveTextContent(FORBIDDEN_UI_TEXT)
  })

  it("同じ製品の生産中・確定済の注文から選んで付け替える", async () => {
    setup({ evidence: EVIDENCE })
    let body: unknown
    server.use(
      http.post(`${API_BASE}/orders/1/manufactured/reject`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ correction_id: 7 })
      }),
    )
    const user = userEvent.setup()
    render(<OrderManufacturedCard order={makeOrder({})} />)

    await user.click(await screen.findByRole("button", { name: "この注文の検査ではない" }))
    await screen.findByRole("radio", { name: /O-2/ })
    // 納期の早い順。別の製品・送品済みの注文は並べない
    expect(screen.getAllByRole("radio").map((r) => r.getAttribute("value"))).toEqual([
      "3",
      "2",
      "none",
    ])
    expect(screen.getByRole("button", { name: "この内容で直す" })).toBeDisabled()

    await user.click(screen.getByRole("radio", { name: /O-2/ }))
    await user.click(screen.getByRole("button", { name: "この内容で直す" }))

    await waitFor(() => expect(body).toEqual({ reassign_to_order_id: 2 }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  })

  it("正しい注文がわからないときは取り消すだけにする", async () => {
    setup({ evidence: EVIDENCE })
    let body: unknown
    server.use(
      http.post(`${API_BASE}/orders/1/manufactured/reject`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ correction_id: 7 })
      }),
    )
    const user = userEvent.setup()
    render(<OrderManufacturedCard order={makeOrder({})} />)

    await user.click(await screen.findByRole("button", { name: "この注文の検査ではない" }))
    await user.click(screen.getByRole("radio", { name: "わからない・一覧に無い" }))
    await user.click(screen.getByRole("button", { name: "この内容で直す" }))

    await waitFor(() => expect(body).toEqual({ reassign_to_order_id: null }))
  })

  it("付け替えた後は、相手の注文と「元に戻す」を出す", async () => {
    setup({ manufactured_on: null, correction: correction({}) })
    let canceled = false
    server.use(
      http.post(`${API_BASE}/orders/1/manufactured/corrections/7/cancel`, () => {
        canceled = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const user = userEvent.setup()
    render(
      <OrderManufacturedCard order={makeOrder({ status: "in_progress", manufactured_on: null })} />,
    )

    expect(await screen.findByRole("link", { name: "O-2" })).toHaveAttribute("href", "/orders/2")
    expect(screen.queryByRole("button", { name: "この注文の検査ではない" })).toBeNull()
    await user.click(await screen.findByRole("button", { name: "元に戻す" }))
    await waitFor(() => expect(canceled).toBe(true))
  })

  it("社長・受注担当以外には直す操作を出さない", async () => {
    setup({ evidence: EVIDENCE, correction: correction({ order_id: 2, reassigned_order_id: 1 }) }, "iso_officer")
    render(<OrderManufacturedCard order={makeOrder({})} />)

    expect(await screen.findByText(/から付け替え済み/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "この注文の検査ではない" })).toBeNull()
    expect(screen.queryByRole("button", { name: "元に戻す" })).toBeNull()
  })
})

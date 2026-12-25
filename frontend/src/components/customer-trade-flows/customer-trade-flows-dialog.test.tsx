import { beforeEach, describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { toast } from "sonner"
import { render, screen, userEvent, waitFor } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import type { CustomerTradeFlow } from "@/types/customer"
import { CustomerTradeFlowsDialog } from "./customer-trade-flows-dialog"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

/** 商流の一覧・登録・削除（Issue #744）。名前はダミー */

const base = { status: "active", tenant_id: "t-1", created_at: "", updated_at: "" }
const CUSTOMERS = [
  { ...base, id: 1, name: "テスト商社" },
  { ...base, id: 2, name: "テスト注文元" },
]
const PRODUCTS = [{ id: 10, name: "テスト製品", code: "X100", is_active: true, has_process: true }]
const FLOW: CustomerTradeFlow = {
  id: "11111111-1111-1111-1111-111111111111",
  product_id: 10,
  product_name: "テスト製品",
  product_code: "X100",
  report_customer_id: 1,
  report_customer_name: "テスト商社",
  order_customer_id: 2,
  order_customer_name: "テスト注文元",
  created_at: "2026-12-25T00:00:00Z",
}

function mockApi({ flows = [] as CustomerTradeFlow[], postStatus = 201 } = {}) {
  const posts: unknown[] = []
  const deletes: string[] = []
  server.use(
    http.get(`${API_BASE}/customers`, () => HttpResponse.json(CUSTOMERS)),
    http.get(`${API_BASE}/products`, () => HttpResponse.json(PRODUCTS)),
    http.get(`${API_BASE}/customer-trade-flows`, () => HttpResponse.json(flows)),
    http.post(`${API_BASE}/customer-trade-flows`, async ({ request }) => {
      posts.push(await request.json())
      return postStatus === 201
        ? HttpResponse.json(FLOW, { status: 201 })
        : HttpResponse.json({ detail: "この商流は登録済みです" }, { status: postStatus })
    }),
    http.delete(`${API_BASE}/customer-trade-flows/:id`, ({ params }) => {
      deletes.push(String(params.id))
      return new HttpResponse(null, { status: 204 })
    }),
  )
  return { posts, deletes }
}

async function select(label: string, option: RegExp) {
  const trigger = await screen.findByRole("combobox", { name: label })
  await waitFor(() => expect(trigger).toBeEnabled())
  await userEvent.click(trigger)
  await userEvent.click(await screen.findByRole("option", { name: option }))
}

const submit = () => userEvent.click(screen.getByRole("button", { name: "登録する" }))

describe("CustomerTradeFlowsDialog", () => {
  beforeEach(() => vi.clearAllMocks())

  it("登録済みの商流を一覧し、削除できる", async () => {
    const { deletes } = mockApi({ flows: [FLOW] })
    render(<CustomerTradeFlowsDialog open onOpenChange={() => {}} />)

    expect(await screen.findByRole("cell", { name: "X100 - テスト製品" })).toBeInTheDocument()
    expect(screen.getByRole("cell", { name: "テスト商社" })).toBeInTheDocument()
    expect(screen.getByRole("cell", { name: "テスト注文元" })).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: /X100 - テスト製品の商流.*を削除/ }))
    await waitFor(() => expect(deletes).toEqual([FLOW.id]))
  })

  it("製品と両方の顧客を選んで登録する", async () => {
    const { posts } = mockApi()
    render(<CustomerTradeFlowsDialog open onOpenChange={() => {}} />)

    await select("製品 *", /テスト製品/)
    await select("日報の顧客先 *", /テスト商社/)
    await select("受注の顧客 *", /テスト注文元/)
    await submit()

    await waitFor(() =>
      expect(posts).toEqual([{ product_id: 10, report_customer_id: 1, order_customer_id: 2 }]),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
  })

  it("未選択・同じ顧客では送らない", async () => {
    const { posts } = mockApi()
    render(<CustomerTradeFlowsDialog open onOpenChange={() => {}} />)

    await submit()
    expect(await screen.findByRole("alert")).toHaveTextContent("選択してください")

    await select("製品 *", /テスト製品/)
    await select("日報の顧客先 *", /テスト商社/)
    await select("受注の顧客 *", /テスト商社/)
    await submit()
    expect(screen.getByRole("alert")).toHaveTextContent("別の顧客")
    expect(posts).toEqual([])
  })

  it("登録済みの組み合わせは欄の近くに出す", async () => {
    mockApi({ postStatus: 409 })
    render(<CustomerTradeFlowsDialog open onOpenChange={() => {}} />)

    await select("製品 *", /テスト製品/)
    await select("日報の顧客先 *", /テスト商社/)
    await select("受注の顧客 *", /テスト注文元/)
    await submit()
    expect(await screen.findByRole("alert")).toHaveTextContent("この商流は登録済みです")
  })
})

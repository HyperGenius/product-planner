import { beforeEach, describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { toast } from "sonner"
import { render, screen, userEvent, waitFor, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import { DAILY_REPORT_FORBIDDEN_UI_TEXT } from "@/test-utils/daily-report"
import type { OrderedProductCandidate, UnmatchedName } from "@/types/daily-report-names"
import { ProductLinkWorkflow } from "./product-link-workflow"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

/** ① 日報の製品をつなぐ（Issue #792）。表記・製品はダミー値 */

function unmatched(overrides: Partial<UnmatchedName>): UnmatchedName {
  return {
    kind: "product",
    raw_text: "ピンA",
    customer_raw: "顧客A社",
    customer_id: 10,
    entry_count: 4,
    last_work_date: "2026-12-01",
    ...overrides,
  }
}

function ordered(overrides: Partial<OrderedProductCandidate>): OrderedProductCandidate {
  return {
    product_id: 100,
    name: "ピン φ6×20",
    code: "PN-6020",
    order_count: 1,
    nearest_deadline: "2026-12-20",
    order_number: "A-001",
    customer_order_no: null,
    quantity: 2000,
    ...overrides,
  }
}

const posts: { path: string; body: Record<string, unknown> }[] = []
const deletes: string[] = []

function mockApi(candidates: Record<number, OrderedProductCandidate[]>) {
  posts.length = 0
  deletes.length = 0
  server.use(
    http.get(`${API_BASE}/daily-reports/customer-ordered-products`, ({ request }) =>
      HttpResponse.json(
        candidates[Number(new URL(request.url).searchParams.get("customer_id"))] ?? [],
      ),
    ),
    http.get(`${API_BASE}/daily-reports/ignored-names`, () => HttpResponse.json([])),
    http.post(`${API_BASE}/daily-reports/*`, async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>
      posts.push({ path: new URL(request.url).pathname, body })
      return HttpResponse.json({ id: "ignored-1", ...body }, { status: 201 })
    }),
    http.get(`${API_BASE}/daily-reports/name-aliases/product`, () =>
      HttpResponse.json([{ id: "alias-1", customer_id: 10, raw_text: "ピンA", product_id: 100 }]),
    ),
    http.delete(`${API_BASE}/products/:productId/aliases/:aliasId`, ({ params }) => {
      deletes.push(`${params.productId}/${params.aliasId}`)
      return HttpResponse.json({})
    }),
    http.delete(`${API_BASE}/daily-reports/ignored-names/:id`, ({ params }) => {
      deletes.push(`ignored/${params.id}`)
      return HttpResponse.json({})
    }),
  )
}

describe("ProductLinkWorkflow", () => {
  beforeEach(() => {
    vi.mocked(toast.error).mockClear()
  })

  it("候補に型番・数量・納期を出し、つなぐと完了行になり元に戻せる", async () => {
    mockApi({ 10: [ordered({})] })
    render(<ProductLinkWorkflow items={[unmatched({})]} />)

    expect(await screen.findByText("PN-6020")).toBeInTheDocument()
    expect(screen.getByText(/数量 2,000/)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(DAILY_REPORT_FORBIDDEN_UI_TEXT)

    await userEvent.click(screen.getByRole("button", { name: "「ピンA」を「ピン φ6×20」につなぐ" }))

    expect(await screen.findByText("→ 「ピン φ6×20」につないだ")).toBeInTheDocument()
    expect(posts[0]).toMatchObject({
      path: "/daily-reports/name-aliases/product",
      body: { raw_text: "ピンA", customer_id: 10, product_id: 100 },
    })
    expect(screen.getByText("1 / 1 品名 完了")).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "「ピンA」を元に戻す" }))

    await waitFor(() => expect(deletes).toEqual(["100/alias-1"]))
    expect(
      await screen.findByRole("button", { name: "「ピンA」を「ピン φ6×20」につなぐ" }),
    ).toBeInTheDocument()
  })

  it("1行だけ開き、完了すると次の行が開く", async () => {
    mockApi({ 10: [ordered({})], 11: [ordered({ product_id: 200, name: "ブッシュ" })] })
    render(
      <ProductLinkWorkflow
        items={[unmatched({}), unmatched({ raw_text: "ブッシュB", customer_id: 11 })]}
      />,
    )

    await screen.findByRole("button", { name: "「ピンA」を「ピン φ6×20」につなぐ" })
    expect(screen.getByRole("button", { name: "「ブッシュB」を開く" })).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "「ピンA」を「ピン φ6×20」につなぐ" }))

    expect(
      await screen.findByRole("button", { name: "「ブッシュB」を「ブッシュ」につなぐ" }),
    ).toBeInTheDocument()
  })

  it("候補がない行は、受注待ち・受注以外の生産・対象外の3択を最初から出す", async () => {
    mockApi({})
    render(<ProductLinkWorkflow items={[unmatched({})]} />)

    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
        "日報の製品名「ピンA」が見つかりませんでした",
      ),
    )
    expect(screen.getByRole("button", { name: /受注以外の生産/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /対象外/ })).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: /受注待ち/ }))

    expect(await screen.findByText("→ 受注待ちにした")).toBeInTheDocument()
    expect(posts[0]).toMatchObject({
      path: "/daily-reports/ignored-names",
      body: {
        kind: "product",
        raw_text: "ピンA",
        customer_raw: "顧客A社",
        reason: "awaiting_order",
      },
    })

    await userEvent.click(screen.getByRole("button", { name: "「ピンA」を元に戻す" }))
    await waitFor(() => expect(deletes).toEqual(["ignored/ignored-1"]))
  })

  it("受注以外の生産で製品を登録したら、受注以外の生産の印を付ける。元に戻すと別名と印を外す（#794）", async () => {
    mockApi({})
    const productPosts: unknown[] = []
    server.use(
      http.get(`${API_BASE}/products/similar`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/products`, async ({ request }) => {
        productPosts.push(await request.json())
        return HttpResponse.json({ id: 500, name: "ピンA", code: "PN-1" }, { status: 201 })
      }),
      http.delete(`${API_BASE}/daily-reports/unordered/non-order-products/:id`, ({ params }) => {
        deletes.push(`non-order/${params.id}`)
        return new HttpResponse(null, { status: 204 })
      }),
    )
    render(<ProductLinkWorkflow items={[unmatched({})]} />)

    await userEvent.click(await screen.findByRole("button", { name: /受注以外の生産/ }))
    const dialog = await screen.findByRole("dialog")
    await userEvent.clear(within(dialog).getByLabelText("図番 *"))
    await userEvent.type(within(dialog).getByLabelText("図番 *"), "PN-1")
    await userEvent.click(within(dialog).getByRole("button", { name: "登録してつなぐ" }))

    expect(await screen.findByText(/を登録してつないだ/)).toBeInTheDocument()
    expect(productPosts).toHaveLength(1)
    expect(posts.map((p) => p.path)).toEqual([
      "/daily-reports/name-aliases/product",
      "/daily-reports/unordered/non-order-products",
    ])
    expect(posts[1].body).toEqual({ product_id: 500 })

    await userEvent.click(screen.getByRole("button", { name: "「ピンA」を元に戻す" }))
    await waitFor(() => expect(deletes).toEqual(["100/alias-1", "non-order/ignored-1"]))
  })

  it("他の製品を探すで製品名・型番を絞ってつなげる", async () => {
    mockApi({ 10: [ordered({})] })
    server.use(
      http.get(`${API_BASE}/products`, () =>
        HttpResponse.json([
          { id: 300, name: "カラー φ8", code: "CL-0008", is_active: true },
          { id: 301, name: "ワッシャ", code: "WS-1", is_active: true },
        ]),
      ),
    )
    render(<ProductLinkWorkflow items={[unmatched({})]} />)

    await userEvent.click(await screen.findByRole("button", { name: "他の製品を探す" }))
    await userEvent.type(screen.getByRole("searchbox", { name: "製品を検索" }), "cl-00")

    await userEvent.click(
      await screen.findByRole("button", { name: "「ピンA」を「カラー φ8」につなぐ" }),
    )

    await waitFor(() => expect(posts[0]?.body).toMatchObject({ product_id: 300 }))
    expect(screen.queryByRole("button", { name: /ワッシャ/ })).not.toBeInTheDocument()
  })
})

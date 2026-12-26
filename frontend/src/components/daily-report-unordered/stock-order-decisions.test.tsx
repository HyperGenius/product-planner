import { beforeEach, describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { toast } from "sonner"
import { render, screen, userEvent, waitFor, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import { DAILY_REPORT_FORBIDDEN_UI_TEXT, unorderedGroup } from "@/test-utils/daily-report"
import { useDailyReportWorklist } from "@/hooks/use-daily-report-worklist"
import type { DailyReportCoverage } from "@/types/daily-report-progress"
import type {
  DailyReportUnordered,
  NonOrderMark,
  UnorderedGroup,
  UnorderedReviewInput,
  UnorderedReviewRecord,
} from "@/types/daily-report-unordered"
import { NON_ORDER_LABEL, STOCK_REVIEWED_LABEL, StockOrderDecisions } from "./stock-order-decisions"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

/**
 * 作り置きのページの「受注を起票するか作り置きにするか決める」（④、Issue #794）。
 * 製品・顧客はダミー値（実データを含めない）
 */

const EMPTY_COVERAGE: DailyReportCoverage = {
  computed_at: null,
  since: null,
  summary: {
    total_qty: 0,
    allocated_qty: 0,
    unallocated_qty: 0,
    unmatched_rows: 0,
    unmatched_qty: 0,
    unallocated: [],
  },
  groups: [],
}

function Harness({ canEdit = true }: { canEdit?: boolean }) {
  const { worklist, unordered } = useDailyReportWorklist(3)
  if (!unordered.data) return null
  return (
    <StockOrderDecisions
      groups={worklist.stockOrders}
      reviewed={unordered.data.reviewed}
      nonOrder={worklist.reference.nonOrder}
      nonOrderMarks={unordered.data.non_order_marks}
      canEdit={canEdit}
    />
  )
}

/** 作り置きとして扱ったら行を「作り置きとして扱った実績」に移し、取り消したら戻す */
function mockReviewApi(items: UnorderedGroup[], marks: NonOrderMark[] = []) {
  const state: DailyReportUnordered = {
    computed_at: "2026-12-06T05:00:00Z",
    since: "2026-10-01",
    items,
    assignments: [],
    reviewed: [],
    non_order_marks: marks,
  }
  const posts: unknown[] = []
  const deletes: string[] = []
  const markDeletes: string[] = []
  server.use(
    http.get(`${API_BASE}/daily-reports/unordered`, () => HttpResponse.json(state)),
    // useDailyReportWorklist() がまとめて引く、④では使わないもの
    http.get(`${API_BASE}/daily-reports/unmatched-names`, () => HttpResponse.json([])),
    http.get(`${API_BASE}/daily-reports/coverage`, () => HttpResponse.json(EMPTY_COVERAGE)),
    http.get(`${API_BASE}/daily-reports/stock-estimates`, () =>
      HttpResponse.json({ computed_at: null, items: [], feedback: [] }),
    ),
    http.post(`${API_BASE}/daily-reports/unordered/reviews`, async ({ request }) => {
      const body = (await request.json()) as UnorderedReviewInput
      posts.push(body)
      const record: UnorderedReviewRecord = {
        id: "r-1",
        kind: body.kind,
        qty: 120,
        recorded_at: "2026-12-06T05:10:00Z",
      }
      const group = state.items.find((g) => g.product_id === body.product_id)!
      state.items = state.items.filter((g) => g !== group)
      state.reviewed = [{ ...group, review: record }]
      return HttpResponse.json(record, { status: 201 })
    }),
    http.delete(`${API_BASE}/daily-reports/unordered/reviews/:id`, ({ params }) => {
      deletes.push(String(params.id))
      state.items = items
      state.reviewed = []
      return new HttpResponse(null, { status: 204 })
    }),
    http.delete(`${API_BASE}/daily-reports/unordered/non-order-products/:id`, ({ params }) => {
      markDeletes.push(String(params.id))
      state.items = items.map((g) => ({ ...g, destination: "register" as const }))
      state.non_order_marks = []
      return new HttpResponse(null, { status: 204 })
    }),
  )
  return { posts, deletes, markDeletes }
}

const NO_ORDER = unorderedGroup({
  product_id: 5,
  product_name: "テスト製品E",
  customer_id: null,
  customer_name: null,
  destination: "register",
  qty: 120,
  customer_raws: [],
})

const EXCEEDED = unorderedGroup({
  product_id: 6,
  product_name: "テスト製品F",
  destination: "register",
  qty: 300,
  open_order_count: 1,
  open_order_quantity: 2000,
})

const NON_ORDER = unorderedGroup({
  product_id: 7,
  product_name: "テスト製品G",
  destination: "ref_non_order",
  qty: 50,
})

beforeEach(() => {
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

describe("④ 受注を起票するか作り置きにするか決める (Issue #794)", () => {
  it("受注の無い製品の行は「作り置きとして扱う」で記録し、行は「作り置きとして扱った実績」に移る。トーストの「元に戻す」で戻る", async () => {
    const api = mockReviewApi([NO_ORDER])
    render(<Harness />)

    expect(await screen.findByRole("link", { name: "受注を起票する" })).toBeInTheDocument()
    await userEvent.click(await screen.findByRole("button", { name: "作り置きとして扱う" }))

    await waitFor(() =>
      expect(api.posts).toEqual([{ product_id: 5, customer_id: null, kind: "speculative" }]),
    )
    const section = await screen.findByRole("region", { name: STOCK_REVIEWED_LABEL })
    const [row] = within(section).getAllByTestId("unordered-review")
    expect(within(row).getByText("作り置きとして扱った")).toBeInTheDocument()
    expect(row.textContent).toContain("テスト製品E")
    expect(screen.queryAllByTestId("unordered-row")).toHaveLength(0)
    expect(section.textContent).not.toMatch(DAILY_REPORT_FORBIDDEN_UI_TEXT)

    const [message, options] = vi.mocked(toast.success).mock.calls[0]
    expect(message).toBe("作り置きとして扱いました")
    const action = (options as { action: { label: string; onClick: () => void } }).action
    expect(action.label).toBe("元に戻す")
    action.onClick()
    await waitFor(() => expect(api.deletes).toEqual(["r-1"]))
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith("元に戻しました"))
    expect(await screen.findByRole("button", { name: "作り置きとして扱う" })).toBeInTheDocument()
  })

  it("受注を作り終えた後に作った行も「作り置きとして扱う」。記録した行は「取り消す」で戻る", async () => {
    const api = mockReviewApi([EXCEEDED])
    render(<Harness />)

    await userEvent.click(await screen.findByRole("button", { name: "作り置きとして扱う" }))
    await waitFor(() =>
      expect(api.posts).toEqual([{ product_id: 6, customer_id: 10, kind: "spare" }]),
    )

    const section = await screen.findByRole("region", { name: STOCK_REVIEWED_LABEL })
    await userEvent.click(within(section).getByRole("button", { name: "取り消す" }))
    await waitFor(() => expect(api.deletes).toEqual(["r-1"]))
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith("取り消しました"))
    expect(await screen.findByRole("button", { name: "作り置きとして扱う" })).toBeInTheDocument()
  })

  it("記録した後に数量が増えた行は、前の記録を添えて決める一覧に出る", async () => {
    mockReviewApi([
      {
        ...EXCEEDED,
        review: { id: "r-1", kind: "spare", qty: 200, recorded_at: "2026-12-06T05:00:00Z" },
      },
    ])
    render(<Harness />)

    const [row] = await screen.findAllByTestId("unordered-row")
    expect(row.textContent).toContain("12/6 に 200個 を作り置きとして扱いました")
  })

  it("引き当てられないロールには記録のボタンを出さない", async () => {
    mockReviewApi([NO_ORDER])
    render(<Harness canEdit={false} />)

    expect(await screen.findByRole("link", { name: "受注を起票する" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "作り置きとして扱う" })).not.toBeInTheDocument()
  })

  it("決める行が無ければその旨を出す", async () => {
    mockReviewApi([])
    render(<Harness />)

    expect(await screen.findByText("決める製造はありません")).toBeInTheDocument()
  })

  it("受注以外の生産の製品の行は決める一覧に出さず、畳んだ欄に置き、取り消すと戻す", async () => {
    const api = mockReviewApi([NON_ORDER], [{ id: "m-1", product_id: 7 }])
    render(<Harness />)

    expect(await screen.findByText("決める製造はありません")).toBeInTheDocument()
    expect(screen.queryAllByTestId("unordered-row")).toHaveLength(0)
    await userEvent.click(await screen.findByRole("button", { name: new RegExp(NON_ORDER_LABEL) }))
    const [row] = await screen.findAllByTestId("non-order-row")
    expect(row.textContent).toContain("テスト製品G")
    expect(row.textContent).not.toMatch(DAILY_REPORT_FORBIDDEN_UI_TEXT)

    await userEvent.click(within(row).getByRole("button", { name: "取り消す" }))
    await waitFor(() => expect(api.markDeletes).toEqual(["m-1"]))
    await waitFor(() => expect(screen.getAllByTestId("unordered-row")).toHaveLength(1))
  })
})

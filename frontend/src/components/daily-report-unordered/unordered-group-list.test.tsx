import { beforeEach, describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { toast } from "sonner"
import { render, screen, userEvent, waitFor, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import {
  DAILY_REPORT_FORBIDDEN_UI_TEXT,
  unorderedCandidateOrder,
  unorderedGroup,
} from "@/test-utils/daily-report"
import { useDailyReportUnordered } from "@/hooks/use-daily-report-unordered"
import type {
  DailyReportUnordered,
  UnorderedAssignment,
  UnorderedGroup,
  UnorderedReviewInput,
  UnorderedReviewRecord,
} from "@/types/daily-report-unordered"
import { UNORDERED_ASSIGNED_LABEL, UnorderedGroupList } from "./unordered-group-list"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

/**
 * ③の行から受注に引き当てる（Issue #742）。製品・顧客・注文番号はダミー値（実データを含めない）
 */

const ORDER_2047 = unorderedCandidateOrder({
  id: 2047,
  order_number: null,
  product_name: "テスト製品A",
  product_code: "P-001",
  customer_id: 10,
  customer_name: "顧客A",
  quantity: 2000,
  processes: [
    { process_name: "カシメ加工", good_qty: 1200, remaining: 800 },
    { process_name: "仕上げ", good_qty: 1200, remaining: 800 },
  ],
})

const LATER = unorderedGroup({
  product_id: 1,
  product_name: "テスト製品A",
  product_code: "P-001",
  customer_id: 10,
  customer_name: "顧客A",
  destination: "allocate_later",
  row_count: 4,
  qty: 4202,
  first_work_date: "2026-10-15",
  last_work_date: "2026-11-18",
  processes: [
    { process_name: "カシメ加工", row_count: 2, qty: 4202 },
    { process_name: "仕上げ", row_count: 2, qty: 700 },
  ],
  product_raws: ["ピンA 作り置き"],
  customer_raws: ["顧客A社"],
  candidate_orders: [ORDER_2047],
})

const OTHER = unorderedGroup({
  product_id: 2,
  product_name: "テスト製品B",
  customer_id: 10,
  customer_name: "顧客A",
  destination: "allocate_other",
  qty: 900,
  processes: [{ process_name: "プレス", row_count: 1, qty: 900 }],
  product_raws: ["ピンB"],
  customer_raws: ["顧客A社"],
  candidate_orders: [
    unorderedCandidateOrder({
      id: 77,
      order_number: "A-77",
      customer_id: 20,
      customer_name: "顧客B",
      desired_deadline: "2026-12-10",
      quantity: 500,
      processes: [{ process_name: "プレス", good_qty: 0, remaining: 500 }],
    }),
    unorderedCandidateOrder({
      id: 78,
      order_number: "A-78",
      customer_id: 30,
      customer_name: "顧客C",
      desired_deadline: "2026-12-20",
      quantity: 1000,
      processes: [{ process_name: "プレス", good_qty: 0, remaining: 1000 }],
    }),
  ],
})

function assignment(overrides: Partial<UnorderedAssignment> = {}): UnorderedAssignment {
  return {
    id: "u-1",
    order_id: 2047,
    order: ORDER_2047,
    product_id: 1,
    product_name: "テスト製品A",
    product_code: "P-001",
    customer_id: 10,
    customer_name: "顧客A",
    destination: "allocate_later",
    product_raws: ["ピンA 作り置き"],
    customer_raws: ["顧客A社"],
    first_work_date: "2026-10-15",
    last_work_date: "2026-11-18",
    row_count: 4,
    processes: [{ process_name: "カシメ加工", qty: 800, previous_qty: 0 }],
    qty: 800,
    status: "pending",
    created_at: "2026-12-06T05:05:00Z",
    canceled_at: null,
    retarget_orders: [],
    ...overrides,
  }
}

/** ページと同じく `GET /daily-reports/unordered` から一覧を描く */
function Harness() {
  const { data } = useDailyReportUnordered(3)
  if (!data) return null
  return (
    <UnorderedGroupList
      groups={data.items}
      references={[]}
      assignments={data.assignments}
      reviewed={data.reviewed}
    />
  )
}

/** ③の API。引き当てたら行を消して「引き当てた実績」に移し、取り消したら戻す */
function mockApi({
  items = [LATER],
  assignments = [],
  postStatus = 201,
}: {
  items?: UnorderedGroup[]
  assignments?: UnorderedAssignment[]
  postStatus?: number
} = {}) {
  const state: DailyReportUnordered = {
    computed_at: "2026-12-06T05:00:00Z",
    since: "2026-10-01",
    items,
    assignments,
    reviewed: [],
  }
  const posts: unknown[] = []
  const deletes: string[] = []
  const retargets: { id: string; body: unknown }[] = []
  server.use(
    http.get(`${API_BASE}/daily-reports/unordered`, () => HttpResponse.json(state)),
    http.post(`${API_BASE}/daily-reports/unordered/assignments`, async ({ request }) => {
      const body = (await request.json()) as { product_id: number }
      posts.push(body)
      if (postStatus !== 201) {
        return HttpResponse.json(
          { detail: "この実績はもう引き当てられません。画面を更新してください" },
          { status: postStatus },
        )
      }
      state.items = state.items.filter((g) => g.product_id !== body.product_id)
      state.assignments = [assignment()]
      return HttpResponse.json(
        { id: "u-1", order_id: 2047, processes: assignment().processes },
        { status: 201 },
      )
    }),
    http.delete(`${API_BASE}/daily-reports/unordered/assignments/:id`, ({ params }) => {
      deletes.push(String(params.id))
      state.items = items
      state.assignments = []
      return HttpResponse.json({ id: params.id, order_id: 2047, processes: [] })
    }),
    http.post(
      `${API_BASE}/daily-reports/unordered/assignments/:id/retarget`,
      async ({ params, request }) => {
        retargets.push({ id: String(params.id), body: await request.json() })
        return HttpResponse.json({ id: "u-2", order_id: 77, processes: [] })
      },
    ),
  )
  return { posts, deletes, retargets }
}

function mockRole(role: string) {
  server.use(
    http.get(`${API_BASE}/tenant/members/me`, () =>
      HttpResponse.json({ user_id: "u1", tenant_id: "tenant-1", role }),
    ),
  )
}

beforeEach(() => {
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
  mockRole("order_handler")
})

describe("③の行から受注に引き当てる (Issue #742)", () => {
  it("受注が1件なら確認して引き当て、行は「引き当てた・確かめた実績」に移る。トーストの「元に戻す」で取り消す", async () => {
    const api = mockApi()
    render(<Harness />)

    await userEvent.click(await screen.findByRole("button", { name: "#2047 に引き当てる" }))
    const dialog = await screen.findByRole("dialog")
    expect(
      within(dialog).getByRole("heading", { name: "#2047 に引き当てますか？" }),
    ).toBeInTheDocument()
    // 受注を選ぶ表は出さない
    expect(within(dialog).queryByRole("table", { name: "引き当てる受注" })).not.toBeInTheDocument()

    // 日報の表記と受注のマスタを、製品・顧客の行にそろえて並べる
    expect(within(dialog).getByTestId("comparison-製品").textContent).toContain("ピンA 作り置き")
    expect(within(dialog).getByTestId("comparison-製品").textContent).toContain(
      "テスト製品A（P-001）",
    )
    expect(within(dialog).getByTestId("comparison-顧客").textContent).toContain("顧客A社")
    expect(within(dialog).getByTestId("comparison-顧客").textContent).toContain("顧客A")
    // 同じ顧客の後の受注なので顧客の行は目立たせない
    expect(within(dialog).getByTestId("comparison-顧客")).not.toHaveAttribute("data-highlight")
    expect(within(dialog).getByTestId("comparison-番号").textContent).toContain("日報 4 行")

    // 工程ごとの前 → 後
    const changes = within(dialog).getByRole("table", { name: "引き当ての前後" })
    const [, kashime, shiage] = within(changes).getAllByRole("row")
    expect(kashime.textContent).toContain("1,200 / 2,000")
    expect(kashime.textContent).toContain("2,000 / 2,000")
    expect(kashime.textContent).toContain("4,202")
    expect(kashime.textContent).toContain("3,402")
    expect(shiage.textContent).toContain("1,900 / 2,000")

    // 仕上げは受注数に届かないので警告し、確定ボタンの文言を変え、既定のフォーカスは「やめる」
    expect(within(dialog).getByRole("list", { name: "足りない工程" }).textContent).toBe(
      "仕上げがあと 100個 足りません",
    )
    expect(within(dialog).getByRole("button", { name: "やめる" })).toHaveFocus()
    expect(dialog.textContent).not.toMatch(DAILY_REPORT_FORBIDDEN_UI_TEXT)

    await userEvent.click(within(dialog).getByRole("button", { name: "足りないまま引き当てる" }))

    await waitFor(() =>
      expect(api.posts).toEqual([
        { order_id: 2047, product_id: 1, customer_id: 10, destination: "allocate_later" },
      ]),
    )
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "#2047 に引き当てる" })).not.toBeInTheDocument(),
    )
    const assigned = await screen.findByRole("region", { name: UNORDERED_ASSIGNED_LABEL })
    expect(within(assigned).getByText("反映待ち")).toBeInTheDocument()

    const [message, options] = vi.mocked(toast.success).mock.calls[0]
    expect(message).toBe("#2047 に引き当てました")
    const action = (options as { action: { label: string; onClick: () => void } }).action
    expect(action.label).toBe("元に戻す")
    action.onClick()
    await waitFor(() => expect(api.deletes).toEqual(["u-1"]))
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith("元に戻しました"))
    expect(await screen.findByRole("button", { name: "#2047 に引き当てる" })).toBeInTheDocument()
  })

  it("受注が複数なら選んで引き当てる。選び直すと前後の数を出し直し、別の顧客は顧客の行を目立たせる", async () => {
    const api = mockApi({ items: [OTHER] })
    render(<Harness />)

    await userEvent.click(await screen.findByRole("button", { name: "引き当てる受注を選ぶ" }))
    const dialog = await screen.findByRole("dialog")
    expect(
      within(dialog).getByRole("heading", { name: "引き当てる受注を選ぶ" }),
    ).toBeInTheDocument()
    // 最初の受注（希望納期の早い順）を選んだ状態で開く
    expect(within(dialog).getByRole("radio", { name: "A-77" })).toBeChecked()
    expect(within(dialog).getByTestId("comparison-顧客")).toHaveAttribute("data-highlight", "true")
    const changes = () => within(dialog).getByRole("table", { name: "引き当ての前後" })
    expect(changes().textContent).toContain("500 / 500")
    expect(changes().textContent).toContain("400")
    // 足りる受注は通常の文言で、警告を出さない
    expect(within(dialog).queryByRole("list", { name: "足りない工程" })).not.toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole("radio", { name: "A-78" }))
    expect(changes().textContent).toContain("900 / 1,000")
    expect(within(dialog).getByRole("list", { name: "足りない工程" }).textContent).toBe(
      "プレスがあと 100個 足りません",
    )

    await userEvent.click(within(dialog).getByRole("button", { name: "足りないまま引き当てる" }))
    await waitFor(() =>
      expect(api.posts).toEqual([
        { order_id: 78, product_id: 2, customer_id: 10, destination: "allocate_other" },
      ]),
    )
  })

  it("失敗したらダイアログを開いたままトーストで知らせる", async () => {
    mockApi({ postStatus: 409 })
    render(<Harness />)

    await userEvent.click(await screen.findByRole("button", { name: "#2047 に引き当てる" }))
    const dialog = await screen.findByRole("dialog")
    await userEvent.click(within(dialog).getByRole("button", { name: "足りないまま引き当てる" }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "この実績はもう引き当てられません。画面を更新してください",
      ),
    )
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("引き当てられないロールには操作を出さない", async () => {
    mockRole("iso_officer")
    mockApi({ assignments: [assignment()] })
    render(<Harness />)

    await screen.findByRole("region", { name: UNORDERED_ASSIGNED_LABEL })
    // ロールを読み終えるまで待つ
    await waitFor(() =>
      expect(screen.getAllByText("テスト製品A（P-001）").length).toBeGreaterThan(0),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      screen.queryByRole("button", {
        name: /^(#2047 に引き当てる|引き当てる受注を選ぶ|取り消す|引き当て先を変える)$/,
      }),
    ).not.toBeInTheDocument()
  })
})

describe("引き当てた・確かめた実績 (Issue #742)", () => {
  it("取り消すと引き当てる前に戻る", async () => {
    const api = mockApi({ items: [], assignments: [assignment()] })
    render(<Harness />)

    const assigned = await screen.findByRole("region", { name: UNORDERED_ASSIGNED_LABEL })
    expect(within(assigned).getByRole("link", { name: "#2047" })).toHaveAttribute(
      "href",
      "/orders/2047",
    )
    await userEvent.click(await within(assigned).findByRole("button", { name: "取り消す" }))

    await waitFor(() => expect(api.deletes).toEqual(["u-1"]))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("引き当てを取り消しました"))
  })

  it("引き当て先を変える", async () => {
    const other = unorderedCandidateOrder({
      id: 77,
      order_number: "A-77",
      customer_id: 20,
      customer_name: "顧客B",
      quantity: 2000,
      processes: [{ process_name: "カシメ加工", good_qty: 0, remaining: 2000 }],
    })
    const api = mockApi({ items: [], assignments: [assignment({ retarget_orders: [other] })] })
    render(<Harness />)

    const assigned = await screen.findByRole("region", { name: UNORDERED_ASSIGNED_LABEL })
    await userEvent.click(
      await within(assigned).findByRole("button", { name: "引き当て先を変える" }),
    )
    const dialog = await screen.findByRole("dialog")
    expect(
      within(dialog).getByRole("heading", { name: "A-77 に引き当て先を変えますか？" }),
    ).toBeInTheDocument()
    expect(within(dialog).getByTestId("comparison-顧客")).toHaveAttribute("data-highlight", "true")
    await userEvent.click(within(dialog).getByRole("button", { name: "足りないまま引き当てる" }))

    await waitFor(() => expect(api.retargets).toEqual([{ id: "u-1", body: { order_id: 77 } }]))
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("引き当て先を A-77 に変えました"),
    )
  })

  it("反映済みの引き当てを取り消したものは操作を出さない", async () => {
    mockApi({ items: [], assignments: [assignment({ status: "cancel_pending" })] })
    render(<Harness />)

    const assigned = await screen.findByRole("region", { name: UNORDERED_ASSIGNED_LABEL })
    expect(within(assigned).getByText("取り消し・反映待ち")).toBeInTheDocument()
    expect(within(assigned).queryByRole("button", { name: "取り消す" })).not.toBeInTheDocument()
  })
})

describe("③から作った受注への引き当てを確かめる (Issue #743)", () => {
  const CREATED = unorderedCandidateOrder({
    id: 99,
    customer_id: 10,
    order_date: "2026-12-06",
    quantity: 4202,
    processes: [{ process_name: "カシメ加工", good_qty: 0, remaining: 4202 }],
  })
  const WITH_CREATED = { ...LATER, candidate_orders: [ORDER_2047, CREATED] }

  function CreatedHarness({
    createdOrderId,
    onSeen,
  }: {
    createdOrderId: number | null
    onSeen: () => void
  }) {
    const { data } = useDailyReportUnordered(3)
    if (!data) return null
    return (
      <UnorderedGroupList
        groups={data.items}
        references={[]}
        assignments={data.assignments}
        createdOrderId={createdOrderId}
        onCreatedOrderSeen={onSeen}
      />
    )
  }

  it("作った受注だけを確かめて引き当てる", async () => {
    const api = mockApi({ items: [WITH_CREATED] })
    const onSeen = vi.fn()
    render(<CreatedHarness createdOrderId={99} onSeen={onSeen} />)

    const dialog = await screen.findByRole("dialog")
    expect(
      within(dialog).getByRole("heading", { name: "#99 に引き当てますか？" }),
    ).toBeInTheDocument()
    expect(onSeen).toHaveBeenCalled()

    await userEvent.click(within(dialog).getByRole("button", { name: "引き当てる" }))
    await waitFor(() =>
      expect(api.posts).toEqual([
        { order_id: 99, product_id: 1, customer_id: 10, destination: "allocate_later" },
      ]),
    )
  })

  it("引き当てられないロールには確認を出さない", async () => {
    mockRole("iso_officer")
    mockApi({ items: [WITH_CREATED] })
    const onSeen = vi.fn()
    render(<CreatedHarness createdOrderId={99} onSeen={onSeen} />)

    await waitFor(() => expect(onSeen).toHaveBeenCalled())
    expect(screen.queryByRole("dialog")).toBeNull()
  })
})

/** 確かめた結果の API（Issue #745）。記録したら行を「引き当てた・確かめた実績」に移し、取り消したら戻す */
function mockReviewApi(items: UnorderedGroup[]) {
  const state: DailyReportUnordered = {
    computed_at: "2026-12-06T05:00:00Z",
    since: "2026-10-01",
    items,
    assignments: [],
    reviewed: [],
  }
  const posts: unknown[] = []
  const deletes: string[] = []
  server.use(
    http.get(`${API_BASE}/daily-reports/unordered`, () => HttpResponse.json(state)),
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
  )
  return { posts, deletes }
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

describe("③の起票の行で確かめた結果を記録する (Issue #745)", () => {
  it("受注の無い製品の行は「見込みで作った」で記録し、行は「引き当てた・確かめた実績」に移る。トーストの「元に戻す」で戻る", async () => {
    const api = mockReviewApi([NO_ORDER])
    render(<Harness />)

    await userEvent.click(await screen.findByRole("button", { name: "見込みで作った" }))

    await waitFor(() =>
      expect(api.posts).toEqual([{ product_id: 5, customer_id: null, kind: "speculative" }]),
    )
    const section = await screen.findByRole("region", { name: UNORDERED_ASSIGNED_LABEL })
    const [row] = within(section).getAllByTestId("unordered-review")
    expect(within(row).getByText("見込みで作った")).toBeInTheDocument()
    expect(row.textContent).toContain("テスト製品E")
    expect(screen.queryAllByTestId("unordered-row")).toHaveLength(0)
    expect(section.textContent).not.toMatch(DAILY_REPORT_FORBIDDEN_UI_TEXT)

    const [message, options] = vi.mocked(toast.success).mock.calls[0]
    expect(message).toBe("見込みで作った分にしました")
    const action = (options as { action: { label: string; onClick: () => void } }).action
    expect(action.label).toBe("元に戻す")
    action.onClick()
    await waitFor(() => expect(api.deletes).toEqual(["r-1"]))
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith("元に戻しました"))
    expect(await screen.findByRole("button", { name: "見込みで作った" })).toBeInTheDocument()
  })

  it("受注を作り終えた後に作った行は「予備として残す」。記録した行は「取り消す」で戻る", async () => {
    const api = mockReviewApi([EXCEEDED])
    render(<Harness />)

    expect(await screen.findByRole("button", { name: "予備として残す" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "見込みで作った" })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "予備として残す" }))
    await waitFor(() =>
      expect(api.posts).toEqual([{ product_id: 6, customer_id: 10, kind: "spare" }]),
    )
    expect(toast.success).toHaveBeenCalledWith("予備として残しました", expect.anything())

    const section = await screen.findByRole("region", { name: UNORDERED_ASSIGNED_LABEL })
    expect(within(section).getByText("予備として残した")).toBeInTheDocument()
    await userEvent.click(within(section).getByRole("button", { name: "取り消す" }))
    await waitFor(() => expect(api.deletes).toEqual(["r-1"]))
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith("取り消しました"))
    expect(await screen.findByRole("button", { name: "予備として残す" })).toBeInTheDocument()
  })

  it("記録した後に数量が増えた行は、前の記録を添えて起票の行に出る", async () => {
    mockReviewApi([
      {
        ...EXCEEDED,
        review: { id: "r-1", kind: "spare", qty: 200, recorded_at: "2026-12-06T05:00:00Z" },
      },
    ])
    render(<Harness />)

    const [row] = await screen.findAllByTestId("unordered-row")
    expect(row.textContent).toContain("12/6 に 200個 を予備として残しました")
    expect(await within(row).findByRole("button", { name: "予備として残す" })).toBeInTheDocument()
  })

  it("引き当てられないロールには記録のボタンを出さない", async () => {
    mockRole("iso_officer")
    mockReviewApi([NO_ORDER])
    render(<Harness />)

    expect(await screen.findByRole("link", { name: "受注を起票する" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "見込みで作った" })).not.toBeInTheDocument()
  })
})

describe("③の「日報を直してもらう」の行 (Issue #745)", () => {
  it("「日報の行を見る」で、その製品・日報の顧客先の日報の行を出す", async () => {
    const fix = unorderedGroup({
      product_id: 7,
      customer_id: null,
      destination: "fix_report",
      first_work_date: null,
      last_work_date: null,
      row_count: 1,
    })
    mockReviewApi([fix])
    const queries: string[] = []
    server.use(
      http.get(`${API_BASE}/daily-reports/unallocated-actuals`, ({ request }) => {
        queries.push(new URL(request.url).search)
        const row = {
          id: 1,
          entry_id: 11,
          product_id: 7,
          customer_id: null,
          process_name: "プレス",
          work_date: null,
          qty: 40,
          reason: "no_work_date",
          sheet_name: "11月",
          row_no: 12,
          customer_raw: null,
          product_raw: "ピンG",
          process_raw: "プレス",
        }
        // 日報の顧客先が照合できている行は画面で除く
        return HttpResponse.json([row, { ...row, id: 2, customer_id: 10, row_no: 13 }])
      }),
    )
    render(<Harness />)

    await userEvent.click(await screen.findByRole("button", { name: "日報の行を見る" }))
    const table = await screen.findByRole("table", { name: "日報の行" })
    const rows = within(table).getAllByRole("row")
    expect(rows).toHaveLength(2)
    expect(rows[1].textContent).toContain("11月 12行目")
    expect(rows[1].textContent).toContain("ピンG")
    expect(queries).toEqual(["?product_id=7&reason=no_work_date&limit=100"])
  })
})

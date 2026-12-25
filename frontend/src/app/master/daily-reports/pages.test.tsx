import type { ComponentType } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { render, screen, userEvent, waitFor, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import {
  DAILY_REPORT_FORBIDDEN_UI_TEXT,
  unorderedCandidateOrder,
  unorderedGroup,
} from "@/test-utils/daily-report"
import type {
  DailyReportCoverage as Coverage,
  UnallocatedGroup,
} from "@/types/daily-report-progress"
import type { ProductProcessMismatch, UnmatchedName } from "@/types/daily-report-names"
import type { DailyReportUnordered, UnorderedGroup } from "@/types/daily-report-unordered"
import LegacyCoveragePage from "../daily-report-coverage/page"
import LegacyNamesPage from "../daily-report-names/page"
import DailyReportAliasesPage from "./aliases/page"
import DailyReportCustomersPage from "./customers/page"
import DailyReportInspectionsPage from "./inspections/page"
import DailyReportHubPage from "./page"
import DailyReportProcessesPage from "./processes/page"
import DailyReportProductsPage from "./products/page"
import DailyReportStockPage from "./stock/page"
import DailyReportUnorderedPage from "./unordered/page"

const replace = vi.fn()
// ③へ受注の作成から戻ったときのクエリ（Issue #743）
let searchParams = new URLSearchParams()
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace, prefetch: vi.fn() }),
  useSearchParams: () => searchParams,
  usePathname: () => "/master/daily-reports",
}))

/**
 * 日報の実績のハブと各ページ（Issue #707）。製品・顧客・表記はダミー値（実データを含めない）。
 * 製品 1（テスト製品A）は MSW の既定の製品マスタにある。
 */

function name(overrides: Partial<UnmatchedName>): UnmatchedName {
  return {
    kind: "product",
    raw_text: "ピンA",
    customer_raw: "顧客A",
    customer_id: 10,
    entry_count: 1,
    last_work_date: "2026-11-01",
    ...overrides,
  }
}

function group(overrides: Partial<UnallocatedGroup>): UnallocatedGroup {
  return {
    product_id: 1,
    product_name: "テスト製品A",
    product_code: "P-001",
    product_has_routings: true,
    process_name: "プレス",
    reason: "no_candidate_order",
    category: "no_order",
    row_count: 2,
    qty: 10,
    first_work_date: "2026-09-01",
    last_work_date: "2026-09-10",
    customer_names: ["顧客A社"],
    other_customer_orders: [],
    forecasts: [],
    ...overrides,
  }
}

const NAMES: UnmatchedName[] = [
  name({ kind: "customer", raw_text: "顧客X", customer_raw: null, customer_id: null }),
  name({ raw_text: "ピンX", customer_raw: "顧客X", customer_id: null }),
  name({ raw_text: "ピンZ", customer_raw: null, customer_id: null }),
  name({ raw_text: "ピンA", entry_count: 30 }),
  name({ raw_text: "ピンB", entry_count: 5 }),
  name({ kind: "process", raw_text: "ﾌﾟﾚｽ加工", customer_raw: null, customer_id: null }),
  name({ kind: "equipment", raw_text: "200t 1号機", customer_raw: null, customer_id: null }),
]

const COVERAGE: Coverage = {
  computed_at: "2026-11-25T00:15:00Z",
  since: "2026-09-01",
  summary: {
    total_qty: 1000,
    allocated_qty: 600,
    unallocated_qty: 300,
    unmatched_rows: 4,
    unmatched_qty: 100,
    unallocated: [],
  },
  groups: [
    group({
      product_id: 1,
      product_has_routings: false,
      process_name: "溶接",
      reason: "no_routing_process",
      category: "no_routing_process",
      row_count: 5,
      qty: 200,
    }),
    group({
      product_id: 2,
      product_name: "テスト製品B",
      product_code: null,
      category: "closed_order_only",
      row_count: 3,
      qty: 80,
    }),
    group({ product_id: 3, product_name: "テスト製品C", product_code: null, qty: 20 }),
  ],
}

/** ② 工程ルートと日報の工程が合わない製品（Issue #708） */
const PRODUCT_PROCESSES: ProductProcessMismatch[] = [
  {
    product_id: 1,
    product_name: "テスト製品A",
    product_code: "P-001",
    has_routings: false,
    mismatch_count: 2,
    entry_count: 12,
  },
]

/**
 * ③ 受注の無い製造の行き先（Issue #741）。③は3製品（引き当て2・承認）、④は起票の1製品、参考は3製品。
 * テスト製品Aは2工程を1行にまとめる
 */
const UNORDERED_ITEMS: UnorderedGroup[] = [
  unorderedGroup({
    product_id: 1,
    product_name: "テスト製品A",
    product_code: "P-001",
    destination: "allocate_later",
    row_count: 4,
    qty: 4202,
    first_work_date: "2026-10-15",
    last_work_date: "2026-11-18",
    processes: [
      { process_name: "カシメ加工", row_count: 2, qty: 4202 },
      { process_name: "仕上げ", row_count: 2, qty: 4187 },
    ],
    customer_raws: ["顧客C社"],
    candidate_orders: [unorderedCandidateOrder({ id: 2047, order_date: "2026-12-02" })],
  }),
  unorderedGroup({
    product_id: 2,
    product_name: "テスト製品B",
    customer_name: "顧客B",
    destination: "allocate_other",
    qty: 3545,
    candidate_orders: [
      unorderedCandidateOrder({ id: 77, order_number: "A-77", customer_name: "顧客A" }),
    ],
  }),
  unorderedGroup({
    product_id: 3,
    product_name: "テスト製品C",
    destination: "register",
    qty: 610,
    open_order_count: 2,
    open_order_quantity: 20000,
  }),
  unorderedGroup({ product_id: 4, product_name: "テスト製品D", destination: "approve", qty: 300 }),
  unorderedGroup({
    product_id: 5,
    product_name: "テスト製品E",
    destination: "ref_shipped",
    qty: 200,
    last_shipped_on: "2026-11-15",
  }),
  unorderedGroup({ product_id: 6, product_name: "テスト製品F", destination: "ref_stock", qty: 100 }),
  unorderedGroup({
    product_id: 7,
    product_name: "テスト製品G",
    destination: "ref_spare",
    qty: 33,
    open_order_count: 1,
    open_order_quantity: 2000,
  }),
]

function unorderedResponse(items: UnorderedGroup[] = UNORDERED_ITEMS): DailyReportUnordered {
  return {
    computed_at: "2026-11-25T00:15:00Z",
    since: "2026-09-01",
    items,
    assignments: [],
    reviewed: [],
    non_order_marks: [],
  }
}

function mockSources({
  names = NAMES,
  coverage = COVERAGE,
  productProcesses = PRODUCT_PROCESSES,
  unordered = unorderedResponse(),
}: {
  names?: UnmatchedName[]
  coverage?: Coverage
  productProcesses?: ProductProcessMismatch[]
  unordered?: DailyReportUnordered
} = {}) {
  const coverageRequests: URL[] = []
  const productProcessRequests: URL[] = []
  const unorderedRequests: URL[] = []
  server.use(
    http.get(`${API_BASE}/daily-reports/unordered`, ({ request }) => {
      unorderedRequests.push(new URL(request.url))
      return HttpResponse.json(unordered)
    }),
    http.get(`${API_BASE}/daily-reports/unmatched-names`, () => HttpResponse.json(names)),
    http.get(`${API_BASE}/daily-reports/coverage`, ({ request }) => {
      coverageRequests.push(new URL(request.url))
      return HttpResponse.json(coverage)
    }),
    http.get(`${API_BASE}/daily-reports/product-processes`, ({ request }) => {
      productProcessRequests.push(new URL(request.url))
      return HttpResponse.json(productProcesses)
    }),
  )
  return Object.assign(coverageRequests, { productProcessRequests, unorderedRequests })
}

const getPageHeading = () => screen.getByRole("heading", { level: 1 })

beforeEach(() => {
  replace.mockReset()
  searchParams = new URLSearchParams()
  window.location.hash = ""
  server.use(
    http.get(`${API_BASE}/daily-reports/stock-estimates`, () =>
      HttpResponse.json({
        computed_at: null,
        items: [
          {
            product_id: 1,
            product_name: "テスト製品A",
            product_code: "P-001",
            process_name: "プレス",
            next_process_name: "溶接",
            qty: 40,
            last_movement_date: "2026-11-20",
            forecasts: [],
          },
          {
            product_id: 1,
            product_name: "テスト製品A",
            product_code: "P-001",
            process_name: "溶接",
            next_process_name: null,
            qty: 10,
            last_movement_date: "2026-11-21",
            forecasts: [],
          },
        ],
        feedback: [],
      }),
    ),
    http.get(`${API_BASE}/tenant/members/me`, () =>
      HttpResponse.json({ user_id: "u1", tenant_id: "tenant-1", role: "order_handler" }),
    ),
    // 行の結び付け先のマスタ・候補（行の操作は unmatched-name-list.test.tsx で見る）
    http.get(`${API_BASE}/daily-reports/product-candidates`, () => HttpResponse.json([])),
    http.get(`${API_BASE}/daily-reports/process-names`, () => HttpResponse.json([])),
    http.get(`${API_BASE}/daily-reports/name-aliases/:kind`, () => HttpResponse.json([])),
    http.get(`${API_BASE}/equipments`, () => HttpResponse.json([])),
  )
})

describe("日報の実績のハブ（Issue #707）", () => {
  it("前提・①②③④を依存関係の順に並べ、件数に単位を付ける", async () => {
    const requests = mockSources()
    render(<DailyReportHubPage />)

    const queue = await screen.findByRole("navigation", { name: "日報の実績の作業" })
    await waitFor(() =>
      expect(within(queue).getAllByRole("link").map((l) => l.getAttribute("aria-label"))).toEqual([
        "① 日報の製品をつなぐ 2品名",
        "② 製品の工程を日報に合わせる 1製品",
        "③ 日報の実績を受注に引き当てる 3製品",
        "④ 受注を起票するか作り置きにするか決める 1製品",
      ]),
    )
    expect(within(queue).getAllByRole("link").map((l) => l.getAttribute("href"))).toEqual([
      "/master/daily-reports/products",
      "/master/daily-reports/processes",
      "/master/daily-reports/unordered",
      "/master/daily-reports/stock",
    ])
    // ②③は既定の期間（直近3か月）で数える
    expect(requests[0].searchParams.get("months")).toBe("3")
    expect(requests.productProcessRequests[0].searchParams.get("months")).toBe("3")
    expect(requests.unorderedRequests[0].searchParams.get("months")).toBe("3")

    const banner = screen.getByRole("region", { name: "先に片付けること" })
    expect(banner).toHaveTextContent("日報の顧客先のうち1顧客先がアプリに未登録です")
    // 未登録の顧客先の製品（ピンX）は顧客先のまとまりの中に出すので、ここでは空欄の製品だけを数える（#703）
    expect(banner).toHaveTextContent("顧客先が空欄・対象外の日報の製品が1品名あります")
    expect(within(banner).getByRole("link", { name: "顧客を選ぶ" })).toHaveAttribute(
      "href",
      "/master/daily-reports/customers",
    )
    // データの鮮度（JST）
    expect(screen.getByText("日報 11/25 09:15")).toBeInTheDocument()
  })

  it("設備はハブに出さない", async () => {
    mockSources()
    render(<DailyReportHubPage />)

    await screen.findByRole("link", { name: /^① 日報の製品をつなぐ 2品名/ })
    expect(screen.queryByText(/設備/)).toBeNull()
  })

  it("参考に作り置き・結び付いた割合・登録済みの対応付けを置く", async () => {
    mockSources()
    render(<DailyReportHubPage />)

    const reference = await screen.findByRole("region", { name: "参考" })
    // 同じ製品の2工程の推定は1製品
    expect(
      await within(reference).findByRole("link", { name: "作り置き（推定） 1製品" }),
    ).toHaveAttribute("href", "/master/daily-reports/stock")
    expect(within(reference).getByText("60%")).toBeInTheDocument()
    expect(within(reference).getByText("600 / 1,000個")).toBeInTheDocument()
    expect(
      within(reference).getByRole("link", { name: "登録済みの対応付け・対象外" }),
    ).toHaveAttribute("href", "/master/daily-reports/aliases")
  })

  it("作業が0件のキューは消さずに「済み」と小さく出し、前提が無ければバナーを出さない", async () => {
    mockSources({
      names: [name({ kind: "equipment", raw_text: "200t 1号機", customer_raw: null, customer_id: null })],
      coverage: { ...COVERAGE, groups: [] },
      productProcesses: [],
      // 確かめなくてよい実績だけなら③は済み
      unordered: unorderedResponse(UNORDERED_ITEMS.filter((g) => g.destination.startsWith("ref_"))),
    })
    render(<DailyReportHubPage />)

    expect(
      await screen.findByRole("link", { name: "① 日報の製品をつなぐ 済み" }),
    ).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "② 製品の工程を日報に合わせる 済み" })).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "③ 日報の実績を受注に引き当てる 済み" })).toBeInTheDocument()
    expect(screen.queryByRole("region", { name: "先に片付けること" })).toBeNull()
  })

  it("取得中は件数を「－」、失敗は「取得できませんでした」にする", async () => {
    server.use(
      http.get(`${API_BASE}/daily-reports/unmatched-names`, () =>
        HttpResponse.json({ detail: "error" }, { status: 500 }),
      ),
      http.get(`${API_BASE}/daily-reports/coverage`, () => new Promise(() => {})),
      http.get(`${API_BASE}/daily-reports/unordered`, () => new Promise(() => {})),
    )
    render(<DailyReportHubPage />)

    expect(
      await screen.findByRole("link", { name: "① 日報の製品をつなぐ 取得できませんでした" }),
    ).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "③ 日報の実績を受注に引き当てる －" })).toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent("日報の表記を取得できませんでした")
  })

  it("検査の数が合わないロットは、あるときだけ件数を出して一覧へ移る（Issue #820）", async () => {
    mockSources()
    const { unmount } = render(<DailyReportHubPage />)
    await screen.findByRole("link", { name: /^① 日報の製品をつなぐ 2品名/ })
    expect(screen.queryByRole("region", { name: "検査の数が合わないロット" })).toBeNull()
    unmount()

    server.use(
      http.get(`${API_BASE}/daily-reports/inspection-lot-differences`, () =>
        HttpResponse.json([
          {
            lot: "C-9",
            product: "X100",
            homeworker: "内職A",
            auto_date: "2026-09-10",
            visual_date: "2026-09-11",
            auto_good_qty: 6000,
            visual_qty: 5800,
            difference: -200,
            auto_rows: [{ sheet_name: "2609自動検査機結果", row_no: 12 }],
            visual_rows: [{ sheet_name: "2609検査部門X100", row_no: 20 }],
          },
        ]),
      ),
    )
    render(<DailyReportHubPage />)
    const banner = await screen.findByRole("region", { name: "検査の数が合わないロット" })
    expect(banner).toHaveTextContent("検査の数が合わないロットが1ロットあります")
    expect(within(banner).getByRole("link", { name: "確かめる" })).toHaveAttribute(
      "href",
      "/master/daily-reports/inspections",
    )
  })

  it("検査の数の取得に失敗したら、失敗したことを出す（Issue #820）", async () => {
    mockSources()
    server.use(
      http.get(`${API_BASE}/daily-reports/inspection-lot-differences`, () =>
        HttpResponse.json({ detail: "error" }, { status: 500 }),
      ),
    )
    render(<DailyReportHubPage />)
    expect(
      await screen.findByText("検査の数が合わないロットを取得できませんでした"),
    ).toBeInTheDocument()
  })

  it("画面に内部の言葉・仕組みの説明を出さず、ヘルプに置く", async () => {
    mockSources()
    render(<DailyReportHubPage />)

    await screen.findByRole("link", { name: /^① 日報の製品をつなぐ 2品名/ })
    expect(document.body.textContent).not.toMatch(DAILY_REPORT_FORBIDDEN_UI_TEXT)

    await userEvent.click(screen.getByRole("button", { name: "ヘルプを開く" }))
    const help = await screen.findByRole("dialog", { name: "日報の実績" })
    expect(within(help).getByText(/前提 → ① → ② → ③ → ④/)).toBeInTheDocument()
    // 各ページの行・ダイアログから外した説明（Issue #702）
    expect(within(help).getByText(/過去・今後の日報にも反映されます/)).toBeInTheDocument()
    expect(within(help).getByText(/10〜15分ごとに集計します/)).toBeInTheDocument()
    expect(within(help).getByText(/製品は顧客ごとに結び付けます/)).toBeInTheDocument()
    expect(within(help).getByText(/明細の多い順に並べています/)).toBeInTheDocument()
    expect(within(help).getByText(/承認前（下書き・承認待ち）の受注には/)).toBeInTheDocument()
    expect(within(help).getByText(/「対象外」タブの「戻す」/)).toBeInTheDocument()
  })
})

describe("日報の実績の各ページ（Issue #707）", () => {
  const PAGES: [string, ComponentType][] = [
    ["日報の顧客先", DailyReportCustomersPage],
    ["① 日報の製品をつなぐ", DailyReportProductsPage],
    ["② 製品の工程を日報に合わせる", DailyReportProcessesPage],
    ["③ 日報の実績を受注に引き当てる", DailyReportUnorderedPage],
    ["④ 受注を起票するか作り置きにするか決める", DailyReportStockPage],
    ["検査の数が合わないロット", DailyReportInspectionsPage],
    ["登録済みの対応付け・対象外", DailyReportAliasesPage],
  ]

  it.each(PAGES)("%s: ハブへ戻れて、データの鮮度を出す", async (title, Page) => {
    mockSources()
    render(<Page />)

    await waitFor(() => expect(getPageHeading()).toHaveTextContent(title))
    expect(screen.getByRole("link", { name: "日報の実績" })).toHaveAttribute(
      "href",
      "/master/daily-reports",
    )
    expect(await screen.findByText("日報 11/25 09:15")).toBeInTheDocument()
  })

  it.each(PAGES)("%s: 画面に内部の言葉を出さない（Issue #702）", async (title, Page) => {
    mockSources()
    render(<Page />)

    await waitFor(() => expect(getPageHeading()).toHaveTextContent(title))
    await waitFor(() => expect(screen.queryByText("読み込み中...")).not.toBeInTheDocument())
    expect(document.body.textContent).not.toMatch(DAILY_REPORT_FORBIDDEN_UI_TEXT)
  })

  it("前提: 未登録の顧客先ごとに製品をまとめ、空欄の製品は別に出す（バナーと同じ件数、#703）", async () => {
    mockSources()
    render(<DailyReportCustomersPage />)

    await waitFor(() => expect(getPageHeading()).toHaveTextContent("日報の顧客先1顧客先"))
    const customer = await screen.findByRole("region", { name: "顧客先「顧客X」" })
    expect(within(customer).getByRole("button", { name: "顧客X" })).toBeInTheDocument()
    expect(within(customer).getByRole("button", { name: "ピンX" })).toBeInTheDocument()
    const products = screen.getByRole("region", { name: /顧客先が空欄・対象外の日報の製品/ })
    expect(within(products).getByRole("heading", { level: 2 })).toHaveTextContent("1品名")
    expect(within(products).getByRole("button", { name: "ピンZ" })).toBeInTheDocument()
  })

  it("①: 顧客先が決まった日報の製品だけを、ハブと同じ件数で出す", async () => {
    mockSources()
    render(<DailyReportProductsPage />)

    await waitFor(() => expect(getPageHeading()).toHaveTextContent("① 日報の製品をつなぐ"))
    // 今の1行（ピンA）だけ開き、ほかは1行表示
    expect(await screen.findByRole("heading", { level: 2, name: /ピンA/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "「ピンB」を開く" })).toBeInTheDocument()
  })

  it("②: 工程ルートと日報の工程が合わない製品を、ハブと同じ件数で出し、製品の比較へ移る（#708）", async () => {
    mockSources()
    render(<DailyReportProcessesPage />)

    await waitFor(() =>
      expect(getPageHeading()).toHaveTextContent("② 製品の工程を日報に合わせる1製品"),
    )
    const [row] = await screen.findAllByTestId("product-process-row")
    expect(row).toHaveAttribute("href", "/master/daily-reports/processes/1")
    expect(within(row).getByText("テスト製品A（P-001）")).toBeInTheDocument()
    expect(within(row).getByText("工程ルートなし")).toBeInTheDocument()
    expect(row).toHaveTextContent("合わない工程 2")
    expect(row).toHaveTextContent("12明細")
    // 旧名寄せの「工程」（工程マスタに無い日報の工程名の一覧）は製品の比較に移した
    expect(screen.queryByRole("button", { name: "ﾌﾟﾚｽ加工" })).toBeNull()
  })

  it("②: 期間を変えると取り直し、製品の比較へ期間を持ち越す", async () => {
    const requests = mockSources()
    render(<DailyReportProcessesPage />)

    await screen.findAllByTestId("product-process-row")
    await userEvent.click(screen.getByRole("button", { name: "すべて" }))
    await waitFor(() =>
      expect(requests.productProcessRequests.at(-1)?.searchParams.has("months")).toBe(false),
    )
    await waitFor(() =>
      expect(screen.getAllByTestId("product-process-row")[0]).toHaveAttribute(
        "href",
        "/master/daily-reports/processes/1?months=all",
      ),
    )
  })

  it("③: 既定は「すべて」で、やることの絞り込みの件数の合計が「すべて」・見出しと一致する（#741）", async () => {
    mockSources()
    render(<DailyReportUnorderedPage />)

    await waitFor(() =>
      expect(getPageHeading()).toHaveTextContent("③ 日報の実績を受注に引き当てる3製品"),
    )
    const chips = within(await screen.findByRole("navigation", { name: "区分" }))
      .getAllByRole("link")
      .map((a) => a.textContent)
    // 0件の区分（日報を直してもらう）は出さず、「受注を起票する」は④（作り置きのページ）に移した
    expect(chips).toEqual(["後の受注1", "別の顧客1", "承認する1"])
    expect(screen.getByRole("heading", { name: "後の受注に引き当てる" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "別の顧客の受注に引き当てる" })).toBeInTheDocument()
    expect(screen.getByTestId("unordered-progress")).toHaveTextContent("0 / 2 件 引き当て済み")
    expect(screen.getByTestId("unordered-progress")).toHaveTextContent("承認待ち 1件")
    expect(screen.getAllByTestId("unordered-row")).toHaveLength(3)
    expect(screen.queryByText("テスト製品C")).toBeNull()
  })

  it("③: 同じ製品の工程は1行に並べ、右に最大の工程の数量と行数を出す", async () => {
    mockSources()
    render(<DailyReportUnorderedPage />)

    const [row] = await screen.findAllByTestId("unordered-row")
    expect(within(row).getByText("テスト製品A（P-001）")).toBeInTheDocument()
    expect(row).toHaveTextContent("受注の前から、12/2受注の #2047 の分を作っています")
    expect(
      within(within(row).getByRole("list", { name: "工程ごとの数量" }))
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["カシメ加工 4,202", "仕上げ 4,187"])
    expect(row).toHaveTextContent("4,202 個")
    expect(row).toHaveTextContent("4 行")
    expect(row).toHaveTextContent("2026/10/15 〜 2026/11/18")
    expect(row).toHaveTextContent("日報顧客")
    // 引き当てられる受注の詳細へ移れる
    expect(within(row).getByRole("link", { name: "#2047" })).toHaveAttribute(
      "href",
      "/orders/2047",
    )
  })

  it("③: 別の顧客の受注・承認の行は、受注詳細・承認へのリンクを出す", async () => {
    mockSources()
    render(<DailyReportUnorderedPage />)

    const rows = await screen.findAllByTestId("unordered-row")
    // 日報の顧客（顧客B）と受注の顧客（顧客A）は左右に並べる
    expect(rows[1]).toHaveTextContent("日報顧客B")
    expect(rows[1]).toHaveTextContent("引き当て先の受注顧客A")
    expect(within(rows[1]).getByRole("link", { name: "A-77" })).toHaveAttribute(
      "href",
      "/orders/77",
    )
    expect(rows[2]).toHaveTextContent("承認前の受注があります")
    expect(within(rows[2]).getByRole("link", { name: "承認" })).toHaveAttribute(
      "href",
      "/orders/approval",
    )
    expect(within(rows[2]).getByRole("link", { name: "起票の確認" })).toHaveAttribute(
      "href",
      "/orders/intake",
    )
  })

  it("③: 確かめなくてよい実績は件数に入れず、畳んだ中に行き先ごとに出す", async () => {
    mockSources()
    render(<DailyReportUnorderedPage />)

    const toggle = await screen.findByRole("button", { name: /確かめなくてよい実績\s*3製品/ })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("テスト製品E")).toBeNull()

    await userEvent.click(toggle)
    const references = screen.getByRole("region", { name: "確かめなくてよい実績" })
    expect(
      within(references)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(["出荷した受注の分1製品", "作り置き1製品作り置きを見る", "予備の範囲1製品"])
    expect(within(references).getByRole("link", { name: "作り置きを見る" })).toHaveAttribute(
      "href",
      "/master/daily-reports/stock",
    )
    expect(within(references).getByText(/11\/15までに出荷した受注の分です/)).toBeInTheDocument()
    // 見出しの件数は作業だけ
    expect(getPageHeading()).toHaveTextContent("3製品")
  })

  it("④: 受注を起票する行に、その製品のまだ受注になっていない内示を出し、内示の詳細へ移れる（#732）", async () => {
    mockSources({
      unordered: unorderedResponse([
        unorderedGroup({
          destination: "register",
          forecasts: [
            {
              forecast_id: 41,
              customer_id: 1,
              customer_name: "顧客A社",
              period_start: "2026-12-01",
              period_end: "2026-12-01",
              quantity: 300,
              ordered_quantity: 100,
              order_state: "partial",
            },
            {
              forecast_id: 42,
              customer_id: null,
              customer_name: null,
              period_start: null,
              period_end: null,
              quantity: null,
              ordered_quantity: 0,
              order_state: "none",
            },
          ],
        }),
      ]),
    })
    render(<DailyReportStockPage />)

    expect(
      await screen.findByRole("link", { name: "顧客A社・2026年12月・300個（受注済み 100個）" }),
    ).toHaveAttribute("href", "/orders/forecasts/41")
    expect(screen.getByRole("link", { name: "顧客不明" })).toHaveAttribute(
      "href",
      "/orders/forecasts/42",
    )
    expect(document.body.textContent).not.toMatch(DAILY_REPORT_FORBIDDEN_UI_TEXT)
  })

  it("④: 受注を起票する行から、製品・顧客・数量を入れて受注の作成を開く。内示があれば内示の詳細を開ける（#743）", async () => {
    mockSources({
      unordered: unorderedResponse([
        unorderedGroup({
          product_id: 3,
          customer_id: 10,
          destination: "register",
          qty: 610,
          forecasts: [
            {
              forecast_id: 41,
              customer_id: 10,
              customer_name: "顧客A社",
              period_start: "2026-12-01",
              period_end: "2026-12-01",
              quantity: 300,
              ordered_quantity: 0,
              order_state: "none",
            },
          ],
        }),
        unorderedGroup({ product_id: 4, customer_id: null, destination: "register", qty: 5 }),
      ]),
    })
    render(<DailyReportStockPage />)

    const [withForecast, withoutCustomer] = await screen.findAllByTestId("unordered-row")
    const href = within(withForecast)
      .getByRole("link", { name: "受注を起票する" })
      .getAttribute("href")
    const query = new URL(href ?? "", "http://localhost").searchParams
    expect(Object.fromEntries(query)).toEqual({
      product_id: "3",
      customer_id: "10",
      quantity: "610",
      return_to: "/master/daily-reports/unordered",
    })
    expect(within(withForecast).getByRole("link", { name: "内示を受注にする" })).toHaveAttribute(
      "href",
      "/orders/forecasts/41",
    )
    // 日報の顧客先が照合できていなければ顧客を入れない。内示が無ければ内示の操作を出さない
    const plain = within(withoutCustomer).getByRole("link", { name: "受注を起票する" })
    expect(
      new URL(plain.getAttribute("href") ?? "", "http://localhost").searchParams.has("customer_id"),
    ).toBe(false)
    expect(within(withoutCustomer).queryByRole("link", { name: "内示を受注にする" })).toBeNull()
  })

  it("③: 作った受注を受け取ると、その受注への引き当ての確認を開き、クエリを外す（#743）", async () => {
    searchParams = new URLSearchParams({ created_order: "99" })
    mockSources({
      unordered: unorderedResponse([
        unorderedGroup({
          product_id: 3,
          customer_id: 10,
          destination: "allocate_later",
          qty: 610,
          candidate_orders: [
            unorderedCandidateOrder({ id: 50, desired_deadline: "2026-12-01" }),
            unorderedCandidateOrder({ id: 99, order_date: "2026-12-06" }),
          ],
        }),
      ]),
    })
    render(<DailyReportUnorderedPage />)

    const dialog = await screen.findByRole("dialog")
    // 引き当てられる受注が他にあっても、作った受注だけを確かめる
    expect(
      within(dialog).getByRole("heading", { name: "#99 に引き当てますか？" }),
    ).toBeInTheDocument()
    expect(within(dialog).queryByRole("table", { name: "引き当てる受注" })).toBeNull()
    expect(replace).toHaveBeenCalledWith("/master/daily-reports/unordered")

    // やめたら開き直さない
    await userEvent.click(within(dialog).getByRole("button", { name: "やめる" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("③: 作った受注が承認前なら引き当ての確認を開かない（#743）", async () => {
    searchParams = new URLSearchParams({ created_order: "99" })
    mockSources({
      unordered: unorderedResponse([
        unorderedGroup({ product_id: 3, destination: "approve", qty: 610 }),
      ]),
    })
    render(<DailyReportUnorderedPage />)

    expect(await screen.findByTestId("unordered-row")).toHaveTextContent("承認前の受注があります")
    expect(screen.getByRole("heading", { name: "承認する" })).toBeInTheDocument()
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/master/daily-reports/unordered"))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("③: 作業が無ければその旨を出し、確かめなくてよい実績は畳んだまま残す", async () => {
    mockSources({
      unordered: unorderedResponse(UNORDERED_ITEMS.filter((g) => g.destination.startsWith("ref_"))),
    })
    render(<DailyReportUnorderedPage />)

    expect(await screen.findByText("引き当てる実績はありません")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /確かめなくてよい実績\s*3製品/ })).toBeInTheDocument()
  })

  it("③: 期間を変えると、その期間で取り直す（すべては months を付けない）", async () => {
    const requests = mockSources()
    render(<DailyReportUnorderedPage />)

    const period = await screen.findByRole("group", { name: "加工日の期間" })
    await screen.findByRole("region", { name: "日報の実績を受注に引き当てる" })
    await userEvent.click(within(period).getByRole("button", { name: "すべて" }))

    await waitFor(() =>
      expect(requests.unorderedRequests.some((r) => !r.searchParams.has("months"))).toBe(true),
    )
  })

  it("④: 決める行の数を見出しに出し、受注以外の生産の製品は畳んだ欄に置く（#794）", async () => {
    mockSources({
      unordered: unorderedResponse([
        ...UNORDERED_ITEMS,
        unorderedGroup({ product_id: 9, product_name: "テスト製品H", destination: "ref_non_order" }),
      ]),
    })
    render(<DailyReportStockPage />)

    await waitFor(() =>
      expect(getPageHeading()).toHaveTextContent("④ 受注を起票するか作り置きにするか決める1製品"),
    )
    const rows = await screen.findAllByTestId("unordered-row")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveTextContent("テスト製品C")
    expect(rows[0]).toHaveTextContent("受注2件（20,000個）を作り終えた後も作っています")
    expect(screen.queryByText("テスト製品H")).toBeNull()
    await userEvent.click(screen.getByRole("button", { name: /受注以外の生産\s*1製品/ }))
    expect(await screen.findByTestId("non-order-row")).toHaveTextContent("テスト製品H")
  })

  it("登録済みの対応付け: 日報の設備（ハブに数えない）をタブで出す", async () => {
    mockSources()
    render(<DailyReportAliasesPage />)

    await userEvent.click(await screen.findByRole("tab", { name: "日報の設備" }))
    expect(await screen.findByRole("button", { name: "200t 1号機" })).toBeInTheDocument()
  })
})

describe("旧 URL（Issue #707）", () => {
  it("旧「日報の名寄せ」はハブへ移す", async () => {
    render(<LegacyNamesPage />)
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/master/daily-reports"))
  })

  it.each([
    ["#unallocated", "/master/daily-reports/unordered"],
    ["#routing", "/master/daily-reports/processes"],
    ["#stock", "/master/daily-reports/stock"],
    ["#unmatched", "/master/daily-reports"],
    ["", "/master/daily-reports"],
  ])("旧「日報の照合状況」%s は %s へ移す", async (hash, href) => {
    window.location.hash = hash
    render(<LegacyCoveragePage />)
    await waitFor(() => expect(replace).toHaveBeenCalledWith(href))
  })
})

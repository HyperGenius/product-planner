import { useSyncExternalStore } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { act, render, screen, userEvent, waitFor, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE, sampleProducts } from "@/test-utils/msw/handlers"
import type { ProductLeadTimeSummary } from "@/types/product-lead-time"
import ProductsPage from "./page"

/** URL のクエリを書き換えたら画面が追従するナビゲーション（ページ送り・強調の行き来を確かめるため） */
const nav = vi.hoisted(() => {
  let query = ""
  const listeners = new Set<() => void>()
  const go = (href: string) => {
    query = href.split("?")[1] ?? ""
    listeners.forEach((l) => l())
  }
  return {
    go,
    get: () => query,
    subscribe: (l: () => void) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    router: { push: go, replace: go, prefetch: () => {} },
  }
})
vi.mock("next/navigation", () => ({
  useRouter: () => nav.router,
  useSearchParams: () => new URLSearchParams(useSyncExternalStore(nav.subscribe, nav.get)),
  usePathname: () => "/master/products",
}))

const BASE: ProductLeadTimeSummary = {
  product_id: 0,
  includes_stock: false,
  basis: "actual",
  days: null,
  p80_days: null,
  order_count: 0,
  shipped_count: 0,
  manufactured_count: 0,
  corrected_count: 0,
  stock_order_count: 0,
  routing_days: null,
  routing_quantity: null,
  computed_at: "2026-12-26T00:00:00Z",
}

/** 45件（1ページ20件で3ページ）。50 番だけ無効 */
const PRODUCTS = [...Array.from({ length: 45 }, (_, i) => i + 1), 50].map((id) => ({
  ...sampleProducts[0],
  id,
  name: `製品${id}`,
  code: id === 1 ? null : `P-${id}`,
  is_active: id !== 50,
  created_at: `2026-01-01T00:00:${String(id).padStart(2, "0")}Z`,
}))

function setup(query = "", leadTimes: Partial<ProductLeadTimeSummary>[] = []) {
  act(() => nav.go(`?${query}`))
  server.use(
    http.get(`${API_BASE}/products`, () => HttpResponse.json(PRODUCTS)),
    http.get(`${API_BASE}/tenant/members/me`, () => HttpResponse.json(null)),
    http.get(`${API_BASE}/products/lead-times`, ({ request }) => {
      const stock = new URL(request.url).searchParams.get("include_stock") === "true"
      return HttpResponse.json({
        items: leadTimes
          .map((item) => ({ ...BASE, ...item }))
          .map((item) => (stock && item.days !== null ? { ...item, days: item.days - 4 } : item)),
      })
    }),
  )
  render(<ProductsPage />)
}

const names = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getByText(/^製品\d+$/).textContent)

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe("製品マスタの強調とページ送り", () => {
  it("強調した製品のページを開いた後、次のページへ進める", async () => {
    setup("highlight=5&page=1")
    await screen.findByText("製品5")

    await userEvent.click(screen.getByRole("button", { name: "次へ" }))

    expect(await screen.findByText("製品21")).toBeInTheDocument()
    expect(screen.queryByText("製品5")).toBeNull()
    expect(nav.get()).toBe("page=2")
  })

  it("強調した製品のページへ移動し、前のページへも戻れる", async () => {
    setup("highlight=25")
    await screen.findByText("製品25")
    expect(nav.get()).toContain("page=2")

    await userEvent.click(screen.getByRole("button", { name: "前へ" }))

    expect(await screen.findByText("製品1")).toBeInTheDocument()
    expect(nav.get()).toBe("page=1")
  })

  it("検索すると強調を外して1ページ目から出す", async () => {
    setup("highlight=25")
    await screen.findByText("製品25")

    await userEvent.type(screen.getByPlaceholderText("図番・品名で検索..."), "製品")

    expect(await screen.findByText("製品1")).toBeInTheDocument()
    expect(nav.get()).toBe("")
  })

  it("無効な製品を強調したときは「すべて」に切り替え、ページ送りの後も保つ", async () => {
    setup("highlight=50")
    await screen.findByText("製品50")

    await userEvent.click(screen.getByRole("button", { name: "前へ" }))

    expect(await screen.findByText("製品21")).toBeInTheDocument()
    expect(screen.getByText(/46件中/)).toBeInTheDocument()
  })
})

describe("製品マスタの完了までの日数", () => {
  const LEAD_TIMES: Partial<ProductLeadTimeSummary>[] = [
    { product_id: 1, days: 24.5, p80_days: 35, order_count: 6, manufactured_count: 4 },
    { product_id: 2, basis: "report", days: 18 },
    { product_id: 3, days: 30, order_count: 2, shipped_count: 2 },
    { product_id: 4, basis: "stock_only" },
  ]

  it("真ん中の値と8割を1つの列に出し、値の種類をアイコンで示す", async () => {
    setup("", LEAD_TIMES)

    // jsdom では、入れ子の span の先頭の空白が読み上げ名から落ちる
    const actual = await screen.findByRole("link", { name: /24\.5日\s*\/ 35日/ })
    expect(actual).toHaveAttribute("href", "/master/products/1/lead-time")
    expect(within(actual).getByRole("img", { name: "推定を含む" })).toBeInTheDocument()
    const report = screen.getByRole("link", { name: /約18日\s*\/ －/ })
    expect(within(report).getByRole("img", { name: "日報から推定" })).toBeInTheDocument()
    const few = screen.getByRole("link", { name: /30日\s*\/ －/ })
    expect(within(few).getByRole("img", { name: "件数が少ない" })).toBeInTheDocument()
    expect(screen.getByRole("img", { name: "作り置きのみ" })).toBeInTheDocument()
    // 文字では出さない
    expect(screen.queryByText("件数が少ない")).toBeNull()
  })

  it("作り置きを含めた値に切り替える", async () => {
    setup("", LEAD_TIMES)
    await screen.findByRole("link", { name: /24\.5日/ })

    await userEvent.click(screen.getByRole("switch", { name: "作り置きを含める" }))

    await waitFor(() => expect(screen.getByRole("link", { name: /20\.5日/ })).toBeInTheDocument())
  })

  it.each([
    ["日数が短い順", ["製品2", "製品1", "製品3"]],
    ["日数が長い順", ["製品3", "製品1", "製品2"]],
  ])("「%s」は日数が出ている製品だけを並べる", async (label, expected) => {
    setup("highlight=25", LEAD_TIMES)
    await screen.findByText("製品25")
    const user = userEvent.setup()

    await user.click(screen.getByRole("combobox", { name: "並び順" }))
    await user.click(await screen.findByRole("option", { name: `並び順: ${label}` }))

    await waitFor(() => expect(names()).toEqual(expected))
  })

  it("アイコンと作り置きの説明を「?」から開く", async () => {
    setup("", LEAD_TIMES)
    await userEvent.click(await screen.findByRole("button", { name: "ヘルプを開く" }))

    const help = screen.getByRole("dialog")
    for (const text of ["推定を含む", "件数が少ない", "計算値", "作り置き"]) {
      expect(within(help).getByText(text)).toBeInTheDocument()
    }
    expect(help).toHaveTextContent("作り置きを含める")
  })
})

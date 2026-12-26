import { describe, expect, it, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { render, screen, userEvent, waitFor } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE, sampleProducts } from "@/test-utils/msw/handlers"
import ProductsPage from "./page"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/master/products",
}))

const BASE = {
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

/** 製品マスタの一覧の、完了までの日数（Issue #824）。製品 1・2 は MSW の既定の製品 */
describe("製品マスタの完了までの日数", () => {
  it("実績と推定を見分けられる形で出し、作り置きを含めた値に切り替える", async () => {
    server.use(
      http.get(`${API_BASE}/products`, () =>
        HttpResponse.json(sampleProducts.map((p) => ({ ...p, is_active: true }))),
      ),
      http.get(`${API_BASE}/tenant/members/me`, () => HttpResponse.json(null)),
      http.get(`${API_BASE}/products/lead-times`, ({ request }) => {
        const stock = new URL(request.url).searchParams.get("include_stock") === "true"
        return HttpResponse.json({
          items: [
            {
              ...BASE,
              product_id: 1,
              includes_stock: stock,
              basis: "actual",
              days: stock ? 20 : 24.5,
              p80_days: 35,
              order_count: 6,
              manufactured_count: 4,
            },
            { ...BASE, product_id: 2, includes_stock: stock, basis: "report", days: 18 },
          ],
        })
      }),
    )
    render(<ProductsPage />)

    const actual = await screen.findByRole("link", { name: /24.5日.*推定を含む/ })
    expect(actual).toHaveAttribute("href", "/master/products/1/lead-time")
    expect(screen.getByText("35日")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: /約18日.*日報から推定/ })).toBeInTheDocument()

    await userEvent.click(screen.getByRole("switch", { name: "作り置きを含める" }))
    await waitFor(() => expect(screen.getByRole("link", { name: /20日/ })).toBeInTheDocument())
  })
})

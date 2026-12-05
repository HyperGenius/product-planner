import { afterEach, describe, expect, it, vi } from "vitest"
import { render, waitFor } from "@/test-utils/render"
import LegacyShipmentImportPage from "@/app/orders/shipment-import/page"
import LegacyShipmentNamesPage from "@/app/orders/shipment-names/page"

const replace = vi.fn()
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace, prefetch: vi.fn() }),
  usePathname: () => "/orders/shipment-names",
}))

/** 旧 URL の取り込み・名寄せを送品の消し込みのハブの配下へ移す（Issue #737） */
describe("LegacyShipmentRedirect", () => {
  afterEach(() => {
    replace.mockClear()
    window.history.replaceState(null, "", "/")
  })

  it("旧「弥生の取り込み」を新しい URL へ移す", async () => {
    window.history.replaceState(null, "", "/orders/shipment-import")
    render(<LegacyShipmentImportPage />)
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/orders/shipping/import"))
  })

  it("旧「弥生の名寄せ」は、送品の消し込みから開いた印と種別のタブを保ったまま移す", async () => {
    window.history.replaceState(null, "", "/orders/shipment-names?from=shipping#products")
    render(<LegacyShipmentNamesPage />)
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith("/orders/shipping/names?from=shipping#products"),
    )
  })

  it("クエリ・ハッシュが無ければそのまま新しい URL へ移す", async () => {
    window.history.replaceState(null, "", "/orders/shipment-names")
    render(<LegacyShipmentNamesPage />)
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/orders/shipping/names"))
  })
})

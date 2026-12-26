import type { Customer } from "@/types/customer"
import type { OrderProgressList } from "@/types/daily-report-progress"
import type { Order } from "@/types/order"
import type { Product } from "@/types/product"
import type { ShipmentOrderMatchList } from "@/types/shipment"
import { defineShots } from "../../tools/ui-shots/kit"

/** 注文の一覧の画面（すべての注文・起票の確認・承認）。顧客・製品・注文はダミー値 */

const PRODUCTS: Product[] = Array.from({ length: 6 }, (_, i) => ({
  id: i + 1,
  name: `テスト製品 スペーサーリング φ12×${i + 1}`,
  code: `DW-${101 + i}`,
  is_active: true,
  has_process: true,
  has_unconfirmed_process: false,
  tenant_id: "tenant-1",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
}))

const CUSTOMERS: Customer[] = ["A", "B", "C"].map((label, i) => ({
  id: i + 1,
  name: `株式会社テスト顧客工業${label}`,
  alias: `テスト${label}`,
  status: "active",
  tenant_id: "tenant-1",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
}))

const STATUSES: Order["status"][] = [
  "draft",
  "pending_approval",
  "confirmed",
  "in_progress",
  "manufactured",
  "shipped",
]

const ORDERS = Array.from({ length: 18 }, (_, i) => ({
  id: i + 1,
  order_no: `S-${String(i + 1).padStart(4, "0")}`,
  customer_order_no: `PO-2026-${1001 + i}`,
  product_id: (i % PRODUCTS.length) + 1,
  customer_id: (i % CUSTOMERS.length) + 1,
  quantity: 100 * (i + 1),
  desired_deadline: "2027-01-15",
  simulated_deadline: "2027-01-12",
  confirmed_deadline: i % STATUSES.length > 1 ? "2027-01-12" : undefined,
  status: STATUSES[i % STATUSES.length],
  order_type: "production",
  customer_certainty: "confirmed",
  is_scheduled: true,
  source_type: "manual",
  order_date: "2026-12-01",
  tenant_id: "tenant-1",
  created_at: "2026-12-01T00:00:00Z",
})) satisfies Partial<Order>[]

const PROGRESS: OrderProgressList = { computed_at: null, items: [] }
const MATCHES: ShipmentOrderMatchList = { latest_sales_date: null, items: [] }

defineShots({
  screen: "orders",
  title: "注文の一覧",
  now: "2026-12-26T10:00:00+09:00",
  api: {
    "/products": PRODUCTS,
    "/customers": CUSTOMERS,
    "/orders": ORDERS,
    "/daily-reports/order-progress": PROGRESS,
    "/shipments/order-matches": MATCHES,
  },
  states: [
    { id: "all", title: "すべての注文", path: "/orders", ready: (page) => page.getByText("S-0018").first() },
    { id: "intake", title: "起票の確認", path: "/orders/intake", ready: (page) => page.getByText("S-0001").first() },
    { id: "approval", title: "承認", path: "/orders/approval", ready: (page) => page.getByText("S-0002").first() },
  ],
})

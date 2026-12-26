import type { Product } from "@/types/product"
import type {
  OrderLeadTime,
  ProductLeadTimeDetail,
  ProductLeadTimesResponse,
  ProductLeadTimeStat,
  ProductLeadTimeSummary,
} from "@/types/product-lead-time"
import { defineShots } from "../../tools/ui-shots/kit"

/** 製品マスタ（一覧と、完了までの日数）。製品・注文はダミー値 */

const PRODUCTS: Product[] = Array.from({ length: 45 }, (_, i) => i + 1).map((id) => ({
  id,
  name: `テスト製品 スペーサーリング ${id}`,
  code: id % 4 === 2 ? null : `DW-${100 + id}`,
  is_active: true,
  has_process: id !== 7,
  has_unconfirmed_process: id === 4,
  tenant_id: "tenant-1",
  created_at: `2026-01-01T00:00:${String(id).padStart(2, "0")}Z`,
  updated_at: "2026-01-01T00:00:00Z",
}))

function summary(overrides: Partial<ProductLeadTimeSummary>): ProductLeadTimeSummary {
  return {
    product_id: 1,
    includes_stock: false,
    basis: "actual",
    days: 24.5,
    p80_days: 35,
    order_count: 6,
    shipped_count: 6,
    manufactured_count: 0,
    corrected_count: 0,
    stock_order_count: 1,
    routing_days: 40,
    routing_quantity: 1000,
    computed_at: "2026-12-26T00:00:00Z",
    ...overrides,
  }
}

/** 値の種類がひととおり出るようにする */
const LEAD_TIMES: ProductLeadTimesResponse = {
  items: [
    summary({}),
    summary({ product_id: 2, basis: "report", days: 18, p80_days: null, order_count: 0 }),
    summary({ product_id: 3, days: 130.5, p80_days: 235, shipped_count: 2, manufactured_count: 4 }),
    summary({ product_id: 4, basis: "stock_only", days: null, p80_days: null, order_count: 0 }),
    summary({ product_id: 5, basis: "routing", days: 7, p80_days: null, order_count: 0 }),
    summary({ product_id: 6, days: 12, p80_days: null, order_count: 2, shipped_count: 1, manufactured_count: 1 }),
  ],
}

function stat(overrides: Partial<ProductLeadTimeStat>): ProductLeadTimeStat {
  return {
    includes_stock: false,
    segment: "order_to_completion",
    month: null,
    sample_count: 6,
    median_days: 24.5,
    p80_days: 35,
    min_days: 12,
    max_days: 71,
    stddev_days: 20.5,
    ...overrides,
  }
}

function order(id: number, overrides: Partial<OrderLeadTime>): OrderLeadTime {
  return {
    order_id: id,
    order_no: `S-${String(id).padStart(4, "0")}`,
    quantity: 1000,
    ordered_on: "2026-10-01",
    source: "shipped",
    completed_on: "2026-10-25",
    first_process_on: "2026-10-19",
    next_process_on: "2026-10-20",
    next_process_name: "カシメ",
    lead_days: 24,
    process_days: 6,
    next_process_days: 19,
    is_stock: false,
    excluded: false,
    corrected_completed_on: null,
    is_pending: false,
    ...overrides,
  }
}

const DETAIL: ProductLeadTimeDetail = {
  product_id: 1,
  summaries: [summary({}), summary({ includes_stock: true, days: 22 })],
  stats: [
    stat({}),
    stat({ segment: "process_to_completion", median_days: 6, p80_days: 9, min_days: 3, max_days: 14, stddev_days: 3.1 }),
    stat({ segment: "assembly_to_inspection", sample_count: 3, median_days: 3, p80_days: null, min_days: 1, max_days: 4, stddev_days: null }),
    stat({ month: "2026-10-01" }),
    stat({ month: "2026-11-01", median_days: 21 }),
  ],
  orders: [
    order(1, {}),
    order(2, { is_stock: true, completed_on: "2026-10-03", lead_days: 2 }),
    order(3, { source: "manufactured", excluded: true, is_pending: true }),
    order(4, { source: "corrected", corrected_completed_on: "2026-10-20", lead_days: 19 }),
  ],
}

defineShots({
  screen: "product-master",
  title: "製品マスタ",
  api: {
    "/products": PRODUCTS,
    "/products/lead-times": LEAD_TIMES,
    "/products/1/lead-time": DETAIL,
  },
  states: [
    {
      id: "list",
      title: "一覧",
      path: "/master/products",
      ready: (page) => page.getByText("24.5日"),
    },
    {
      id: "highlight",
      title: "製品を強調",
      path: "/master/products?highlight=25",
      ready: (page) => page.getByText("スペーサーリング 25"),
    },
    {
      id: "empty",
      title: "製品が0件",
      path: "/master/products",
      api: { "/products": [] satisfies Product[] },
      ready: (page) => page.getByText("製品がありません"),
    },
    {
      id: "lead-time",
      title: "完了までの日数",
      path: "/master/products/1/lead-time",
      ready: (page) => page.getByText("S-0004"),
      fullPage: true,
    },
  ],
})

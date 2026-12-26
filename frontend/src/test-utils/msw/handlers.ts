import { http, HttpResponse } from "msw"
import type { Product } from "@/types/product"
import type { Customer } from "@/types/customer"

/** apiClient のベース URL（vitest.setup.ts の NEXT_PUBLIC_API_URL と揃える）。 */
export const API_BASE = "http://localhost:8000"

export const sampleProducts: Product[] = [
  {
    id: 1,
    name: "テスト製品A",
    code: "P-001",
    is_active: true,
    has_process: true,
    has_unconfirmed_process: false,
    tenant_id: "tenant-1",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: 2,
    name: "テスト製品B",
    code: null,
    is_active: false,
    has_process: false,
    has_unconfirmed_process: true,
    tenant_id: "tenant-1",
    created_at: "2026-01-02T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
  },
]

export const sampleCustomers: Customer[] = [
  {
    id: 1,
    name: "テスト顧客A",
    status: "active",
    tenant_id: "tenant-1",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: 2,
    name: "テスト顧客B",
    status: "active",
    tenant_id: "tenant-1",
    created_at: "2026-01-02T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
  },
]

/**
 * デフォルトのハンドラ。個別テストは `server.use(...)` で上書きする。
 */
export const handlers = [
  http.get(`${API_BASE}/products`, () => HttpResponse.json(sampleProducts)),
  // 製品マスタの一覧が引く、受注から完了までの日数（Issue #824）。既定はなし
  http.get(`${API_BASE}/products/lead-times`, () => HttpResponse.json({ items: [] })),
  http.get(`${API_BASE}/customers`, () => HttpResponse.json(sampleCustomers)),
  http.get(`${API_BASE}/production-schedules`, () => HttpResponse.json([])),
  // 日報で追わない工程（Issue #681）。工程ルートの画面・受注詳細・ガントの詳細シートが読む
  http.get(`${API_BASE}/untracked-process-names`, () => HttpResponse.json([])),
  // 受注詳細の工程の進捗が、日報で追わない工程を並べるために製品の工程ルートを読む（Issue #681）
  http.get(`${API_BASE}/process-routings`, () => HttpResponse.json([])),
  // 受注一覧の行が引く「未対応の督促」の件数（Issue #619）。既定は督促なし
  http.get(`${API_BASE}/orders/delivery-requests`, () => HttpResponse.json([])),
  http.get(`${API_BASE}/orders/delivery-requests/open-counts`, () => HttpResponse.json([])),
  // 受注詳細の督促・分納の依頼。既定は依頼なし
  http.get(`${API_BASE}/orders/:orderId/delivery-requests`, () => HttpResponse.json([])),
  // 製品マスタの工程管理ダイアログの設備グループ。既定はなし
  http.get(`${API_BASE}/equipment-groups`, () => HttpResponse.json([])),
  // 日報の実績の①の「受注待ち」の一覧（Issue #792）。既定はなし
  http.get(`${API_BASE}/daily-reports/ignored-names`, () => HttpResponse.json([])),
  // 送品の消し込みが引く弥生の売上伝票の最終取り込み日時（Issue #662）。既定は未取り込み
  http.get(`${API_BASE}/shipment-files`, () => HttpResponse.json({ last_received_at: null, files: [] })),
  // 送品の消し込み・サイドバーの件数が引く弥生の売上明細の送品（Issue #667）。既定は明細なし
  http.get(`${API_BASE}/shipments/order-matches`, () =>
    HttpResponse.json({ latest_sales_date: null, items: [] }),
  ),
  // 送品の消し込みの「要確認」が引く受注に当たらない弥生の明細（Issue #682）。既定は明細なし
  http.get(`${API_BASE}/shipments/unmatched-entries`, () =>
    HttpResponse.json({
      latest_sales_date: null,
      since: null,
      counts: { unmatched_customer: 0, unmatched_product: 0, no_order: 0, ambiguous: 0 },
      truncated: false,
      items: [],
    }),
  ),
  // 送品の消し込みの「要確認」・送品の候補の行が引く日報の進捗が追いついていない受注（Issue #683）。既定はなし
  http.get(`${API_BASE}/shipments/order-reviews`, () =>
    HttpResponse.json({
      computed_at: null,
      counts: { no_routing: 0, process_mismatch: 0, customer_or_stock: 0, missing_report: 0 },
      items: [],
    }),
  ),
  http.get(`${API_BASE}/shipments/customers`, () => HttpResponse.json([])),
  http.get(`${API_BASE}/shipments/products`, () => HttpResponse.json([])),
  // 督促・分納の依頼一覧が引く日報の進捗（Issue #635）。既定は進捗なし
  http.get(`${API_BASE}/daily-reports/order-progress`, () =>
    HttpResponse.json({ computed_at: null, items: [] }),
  ),
  // 日報の名寄せ（製品）の確認ダイアログが引く顧客の未出荷受注（Issue #646）。既定は受注なし
  http.get(`${API_BASE}/daily-reports/customer-open-orders`, () => HttpResponse.json([])),
  // 日報の名寄せ（製品）の行が引く、実績の結び付いていない受注の製品（Issue #704）と、
  // 製品のピッカーを開くと引く似ている製品（全製品）。既定はどちらもなし
  http.get(`${API_BASE}/daily-reports/product-candidates`, () => HttpResponse.json([])),
  http.get(`${API_BASE}/daily-reports/customer-ordered-products`, () => HttpResponse.json([])),
  // マスタの工程名（工程の別名の対応付け先・工程管理ダイアログの工程名の選択肢）。既定はなし
  http.get(`${API_BASE}/daily-reports/process-names`, () => HttpResponse.json([])),
  // 日報の実績のハブの②の件数（工程ルートと日報の工程が合わない製品、Issue #708）。既定はなし
  http.get(`${API_BASE}/daily-reports/product-processes`, () => HttpResponse.json([])),
  // 日報の実績のハブの③の件数・③のページ（受注の無い製造の行き先、Issue #741）。既定はなし
  http.get(`${API_BASE}/daily-reports/unordered`, () =>
    HttpResponse.json({
      computed_at: null,
      since: null,
      items: [],
      assignments: [],
      reviewed: [],
    }),
  ),
  // 日報の実績のハブが引く、自動検査機と外観検査の数が合わないロット（Issue #820）。既定はなし
  http.get(`${API_BASE}/daily-reports/inspection-lot-differences`, () => HttpResponse.json([])),
  // ③の「日報を直してもらう」の行の日報の行（Issue #745）。既定はなし
  http.get(`${API_BASE}/daily-reports/unallocated-actuals`, () => HttpResponse.json([])),
  // 受注詳細の製造完了（推定。Issue #823）。既定は推定なし
  http.get(`${API_BASE}/orders/:orderId/manufactured`, ({ params }) =>
    HttpResponse.json({
      order_id: Number(params.orderId),
      manufactured_on: null,
      evidence: null,
      correction: null,
    }),
  ),
  // 受注詳細の工程の進捗（Issue #491）。引き当てのダイアログも使う（Issue #673）。既定は未集計
  http.get(`${API_BASE}/orders/:orderId/progress`, ({ params }) =>
    HttpResponse.json({ order_id: Number(params.orderId), computed_at: null, processes: [] }),
  ),
  // 受注詳細の「作り置きからの引き当て」（Issue #624）。既定は引き当てなし
  http.get(`${API_BASE}/daily-reports/orders/:orderId/stock-assignments`, () =>
    HttpResponse.json({
      computed_at: null,
      assignable: true,
      product_name: null,
      product_code: null,
      process_names: [],
      stock_estimates: [],
      assignments: [],
      candidates: {},
      candidate_totals: {},
    }),
  ),
]

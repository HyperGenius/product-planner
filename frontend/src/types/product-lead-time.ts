/**
 * 受注から完了までの実績の日数の型（Issue #824）。
 * Backend の `app/models/master/product_lead_time_schemas.py` と一致させること。日付はすべて "YYYY-MM-DD"
 */

/** 代表の日数の出し方。`stock_only` は作り置きらしい注文しか無い製品 */
export type LeadTimeBasis = "actual" | "report" | "routing" | "stock_only"

/** 注文の完了日の出どころ。`corrected` は人が直した日 */
export type LeadTimeSource = "shipped" | "manufactured" | "corrected"

export type LeadTimeSegment =
  | "order_to_completion"
  | "process_to_completion"
  | "order_to_next_process"
  | "assembly_to_inspection"

export interface ProductLeadTimeSummary {
  product_id: number
  /** 作り置きらしい注文を含めた値か */
  includes_stock: boolean
  basis: LeadTimeBasis
  days: number | null
  p80_days: number | null
  order_count: number
  shipped_count: number
  manufactured_count: number
  corrected_count: number
  /** 完了した注文のうち、作り置きらしいもの */
  stock_order_count: number
  /** 工程の標準時間の積み上げと、計算に使った数量 */
  routing_days: number | null
  routing_quantity: number | null
  computed_at: string
}

/** GET /products/lead-times */
export interface ProductLeadTimesResponse {
  items: ProductLeadTimeSummary[]
}

export interface ProductLeadTimeStat {
  includes_stock: boolean
  segment: LeadTimeSegment
  /** 月の初日。null は全期間 */
  month: string | null
  sample_count: number
  median_days: number
  p80_days: number | null
  min_days: number
  max_days: number
  stddev_days: number | null
}

export interface OrderLeadTime {
  order_id: number
  order_no: string | null
  quantity: number | null
  ordered_on: string | null
  source: LeadTimeSource | null
  completed_on: string | null
  first_process_on: string | null
  next_process_on: string | null
  next_process_name: string | null
  lead_days: number | null
  process_days: number | null
  next_process_days: number | null
  is_stock: boolean
  /** 今の人の修正 */
  excluded: boolean
  corrected_completed_on: string | null
  /** 人の修正が、まだ集計に入っていない */
  is_pending: boolean
}

/** GET /products/{product_id}/lead-time */
export interface ProductLeadTimeDetail {
  product_id: number
  summaries: ProductLeadTimeSummary[]
  stats: ProductLeadTimeStat[]
  orders: OrderLeadTime[]
}

/** PUT /products/{product_id}/lead-time/orders/{order_id}。両方とも既定の値なら計算の値に戻る */
export interface OrderLeadTimeOverride {
  excluded: boolean
  completed_on: string | null
}

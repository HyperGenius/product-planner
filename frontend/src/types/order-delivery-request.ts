/**
 * 顧客からの督促・分割納入の依頼の型 (Issue #619)。
 * Backend の `app/models/transaction/delivery_request_schema.py` と一致させること。
 */

/** order_change: 承認依頼以降の受注と製品・希望納期が同じで、数量・注文番号の違う注文書の明細（Issue #734） */
export type DeliveryRequestKind = "delivery_chase" | "split_delivery" | "order_change"

export interface OrderDeliveryRequest {
  id: string
  order_id: number | null
  kind: DeliveryRequestKind
  extracted_product_name: string | null
  quantity: number | null
  /** 日付のみ（"YYYY-MM-DD"）。`parseISO()` で読む */
  requested_date: string | null
  body_snippet: string | null
  /** 依頼元の注文書の注文番号（order_change だけが持つ。Issue #734） */
  customer_order_no: string | null
  resolved_at: string | null
  created_at: string
}

export interface OpenDeliveryRequestCount {
  order_id: number
  count: number
}

/** 未対応の依頼の一覧の1行（Issue #622）。未紐づけは order_id が null */
export interface OpenDeliveryRequestListItem extends OrderDeliveryRequest {
  order_number: string | null
  customer_name: string | null
  /** 受注の現状（Issue #635）。未紐づけは null。日付は日付のみ（"YYYY-MM-DD"）で `parseISO()` で読む */
  order_quantity: number | null
  /** 受注の注文番号（依頼の注文番号と見比べる。Issue #734） */
  order_customer_order_no: string | null
  desired_deadline: string | null
  confirmed_deadline: string | null
  simulated_deadline: string | null
}

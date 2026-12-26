/**
 * 製造完了（推定）の根拠と修正の型（Issue #823）。
 * Backend の `app/models/transaction/order_manufactured.py` と一致させること。日付はすべて "YYYY-MM-DD"
 */

/** 製造完了と推定した根拠。`assembly_*` は検査と結び付けた直近のカシメ */
export interface ManufacturedEvidence {
  inspection_process_name: string | null
  inspection_first_on: string | null
  inspection_last_on: string | null
  inspection_qty: number
  assembly_process_name: string | null
  assembly_on: string | null
  assembly_qty: number
}

/** この注文に関わる最後の修正。`order_id` の製造完了を取り消し、`reassigned_order_id` に付け替えた */
export interface ManufacturedCorrection {
  id: number
  order_id: number
  reassigned_order_id: number | null
  manufactured_on: string
  created_at: string
}

/** GET /orders/{order_id}/manufactured */
export interface OrderManufactured {
  order_id: number
  manufactured_on: string | null
  evidence: ManufacturedEvidence | null
  correction: ManufacturedCorrection | null
}

/** POST /orders/{order_id}/manufactured/reject */
export interface ManufacturedRejectResponse {
  correction_id: number
}

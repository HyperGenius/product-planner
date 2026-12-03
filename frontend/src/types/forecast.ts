import type { MemberRole } from "@/types/member"

/**
 * 内示（Issue #726 / #728、Epic #721）。Backend の `app/models/transaction/forecast_schema.py` と揃える。
 * 日付は "YYYY-MM-DD"（`parseISO()` で読む）、日時は ISO 8601。
 */
export type ForecastCertainty = "forecast" | "forecast_tentative"
export type ForecastStatus = "open" | "canceled"
export type ForecastEventKind =
  | "created_from_document"
  | "updated_from_document"
  | "document_not_applied"
  | "manually_updated"
  | "linked"
  | "unlinked"
  | "canceled"
  | "reopened"

/** 手で直した後に届いた注文書の値（反映していない値） */
export interface ForecastPendingDocument {
  quantity: number | null
  desired_deadline: string | null
  certainty: ForecastCertainty | null
  received_at: string
}

export interface ForecastListItem {
  id: number
  customer_id: number | null
  customer_name: string | null
  product_id: number | null
  product_name: string | null
  product_code: string | null
  /** 製品が未照合のときに出す注文書の品名 */
  extracted_product_name: string | null
  period_start: string | null
  period_end: string | null
  quantity: number | null
  desired_deadline: string | null
  certainty: ForecastCertainty
  status: ForecastStatus
  manually_edited_at: string | null
  source_received_at: string | null
  pending_document: ForecastPendingDocument | null
  /** 期間の最後の月が今月より前 */
  is_past: boolean
}

export interface ForecastDocument {
  attachment_id: string
  original_filename: string | null
  received_at: string | null
  quantity: number | null
  delivery_date: string | null
  signed_url: string | null
}

export interface ForecastEvent {
  id: number
  kind: ForecastEventKind
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  source_attachment_id: string | null
  /** 手で操作したか（取り込みは false） */
  by_user: boolean
  created_at: string
}

export interface ForecastDetail extends ForecastListItem {
  documents: ForecastDocument[]
  events: ForecastEvent[]
}

export interface ForecastUpdate {
  quantity: number | null
  desired_deadline: string | null
}

/** 内示を直せるロール。Backend の `FORECAST_EDITOR_ROLES`・RPC の `require_forecast_editor()` と揃える */
export const FORECAST_EDITOR_ROLES = [
  "president",
  "order_handler",
  "platform_admin",
] as const satisfies readonly MemberRole[]

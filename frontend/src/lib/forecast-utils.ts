import { format, parseISO } from "date-fns"
import { buildNewOrderHref } from "@/lib/order-prefill-utils"
import type { ProductForecastMark } from "@/types/daily-report-progress"
import type {
  ForecastCertainty,
  ForecastEvent,
  ForecastEventKind,
  ForecastLinkMethod,
  ForecastListItem,
  ForecastOrderState,
} from "@/types/forecast"

/**
 * 内示の画面の表示規則（Issue #728 / #730、Epic #721）。
 */

export const FORECAST_CERTAINTY_LABELS: Record<ForecastCertainty, string> = {
  forecast: "内示",
  forecast_tentative: "内々示",
}

/** 受注済みの状態。未受注は一覧で印を出さない */
export const FORECAST_ORDER_STATE_LABELS: Record<ForecastOrderState, string> = {
  none: "未受注",
  partial: "一部受注",
  ordered: "受注済み",
}

export const FORECAST_LINK_METHOD_LABELS: Record<ForecastLinkMethod, string> = {
  auto: "自動",
  manual: "手で結び付け",
  created_from_forecast: "内示から作成",
}

/** 結び付けを外した理由（履歴の after.reason） */
const UNLINK_REASON_LABELS: Record<string, string> = {
  manual: "手で解除",
  order_changed: "受注の変更",
  replaced: "別の内示から作成",
}

/** 一覧の表示の切り替え */
export const FORECAST_VIEWS = [
  { value: "upcoming", label: "今月以降" },
  { value: "past", label: "過去" },
  { value: "canceled", label: "取り消し" },
] as const

export type ForecastView = (typeof FORECAST_VIEWS)[number]["value"]

export function filterForecasts(items: ForecastListItem[], view: ForecastView): ForecastListItem[] {
  return items.filter((item) => {
    if (view === "canceled") return item.status === "canceled"
    if (item.status === "canceled") return false
    return view === "past" ? item.is_past : !item.is_past
  })
}

/** 期間（月の1日）の表示。「2026年12月」「2027年1月〜3月」「2026年12月〜2027年2月」 */
export function formatForecastPeriod(start: string | null, end: string | null): string {
  if (!start || !end) return "－"
  const s = parseISO(start)
  const e = parseISO(end)
  const first = format(s, "yyyy年M月")
  if (start === end) return first
  if (s.getFullYear() === e.getFullYear()) return `${first}〜${format(e, "M月")}`
  return `${first}〜${format(e, "yyyy年M月")}`
}

/** 製品の表示。製品が決まっていなければ注文書の品名 */
export function forecastProductLabel(item: ForecastListItem): string {
  if (item.product_name) {
    return item.product_code ? `${item.product_name}（${item.product_code}）` : item.product_name
  }
  return item.extracted_product_name ?? "－"
}

export function formatForecastQuantity(quantity: number | null | undefined): string {
  return quantity === null || quantity === undefined ? "－" : quantity.toLocaleString()
}

export function formatForecastDate(value: string | null | undefined): string {
  return value ? format(parseISO(value), "M月d日") : "－"
}

/** 内示から受注の作成を開く URL（作った受注を内示に結び付け、内示の一覧へ戻る） */
export function newOrderHrefForForecast(item: ForecastListItem): string {
  return buildNewOrderHref({
    customerId: item.customer_id,
    productId: item.product_id,
    quantity: item.quantity,
    desiredDeadline: item.desired_deadline,
    returnTo: "/orders/forecasts",
    forecastId: item.id,
  })
}

/** 受注の表示（注文番号が無ければ ID） */
export function forecastOrderLabel(order: { order_id: number; order_no?: string | null }): string {
  return order.order_no ?? `#${order.order_id}`
}

export const FORECAST_EVENT_LABELS: Record<ForecastEventKind, string> = {
  created_from_document: "注文書から作成",
  updated_from_document: "注文書で更新",
  document_not_applied: "注文書の値を反映せず",
  manually_updated: "手で変更",
  linked: "受注と結び付け",
  unlinked: "受注との結び付けを解除",
  canceled: "取り消し",
  reopened: "取り消しを解除",
}

const VALUE_LABELS: Record<string, string> = {
  quantity: "数量",
  desired_deadline: "希望納期",
  certainty: "確度",
}

function formatValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return "－"
  if (key === "quantity" && typeof value === "number") return value.toLocaleString()
  if (key === "desired_deadline" && typeof value === "string") return formatForecastDate(value)
  if (key === "certainty" && (value === "forecast" || value === "forecast_tentative")) {
    return FORECAST_CERTAINTY_LABELS[value]
  }
  return String(value)
}

/**
 * 履歴の値の変化（「数量 36,000 → 30,000」）。前の値が無い（作成）ときは値だけを並べる。
 * 履歴の before / after は API からの外部入力なので、知っている項目だけを読む
 */
export function describeForecastEventValues(event: ForecastEvent): string[] {
  const before = event.before ?? {}
  const after = event.after ?? {}
  if (event.kind === "linked" || event.kind === "unlinked") {
    return describeLinkEvent(event, before, after)
  }
  return Object.keys(VALUE_LABELS).flatMap((key) => {
    if (!(key in after)) return []
    const label = VALUE_LABELS[key]
    if (event.before === null) return [`${label} ${formatValue(key, after[key])}`]
    if (before[key] === after[key]) return []
    return [`${label} ${formatValue(key, before[key])} → ${formatValue(key, after[key])}`]
  })
}

/** 結び付け・外しの履歴（「受注 R-5（自動）」）。before / after は外部入力なので形を確かめて読む */
function describeLinkEvent(
  event: ForecastEvent,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const orderId = event.kind === "linked" ? after.order_id : before.order_id
  if (typeof orderId !== "number") return []
  const order = `受注 ${forecastOrderLabel({ order_id: orderId, order_no: event.order_no })}`
  if (event.kind === "linked") {
    const method = after.method
    const label =
      method === "auto" || method === "manual" || method === "created_from_forecast"
        ? FORECAST_LINK_METHOD_LABELS[method]
        : null
    return [label ? `${order}（${label}）` : order]
  }
  const reason = typeof after.reason === "string" ? UNLINK_REASON_LABELS[after.reason] : undefined
  return [reason ? `${order}（${reason}）` : order]
}

/**
 * 日報の実績の画面に並べる内示の印の表示（Issue #732）。「顧客A・2026年12月・300個（受注済み 100個）」。
 * 分からない値は省く（顧客不明だけは書く）
 */
export function forecastMarkLabel(mark: ProductForecastMark): string {
  const parts = [mark.customer_name ?? "顧客不明"]
  if (mark.period_start && mark.period_end) {
    parts.push(formatForecastPeriod(mark.period_start, mark.period_end))
  }
  if (mark.quantity !== null) parts.push(`${mark.quantity.toLocaleString()}個`)
  const label = parts.join("・")
  return mark.order_state === "partial"
    ? `${label}（受注済み ${mark.ordered_quantity.toLocaleString()}個）`
    : label
}

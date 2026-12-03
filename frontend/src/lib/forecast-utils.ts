import { format, parseISO } from "date-fns"
import { buildNewOrderHref } from "@/lib/order-prefill-utils"
import type {
  ForecastCertainty,
  ForecastEvent,
  ForecastEventKind,
  ForecastListItem,
} from "@/types/forecast"

/**
 * 内示の画面の表示規則（Issue #728、Epic #721）。
 */

export const FORECAST_CERTAINTY_LABELS: Record<ForecastCertainty, string> = {
  forecast: "内示",
  forecast_tentative: "内々示",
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

/** 内示から受注の作成を開く URL（作ったら内示の一覧へ戻る） */
export function newOrderHrefForForecast(item: ForecastListItem): string {
  return buildNewOrderHref({
    customerId: item.customer_id,
    productId: item.product_id,
    quantity: item.quantity,
    desiredDeadline: item.desired_deadline,
    returnTo: "/orders/forecasts",
  })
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
  return Object.keys(VALUE_LABELS).flatMap((key) => {
    if (!(key in after)) return []
    const label = VALUE_LABELS[key]
    if (event.before === null) return [`${label} ${formatValue(key, after[key])}`]
    if (before[key] === after[key]) return []
    return [`${label} ${formatValue(key, before[key])} → ${formatValue(key, after[key])}`]
  })
}

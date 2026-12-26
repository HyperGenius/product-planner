import type {
  LeadTimeBasis,
  LeadTimeSegment,
  LeadTimeSource,
  ProductLeadTimeStat,
  ProductLeadTimeSummary,
} from "@/types/product-lead-time"

/** これより少ない件数では「8割が収まる日数」と標準偏差が無い。Backend の `MIN_SAMPLES_FOR_SPREAD` と揃える */
export const LEAD_TIME_MIN_SAMPLES = 5

export const LEAD_TIME_SOURCE_LABELS: Record<LeadTimeSource, string> = {
  shipped: "送品の実績",
  manufactured: "製造完了（推定）",
  corrected: "手で直した日",
}

const BASIS_LABELS: Record<Exclude<LeadTimeBasis, "actual">, string> = {
  report: "日報から推定",
  routing: "計算値",
  stock_only: "作り置きのみ",
}

export const LEAD_TIME_SEGMENTS: { segment: LeadTimeSegment; label: string }[] = [
  { segment: "order_to_completion", label: "受注 → 完了" },
  { segment: "process_to_completion", label: "最初の工程 → 完了" },
  { segment: "order_to_next_process", label: "受注 → 内職の次の工程" },
  { segment: "assembly_to_inspection", label: "カシメ → 外観検査" },
]

export function productLeadTimeHref(productId: number): string {
  return `/master/products/${productId}/lead-time`
}

export function formatDays(days: number | null | undefined): string {
  return days == null ? "－" : `${days.toLocaleString("ja-JP")}日`
}

export function formatDayRange(stat: Pick<ProductLeadTimeStat, "min_days" | "max_days">): string {
  return `${stat.min_days}〜${stat.max_days}日`
}

/** 注文の実績でない値か（実績と見分けがつく見た目にする） */
export function isEstimatedLeadTime(summary: ProductLeadTimeSummary): boolean {
  return summary.basis === "report" || summary.basis === "routing"
}

/** 計算の種類。注文の実績なら出どころごとの件数を並べる */
export function leadTimeBasisLabel(summary: ProductLeadTimeSummary): string {
  if (summary.basis !== "actual") return BASIS_LABELS[summary.basis]
  const counts: [LeadTimeSource, number][] = [
    ["shipped", summary.shipped_count],
    ["manufactured", summary.manufactured_count],
    ["corrected", summary.corrected_count],
  ]
  return counts
    .filter(([, count]) => count > 0)
    .map(([source, count]) => `${LEAD_TIME_SOURCE_LABELS[source]} ${count}件`)
    .join("・")
}

export function hasFewSamples(summary: ProductLeadTimeSummary): boolean {
  return summary.basis === "actual" && summary.order_count < LEAD_TIME_MIN_SAMPLES
}

/** 実績と、工程の標準時間の積み上げとの差（実績が長ければ正）。実績の値でなければ null */
export function routingGapDays(summary: ProductLeadTimeSummary): number | null {
  if (summary.days === null || summary.routing_days === null || summary.basis === "routing") {
    return null
  }
  return summary.days - summary.routing_days
}

export function formatGap(gap: number): string {
  if (gap === 0) return "差なし"
  return `${gap > 0 ? "+" : "−"}${formatDays(Math.abs(gap))}`
}

/** "2026-12-01" → "2026年12月" */
export function formatMonth(month: string): string {
  const [year, m] = month.split("-")
  return `${year}年${Number(m)}月`
}

export function overallStat(
  stats: ProductLeadTimeStat[],
  segment: LeadTimeSegment,
  includesStock: boolean,
): ProductLeadTimeStat | undefined {
  return stats.find(
    (s) => s.segment === segment && s.includes_stock === includesStock && s.month === null,
  )
}

/** 受注 → 完了の月ごとの値を新しい月から */
export function monthlyStats(
  stats: ProductLeadTimeStat[],
  includesStock: boolean,
): (ProductLeadTimeStat & { month: string })[] {
  return stats
    .filter(
      (s): s is ProductLeadTimeStat & { month: string } =>
        s.segment === "order_to_completion" &&
        s.includes_stock === includesStock &&
        s.month !== null,
    )
    .sort((a, b) => b.month.localeCompare(a.month))
}

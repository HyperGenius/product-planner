import {
  formatDayRange,
  formatDays,
  formatGap,
  formatMonth,
  hasFewSamples,
  isEstimatedLeadTime,
  leadTimeBasisLabel,
  LEAD_TIME_SEGMENTS,
  monthlyStats,
  overallStat,
  routingGapDays,
} from "@/lib/product-lead-time-utils"
import { cn } from "@/lib/utils"
import type { ProductLeadTimeStat, ProductLeadTimeSummary } from "@/types/product-lead-time"

function Figure({
  label,
  value,
  note,
  muted,
}: {
  label: string
  value: string
  note?: string
  muted?: boolean
}) {
  return (
    <div className="rounded-lg border bg-card p-4 shadow-sm">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd>
        <span
          className={cn("text-2xl font-semibold tabular-nums", muted && "text-muted-foreground")}
        >
          {value}
        </span>
        {note && <span className="mt-1 block text-xs text-muted-foreground">{note}</span>}
      </dd>
    </div>
  )
}

/** 代表の日数と、工程の積み上げとの差 */
export function LeadTimeFigures({
  summary,
  stats,
}: {
  summary: ProductLeadTimeSummary
  stats: ProductLeadTimeStat[]
}) {
  const overall = overallStat(stats, "order_to_completion", summary.includes_stock)
  const gap = routingGapDays(summary)
  const estimated = isEstimatedLeadTime(summary)
  return (
    <div className="space-y-2">
      <dl className="grid gap-3 sm:grid-cols-3">
        <Figure
          label="真ん中の値"
          value={`${estimated ? "約" : ""}${formatDays(summary.days)}`}
          note={leadTimeBasisLabel(summary)}
          muted={estimated}
        />
        <Figure
          label="8割が収まる日数"
          value={formatDays(summary.p80_days)}
          note={
            hasFewSamples(summary)
              ? "件数が少ない"
              : overall
                ? `最短〜最長 ${formatDayRange(overall)}`
                : undefined
          }
        />
        <Figure
          label="工程の積み上げ"
          value={formatDays(summary.routing_days)}
          note={
            [
              summary.routing_quantity !== null &&
                `${summary.routing_quantity.toLocaleString("ja-JP")}個のとき`,
              gap !== null && `真ん中の値との差 ${formatGap(gap)}`,
            ]
              .filter(Boolean)
              .join("・") || undefined
          }
        />
      </dl>
      {!summary.includes_stock && summary.stock_order_count > 0 && (
        <p className="text-sm text-muted-foreground">
          作り置きの可能性がある注文 {summary.stock_order_count}件を除いた日数
        </p>
      )}
    </div>
  )
}

const HEAD = "whitespace-nowrap px-3 py-2 font-medium"
const NUM = "whitespace-nowrap px-3 py-2 text-right tabular-nums"

function StatTable({
  label,
  firstColumn,
  rows,
}: {
  label: string
  firstColumn: string
  rows: { key: string; name: string; stat: ProductLeadTimeStat | undefined }[]
}) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-sm" aria-label={label}>
        <thead>
          <tr className="border-b text-left text-muted-foreground">
            <th className={HEAD}>{firstColumn}</th>
            <th className={cn(HEAD, "text-right")}>件数</th>
            <th className={cn(HEAD, "text-right")}>真ん中の値</th>
            <th className={cn(HEAD, "text-right")}>8割が収まる日数</th>
            <th className={cn(HEAD, "text-right")}>最短〜最長</th>
            <th className={cn(HEAD, "text-right")}>標準偏差</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, name, stat }) => (
            <tr key={key} className="border-b last:border-0">
              <td className="whitespace-nowrap px-3 py-2">{name}</td>
              <td className={NUM}>{stat ? `${stat.sample_count}件` : "－"}</td>
              <td className={NUM}>{formatDays(stat?.median_days)}</td>
              <td className={NUM}>{formatDays(stat?.p80_days)}</td>
              <td className={NUM}>{stat ? formatDayRange(stat) : "－"}</td>
              <td className={NUM}>{formatDays(stat?.stddev_days)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function LeadTimeSegmentTable({
  stats,
  includesStock,
}: {
  stats: ProductLeadTimeStat[]
  includesStock: boolean
}) {
  return (
    <StatTable
      label="区間ごとの日数"
      firstColumn="区間"
      rows={LEAD_TIME_SEGMENTS.map(({ segment, label }) => ({
        key: segment,
        name: label,
        stat: overallStat(stats, segment, includesStock),
      }))}
    />
  )
}

export function LeadTimeMonthlyTable({
  stats,
  includesStock,
}: {
  stats: ProductLeadTimeStat[]
  includesStock: boolean
}) {
  const rows = monthlyStats(stats, includesStock)
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">完了した注文はまだありません</p>
  }
  return (
    <StatTable
      label="月ごとの推移"
      firstColumn="完了した月"
      rows={rows.map((stat) => ({ key: stat.month, name: formatMonth(stat.month), stat }))}
    />
  )
}

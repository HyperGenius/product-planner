import Link from "next/link"
import {
  Calculator,
  ChartNoAxesColumn,
  CircleDashed,
  ClipboardList,
  Package,
  type LucideIcon,
} from "lucide-react"
import {
  formatDays,
  hasFewSamples,
  isEstimatedLeadTime,
  productLeadTimeHref,
} from "@/lib/product-lead-time-utils"
import { cn } from "@/lib/utils"
import type { ProductLeadTimeSummary } from "@/types/product-lead-time"

type LeadTimeMark = "manufactured" | "few" | "report" | "routing" | "stock_only"

/** 一覧の日数の横に出すアイコン。意味は製品マスタのヘルプ（`ProductListHelp`）に同じ並びで出す */
export const LEAD_TIME_MARKS: Record<
  LeadTimeMark,
  { icon: LucideIcon; label: string; description: string }
> = {
  manufactured: {
    icon: CircleDashed,
    label: "推定を含む",
    description: "製造完了日（日報の外観検査からの推定）を完了日にした注文が入っている",
  },
  few: { icon: ChartNoAxesColumn, label: "件数が少ない", description: "完了した注文が5件未満" },
  report: {
    icon: ClipboardList,
    label: "日報から推定",
    description: "完了した注文が無く、日報の区間ごとの日数を足した値",
  },
  routing: {
    icon: Calculator,
    label: "計算値",
    description: "実績が無く、工程の標準時間を合計した値",
  },
  stock_only: {
    icon: Package,
    label: "作り置きのみ",
    description: "完了した注文が、作り置きの可能性があるものだけ",
  },
}

function marksOf(summary: ProductLeadTimeSummary): LeadTimeMark[] {
  if (summary.basis !== "actual") return [summary.basis]
  const marks: LeadTimeMark[] = []
  if (summary.manufactured_count > 0) marks.push("manufactured")
  if (hasFewSamples(summary)) marks.push("few")
  return marks
}

/**
 * 製品マスタの一覧の「真ん中の値 / 8割が収まる日数」（詳細の画面へのリンク。Issue #824）。
 * 注文の実績でない値は薄い色と「約」で見分ける
 */
export function LeadTimeCell({ summary }: { summary: ProductLeadTimeSummary | undefined }) {
  if (!summary) return <span className="text-muted-foreground">－</span>
  const estimated = isEstimatedLeadTime(summary)
  return (
    <Link
      href={productLeadTimeHref(summary.product_id)}
      className="group inline-flex items-center gap-2 whitespace-nowrap"
    >
      <span
        className={cn(
          "tabular-nums underline-offset-4 group-hover:underline",
          (estimated || summary.days === null) && "text-muted-foreground",
        )}
      >
        {estimated && "約"}
        {formatDays(summary.days)}
        {summary.days !== null && (
          <span className="text-muted-foreground"> / {formatDays(summary.p80_days)}</span>
        )}
      </span>
      {marksOf(summary).map((mark) => {
        const { icon: Icon, label } = LEAD_TIME_MARKS[mark]
        return (
          <span key={mark} role="img" aria-label={label} title={label}>
            <Icon className="h-4 w-4 text-muted-foreground" aria-hidden />
          </span>
        )
      })}
    </Link>
  )
}

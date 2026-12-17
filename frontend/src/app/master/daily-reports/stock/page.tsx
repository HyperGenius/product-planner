"use client"

import { StockOrderDecisions } from "@/components/daily-report-unordered/stock-order-decisions"
import { StockEstimates } from "@/components/daily-report-coverage/stock-estimates"
import { DailyReportPageLayout } from "@/components/daily-reports/daily-report-page-layout"
import {
  useCanEditDailyReportNames,
  useDailyReportWorklist,
} from "@/hooks/use-daily-report-worklist"
import { DAILY_REPORT_STOCK_META, DAILY_REPORT_WORK_META } from "@/lib/daily-report-worklist-utils"

/**
 * 日報の実績の④ 受注を起票するか作り置きにするか決める ＋ 作り置きの推定（Issue #591 / #707 / #794）
 * URL: /master/daily-reports/stock
 *
 * 見出しの件数は決める行の数（`counts.stockOrders`、ハブの④と同じ）。下の推定（参考）の製品の数はハブの参考に出す
 */
export default function DailyReportStockPage() {
  const { worklist, counts, coverage, unordered, computedAt } = useDailyReportWorklist()
  const canEdit = useCanEditDailyReportNames()
  const meta = DAILY_REPORT_WORK_META.stock

  return (
    <DailyReportPageLayout
      title={`④ ${meta.label}`}
      count={counts.stockOrders}
      unit={meta.unit}
      computedAt={computedAt}
      isCoverageError={coverage.isError}
    >
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto">
        {!unordered.isError && (
          <StockOrderDecisions
            groups={worklist.stockOrders}
            reviewed={unordered.data?.reviewed ?? []}
            nonOrder={worklist.reference.nonOrder}
            nonOrderMarks={unordered.data?.non_order_marks ?? []}
            canEdit={canEdit}
          />
        )}
        <section aria-label={DAILY_REPORT_STOCK_META.label} className="space-y-2">
          <h2 className="text-sm font-semibold">{DAILY_REPORT_STOCK_META.label}</h2>
          <StockEstimates canEdit={canEdit} />
        </section>
      </div>
    </DailyReportPageLayout>
  )
}

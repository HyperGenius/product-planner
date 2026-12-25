"use client"

import {
  DailyReportPageLayout,
  ListStatus,
} from "@/components/daily-reports/daily-report-page-layout"
import { InspectionLotList } from "@/components/daily-reports/inspection-lot-list"
import { useDailyReportCoverage } from "@/hooks/use-daily-report-coverage"
import { useInspectionLotDifferences } from "@/hooks/use-inspection-lot-differences"
import { DEFAULT_PERIOD_MONTHS } from "@/lib/daily-report-coverage-utils"
import { DAILY_REPORT_INSPECTION_META } from "@/lib/daily-report-worklist-utils"

/**
 * 自動検査機と外観検査の数が合わないロット（Issue #820）
 * URL: /master/daily-reports/inspections
 *
 * 確認済みにする操作は置かない（日報を直して取り込み直すと一覧から消える）
 */
export default function DailyReportInspectionsPage() {
  const lots = useInspectionLotDifferences()
  const coverage = useDailyReportCoverage(DEFAULT_PERIOD_MONTHS)

  return (
    <DailyReportPageLayout
      title={DAILY_REPORT_INSPECTION_META.label}
      count={{ value: lots.data?.length ?? null, isError: lots.isError }}
      unit={DAILY_REPORT_INSPECTION_META.unit}
      computedAt={coverage.data?.computed_at ?? null}
      isCoverageError={coverage.isError}
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        {lots.data && !lots.isError ? (
          <InspectionLotList lots={lots.data} />
        ) : (
          <ListStatus isLoading={lots.isLoading} isError={lots.isError} />
        )}
      </div>
    </DailyReportPageLayout>
  )
}

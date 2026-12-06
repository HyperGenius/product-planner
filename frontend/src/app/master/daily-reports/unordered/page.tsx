"use client"

import * as React from "react"
import { UnorderedGroupList } from "@/components/daily-report-unordered/unordered-group-list"
import {
  DailyReportPageLayout,
  ListStatus,
  PeriodFilter,
} from "@/components/daily-reports/daily-report-page-layout"
import { useDailyReportWorklist } from "@/hooks/use-daily-report-worklist"
import { DEFAULT_PERIOD_MONTHS } from "@/lib/daily-report-coverage-utils"
import { DAILY_REPORT_WORK_META } from "@/lib/daily-report-worklist-utils"

/**
 * 日報の実績の③ 受注の無い製造を確かめる（Issue #707 / #741、Epic #739）
 * URL: /master/daily-reports/unordered
 *
 * 行は `GET /daily-reports/unordered` の (製品, 日報の顧客先, 行き先) のまとまりで、絞り込みは「やること」（行き先）。
 * 件数は参考の行き先を除いたまとまりの数（製品）で、ハブの③・「すべて」の行数と一致する。
 * 引き当ての行から受注に引き当てると、行は一覧の下の「引き当てた・確かめた実績」に移る（Issue #742）
 */
export default function DailyReportUnorderedPage() {
  const [months, setMonths] = React.useState<number | null>(DEFAULT_PERIOD_MONTHS)
  const { worklist, counts, coverage, unordered, computedAt } = useDailyReportWorklist(months)
  const meta = DAILY_REPORT_WORK_META.unordered

  return (
    <DailyReportPageLayout
      title={`③ ${meta.label}`}
      count={counts.unordered}
      unit={meta.unit}
      computedAt={computedAt}
      isCoverageError={coverage.isError}
    >
      <PeriodFilter months={months} onChange={setMonths} />
      {unordered.isLoading || unordered.isError ? (
        <ListStatus isLoading={unordered.isLoading} isError={unordered.isError} />
      ) : (
        <UnorderedGroupList
          key={String(months)}
          groups={worklist.unordered}
          references={worklist.reference.unordered}
          assignments={unordered.data?.assignments ?? []}
        />
      )}
    </DailyReportPageLayout>
  )
}

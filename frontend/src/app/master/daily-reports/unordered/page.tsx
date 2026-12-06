"use client"

import * as React from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { UnorderedGroupList } from "@/components/daily-report-unordered/unordered-group-list"
import {
  DailyReportPageLayout,
  ListStatus,
  PeriodFilter,
} from "@/components/daily-reports/daily-report-page-layout"
import { useDailyReportWorklist } from "@/hooks/use-daily-report-worklist"
import { DEFAULT_PERIOD_MONTHS } from "@/lib/daily-report-coverage-utils"
import { DAILY_REPORT_WORK_META, dailyReportPageHref } from "@/lib/daily-report-worklist-utils"
import { CREATED_ORDER_PARAM, parseCreatedOrderId } from "@/lib/order-prefill-utils"

/**
 * 日報の実績の③ 受注の無い製造を確かめる（Issue #707 / #741、Epic #739）
 * URL: /master/daily-reports/unordered
 *
 * 行は `GET /daily-reports/unordered` の (製品, 日報の顧客先, 行き先) のまとまりで、絞り込みは「やること」（行き先）。
 * 件数は参考の行き先を除いたまとまりの数（製品）で、ハブの③・「すべて」の行数と一致する。
 * 引き当ての行から受注に引き当てると、行は一覧の下の「引き当てた・確かめた実績」に移る（Issue #742）。
 * 起票の行で予備として残す・見込みで作ったを記録した行も同じ欄に移り、件数に数えない（Issue #745）。
 *
 * 起票の行から受注を作って戻ると、クエリ `created_order` で作った受注を受け取り（外部入力なので `parseCreatedOrderId()` で検証）、
 * 取り直しが終わってから一覧に渡して引き当てを確かめる（Issue #743）。再読み込みで開き直さないよう、受け取ったらクエリを外す
 */
export default function DailyReportUnorderedPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const [months, setMonths] = React.useState<number | null>(DEFAULT_PERIOD_MONTHS)
  const { worklist, counts, coverage, unordered, computedAt } = useDailyReportWorklist(months)
  const meta = DAILY_REPORT_WORK_META.unordered
  const [createdOrderId, setCreatedOrderId] = React.useState(() =>
    parseCreatedOrderId(searchParams),
  )
  const hasCreatedOrderParam = searchParams?.get(CREATED_ORDER_PARAM) != null
  React.useEffect(() => {
    if (hasCreatedOrderParam) router.replace(dailyReportPageHref("unordered"))
  }, [hasCreatedOrderParam, router])
  const clearCreatedOrder = React.useCallback(() => setCreatedOrderId(null), [])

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
          reviewed={unordered.data?.reviewed ?? []}
          // 作った受注を受け取る前の結果（受注を起票する行のまま）で判定しないよう、取り直しが終わってから渡す
          createdOrderId={unordered.isFetching ? null : createdOrderId}
          onCreatedOrderSeen={clearCreatedOrder}
        />
      )}
    </DailyReportPageLayout>
  )
}

"use client"

import { useQuery } from "@tanstack/react-query"
import { apiClient } from "@/lib/api-client"
import type { DailyReportCoverage } from "@/types/daily-report-progress"

/**
 * 日報の照合状況のフック (Issue #542)。
 *
 * 割り付け・照合状況は cron（10〜15分間隔）がテナント単位で再計算して保存するので、画面からは参照するだけ。
 * 未照合キューで別名を登録しても、ここに反映されるのは次の再計算の後。
 */
export const DAILY_REPORT_COVERAGE_QUERY_KEY = ["daily-report-coverage"]

/** 照合状況のサマリと未割当のまとめ。`months` は直近何か月（今月を含む）か。null ならすべての期間 */
export function useDailyReportCoverage(months: number | null) {
  return useQuery<DailyReportCoverage>({
    queryKey: [...DAILY_REPORT_COVERAGE_QUERY_KEY, "summary", months],
    queryFn: () => {
      const params = new URLSearchParams()
      if (months !== null) params.set("months", String(months))
      const query = params.toString()
      return apiClient<DailyReportCoverage>(
        `/daily-reports/coverage${query ? `?${query}` : ""}`,
      )
    },
  })
}

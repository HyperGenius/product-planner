"use client"

import { useQuery } from "@tanstack/react-query"
import { DAILY_REPORT_COVERAGE_QUERY_KEY } from "@/hooks/use-daily-report-coverage"
import { apiClient } from "@/lib/api-client"
import type { DailyReportUnordered } from "@/types/daily-report-unordered"

/**
 * ③「受注の無い製造を確かめる」の行き先（`GET /daily-reports/unordered`、Issue #740 / #741）。
 *
 * 照合状況と同じく cron が保存した未割当の実績から求めるので、キーを照合状況（`["daily-report-coverage"]`）の配下に置き、
 * 照合状況を無効化するミューテーション（作り置きの引き当て・内示・受注の変更）で一緒に取り直す。
 * `months` は直近何か月（今月を含む）か。null ならすべての期間
 */
export function useDailyReportUnordered(months: number | null) {
  return useQuery<DailyReportUnordered>({
    queryKey: [...DAILY_REPORT_COVERAGE_QUERY_KEY, "unordered", months],
    queryFn: () => {
      const params = new URLSearchParams()
      if (months !== null) params.set("months", String(months))
      const query = params.toString()
      return apiClient<DailyReportUnordered>(
        `/daily-reports/unordered${query ? `?${query}` : ""}`,
      )
    },
  })
}

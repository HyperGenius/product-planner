"use client"

import { useQuery } from "@tanstack/react-query"
import { DAILY_REPORT_COVERAGE_QUERY_KEY } from "@/hooks/use-daily-report-coverage"
import { apiClient } from "@/lib/api-client"
import type { UnallocatedActual } from "@/types/daily-report-progress"
import type { DailyReportUnordered, UnorderedGroup } from "@/types/daily-report-unordered"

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

/** 「日報を直してもらう」の行で出す日報の行の上限（新しい順） */
export const UNORDERED_REPORT_ROWS_LIMIT = 100

/**
 * ③の「日報を直してもらう」の行の元の日報の行（Issue #745）。加工日が空欄の実績なので期間では絞らない。
 * 日報の顧客先が照合できていない行（`customer_id` が null）は API で絞れないので、取得後に除く。`group` が null の間は取得しない
 */
export function useUnorderedReportRows(
  group: Pick<UnorderedGroup, "product_id" | "customer_id"> | null,
) {
  return useQuery<UnallocatedActual[]>({
    queryKey: [
      ...DAILY_REPORT_COVERAGE_QUERY_KEY,
      "unordered-report-rows",
      group?.product_id,
      group?.customer_id,
    ],
    queryFn: async () => {
      const params = new URLSearchParams({
        product_id: String(group!.product_id),
        reason: "no_work_date",
        limit: String(UNORDERED_REPORT_ROWS_LIMIT),
      })
      if (group!.customer_id !== null) params.set("customer_id", String(group!.customer_id))
      const rows = await apiClient<UnallocatedActual[]>(`/daily-reports/unallocated-actuals?${params}`)
      return rows.filter((row) => row.customer_id === group!.customer_id)
    },
    enabled: group !== null,
  })
}

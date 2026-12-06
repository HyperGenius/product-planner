"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { DAILY_REPORT_COVERAGE_QUERY_KEY } from "@/hooks/use-daily-report-coverage"
import { apiClient } from "@/lib/api-client"
import type { UnorderedReviewInput, UnorderedReviewRecord } from "@/types/daily-report-unordered"

/**
 * ③の「受注を起票する」の行で確かめた結果（予備として残す・見込みで作った）の記録（Issue #745）。
 *
 * 無効化は ③（`["daily-report-coverage"]` 配下。ハブの件数も同じキーから出る）。
 * 記録した行は一覧から消えて unmount するので、結果は `mutateAsync()` の Promise で受け取る
 */
function useInvalidateUnorderedReviews() {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: DAILY_REPORT_COVERAGE_QUERY_KEY })
}

/** 確かめた結果を記録する（同じ行の記録があれば書き換える） */
export function useAddUnorderedReview() {
  const invalidate = useInvalidateUnorderedReviews()
  return useMutation({
    mutationFn: (data: UnorderedReviewInput) =>
      apiClient<UnorderedReviewRecord>("/daily-reports/unordered/reviews", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: invalidate,
  })
}

/** 確かめた結果を取り消す（元に戻す）。行は「受注を起票する」に戻る */
export function useDeleteUnorderedReview() {
  const invalidate = useInvalidateUnorderedReviews()
  return useMutation({
    mutationFn: (reviewId: string) =>
      apiClient<void>(`/daily-reports/unordered/reviews/${reviewId}`, { method: "DELETE" }),
    onSuccess: invalidate,
  })
}

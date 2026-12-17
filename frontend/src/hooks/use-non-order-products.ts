"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { DAILY_REPORT_COVERAGE_QUERY_KEY } from "@/hooks/use-daily-report-coverage"
import { apiClient } from "@/lib/api-client"
import type { NonOrderMark } from "@/types/daily-report-unordered"

/**
 * ①の「受注以外の生産」で登録した製品の印（Issue #794）。印のある製品の日報の実績は、作り置きのページの
 * 「受注を起票するか作り置きにするか」に出ない。無効化は③・作り置きのページ（`["daily-report-coverage"]` 配下。ハブの件数も同じ）
 */
function useInvalidateNonOrderMarks() {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: DAILY_REPORT_COVERAGE_QUERY_KEY })
}

/** 製品に受注以外の生産の印を付ける（付けてあれば同じ印が返る） */
export function useAddNonOrderMark() {
  const invalidate = useInvalidateNonOrderMarks()
  return useMutation({
    mutationFn: (productId: number) =>
      apiClient<NonOrderMark>("/daily-reports/unordered/non-order-products", {
        method: "POST",
        body: JSON.stringify({ product_id: productId }),
      }),
    onSuccess: invalidate,
  })
}

/** 印を外す（取り消す）。製品の行は「受注を起票するか作り置きにするか」に戻る */
export function useDeleteNonOrderMark() {
  const invalidate = useInvalidateNonOrderMarks()
  return useMutation({
    mutationFn: (markId: string) =>
      apiClient<void>(`/daily-reports/unordered/non-order-products/${markId}`, {
        method: "DELETE",
      }),
    onSuccess: invalidate,
  })
}

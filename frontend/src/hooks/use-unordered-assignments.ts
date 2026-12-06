"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { DAILY_REPORT_COVERAGE_QUERY_KEY } from "@/hooks/use-daily-report-coverage"
import { DAILY_REPORT_STOCK_QUERY_KEY } from "@/hooks/use-daily-report-stock"
import { apiClient } from "@/lib/api-client"
import type {
  UnorderedAssignmentInput,
  UnorderedAssignmentResult,
} from "@/types/daily-report-unordered"

/**
 * ③の行から受注への引き当て（Issue #742）。受注詳細の作り置きの引き当て（#624）と同じ記録に足す・減らす。
 *
 * 無効化は ③（`["daily-report-coverage"]` 配下）と受注詳細の引き当て（`["daily-report-stock"]` 配下）。
 * ③の行は引き当てると一覧から消えて unmount するので、結果は `mutateAsync()` の Promise で受け取る
 * （`mutate` に渡したコールバックは呼ばれない）。無効化はフックの `onSuccess` なので unmount しても走る
 */
function useInvalidateUnorderedAssignments() {
  const queryClient = useQueryClient()
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: DAILY_REPORT_COVERAGE_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: DAILY_REPORT_STOCK_QUERY_KEY }),
    ])
}

/** ③の行の実績を受注に引き当てる（既存の引き当てに足す） */
export function useAddUnorderedAssignment() {
  const invalidate = useInvalidateUnorderedAssignments()
  return useMutation({
    mutationFn: (data: UnorderedAssignmentInput) =>
      apiClient<UnorderedAssignmentResult>("/daily-reports/unordered/assignments", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: invalidate,
  })
}

/** 引き当て先を変える（取り消して別の受注に引き当てる） */
export function useRetargetUnorderedAssignment() {
  const invalidate = useInvalidateUnorderedAssignments()
  return useMutation({
    mutationFn: ({ assignmentId, orderId }: { assignmentId: string; orderId: number }) =>
      apiClient<UnorderedAssignmentResult>(
        `/daily-reports/unordered/assignments/${assignmentId}/retarget`,
        { method: "POST", body: JSON.stringify({ order_id: orderId }) },
      ),
    onSuccess: invalidate,
  })
}

/** ③からの引き当てを取り消す（元に戻す）。足した分だけ減らす */
export function useCancelUnorderedAssignment() {
  const invalidate = useInvalidateUnorderedAssignments()
  return useMutation({
    mutationFn: (assignmentId: string) =>
      apiClient<UnorderedAssignmentResult>(`/daily-reports/unordered/assignments/${assignmentId}`, {
        method: "DELETE",
      }),
    onSuccess: invalidate,
  })
}

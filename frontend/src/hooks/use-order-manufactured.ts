"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { DAILY_REPORT_PROGRESS_QUERY_KEY } from "@/hooks/use-daily-report-progress"
import { invalidateOrdersAndShipments } from "@/hooks/use-orders"
import { apiClient } from "@/lib/api-client"
import type { ManufacturedRejectResponse, OrderManufactured } from "@/types/order-manufactured"

/** 製造完了（推定）の根拠と修正（Issue #823）。キーは ["orders"] 配下なので注文の無効化で取り直される */
export function useOrderManufactured(orderId: number) {
  return useQuery<OrderManufactured>({
    queryKey: ["orders", orderId, "manufactured"],
    queryFn: () => apiClient<OrderManufactured>(`/orders/${orderId}/manufactured`),
    enabled: !!orderId,
  })
}

function useInvalidateManufactured() {
  const queryClient = useQueryClient()
  return () => {
    invalidateOrdersAndShipments(queryClient)
    queryClient.invalidateQueries({ queryKey: DAILY_REPORT_PROGRESS_QUERY_KEY })
  }
}

/** 製造完了を取り消し、選んだ注文に付け替える（`reassignToOrderId` が null なら取り消すだけ） */
export function useRejectManufactured(orderId: number) {
  const invalidate = useInvalidateManufactured()
  return useMutation({
    mutationFn: (reassignToOrderId: number | null) =>
      apiClient<ManufacturedRejectResponse>(`/orders/${orderId}/manufactured/reject`, {
        method: "POST",
        body: JSON.stringify({ reassign_to_order_id: reassignToOrderId }),
      }),
    onSuccess: invalidate,
  })
}

/** 製造完了の修正を元に戻す */
export function useCancelManufacturedCorrection(orderId: number) {
  const invalidate = useInvalidateManufactured()
  return useMutation({
    mutationFn: (correctionId: number) =>
      apiClient<void>(`/orders/${orderId}/manufactured/corrections/${correctionId}/cancel`, {
        method: "POST",
      }),
    onSuccess: invalidate,
  })
}

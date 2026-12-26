"use client"

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { PRODUCTS_QUERY_KEY } from "@/hooks/use-products"
import { apiClient } from "@/lib/api-client"
import type {
  OrderLeadTimeOverride,
  ProductLeadTimeDetail,
  ProductLeadTimesResponse,
} from "@/types/product-lead-time"

/** 全製品の、受注から完了までの代表の日数（Issue #824） */
export function useProductLeadTimes(includeStock: boolean) {
  return useQuery<ProductLeadTimesResponse>({
    queryKey: [...PRODUCTS_QUERY_KEY, "lead-times", includeStock],
    queryFn: () =>
      apiClient<ProductLeadTimesResponse>(`/products/lead-times?include_stock=${includeStock}`),
    // 作り置きの切り替えで一覧が読み込み中に戻らないようにする
    placeholderData: keepPreviousData,
  })
}

/** 製品1つの分布・区間ごとの日数・推移・元になった注文 */
export function useProductLeadTime(productId: number | null) {
  return useQuery<ProductLeadTimeDetail>({
    queryKey: [...PRODUCTS_QUERY_KEY, productId, "lead-time"],
    queryFn: () => apiClient<ProductLeadTimeDetail>(`/products/${productId}/lead-time`),
    enabled: productId !== null,
  })
}

/** 注文を集計から外す・完了日を直す */
export function useSaveOrderLeadTimeOverride(productId: number) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ orderId, override }: { orderId: number; override: OrderLeadTimeOverride }) =>
      apiClient<void>(`/products/${productId}/lead-time/orders/${orderId}`, {
        method: "PUT",
        body: JSON.stringify(override),
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: [...PRODUCTS_QUERY_KEY, productId, "lead-time"],
      }),
  })
}

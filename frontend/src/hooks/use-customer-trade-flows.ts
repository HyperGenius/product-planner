"use client"

import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { apiClient } from "@/lib/api-client"
import type { CustomerTradeFlow, CustomerTradeFlowCreate } from "@/types/customer"

const TRADE_FLOWS_KEY = ["customer-trade-flows"]

/** ③の行き先（`["daily-report-coverage"]` 配下）は商流を見て決めるので一緒に取り直す */
function invalidateTradeFlows(queryClient: QueryClient) {
  queryClient.invalidateQueries({ queryKey: TRADE_FLOWS_KEY })
  queryClient.invalidateQueries({ queryKey: ["daily-report-coverage"] })
}

/** 商流の一覧（Issue #744） */
export function useCustomerTradeFlows() {
  return useQuery<CustomerTradeFlow[]>({
    queryKey: TRADE_FLOWS_KEY,
    queryFn: () => apiClient<CustomerTradeFlow[]>("/customer-trade-flows"),
  })
}

/** 商流を登録する。登録済みの組み合わせは 409 */
export function useCreateCustomerTradeFlow() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: CustomerTradeFlowCreate) =>
      apiClient<CustomerTradeFlow>("/customer-trade-flows", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => invalidateTradeFlows(queryClient),
  })
}

/** 商流を削除する */
export function useDeleteCustomerTradeFlow() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (flowId: string) =>
      apiClient(`/customer-trade-flows/${flowId}`, { method: "DELETE" }),
    onSuccess: () => invalidateTradeFlows(queryClient),
  })
}

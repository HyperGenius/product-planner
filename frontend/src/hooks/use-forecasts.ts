"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { DAILY_REPORT_COVERAGE_QUERY_KEY } from "@/hooks/use-daily-report-coverage"
import { DAILY_REPORT_STOCK_QUERY_KEY } from "@/hooks/use-daily-report-stock"
import { apiClient } from "@/lib/api-client"
import { useCurrentMember } from "@/hooks/use-tenant-members"
import {
  FORECAST_EDITOR_ROLES,
  type ForecastDetail,
  type ForecastLinkMethod,
  type ForecastListItem,
  type ForecastUpdate,
} from "@/types/forecast"

/**
 * 内示のフック（Issue #728 / #730、Epic #721）。
 *
 * 内示は取り込み（cron）が注文書から作り・更新する。画面からは数量・希望納期を直す・取り消す・解除する・
 * 受注を結び付ける・外す。受注との自動の結び付けは受注の作成・変更で決まるので、受注を変えるミューテーションも
 * このキーを無効化する（`invalidateOrdersAndShipments()`）
 */
export const FORECASTS_QUERY_KEY = ["forecasts"]

export function useForecasts() {
  return useQuery<ForecastListItem[]>({
    queryKey: FORECASTS_QUERY_KEY,
    queryFn: () => apiClient<ForecastListItem[]>("/forecasts"),
  })
}

export function useForecast(id: number | null) {
  return useQuery<ForecastDetail>({
    queryKey: [...FORECASTS_QUERY_KEY, id],
    queryFn: () => apiClient<ForecastDetail>(`/forecasts/${id}`),
    enabled: id !== null,
  })
}

/** 内示を直せるロールか（ロール取得中は false） */
export function useCanEditForecasts(): boolean {
  const { data: member } = useCurrentMember()
  const role = member?.role ?? null
  return role !== null && (FORECAST_EDITOR_ROLES as readonly string[]).includes(role)
}

function useForecastMutation<TVariables>(
  request: (variables: TVariables) => Promise<ForecastDetail>,
) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: request,
    onSuccess: (detail) => {
      queryClient.setQueryData([...FORECASTS_QUERY_KEY, detail.id], detail)
      queryClient.invalidateQueries({ queryKey: FORECASTS_QUERY_KEY })
      // 日報の実績の受注の無い製造・作り置きに、まだ受注になっていない内示を並べている（Issue #732）
      queryClient.invalidateQueries({ queryKey: DAILY_REPORT_COVERAGE_QUERY_KEY })
      queryClient.invalidateQueries({ queryKey: DAILY_REPORT_STOCK_QUERY_KEY })
    },
  })
}

/** 数量・希望納期を直す（以後の注文書で上書きされない） */
export function useUpdateForecast() {
  return useForecastMutation(({ id, values }: { id: number; values: ForecastUpdate }) =>
    apiClient<ForecastDetail>(`/forecasts/${id}`, {
      method: "PATCH",
      body: JSON.stringify(values),
    }),
  )
}

/** 取り消す（canceled: true）・取り消しを解除する（false） */
export function useSetForecastCanceled() {
  return useForecastMutation(({ id, canceled }: { id: number; canceled: boolean }) =>
    apiClient<ForecastDetail>(`/forecasts/${id}/${canceled ? "cancel" : "reopen"}`, {
      method: "POST",
    }),
  )
}

/** 受注を内示に結び付ける（「受注にする」で作った受注は method: "created_from_forecast"） */
export function useLinkForecastOrder() {
  return useForecastMutation(
    ({
      id,
      orderId,
      method = "manual",
    }: {
      id: number
      orderId: number
      method?: Exclude<ForecastLinkMethod, "auto">
    }) =>
      apiClient<ForecastDetail>(`/forecasts/${id}/links`, {
        method: "POST",
        body: JSON.stringify({ order_id: orderId, method }),
      }),
  )
}

/** 受注との結び付けを外す（手で外した組み合わせは自動で結び付け直さない） */
export function useUnlinkForecastOrder() {
  return useForecastMutation(({ id, orderId }: { id: number; orderId: number }) =>
    apiClient<ForecastDetail>(`/forecasts/${id}/links/${orderId}`, { method: "DELETE" }),
  )
}

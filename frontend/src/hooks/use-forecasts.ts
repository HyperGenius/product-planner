"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { apiClient } from "@/lib/api-client"
import { useCurrentMember } from "@/hooks/use-tenant-members"
import {
  FORECAST_EDITOR_ROLES,
  type ForecastDetail,
  type ForecastListItem,
  type ForecastUpdate,
} from "@/types/forecast"

/**
 * 内示のフック（Issue #728、Epic #721）。
 *
 * 内示は取り込み（cron）が注文書から作り・更新する。画面からは数量・希望納期を直す・取り消す・解除するだけ。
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

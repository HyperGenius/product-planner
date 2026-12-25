"use client"

import { useQuery } from "@tanstack/react-query"
import { apiClient } from "@/lib/api-client"
import type { InspectionLotDifference } from "@/types/daily-report-inspection-lots"

/** 自動検査機と外観検査の数が合わないロット（Issue #820）。ハブの件数とページの一覧で同じ結果を使う */
export function useInspectionLotDifferences() {
  return useQuery<InspectionLotDifference[]>({
    queryKey: ["daily-report-inspection-lots"],
    queryFn: () =>
      apiClient<InspectionLotDifference[]>("/daily-reports/inspection-lot-differences"),
  })
}

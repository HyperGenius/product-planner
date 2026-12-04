import * as React from "react"
import Link from "next/link"
import { forecastMarkLabel } from "@/lib/forecast-utils"
import type { ProductForecastMark } from "@/types/daily-report-progress"

/**
 * その製品のまだ受注になっていない内示の印（Issue #732）。受注の無い製造・作り置きの行に並べ、内示の詳細へ移れる。
 * 出す内示の条件はヘルプ（`DailyReportHelp`）に書く
 */
export function ProductForecastMarks({ forecasts }: { forecasts: ProductForecastMark[] }) {
  if (forecasts.length === 0) return null
  return (
    <span className="block text-xs">
      内示：
      {forecasts.map((mark, i) => (
        <React.Fragment key={mark.forecast_id}>
          {i > 0 && "、"}
          <Link
            href={`/orders/forecasts/${mark.forecast_id}`}
            className="text-primary underline underline-offset-2"
            onClick={(e) => e.stopPropagation()}
          >
            {forecastMarkLabel(mark)}
          </Link>
        </React.Fragment>
      ))}
    </span>
  )
}

import { http, HttpResponse } from "msw"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import type { ForecastDetail, ForecastListItem } from "@/types/forecast"

/** 内示の画面のテストのフィクスチャ（Issue #728 / #730） */
export function makeForecast(overrides: Partial<ForecastListItem> = {}): ForecastListItem {
  return {
    id: 1,
    customer_id: 7,
    customer_name: "顧客A",
    product_id: 100,
    product_name: "フィルター",
    product_code: "FC-1",
    extracted_product_name: "FILTER COMP",
    period_start: "2026-12-01",
    period_end: "2026-12-01",
    quantity: 36000,
    desired_deadline: null,
    certainty: "forecast",
    status: "open",
    manually_edited_at: null,
    source_received_at: "2026-11-01T00:00:00+00:00",
    pending_document: null,
    is_past: false,
    ordered_quantity: 0,
    order_state: "none",
    ...overrides,
  }
}

export function makeForecastDetail(overrides: Partial<ForecastDetail> = {}): ForecastDetail {
  return {
    ...makeForecast(),
    documents: [],
    events: [],
    links: [],
    candidate_orders: [],
    ...overrides,
  }
}

export function mockForecasts(items: ForecastListItem[]): void {
  server.use(http.get(`${API_BASE}/forecasts`, () => HttpResponse.json(items)))
}

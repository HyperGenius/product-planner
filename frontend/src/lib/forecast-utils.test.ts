import { describe, expect, it } from "vitest"
import { parseQuantityInput } from "@/components/forecasts/forecast-edit-dialog"
import { parseNewOrderPrefill } from "@/lib/order-prefill-utils"
import { makeForecast } from "@/test-utils/forecast"
import type { ForecastEvent } from "@/types/forecast"
import {
  describeForecastEventValues,
  filterForecasts,
  forecastMarkLabel,
  forecastProductLabel,
  formatForecastPeriod,
  newOrderHrefForForecast,
} from "./forecast-utils"

describe("formatForecastPeriod", () => {
  it("1か月・同じ年の複数月・年をまたぐ期間・不明", () => {
    expect(formatForecastPeriod("2026-12-01", "2026-12-01")).toBe("2026年12月")
    expect(formatForecastPeriod("2027-01-01", "2027-03-01")).toBe("2027年1月〜3月")
    expect(formatForecastPeriod("2026-12-01", "2027-02-01")).toBe("2026年12月〜2027年2月")
    expect(formatForecastPeriod(null, null)).toBe("－")
  })
})

describe("filterForecasts", () => {
  const upcoming = makeForecast({ id: 1 })
  const past = makeForecast({ id: 2, is_past: true })
  const canceled = makeForecast({ id: 3, status: "canceled" })
  const canceledPast = makeForecast({ id: 4, status: "canceled", is_past: true })
  const items = [upcoming, past, canceled, canceledPast]

  it("取り消した内示は「取り消し」にだけ出す", () => {
    expect(filterForecasts(items, "upcoming").map((f) => f.id)).toEqual([1])
    expect(filterForecasts(items, "past").map((f) => f.id)).toEqual([2])
    expect(filterForecasts(items, "canceled").map((f) => f.id)).toEqual([3, 4])
  })
})

describe("forecastProductLabel", () => {
  it("製品が決まっていなければ注文書の品名を出す", () => {
    expect(forecastProductLabel(makeForecast())).toBe("フィルター（FC-1）")
    expect(forecastProductLabel(makeForecast({ product_code: null }))).toBe("フィルター")
    expect(
      forecastProductLabel(
        makeForecast({ product_id: null, product_name: null, product_code: null }),
      ),
    ).toBe("FILTER COMP")
  })
})

describe("newOrderHrefForForecast", () => {
  it("顧客・製品・数量・希望納期を初期値にし、作った受注を内示に結び付けて内示の一覧へ戻る", () => {
    const href = newOrderHrefForForecast(makeForecast({ desired_deadline: "2026-12-14" }))
    const prefill = parseNewOrderPrefill(new URL(href, "http://localhost").searchParams)
    expect(prefill).toEqual({
      customerId: 7,
      productId: 100,
      quantity: 36000,
      desiredDeadline: "2026-12-14",
      returnTo: "/orders/forecasts",
      forecastId: 1,
    })
  })

  it("決まっていない値はクエリに載せない", () => {
    const href = newOrderHrefForForecast(
      makeForecast({ customer_id: null, product_id: null, quantity: 0 }),
    )
    expect(href).toBe("/orders/new?return_to=%2Forders%2Fforecasts&forecast_id=1")
  })
})

describe("describeForecastEventValues", () => {
  const base: ForecastEvent = {
    id: 1,
    kind: "manually_updated",
    before: null,
    after: null,
    source_attachment_id: null,
    by_user: true,
    created_at: "2026-11-01T00:00:00+00:00",
  }

  it("変わった値だけを前後で並べる", () => {
    expect(
      describeForecastEventValues({
        ...base,
        before: { quantity: 36000, desired_deadline: null },
        after: { quantity: 30000, desired_deadline: null },
      }),
    ).toEqual(["数量 36,000 → 30,000"])
  })

  it("作成は値だけを並べる", () => {
    expect(
      describeForecastEventValues({
        ...base,
        kind: "created_from_document",
        after: { quantity: 36000, desired_deadline: "2026-12-14", certainty: "forecast_tentative" },
      }),
    ).toEqual(["数量 36,000", "希望納期 12月14日", "確度 内々示"])
  })

  it("取り消しは値を並べない", () => {
    expect(
      describeForecastEventValues({
        ...base,
        kind: "canceled",
        before: { status: "open" },
        after: { status: "canceled" },
      }),
    ).toEqual([])
  })

  it("結び付け・外しは受注と方法・理由を出す（Issue #730）", () => {
    expect(
      describeForecastEventValues({
        ...base,
        kind: "linked",
        after: { order_id: 5, method: "auto", rule: "customer_product_period" },
        order_no: "R-5",
      }),
    ).toEqual(["受注 R-5（自動）"])
    expect(
      describeForecastEventValues({
        ...base,
        kind: "unlinked",
        before: { order_id: 6, method: "auto" },
        after: { reason: "order_changed" },
        order_no: null,
      }),
    ).toEqual(["受注 #6（受注の変更）"])
    // 形の合わない値は出さない
    expect(
      describeForecastEventValues({ ...base, kind: "linked", after: { order_id: "5" } }),
    ).toEqual([])
  })
})

describe("parseQuantityInput", () => {
  it("空欄は null、0以上の整数以外は undefined", () => {
    expect(parseQuantityInput("")).toBeNull()
    expect(parseQuantityInput(" 300 ")).toBe(300)
    expect(parseQuantityInput("0")).toBe(0)
    expect(parseQuantityInput("-1")).toBeUndefined()
    expect(parseQuantityInput("1.5")).toBeUndefined()
    expect(parseQuantityInput("99999999999")).toBeUndefined()
  })
})

describe("forecastMarkLabel（Issue #732）", () => {
  const mark = {
    forecast_id: 1,
    customer_id: 1,
    customer_name: "顧客A",
    period_start: "2027-01-01",
    period_end: "2027-03-01",
    quantity: 1200,
    ordered_quantity: 0,
    order_state: "none" as const,
  }

  it("顧客・期間・数量。一部受注なら受注済みの数を添える", () => {
    expect(forecastMarkLabel(mark)).toBe("顧客A・2027年1月〜3月・1,200個")
    expect(forecastMarkLabel({ ...mark, ordered_quantity: 400, order_state: "partial" })).toBe(
      "顧客A・2027年1月〜3月・1,200個（受注済み 400個）",
    )
  })

  it("分からない値は省き、顧客不明だけは書く", () => {
    expect(
      forecastMarkLabel({
        ...mark,
        customer_name: null,
        period_start: null,
        period_end: null,
        quantity: null,
      }),
    ).toBe("顧客不明")
  })
})

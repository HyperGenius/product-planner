import { describe, expect, it } from "vitest"
import {
  buildNewOrderHref,
  newOrderReturnHref,
  parseCreatedOrderId,
  parseNewOrderPrefill,
  toPositiveInt,
  toValidIsoDate,
  toValidReturnPath,
} from "./order-prefill-utils"

describe("受注作成のクエリの検証（Issue #694）", () => {
  it.each([
    ["1", 1],
    ["120", 120],
    ["2147483647", 2147483647],
    ["0", null],
    ["-3", null],
    ["01", null],
    ["1.5", null],
    ["1e3", null],
    [" 1", null],
    ["abc", null],
    ["2147483648", null],
    ["", null],
    [null, null],
  ])("整数の ID・数量: %s → %s", (value, expected) => {
    expect(toPositiveInt(value)).toBe(expected)
  })

  it.each([
    ["2026-11-30", "2026-11-30"],
    ["2028-02-29", "2028-02-29"],
    ["2026-02-30", null],
    ["2026-13-01", null],
    ["2026-1-5", null],
    ["2026-11-30T00:00:00Z", null],
    ["11/30", null],
    [null, null],
  ])("日付: %s → %s", (value, expected) => {
    expect(toValidIsoDate(value)).toBe(expected)
  })

  it("戻り先は既知のパスだけを受け取る", () => {
    expect(toValidReturnPath("/orders/shipping/register")).toBe("/orders/shipping/register")
    expect(toValidReturnPath("https://example.com/")).toBeNull()
    expect(toValidReturnPath("//example.com/orders/shipping/register")).toBeNull()
    expect(toValidReturnPath("/orders/shipping/register?x=1")).toBeNull()
    expect(toValidReturnPath("constructor")).toBeNull()
    expect(toValidReturnPath("toString")).toBeNull()
    expect(toValidReturnPath(null)).toBeNull()
  })

  it("クエリから初期値と戻り先を取り出し、形の合わない値は null にする", () => {
    expect(
      parseNewOrderPrefill(
        new URLSearchParams({
          customer_id: "3",
          product_id: "x",
          quantity: "120",
          desired_deadline: "2026-02-30",
          return_to: "/orders/shipping/register",
          forecast_id: "0",
        }),
      ),
    ).toEqual({
      customerId: 3,
      productId: null,
      quantity: 120,
      desiredDeadline: null,
      returnTo: "/orders/shipping/register",
      forecastId: null,
    })
    expect(parseNewOrderPrefill(null)).toEqual({
      customerId: null,
      productId: null,
      quantity: null,
      desiredDeadline: null,
      returnTo: null,
      forecastId: null,
    })
  })

  it("URL を組み、読み直すと同じ値になる。null・不正な値はクエリに載せない", () => {
    const href = buildNewOrderHref({
      customerId: 1,
      productId: 101,
      quantity: 120,
      desiredDeadline: "2026-11-30",
      returnTo: "/orders/shipping/register",
      forecastId: 9,
    })
    const url = new URL(href, "http://localhost")
    expect(url.pathname).toBe("/orders/new")
    expect(parseNewOrderPrefill(url.searchParams)).toEqual({
      customerId: 1,
      productId: 101,
      quantity: 120,
      desiredDeadline: "2026-11-30",
      returnTo: "/orders/shipping/register",
      forecastId: 9,
    })

    expect(buildNewOrderHref({ customerId: null, quantity: -1, desiredDeadline: "11/30" })).toBe(
      "/orders/new",
    )
  })
})

describe("作った受注を戻り先へ渡す（Issue #743）", () => {
  it("日報の実績の③へは作った受注の ID を付けて戻り、読み直すと同じ ID になる", () => {
    const href = newOrderReturnHref("/master/daily-reports/unordered", 99)
    expect(href).toBe("/master/daily-reports/unordered?created_order=99")
    expect(parseCreatedOrderId(new URL(href, "http://localhost").searchParams)).toBe(99)
  })

  it("作った受注を受け取らない戻り先・受注が決まらないときは ID を付けない", () => {
    expect(newOrderReturnHref("/orders/shipping/register", 99)).toBe("/orders/shipping/register")
    expect(newOrderReturnHref("/master/daily-reports/unordered")).toBe(
      "/master/daily-reports/unordered",
    )
    expect(newOrderReturnHref("/master/daily-reports/unordered", -1)).toBe(
      "/master/daily-reports/unordered",
    )
    expect(newOrderReturnHref(null, 99)).toBe("/orders")
  })

  it.each([["abc"], ["0"], ["1.5"], [""]])("形の合わない ID（%s）は受け取らない", (value) => {
    expect(parseCreatedOrderId(new URLSearchParams({ created_order: value }))).toBeNull()
  })

  it("③は既知の戻り先", () => {
    expect(
      parseNewOrderPrefill(new URLSearchParams({ return_to: "/master/daily-reports/unordered" }))
        .returnTo,
    ).toBe("/master/daily-reports/unordered")
  })
})

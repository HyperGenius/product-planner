import { describe, expect, it } from "vitest"
import { computeFloorDashboardMetrics } from "@/hooks/use-floor-dashboard-metrics"
import { withoutManufacturedDelay } from "@/lib/daily-report-progress-utils"
import { getDeadlineRiskOrders } from "@/lib/deadline-risk"
import {
  canShipOrder,
  getDeadlineForTab,
  getOrderUrgency,
  getStatusLabel,
  isPlannedDeadlineOverdue,
  STATUS_TABS,
} from "@/lib/order-utils"
import { isDeadlineExceeded } from "@/lib/schedule-label-utils"
import { buildShippingRows } from "@/lib/shipping-candidate-utils"
import type { ProcessProgress } from "@/types/daily-report-progress"
import type { Order } from "@/types/order"

/** 製造完了（Issue #823）は、未送品として残し、納期の遅れ・残りの作業には数えない */
const ORDER: Order = {
  id: 1,
  order_no: "O-1",
  product_id: 1,
  quantity: 100,
  status: "manufactured",
  manufactured_on: "2026-12-03",
  desired_deadline: "2026-12-10",
  confirmed_deadline: "2026-12-12",
  customer_certainty: null,
  is_scheduled: true,
  source_type: "manual",
  tenant_id: "t1",
  created_at: null,
  updated_at: null,
}
const TODAY = "2026-12-20"

describe("製造完了の注文", () => {
  it("タブとラベルがある", () => {
    expect(getStatusLabel("manufactured")).toBe("製造完了")
    expect(STATUS_TABS.map((t) => t.label)).toEqual([
      "すべて",
      "下書き",
      "承認待ち",
      "確定済",
      "生産中",
      "製造完了",
      "送品済み",
      "完了",
      "キャンセル",
    ])
    expect(getDeadlineForTab(ORDER, "manufactured")).toBe("2026-12-12")
  })

  it("送品の消し込みに残り、送品済みにできる", () => {
    expect(canShipOrder(ORDER, "order_handler")).toBe(true)
    expect(buildShippingRows([ORDER], [], TODAY)).toHaveLength(1)
  })

  it("納期の遅れ・受注中に数えない", () => {
    expect(getDeadlineRiskOrders([ORDER], TODAY)).toEqual([])
    expect(computeFloorDashboardMetrics([ORDER], TODAY)).toMatchObject({
      inProductionCount: 0,
      overdueCount: 0,
    })
    expect(getOrderUrgency(ORDER, "", TODAY)).toBeNull()
    expect(isPlannedDeadlineOverdue(ORDER, ORDER.confirmed_deadline)).toBe(false)
    expect(
      isDeadlineExceeded(
        { desired_deadline: "2026-12-10", order_status: "manufactured" },
        new Date(2026, 11, 20),
      ),
    ).toBe(false)
  })

  it("ガントで、実績の足りない工程が残っていても遅れにしない", () => {
    const item = (order_id: number) =>
      ({ order_id, planned_end_datetime: "2026-12-01T00:00:00Z" }) as ProcessProgress

    expect(
      withoutManufacturedDelay(
        [item(1), item(2)],
        [
          { order_id: 1, order_status: "manufactured" },
          { order_id: 2, order_status: "in_progress" },
        ],
      )?.map((p) => p.planned_end_datetime),
    ).toEqual([null, "2026-12-01T00:00:00Z"])
  })
})

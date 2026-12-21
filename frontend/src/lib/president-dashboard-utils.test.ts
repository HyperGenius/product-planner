import { describe, expect, it } from "vitest"
import {
  buildPresidentRiskRows,
  countApprovalRequests,
  riskRowActions,
  splitShippingPreview,
  summarizePresidentRisk,
} from "./president-dashboard-utils"
import type { ProcessProgress } from "@/types/daily-report-progress"
import type { Order } from "@/types/order"

/** 社長ダッシュボードの判定・集計（Issue #803）。DB もレンダリングも不要な純粋関数 */

const NOW = new Date("2026-12-21T03:00:00Z")

function makeOrder(overrides: Partial<Order>): Order {
  return {
    id: 1,
    order_no: "O-001",
    product_id: 10,
    quantity: 1,
    status: "confirmed",
    customer_certainty: null,
    is_scheduled: true,
    source_type: "manual",
    tenant_id: "t1",
    created_at: null,
    updated_at: null,
    ...overrides,
  }
}

function makeProgress(overrides: Partial<ProcessProgress>): ProcessProgress {
  return {
    order_id: 1,
    process_routing_id: 1,
    sequence_order: 1,
    process_name: "曲げ",
    good_qty: 0,
    order_quantity: 10,
    first_actual_date: null,
    last_actual_date: null,
    status: "not_started",
    completed_by: null,
    planned_end_datetime: "2026-12-19T03:00:00Z",
    ...overrides,
  }
}

describe("buildPresidentRiskRows", () => {
  it("承認待ちはシミュ納期が希望納期を超えるものだけ入る", () => {
    const orders = [
      makeOrder({ id: 1, status: "pending_approval", desired_deadline: "2026-12-26", simulated_deadline: "2026-12-31" }),
      makeOrder({ id: 2, status: "pending_approval", desired_deadline: "2026-12-26", simulated_deadline: "2026-12-26" }),
    ]
    const rows = buildPresidentRiskRows(orders, [], NOW)
    expect(rows.map((r) => [r.order.id, r.kind, r.overrunDays])).toEqual([[1, "pending", 5]])
  })

  it("承認済みは確定納期が希望納期を超える生産中の注文が入る", () => {
    const orders = [
      makeOrder({ id: 1, status: "confirmed", desired_deadline: "2026-12-25", confirmed_deadline: "2026-12-28" }),
      makeOrder({ id: 2, status: "in_progress", desired_deadline: "2026-12-25", confirmed_deadline: "2026-12-25" }),
      makeOrder({ id: 3, status: "shipped", desired_deadline: "2026-12-25", confirmed_deadline: "2026-12-30" }),
      makeOrder({ id: 4, status: "draft", desired_deadline: "2026-12-25", simulated_deadline: "2026-12-30" }),
    ]
    const rows = buildPresidentRiskRows(orders, [], NOW)
    expect(rows.map((r) => [r.order.id, r.kind, r.overrunDays])).toEqual([[1, "approved", 3]])
  })

  it("進捗遅れは計画の終了を過ぎて完了していない工程がある生産中の注文が入る", () => {
    const orders = [
      makeOrder({ id: 1, desired_deadline: "2026-12-30", confirmed_deadline: "2026-12-29" }),
      makeOrder({ id: 2, desired_deadline: "2026-12-30", confirmed_deadline: "2026-12-29" }),
    ]
    const progress = [
      makeProgress({ order_id: 1, planned_end_datetime: "2026-12-18T03:00:00Z" }),
      makeProgress({ order_id: 2, status: "completed", planned_end_datetime: "2026-12-18T03:00:00Z" }),
    ]
    const rows = buildPresidentRiskRows(orders, progress, NOW)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: "delay", overrunDays: 3, detail: "曲げが計画より遅れ" })
    expect(rows[0].order.id).toBe(1)
  })

  it("複数の工程が遅れていれば、いちばん古く遅れている工程を出す", () => {
    const orders = [makeOrder({ id: 1 })]
    const progress = [
      makeProgress({ process_routing_id: 1, process_name: "曲げ", planned_end_datetime: "2026-12-20T03:00:00Z" }),
      makeProgress({ process_routing_id: 2, process_name: "溶接", planned_end_datetime: "2026-12-17T03:00:00Z" }),
    ]
    const rows = buildPresidentRiskRows(orders, progress, NOW)
    expect(rows[0].detail).toBe("溶接が計画より遅れ")
  })

  it("承認済みで超過している注文は進捗遅れと二重に出さない", () => {
    const orders = [
      makeOrder({ id: 1, desired_deadline: "2026-12-25", confirmed_deadline: "2026-12-28" }),
    ]
    const rows = buildPresidentRiskRows(orders, [makeProgress({})], NOW)
    expect(rows.map((r) => r.kind)).toEqual(["approved"])
  })

  it("進捗が未取得なら進捗遅れは出さない", () => {
    expect(buildPresidentRiskRows([makeOrder({ id: 1 })], undefined, NOW)).toEqual([])
    expect(buildPresidentRiskRows(undefined, undefined, NOW)).toEqual([])
  })

  it("超過日数の降順 → 希望納期の昇順に並べる", () => {
    const orders = [
      makeOrder({ id: 1, desired_deadline: "2026-12-26", confirmed_deadline: "2026-12-28" }),
      makeOrder({ id: 2, desired_deadline: "2026-12-24", confirmed_deadline: "2026-12-28" }),
      makeOrder({ id: 3, desired_deadline: "2026-12-20", confirmed_deadline: "2026-12-22" }),
    ]
    expect(buildPresidentRiskRows(orders, [], NOW).map((r) => r.order.id)).toEqual([2, 3, 1])
  })

  it("対応状況を行に引き継ぐ", () => {
    const orders = [
      makeOrder({
        id: 1,
        desired_deadline: "2026-12-25",
        confirmed_deadline: "2026-12-28",
        deadline_risk_response: "customer_negotiating",
      }),
    ]
    expect(buildPresidentRiskRows(orders, [], NOW)[0].response).toBe("customer_negotiating")
  })
})

describe("summarizePresidentRisk / countApprovalRequests", () => {
  const orders = [
    makeOrder({ id: 1, status: "pending_approval", desired_deadline: "2026-12-26", simulated_deadline: "2026-12-31" }),
    makeOrder({ id: 2, status: "pending_approval", desired_deadline: "2026-12-26", simulated_deadline: "2026-12-26" }),
    makeOrder({
      id: 3,
      desired_deadline: "2026-12-25",
      confirmed_deadline: "2026-12-28",
      deadline_risk_response: "customer_negotiating",
    }),
    makeOrder({ id: 4, desired_deadline: "2026-12-25", confirmed_deadline: "2026-12-28" }),
  ]
  const rows = buildPresidentRiskRows(orders, [], NOW)

  it("未対応と対応中・対応済みに分け、件数は未対応だけで数える", () => {
    const s = summarizePresidentRisk(rows)
    expect(s.open.map((r) => r.order.id).sort()).toEqual([1, 4])
    expect(s.handled.map((r) => r.order.id)).toEqual([3])
    expect(s.openCountByKind).toEqual({ pending: 1, approved: 1, delay: 0 })
  })

  it("承認依頼は全件数と、そのうち納期に間に合わない件数を返す", () => {
    expect(countApprovalRequests(orders, rows)).toEqual({ total: 2, overrun: 1 })
    expect(countApprovalRequests(undefined, [])).toEqual({ total: 0, overrun: 0 })
  })
})

describe("riskRowActions", () => {
  it("同じ意味のボタンを同じ列に置く（承認待ちだけ右に承認する）", () => {
    expect(riskRowActions("pending")).toEqual([
      { type: "respond", response: "customer_negotiating" },
      { type: "approve" },
    ])
    expect(riskRowActions("approved")).toEqual([
      { type: "respond", response: "customer_negotiating" },
      null,
    ])
    expect(riskRowActions("delay")).toEqual([{ type: "respond", response: "acknowledged" }, null])
  })
})

describe("splitShippingPreview", () => {
  it("5件まで出し、超える分は件数で返す（全件数と一致する）", () => {
    const rows = [1, 2, 3, 4, 5, 6, 7]
    const { shown, restCount } = splitShippingPreview(rows)
    expect(shown).toHaveLength(5)
    expect(restCount).toBe(2)
    expect(shown.length + restCount).toBe(rows.length)
  })

  it("5件以下なら「その他」は 0", () => {
    expect(splitShippingPreview([1, 2]).restCount).toBe(0)
  })
})

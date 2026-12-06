import { describe, expect, it } from "vitest"
import { unorderedCandidateOrder, unorderedGroup } from "@/test-utils/daily-report"
import {
  findCreatedOrderGroup,
  isDifferentCustomer,
  orderRemaining,
  planAssignment,
  shortageMessage,
} from "./unordered-assignment-utils"

const ORDER = unorderedCandidateOrder({
  quantity: 2000,
  processes: [
    { process_name: "カシメ加工", good_qty: 1200, remaining: 800 },
    { process_name: "仕上げクグシ", good_qty: 1200, remaining: 800 },
  ],
})

describe("planAssignment", () => {
  it("工程ごとに min(日報の実績, 受注の残り) を引き当て、前後の数を出す（Issue #742 の例）", () => {
    const plan = planAssignment(
      [
        { process_name: "カシメ加工", qty: 4202 },
        { process_name: "仕上げクグシ", qty: 700 },
      ],
      ORDER,
    )
    expect(plan.rows).toEqual([
      {
        processName: "カシメ加工",
        orderQuantity: 2000,
        orderGoodBefore: 1200,
        orderGoodAfter: 2000,
        actualBefore: 4202,
        actualAfter: 3402,
        qty: 800,
      },
      {
        processName: "仕上げクグシ",
        orderQuantity: 2000,
        orderGoodBefore: 1200,
        orderGoodAfter: 1900,
        actualBefore: 700,
        actualAfter: 0,
        qty: 700,
      },
    ])
    expect(plan.shortages).toEqual([{ processName: "仕上げクグシ", shortBy: 100 }])
    expect(plan.qty).toBe(800)
    expect(shortageMessage(plan.shortages[0])).toBe("仕上げクグシがあと 100個 足りません")
  })

  it("受注の工程に無い工程（日報で追わない工程）は比べず、実績の無い工程は 0 のまま足りないに出す", () => {
    const plan = planAssignment(
      [
        { process_name: " カシメ加工 ", qty: 5000 },
        { process_name: "検査", qty: 5000 },
      ],
      ORDER,
    )
    expect(plan.rows.map((r) => [r.processName, r.qty])).toEqual([
      ["カシメ加工", 800],
      ["仕上げクグシ", 0],
    ])
    expect(plan.shortages).toEqual([{ processName: "仕上げクグシ", shortBy: 800 }])
  })

  it("すべての工程が受注数に届けば足りない工程は無い", () => {
    const plan = planAssignment(
      [
        { process_name: "カシメ加工", qty: 800 },
        { process_name: "仕上げクグシ", qty: 900 },
      ],
      ORDER,
    )
    expect(plan.shortages).toEqual([])
  })

  it("引き当てるものが無ければ qty は 0", () => {
    expect(planAssignment([], ORDER).qty).toBe(0)
  })
})

describe("orderRemaining", () => {
  it("工程のうち一番多い残り", () => {
    expect(
      orderRemaining({
        processes: [
          { process_name: "a", good_qty: 0, remaining: 30 },
          { process_name: "b", good_qty: 0, remaining: 50 },
        ],
      }),
    ).toBe(50)
    expect(orderRemaining({ processes: [] })).toBe(0)
  })
})

describe("isDifferentCustomer", () => {
  it("日報の顧客先が照合できていなければ同じ顧客とみなす", () => {
    expect(isDifferentCustomer({ customer_id: 10 }, { customer_id: 20 })).toBe(true)
    expect(isDifferentCustomer({ customer_id: 10 }, { customer_id: 10 })).toBe(false)
    expect(isDifferentCustomer({ customer_id: null }, { customer_id: 20 })).toBe(false)
  })
})

describe("findCreatedOrderGroup（Issue #743）", () => {
  const created = unorderedCandidateOrder({ id: 99, customer_id: 10 })
  const other = unorderedCandidateOrder({ id: 77, customer_id: 20 })

  it("作った受注に引き当てられる行を返す。後の受注・同じ顧客先の行が先", () => {
    const groups = [
      unorderedGroup({
        product_id: 1,
        destination: "allocate_other",
        customer_id: 20,
        candidate_orders: [created],
      }),
      unorderedGroup({
        product_id: 1,
        destination: "allocate_later",
        customer_id: null,
        candidate_orders: [created],
      }),
      unorderedGroup({
        product_id: 1,
        destination: "allocate_later",
        customer_id: 10,
        candidate_orders: [other, created],
      }),
    ]
    const found = findCreatedOrderGroup(groups, 99)
    expect(found?.group).toBe(groups[2])
    expect(found?.order).toBe(created)
  })

  it("引き当てられる受注に入っていなければ null（承認前の受注・起票の行のまま）", () => {
    const groups = [
      unorderedGroup({ destination: "allocate_later", candidate_orders: [other] }),
      unorderedGroup({ destination: "approve" }),
      unorderedGroup({ destination: "register" }),
    ]
    expect(findCreatedOrderGroup(groups, 99)).toBeNull()
  })
})

import { describe, expect, it } from "vitest"
import { unorderedCandidateOrder, unorderedGroup } from "@/test-utils/daily-report"
import {
  countByDestination,
  newOrderHrefForUnorderedGroup,
  unorderedMeta,
  unorderedSituation,
} from "./daily-report-unordered-utils"

/** ③の行の表示（Issue #741）。製品・顧客はダミー値 */

describe("unorderedSituation", () => {
  it("後の受注に引き当てる: 受注が1件なら受注日と注文番号（無ければ #ID）", () => {
    expect(
      unorderedSituation(
        unorderedGroup({
          destination: "allocate_later",
          candidate_orders: [unorderedCandidateOrder({ id: 2047, order_date: "2026-12-02" })],
        }),
      ),
    ).toBe("受注の前から、12/2受注の #2047 の分を作っています")
    expect(
      unorderedSituation(
        unorderedGroup({
          destination: "allocate_later",
          candidate_orders: [unorderedCandidateOrder({ order_number: "R-1" })],
        }),
      ),
    ).toBe("受注の前から、12/2受注の R-1 の分を作っています")
  })

  it("後の受注に引き当てる: 複数なら件数（受注日が違えば範囲）", () => {
    const later = (dates: string[]) =>
      unorderedSituation(
        unorderedGroup({
          destination: "allocate_later",
          candidate_orders: dates.map((order_date, i) =>
            unorderedCandidateOrder({ id: i + 1, order_date }),
          ),
        }),
      )
    expect(later(["2026-11-20", "2026-11-20", "2026-11-20", "2026-11-20"])).toBe(
      "受注の前から、11/20受注の4件の分を作っています",
    )
    expect(later(["2026-11-26", "2026-11-20"])).toBe(
      "受注の前から、11/20〜11/26受注の2件の分を作っています",
    )
  })

  it("別の顧客の受注に引き当てる: 日報の顧客先と受注の顧客", () => {
    expect(
      unorderedSituation(
        unorderedGroup({
          destination: "allocate_other",
          customer_name: "B社",
          candidate_orders: [
            unorderedCandidateOrder({ id: 1, customer_name: "A社" }),
            unorderedCandidateOrder({ id: 2, customer_name: "A社" }),
            unorderedCandidateOrder({ id: 3, customer_name: null }),
          ],
        }),
      ),
    ).toBe("日報はB社、受注はA社、顧客不明です")
  })

  it("受注を起票する: 作り終えた受注・出荷・受注なし", () => {
    expect(
      unorderedSituation(
        unorderedGroup({ open_order_count: 2, open_order_quantity: 20000 }),
      ),
    ).toBe("受注2件（20,000個）を作り終えた後も作っています")
    expect(
      unorderedSituation(unorderedGroup({ open_order_count: 1, open_order_quantity: 3000 })),
    ).toBe("受注（3,000個）を作り終えた後も作っています")
    expect(unorderedSituation(unorderedGroup({ last_shipped_on: "2026-11-13" }))).toBe(
      "11/13に出荷した後も作っています",
    )
    expect(unorderedSituation(unorderedGroup())).toBe("この製品の受注がありません")
  })

  it("承認する・日報を直してもらう・参考", () => {
    expect(unorderedSituation(unorderedGroup({ destination: "approve" }))).toBe(
      "承認前の受注があります",
    )
    expect(unorderedSituation(unorderedGroup({ destination: "fix_report" }))).toBe(
      "日報の加工日が空欄です",
    )
    expect(
      unorderedSituation(
        unorderedGroup({ destination: "ref_shipped", last_shipped_on: "2026-11-15" }),
      ),
    ).toBe("11/15までに出荷した受注の分です")
  })

  it("「充て」を使わない", () => {
    const destinations = [
      "fix_report",
      "ref_shipped",
      "ref_stock",
      "allocate_later",
      "allocate_other",
      "approve",
      "ref_spare",
      "register",
    ] as const
    for (const destination of destinations) {
      expect(
        unorderedSituation(
          unorderedGroup({ destination, candidate_orders: [unorderedCandidateOrder()] }),
        ),
      ).not.toMatch(/充て/)
    }
  })
})

describe("unorderedMeta", () => {
  it("加工日の範囲と日報の顧客先", () => {
    expect(
      unorderedMeta(
        unorderedGroup({
          first_work_date: "2026-10-15",
          last_work_date: "2026-11-18",
          customer_raws: ["C社", "Ｃ社"],
        }),
      ),
    ).toBe("2026/10/15 〜 2026/11/18・日報の顧客先 C社、Ｃ社")
    expect(
      unorderedMeta(
        unorderedGroup({ first_work_date: null, last_work_date: null, customer_raws: [] }),
      ),
    ).toBe("加工日なし")
  })
})

describe("countByDestination", () => {
  it("行き先ごとのまとまりの数", () => {
    expect(
      countByDestination([
        { destination: "register" },
        { destination: "register" },
        { destination: "approve" },
      ]),
    ).toEqual({ register: 2, approve: 1 })
  })
})

describe("newOrderHrefForUnorderedGroup（Issue #743）", () => {
  it("製品・日報の顧客先・行の数量を入れ、③へ戻る", () => {
    expect(
      newOrderHrefForUnorderedGroup(unorderedGroup({ product_id: 3, customer_id: 10, qty: 610 })),
    ).toBe(
      "/orders/new?customer_id=10&product_id=3&quantity=610&return_to=%2Fmaster%2Fdaily-reports%2Funordered",
    )
  })

  it("日報の顧客先が照合できていなければ顧客を入れない", () => {
    expect(
      newOrderHrefForUnorderedGroup(unorderedGroup({ product_id: 3, customer_id: null, qty: 5 })),
    ).toBe("/orders/new?product_id=3&quantity=5&return_to=%2Fmaster%2Fdaily-reports%2Funordered")
  })
})

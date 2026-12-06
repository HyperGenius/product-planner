import { FORBIDDEN_UI_TEXT } from "@/test-utils/shipping"
import type { UnorderedCandidateOrder, UnorderedGroup } from "@/types/daily-report-unordered"

/**
 * 日報の実績の画面に出さない語（Issue #702、docs/ui-writing-guidelines.md の5章）。
 * 送品の消し込みと共通の内部語に、日報の割り付けの内部語（割り付け・未割当）・類似度・キューを足す。
 * 「充て」は「引き当てる」にそろえる（Epic #739、#741）。
 * ヘルプ（開いたときだけ描画される）は対象外
 */
export const DAILY_REPORT_FORBIDDEN_UI_TEXT = new RegExp(
  `${FORBIDDEN_UI_TEXT.source}|割り付|割付|未割当|類似度|キュー|充て`,
)

/** ③の行き先のまとまり（`GET /daily-reports/unordered` の1行、Issue #741）。製品・顧客はダミー値 */
export function unorderedGroup(overrides: Partial<UnorderedGroup> = {}): UnorderedGroup {
  return {
    product_id: 1,
    product_name: "テスト製品A",
    product_code: null,
    customer_id: 10,
    customer_name: "顧客A",
    destination: "register",
    row_count: 1,
    qty: 10,
    first_work_date: "2026-11-01",
    last_work_date: "2026-11-01",
    processes: [{ process_name: "プレス", row_count: 1, qty: 10 }],
    product_raws: ["ピンA"],
    customer_raws: ["顧客A社"],
    open_order_count: 0,
    open_order_quantity: 0,
    last_shipped_on: null,
    candidate_orders: [],
    forecasts: [],
    review: null,
    ...overrides,
  }
}

/** 引き当てられる受注（`UnorderedGroup.candidate_orders` の1件） */
export function unorderedCandidateOrder(
  overrides: Partial<UnorderedCandidateOrder> = {},
): UnorderedCandidateOrder {
  return {
    id: 2047,
    order_number: null,
    product_name: "テスト製品A",
    product_code: null,
    customer_id: 10,
    customer_name: "顧客A",
    order_date: "2026-12-02",
    desired_deadline: "2027-01-13",
    quantity: 2000,
    processes: [{ process_name: "プレス", good_qty: 0, remaining: 2000 }],
    ...overrides,
  }
}

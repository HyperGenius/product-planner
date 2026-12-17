import { format, parseISO } from "date-fns"
import { STOCK_LABEL } from "@/lib/daily-report-stock-utils"
import { formatWorkDate } from "@/lib/daily-report-name-utils"
import { buildNewOrderHref } from "@/lib/order-prefill-utils"
import type {
  UnorderedCandidateOrder,
  UnorderedGroup,
  UnorderedReviewKind,
  UnorderedReviewRecord,
} from "@/types/daily-report-unordered"

/**
 * ③「受注の無い製造を確かめる」の行の表示（Issue #741、Epic #739）。
 * 行き先のラベル・順は `daily-report-worklist-utils.ts` の `UNORDERED_DESTINATION_META`。
 * 行には今の状態を1文で出し、行き先の決め方はヘルプ（`DailyReportHelp`）に書く
 */

/** 日付のみの値（"YYYY-MM-DD"）を「12/2」にする。TZ でずれないよう parseISO を使う */
function monthDay(value: string): string {
  return format(parseISO(value), "M/d")
}

/** 受注の呼び名（注文番号。無ければ #ID） */
export function candidateOrderLabel(order: Pick<UnorderedCandidateOrder, "id" | "order_number">) {
  return order.order_number ?? `#${order.id}`
}

/** 日報の顧客先の呼び名（照合できた顧客の通称 → 日報の表記） */
function reportCustomerLabel(group: Pick<UnorderedGroup, "customer_name" | "customer_raws">) {
  return group.customer_name ?? (group.customer_raws.length > 0 ? group.customer_raws.join("、") : "空欄")
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
}

/** 後の受注の受注日（「12/2受注の #2047」「11/20受注の4件」「11/20〜11/26受注の2件」） */
function laterOrdersText(orders: UnorderedCandidateOrder[]): string {
  const dates = unique(orders.flatMap((o) => (o.order_date ? [o.order_date] : []))).sort()
  const when =
    dates.length === 0
      ? "後の"
      : dates.length === 1
        ? `${monthDay(dates[0])}受注の`
        : `${monthDay(dates[0])}〜${monthDay(dates[dates.length - 1])}受注の`
  return orders.length === 1
    ? `${when} ${candidateOrderLabel(orders[0])} の分`
    : `${when}${orders.length}件の分`
}

/** 行の今の状態（1文） */
export function unorderedSituation(group: UnorderedGroup): string {
  switch (group.destination) {
    case "fix_report":
      return "日報の加工日が空欄です"
    case "allocate_later":
      return `受注の前から、${laterOrdersText(group.candidate_orders)}を作っています`
    case "allocate_other": {
      const orderCustomers = unique(
        group.candidate_orders.map((o) => o.customer_name ?? "顧客不明"),
      )
      return `日報は${reportCustomerLabel(group)}、受注は${orderCustomers.join("、")}です`
    }
    case "approve":
      return "承認前の受注があります"
    case "register":
    case "ref_spare": {
      if (group.open_order_count > 0) {
        const qty = group.open_order_quantity.toLocaleString()
        const orders =
          group.open_order_count === 1 ? `受注（${qty}個）` : `受注${group.open_order_count}件（${qty}個）`
        return `${orders}を作り終えた後も作っています`
      }
      if (group.last_shipped_on) {
        return `${monthDay(group.last_shipped_on)}に出荷した後も作っています`
      }
      return "この製品の受注がありません"
    }
    case "ref_shipped":
      return group.last_shipped_on
        ? `${monthDay(group.last_shipped_on)}までに出荷した受注の分です`
        : "出荷した受注の分です"
    case "ref_stock":
      return "受注の前に作っておいた分です"
    case "ref_non_order":
      return "受注以外の生産として登録した製品です"
  }
}

/** 加工日の範囲 */
export function workDateRange(group: Pick<UnorderedGroup, "first_work_date" | "last_work_date">) {
  const { first_work_date: first, last_work_date: last } = group
  if (!first || !last) return "加工日なし"
  return first === last ? formatWorkDate(first) : `${formatWorkDate(first)} 〜 ${formatWorkDate(last)}`
}

/** 行の補足（加工日の範囲・日報の顧客先） */
export function unorderedMeta(group: UnorderedGroup): string {
  const parts = [workDateRange(group)]
  if (group.customer_raws.length > 0) parts.push(`日報の顧客先 ${group.customer_raws.join("、")}`)
  return parts.join("・")
}

/** まとまりの数を行き先ごとに数える */
export function countByDestination(
  groups: readonly Pick<UnorderedGroup, "destination">[],
): Partial<Record<UnorderedGroup["destination"], number>> {
  const counts: Partial<Record<UnorderedGroup["destination"], number>> = {}
  for (const group of groups) counts[group.destination] = (counts[group.destination] ?? 0) + 1
  return counts
}

/**
 * 起票の行から開く受注の作成（Issue #743）。製品・行の数量（受注の無い分の数）を入れ、顧客は日報の顧客先が照合できたときだけ入れる。
 * 作ったら③へ戻り、作った受注への引き当てを確かめる
 */
export function newOrderHrefForUnorderedGroup(
  group: Pick<UnorderedGroup, "product_id" | "customer_id" | "qty">,
): string {
  return buildNewOrderHref({
    productId: group.product_id,
    customerId: group.customer_id,
    quantity: group.qty,
    returnTo: "/master/daily-reports/unordered",
  })
}

/**
 * 「受注を起票する」の行で確かめた結果（Issue #745）。`action` は行のボタン、`done` は「引き当てた・確かめた実績」の印、
 * `toast` は記録した直後のお知らせ、`note` は記録した後に数量が増えた行の補足（「12/6 に 800個 を予備として残しました」）
 */
export const UNORDERED_REVIEW_KIND_META: Record<
  UnorderedReviewKind,
  { action: string; done: string; toast: string; note: string }
> = {
  spare: {
    action: `${STOCK_LABEL}として扱う`,
    done: `${STOCK_LABEL}として扱った`,
    toast: `${STOCK_LABEL}として扱いました`,
    note: `${STOCK_LABEL}として扱いました`,
  },
  speculative: {
    action: `${STOCK_LABEL}として扱う`,
    done: `${STOCK_LABEL}として扱った`,
    toast: `${STOCK_LABEL}として扱いました`,
    note: `${STOCK_LABEL}として扱いました`,
  },
}

/** 起票の行に置く確かめた結果。同じ顧客の受注を作り終えた後に作った行は予備、受注の無い製品の行は見込み */
export function reviewKindForGroup(
  group: Pick<UnorderedGroup, "open_order_count">,
): UnorderedReviewKind {
  return group.open_order_count > 0 ? "spare" : "speculative"
}

/** 記録した後に数量が増えた行の補足（「12/6 に 800個 を予備として残しました」） */
export function reviewNote(review: UnorderedReviewRecord): string {
  return `${format(new Date(review.recorded_at), "M/d")} に ${review.qty.toLocaleString()}個 を${
    UNORDERED_REVIEW_KIND_META[review.kind].note
  }`
}

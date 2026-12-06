import { ApiError } from "@/lib/api-client"
import type {
  UnorderedAssignment,
  UnorderedCandidateOrder,
  UnorderedGroup,
} from "@/types/daily-report-unordered"

/**
 * ③の行から受注への引き当ての前後の数（Issue #742）。ダイアログは表示だけにして、数はここで求める。
 * 工程ごとに引き当てる数は min(日報の実績の数, 受注のその工程の残り) で、Backend の
 * `assignable_quantities()`（`services/daily_report_unordered.py`）と同じ求め方
 */

/** 引き当て元（③の行、または付け替える前の引き当て）の工程ごとの数 */
export interface AssignmentSourceProcess {
  process_name: string
  qty: number
}

export interface AssignmentPlanRow {
  processName: string
  orderQuantity: number
  /** 受注の良品数（反映待ちの引き当てを含む）の前後 */
  orderGoodBefore: number
  orderGoodAfter: number
  /** 日報の実績（引き当てられる数）の前後 */
  actualBefore: number
  actualAfter: number
  /** 引き当てる数 */
  qty: number
}

export interface AssignmentShortage {
  processName: string
  /** 引き当てた後も受注数に届かない数 */
  shortBy: number
}

export interface AssignmentPlan {
  /** 受注の工程（日報で追う工程だけ。工程ルートの順） */
  rows: AssignmentPlanRow[]
  /** 引き当てた後も受注数に届かない工程 */
  shortages: AssignmentShortage[]
  /** 引き当てる数のうち一番多い数（0 なら引き当てるものが無い） */
  qty: number
}

function normalize(name: string): string {
  return name.trim()
}

/** 引き当て元の工程ごとの数を、受注の工程ごとに引き当てる前後の数にする */
export function planAssignment(
  source: readonly AssignmentSourceProcess[],
  order: Pick<UnorderedCandidateOrder, "quantity" | "processes">,
): AssignmentPlan {
  const available = new Map<string, number>()
  for (const p of source) available.set(normalize(p.process_name), p.qty)
  const rows = order.processes.map((p): AssignmentPlanRow => {
    const actualBefore = available.get(normalize(p.process_name)) ?? 0
    const remaining = Math.max(order.quantity - p.good_qty, 0)
    const qty = Math.min(actualBefore, remaining)
    return {
      processName: p.process_name,
      orderQuantity: order.quantity,
      orderGoodBefore: p.good_qty,
      orderGoodAfter: p.good_qty + qty,
      actualBefore,
      actualAfter: actualBefore - qty,
      qty,
    }
  })
  return {
    rows,
    shortages: rows
      .filter((r) => r.orderGoodAfter < r.orderQuantity)
      .map((r) => ({ processName: r.processName, shortBy: r.orderQuantity - r.orderGoodAfter })),
    qty: Math.max(0, ...rows.map((r) => r.qty)),
  }
}

/** 足りない工程の警告（「仕上げクグシがあと 100個 足りません」） */
export function shortageMessage(shortage: AssignmentShortage): string {
  return `${shortage.processName}があと ${shortage.shortBy.toLocaleString()}個 足りません`
}

/** 受注の残り（工程のうち一番多い残り。受注の選択肢に並べる） */
export function orderRemaining(order: Pick<UnorderedCandidateOrder, "processes">): number {
  return Math.max(0, ...order.processes.map((p) => p.remaining))
}

/** 引き当て元の見比べる材料（③の行・付け替える前の引き当てで共通） */
export interface AssignmentSourceInfo {
  product_raws: string[]
  customer_raws: string[]
  /** 日報の顧客先（照合できた顧客）。照合できていなければ null */
  customer_id: number | null
  customer_name: string | null
  first_work_date: string | null
  last_work_date: string | null
  row_count: number
  processes: AssignmentSourceProcess[]
}

export function sourceFromGroup(group: UnorderedGroup): AssignmentSourceInfo {
  return {
    product_raws: group.product_raws,
    customer_raws: group.customer_raws,
    customer_id: group.customer_id,
    customer_name: group.customer_name,
    first_work_date: group.first_work_date,
    last_work_date: group.last_work_date,
    row_count: group.row_count,
    processes: group.processes,
  }
}

export function sourceFromAssignment(assignment: UnorderedAssignment): AssignmentSourceInfo {
  return {
    product_raws: assignment.product_raws,
    customer_raws: assignment.customer_raws,
    customer_id: assignment.customer_id,
    customer_name: assignment.customer_name,
    first_work_date: assignment.first_work_date,
    last_work_date: assignment.last_work_date,
    row_count: assignment.row_count,
    processes: assignment.processes,
  }
}

/**
 * 日報の顧客先と受注の顧客が違うか（顧客の行を目立たせる）。
 * 日報の顧客先が照合できていなければ、どの顧客の受注も同じ顧客とみなす（③の行き先の決め方と同じ）
 */
export function isDifferentCustomer(
  source: Pick<AssignmentSourceInfo, "customer_id">,
  order: Pick<UnorderedCandidateOrder, "customer_id">,
): boolean {
  return source.customer_id !== null && order.customer_id !== source.customer_id
}

/**
 * 引き当て・取り消しに失敗したときのトースト文言。409（引き当て済み・受注の残りが無くなった）・404 は
 * サーバーの固定の日本語文言（detail）を出す
 */
export function assignmentErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return "この操作は受注担当・社長・プラットフォーム管理者のみ行えます"
    if ((error.status === 409 || error.status === 404) && typeof error.data.detail === "string") {
      return error.data.detail
    }
  }
  return fallback
}

/**
 * ③の「受注を起票する」から作った受注に引き当てる行（Issue #743）。
 * 作った受注は受注日が今日なので、それより前の加工は「後の受注に引き当てる」（顧客を変えたら「別の顧客の受注に引き当てる」）に移り、
 * その受注が引き当てられる受注に入る。複数の行に入るときは、後の受注の行・作った受注と同じ顧客先の行・数量の多い行（一覧の順）を選ぶ。
 * 承認前の受注は引き当てられる受注に入らないので見つからない（行は「承認する」に移る）
 */
export function findCreatedOrderGroup(
  groups: readonly UnorderedGroup[],
  orderId: number,
): { group: UnorderedGroup; order: UnorderedCandidateOrder } | null {
  const matches = groups.flatMap((group) => {
    if (group.destination !== "allocate_later" && group.destination !== "allocate_other") return []
    const order = group.candidate_orders.find((o) => o.id === orderId)
    return order ? [{ group, order }] : []
  })
  const rank = ({ group, order }: { group: UnorderedGroup; order: UnorderedCandidateOrder }) =>
    (group.destination === "allocate_later" ? 0 : 2) + (group.customer_id === order.customer_id ? 0 : 1)
  return matches.reduce<(typeof matches)[number] | null>(
    (best, m) => (best === null || rank(m) < rank(best) ? m : best),
    null,
  )
}

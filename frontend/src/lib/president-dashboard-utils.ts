import { diffDaysIso, getSimulatedDeadlineDiffDays } from "@/lib/deadline-risk"
import { isProgressDelayed } from "@/lib/daily-report-progress-utils"
import { formatDeadlineShort, isValidIsoDate } from "@/lib/order-utils"
import type { ProcessProgress } from "@/types/daily-report-progress"
import type { DeadlineRiskResponse, Order } from "@/types/order"

/**
 * 社長ダッシュボードの「納期に間に合わない注文」の判定・集計（Issue #803）。
 * 画面（`components/dashboard/president/`）は表示専用にし、件数も行もここから出す（別々に数えない）。
 */

/** 区分。判定ごとに社長の次の行動が違うので、タブとボタンを分ける */
export type RiskKind = "pending" | "approved" | "delay"

export const RISK_KIND_LABEL: Record<RiskKind, string> = {
  pending: "承認待ち",
  approved: "承認済み",
  delay: "進捗遅れ",
}

/** 区分の表示順（タブ・並び） */
export const RISK_KINDS: readonly RiskKind[] = ["pending", "approved", "delay"]

export const RISK_RESPONSE_LABEL: Record<DeadlineRiskResponse, string> = {
  customer_negotiating: "顧客と調整中",
  acknowledged: "確認済み",
}

/** 生産中（計画が確定している）ステータス */
const IN_PRODUCTION: readonly Order["status"][] = ["confirmed", "in_progress"]

export interface PresidentRiskRow {
  order: Order
  kind: RiskKind
  /** 超過日数（承認待ち・承認済み）／計画の終了日時から過ぎた日数（進捗遅れ）。いずれも1以上 */
  overrunDays: number
  /** 行の補足（承認待ちはシミュ納期、承認済みは確定納期、進捗遅れは遅れている工程名） */
  detail: string
  response: DeadlineRiskResponse | null
}

/**
 * 納期に間に合わない見込みの注文を区分ごとに抽出し、超過日数の降順 → 希望納期の昇順に並べる。
 *
 * 判定は「納期までに完了見込みがない工程がある」を、いまあるデータで次のように置き換えたもの。
 * 工場のフィードバックで見直す前提（Issue #803）。
 * - 承認待ち: シミュ納期が顧客希望納期を超える（`getSimulatedDeadlineDiffDays`）
 * - 承認済み: 確定納期が顧客希望納期を超える（生産中の注文）
 * - 進捗遅れ: 上に当たらない生産中の注文で、計画の終了日時を過ぎても完了していない工程がある
 *   （日報の進捗。`isProgressDelayed`）。工程が複数遅れていれば、いちばん古く遅れている工程を出す
 *
 * @param progressItems 日報の工程の進捗。未取得（undefined）なら進捗遅れは出さない
 * @param now 進捗遅れの判定の基準（タイムスタンプ同士の比較）
 */
export function buildPresidentRiskRows(
  orders: Order[] | undefined,
  progressItems: readonly ProcessProgress[] | undefined,
  now: Date = new Date(),
): PresidentRiskRow[] {
  if (!orders) return []

  const delayedByOrder = new Map<number, ProcessProgress>()
  for (const p of progressItems ?? []) {
    if (!isProgressDelayed(p, now) || !p.planned_end_datetime) continue
    const current = delayedByOrder.get(p.order_id)
    if (
      !current ||
      new Date(p.planned_end_datetime).getTime() <
        new Date(current.planned_end_datetime as string).getTime()
    ) {
      delayedByOrder.set(p.order_id, p)
    }
  }

  const rows: PresidentRiskRow[] = []
  for (const order of orders) {
    const response = order.deadline_risk_response ?? null

    if (order.status === "pending_approval") {
      const diff = getSimulatedDeadlineDiffDays(order)
      if (diff !== null && diff > 0) {
        rows.push({
          order,
          kind: "pending",
          overrunDays: diff,
          detail: `シミュ納期 ${formatDeadlineShort(order.simulated_deadline) ?? "-"}`,
          response,
        })
      }
      continue
    }

    if (!IN_PRODUCTION.includes(order.status)) continue

    const confirmed = order.confirmed_deadline?.slice(0, 10)
    const desired = order.desired_deadline?.slice(0, 10)
    if (confirmed && desired && isValidIsoDate(confirmed) && isValidIsoDate(desired)) {
      const diff = diffDaysIso(desired, confirmed)
      if (diff > 0) {
        rows.push({
          order,
          kind: "approved",
          overrunDays: diff,
          detail: `確定納期 ${formatDeadlineShort(confirmed) ?? "-"}`,
          response,
        })
        continue
      }
    }

    const delayed = delayedByOrder.get(order.id)
    if (delayed?.planned_end_datetime) {
      const days = Math.ceil(
        (now.getTime() - new Date(delayed.planned_end_datetime).getTime()) / 86_400_000,
      )
      rows.push({
        order,
        kind: "delay",
        overrunDays: Math.max(days, 1),
        detail: `${delayed.process_name ?? "工程"}が計画より遅れ`,
        response,
      })
    }
  }

  rows.sort((a, b) => {
    if (b.overrunDays !== a.overrunDays) return b.overrunDays - a.overrunDays
    const da = a.order.desired_deadline?.slice(0, 10) ?? ""
    const db = b.order.desired_deadline?.slice(0, 10) ?? ""
    return da.localeCompare(db)
  })
  return rows
}

export interface PresidentRiskSummary {
  /** 対応状況が未設定の行（「納期に間に合わない注文」に出す） */
  open: PresidentRiskRow[]
  /** 顧客と調整中・確認済みにした行（「対応中・対応済み」に畳む） */
  handled: PresidentRiskRow[]
  /** 区分ごとの未対応の件数 */
  openCountByKind: Record<RiskKind, number>
}

export function summarizePresidentRisk(rows: readonly PresidentRiskRow[]): PresidentRiskSummary {
  const open = rows.filter((r) => r.response === null)
  const handled = rows.filter((r) => r.response !== null)
  const openCountByKind: Record<RiskKind, number> = { pending: 0, approved: 0, delay: 0 }
  for (const r of open) openCountByKind[r.kind] += 1
  return { open, handled, openCountByKind }
}

/**
 * 承認依頼タイルの件数。「5件（納期に間に合わない 3件）」の前半＝承認待ちの注文の数、
 * 後半＝そのうちシミュ納期が希望納期を超えるもの（対応状況に関わらず数える。承認待ちであることは変わらないため）
 */
export function countApprovalRequests(
  orders: Order[] | undefined,
  rows: readonly PresidentRiskRow[],
): { total: number; overrun: number } {
  return {
    total: orders?.filter((o) => o.status === "pending_approval").length ?? 0,
    overrun: rows.filter((r) => r.kind === "pending").length,
  }
}

/** 行に出すボタン。左列・右列に固定で置き、同じ意味のボタンを同じ列に揃える */
export type RiskRowAction =
  | { type: "respond"; response: DeadlineRiskResponse }
  | { type: "approve" }

export function riskRowActions(kind: RiskKind): [RiskRowAction | null, RiskRowAction | null] {
  switch (kind) {
    case "pending":
      return [{ type: "respond", response: "customer_negotiating" }, { type: "approve" }]
    case "approved":
      return [{ type: "respond", response: "customer_negotiating" }, null]
    case "delay":
      return [{ type: "respond", response: "acknowledged" }, null]
  }
}

/** 送品の消し込みの一覧に出す件数。超える分は「その他 N件」にして全件数と合わせる */
export const SHIPPING_PREVIEW_LIMIT = 5

export function splitShippingPreview<T>(
  rows: readonly T[],
  limit: number = SHIPPING_PREVIEW_LIMIT,
): { shown: T[]; restCount: number } {
  return { shown: rows.slice(0, limit), restCount: Math.max(rows.length - limit, 0) }
}

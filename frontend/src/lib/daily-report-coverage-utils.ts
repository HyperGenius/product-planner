import type { CoverageSummary, UnallocatedGroup } from "@/types/daily-report-progress"

/**
 * 日報の照合状況の表示ロジック (Issue #542)。期間・割合・まとめのキー・製品の表示名を持つ。
 * ③の行き先のラベルは `daily-report-worklist-utils.ts` の `UNORDERED_DESTINATION_META`（#741）
 */

/** 期間（直近 N か月、今月を含む）。null はすべての期間 */
export const PERIOD_OPTIONS: { months: number | null; label: string }[] = [
  { months: 1, label: "今月" },
  { months: 3, label: "直近3か月" },
  { months: 6, label: "直近6か月" },
  { months: 12, label: "直近12か月" },
  { months: null, label: "すべて" },
]

export const DEFAULT_PERIOD_MONTHS = 3

/** 割合（0〜1）。分母が0なら null */
export function ratio(part: number, total: number): number | null {
  return total > 0 ? part / total : null
}

export function formatPercent(value: number | null): string {
  return value === null ? "－" : `${Math.round(value * 100)}%`
}

/** 受注の工程に割り付けできた割合（数量ベース） */
export function allocatedRatio(summary: CoverageSummary): number | null {
  return ratio(summary.allocated_qty, summary.total_qty)
}

/** 未割当のまとめ1行のキー */
export function unallocatedGroupKey(
  group: Pick<UnallocatedGroup, "product_id" | "process_name" | "reason">,
): string {
  return JSON.stringify([group.product_id, group.process_name, group.reason])
}

/** 製品の表示名（品名＋図番） */
export function productLabel(
  group: Pick<UnallocatedGroup, "product_id" | "product_name" | "product_code">,
): string {
  const name = group.product_name ?? `製品 #${group.product_id}`
  return group.product_code ? `${name}（${group.product_code}）` : name
}

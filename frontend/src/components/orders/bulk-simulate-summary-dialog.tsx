"use client"

import { useState } from "react"
import { format } from "date-fns"
import { ja } from "date-fns/locale"
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, XCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { formatDeadlineDate } from "@/lib/order-utils"
import { simulationOverrun, type SimulationOverrun } from "@/lib/simulation-overrun-utils"
import type { BulkSimulateResult, OrderSimulateResponse } from "@/types/order"

const PAGE_SIZE = 5

interface BulkSimulateSummaryDialogProps {
  results: BulkSimulateResult[] | null
  onClose: () => void
  onBulkRequestApproval?: (orderIds: number[]) => void
}

// 回答納期(calculated_deadline)はスケジューラが計算した実際の日時のため時刻付きで表示する
function formatDate(iso: string) {
  return format(new Date(iso), "yyyy/MM/dd HH:mm", { locale: ja })
}

// results が null の間は内容コンポーネントをアンマウントするので、
// 結果がセットされるたびにページ番号・「NGのみ表示」が初期状態で始まる（Issue #551）
/** 工程ごとの開始 → 終了。希望納期を過ぎる工程は赤くし、最初の工程に印を付ける */
function ProcessList({
  result,
  overrun,
}: {
  result: OrderSimulateResponse
  overrun: SimulationOverrun | null
}) {
  return (
    <ol className="mt-1 max-h-60 space-y-1 overflow-y-auto" aria-label="工程スケジュール">
      {result.process_schedules.map((schedule, index) => {
        const isOver = overrun?.overIndexes.includes(index) ?? false
        const isFirst = overrun?.first.index === index
        return (
          <li
            key={index}
            data-over={isOver ? "true" : undefined}
            className={`flex flex-wrap items-baseline gap-x-2 rounded px-2 py-1 text-xs ${
              isOver ? "bg-red-50 text-red-900 ring-1 ring-red-200" : "bg-background/60"
            }`}
          >
            <span className="font-medium">{schedule.process_name}</span>
            {isFirst && (
              <span className="rounded bg-red-600 px-1 text-white">ここから超過</span>
            )}
            <span className="ml-auto tabular-nums text-muted-foreground">
              {format(new Date(schedule.start_time), "MM/dd HH:mm", { locale: ja })} →{" "}
              {format(new Date(schedule.end_time), "MM/dd HH:mm", { locale: ja })}
            </span>
          </li>
        )
      })}
    </ol>
  )
}

export function BulkSimulateSummaryDialog({ results, onClose, onBulkRequestApproval }: BulkSimulateSummaryDialogProps) {
  if (!results) return null
  return (
    <BulkSimulateSummaryContent
      results={results}
      onClose={onClose}
      onBulkRequestApproval={onBulkRequestApproval}
    />
  )
}

interface BulkSimulateSummaryContentProps {
  results: BulkSimulateResult[]
  onClose: () => void
  onBulkRequestApproval?: (orderIds: number[]) => void
}

function BulkSimulateSummaryContent({ results, onClose, onBulkRequestApproval }: BulkSimulateSummaryContentProps) {
  const [requestedPage, setCurrentPage] = useState(1)
  const [showNgOnly, setShowNgOnly] = useState(false)
  // 工程を開いている注文。ページ送り・絞り込みをしても開いたまま（別画面へ移らず、位置を見失わない。Issue #801）
  const [openIds, setOpenIds] = useState<ReadonlySet<number>>(new Set())
  const toggleOpen = (id: number) =>
    setOpenIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const okCount = results.filter((r) => r.result !== null && r.result.is_feasible).length
  const infeasibleCount = results.filter((r) => r.result !== null && !r.result.is_feasible).length
  const failedCount = results.filter((r) => r.result === null).length

  const filteredResults = showNgOnly
    ? results.filter((r) => !r.result?.is_feasible)
    : results
  const totalPages = Math.max(1, Math.ceil(filteredResults.length / PAGE_SIZE))
  const currentPage = Math.min(requestedPage, totalPages)
  const pagedResults = filteredResults.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)

  const currentPageOkIds = pagedResults
    .filter((r) => r.result !== null && r.result.is_feasible)
    .map((r) => r.orderId)

  const handleNgOnlyChange = (checked: boolean) => {
    setShowNgOnly(checked)
    setCurrentPage(1)
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            一括シミュレーション結果（{results.length}件）　{currentPage}/{totalPages}ページ
          </DialogTitle>
          <DialogDescription className="flex items-center gap-x-4 gap-y-1 mt-1 flex-wrap">
            {okCount > 0 && (
              <span className="flex items-center gap-1">
                <CheckCircle2 className="h-4 w-4 text-green-500" />
                納期OK {okCount}件
              </span>
            )}
            {infeasibleCount > 0 && (
              <span className="flex items-center gap-1">
                <AlertTriangle className="h-4 w-4 text-yellow-500" />
                納期不可 {infeasibleCount}件
              </span>
            )}
            {failedCount > 0 && (
              <span className="flex items-center gap-1">
                <XCircle className="h-4 w-4 text-destructive" />
                失敗 {failedCount}件
              </span>
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-1 py-2">
          {pagedResults.map((r) => {
            const isFailed = r.result === null
            const isInfeasible = r.result !== null && !r.result.is_feasible
            const overrun = isInfeasible ? simulationOverrun(r.result, r.desiredDeadline) : null
            const isOpen = openIds.has(r.orderId)
            const rowClass = isFailed
              ? "bg-destructive/10"
              : isInfeasible
              ? "bg-yellow-500/10"
              : ""

            return (
              <div key={r.orderId} className={`rounded-md px-3 py-2 ${rowClass}`}>
              <div className="flex items-start gap-3">
                {isFailed ? (
                  <XCircle className="h-4 w-4 shrink-0 text-destructive mt-0.5" />
                ) : isInfeasible ? (
                  <AlertTriangle className="h-4 w-4 shrink-0 text-yellow-500 mt-0.5" />
                ) : (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-green-500 mt-0.5" />
                )}
                <span className="text-sm font-medium shrink-0">{r.orderNo}</span>
                <div className="ml-auto text-right text-sm text-muted-foreground space-y-0.5">
                  {isFailed ? (
                    <p>シミュレーション失敗</p>
                  ) : isInfeasible ? (
                    <>
                      {overrun && (
                        <p className="font-medium text-red-700" data-testid="overrun-summary">
                          超過 {overrun.overDays}日
                        </p>
                      )}
                      <p>
                        <span className="text-xs text-muted-foreground/70">希望　</span>
                        {formatDeadlineDate(r.desiredDeadline) ?? "未設定"}
                      </p>
                      <p>
                        <span className="text-xs text-muted-foreground/70">回答　</span>
                        {r.result!.calculated_deadline ? formatDate(r.result!.calculated_deadline) : "—"}
                      </p>
                    </>
                  ) : (
                    <p>
                      <span className="text-xs text-muted-foreground/70">回答　</span>
                      {r.result!.calculated_deadline ? formatDate(r.result!.calculated_deadline) : "—"}
                    </p>
                  )}
                </div>
              </div>
              {isInfeasible && r.result && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-1 h-8 px-1 text-muted-foreground"
                    aria-expanded={isOpen}
                    aria-label={`${r.orderNo}の工程を${isOpen ? "閉じる" : "見る"}`}
                    onClick={() => toggleOpen(r.orderId)}
                  >
                    {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                    工程を見る
                  </Button>
                  {isOpen && <ProcessList result={r.result} overrun={overrun} />}
                </>
              )}
              </div>
            )
          })}
        </div>

        <DialogFooter className="flex-col gap-2 sm:flex-col">
          <div className="flex items-center gap-2">
            <Checkbox
              id="ng-only"
              checked={showNgOnly}
              onCheckedChange={(v) => handleNgOnlyChange(!!v)}
            />
            <label htmlFor="ng-only" className="text-sm cursor-pointer">NGのみ表示</label>
          </div>
          <div className="flex items-center gap-2 ml-auto flex-wrap">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCurrentPage((p) => p - 1)}
              disabled={currentPage <= 1}
            >
              ← 前へ
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCurrentPage((p) => p + 1)}
              disabled={currentPage >= totalPages}
            >
              次へ →
            </Button>
            {onBulkRequestApproval && (
              <Button
                size="sm"
                onClick={() => onBulkRequestApproval(currentPageOkIds)}
                disabled={currentPageOkIds.length === 0}
              >
                OK分だけ承認依頼を送信
              </Button>
            )}
            <Button onClick={onClose}>閉じる</Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

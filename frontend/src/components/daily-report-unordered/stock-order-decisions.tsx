"use client"

import * as React from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  ProcessQuantities,
  ReviewedRow,
  RowQuantity,
  UnorderedGroupRow,
} from "@/components/daily-report-unordered/unordered-group-list"
import { useDeleteNonOrderMark } from "@/hooks/use-non-order-products"
import { useAddUnorderedReview, useDeleteUnorderedReview } from "@/hooks/use-unordered-reviews"
import { productLabel } from "@/lib/daily-report-coverage-utils"
import { STOCK_LABEL } from "@/lib/daily-report-stock-utils"
import {
  UNORDERED_REVIEW_KIND_META,
  unorderedMeta,
  unorderedSituation,
} from "@/lib/daily-report-unordered-utils"
import {
  DAILY_REPORT_WORK_META,
  UNORDERED_DESTINATION_META,
  unorderedGroupKey,
} from "@/lib/daily-report-worklist-utils"
import { assignmentErrorMessage } from "@/lib/unordered-assignment-utils"
import type {
  NonOrderMark,
  UnorderedGroup,
  UnorderedReviewKind,
} from "@/types/daily-report-unordered"

/** 一度に描画する行数。残りは「さらに表示」で出す */
const PAGE_SIZE = 50

/** 作り置きとして扱った実績の欄の見出し */
export const STOCK_REVIEWED_LABEL = `${STOCK_LABEL}として扱った実績`

/** 受注以外の生産の製品の欄の見出し */
export const NON_ORDER_LABEL = UNORDERED_DESTINATION_META.ref_non_order.label

/**
 * 作り置きのページの「受注を起票するか作り置きにするか決める」一覧（④、Issue #794）。
 * 受注の無いまま作っている (製品, 日報の顧客先) の行に、「受注を起票する」か「作り置きとして扱う」を選ぶ。
 * 作り置きとして扱った行は一覧の下の欄に移り、取り消すと戻る（数量が増えたら戻る。#745）。
 * ①の「受注以外の生産」で登録した製品の行は、決めなくてよいので一覧に出さず、一覧の下に畳んで置く（取り消すと戻る）
 */
export function StockOrderDecisions({
  groups,
  reviewed,
  nonOrder,
  nonOrderMarks,
  canEdit,
}: {
  /** 決める行（`classifyDailyReportWorklist()` の `stockOrders`） */
  groups: UnorderedGroup[]
  /** 作り置きとして扱った行（`GET /daily-reports/unordered` の `reviewed`） */
  reviewed: UnorderedGroup[]
  /** 受注以外の生産の製品の行（同 `reference.nonOrder`） */
  nonOrder: UnorderedGroup[]
  nonOrderMarks: NonOrderMark[]
  canEdit: boolean
}) {
  const [visible, setVisible] = React.useState(PAGE_SIZE)
  const addReview = useAddUnorderedReview()
  const deleteReview = useDeleteUnorderedReview()
  const deleteMark = useDeleteNonOrderMark()
  const unit = DAILY_REPORT_WORK_META.stock.unit

  // 記録した行は一覧から消えて unmount するので、結果は mutateAsync の結果で知らせる
  const undoReview = async (reviewId: string, message: string) => {
    try {
      await deleteReview.mutateAsync(reviewId)
      toast.success(message)
    } catch {
      toast.error("元に戻せませんでした")
    }
  }

  const review = async (group: UnorderedGroup, kind: UnorderedReviewKind) => {
    try {
      const record = await addReview.mutateAsync({
        product_id: group.product_id,
        customer_id: group.customer_id,
        kind,
      })
      toast.success(UNORDERED_REVIEW_KIND_META[kind].toast, {
        action: { label: "元に戻す", onClick: () => void undoReview(record.id, "元に戻しました") },
      })
    } catch (error) {
      toast.error(assignmentErrorMessage(error, "記録できませんでした"))
    }
  }

  const cancelNonOrder = async (group: UnorderedGroup) => {
    const mark = nonOrderMarks.find((m) => m.product_id === group.product_id)
    if (!mark) return
    try {
      await deleteMark.mutateAsync(mark.id)
      toast.success("取り消しました")
    } catch {
      toast.error("取り消せませんでした")
    }
  }

  return (
    <section aria-label={DAILY_REPORT_WORK_META.stock.label} className="space-y-3">
      {groups.length === 0 ? (
        <p className="rounded-lg border bg-card py-8 text-center text-sm text-muted-foreground">
          決める製造はありません
        </p>
      ) : (
        <ul className="divide-y rounded-lg border bg-card" aria-label="決める製造">
          {groups.slice(0, visible).map((group) => (
            <UnorderedGroupRow
              key={unorderedGroupKey(group)}
              group={group}
              onReview={canEdit ? (kind) => void review(group, kind) : undefined}
              isReviewing={addReview.isPending}
            />
          ))}
        </ul>
      )}
      {groups.length > visible && (
        <div className="text-center">
          <Button variant="ghost" size="sm" onClick={() => setVisible((v) => v + PAGE_SIZE)}>
            さらに表示（残り {groups.length - visible} 件）
          </Button>
        </div>
      )}

      <Folded label={STOCK_REVIEWED_LABEL} count={`${reviewed.length}${unit}`} defaultOpen>
        {reviewed.length > 0 && (
          <ul className="divide-y rounded-lg border bg-card">
            {reviewed.map((group) => (
              <ReviewedRow
                key={unorderedGroupKey(group)}
                group={group}
                canEdit={canEdit}
                isCanceling={deleteReview.isPending}
                onCancel={(reviewId) => void undoReview(reviewId, "取り消しました")}
              />
            ))}
          </ul>
        )}
      </Folded>

      <Folded label={NON_ORDER_LABEL} count={`${nonOrder.length}${unit}`}>
        {nonOrder.length > 0 && (
          <ul className="divide-y rounded-lg border bg-card">
            {nonOrder.map((group) => (
              <li
                key={unorderedGroupKey(group)}
                className="flex flex-wrap items-start gap-x-4 gap-y-2 px-3 py-2.5"
                data-testid="non-order-row"
              >
                <div className="min-w-[min(100%,16rem)] flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="break-all font-medium">{productLabel(group)}</span>
                    <Badge variant="secondary">{NON_ORDER_LABEL}</Badge>
                  </div>
                  <p className="text-sm">{unorderedSituation(group)}</p>
                  <ProcessQuantities group={group} />
                  <p className="text-xs text-muted-foreground">{unorderedMeta(group)}</p>
                  {canEdit && (
                    <div className="pt-1">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={deleteMark.isPending}
                        onClick={() => void cancelNonOrder(group)}
                      >
                        取り消す
                      </Button>
                    </div>
                  )}
                </div>
                <RowQuantity group={group} />
              </li>
            ))}
          </ul>
        )}
      </Folded>
    </section>
  )
}

/** 件数つきの畳める欄。0件のときは出さない */
function Folded({
  label,
  count,
  defaultOpen = false,
  children,
}: {
  label: string
  count: string
  defaultOpen?: boolean
  children: React.ReactNode
}) {
  const [open, setOpen] = React.useState(defaultOpen)
  if (!React.Children.toArray(children).some(Boolean)) return null
  return (
    <section aria-label={label} className="space-y-2">
      <button
        type="button"
        className="flex min-h-10 items-center gap-1 px-1 text-sm text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        {label}
        <span className="tabular-nums">{count}</span>
      </button>
      {open && children}
    </section>
  )
}

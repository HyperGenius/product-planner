"use client"

import * as React from "react"
import Link from "next/link"
import { ArrowRight, Check, ChevronDown, ChevronRight } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog } from "@/components/ui/dialog"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { ProductForecastMarks } from "@/components/daily-report-coverage/product-forecast-marks"
import { UnorderedAssignDialog } from "@/components/daily-report-unordered/unordered-assign-dialog"
import {
  UNORDERED_REPORT_ROWS_LIMIT,
  useUnorderedReportRows,
} from "@/hooks/use-daily-report-unordered"
import { useCurrentMember } from "@/hooks/use-tenant-members"
import {
  useAddUnorderedAssignment,
  useCancelUnorderedAssignment,
  useRetargetUnorderedAssignment,
} from "@/hooks/use-unordered-assignments"
import { cn } from "@/lib/utils"
import { productLabel } from "@/lib/daily-report-coverage-utils"
import {
  candidateOrderLabel,
  countByDestination,
  newOrderHrefForUnorderedGroup,
  reviewKindForGroup,
  reviewNote,
  UNORDERED_REVIEW_KIND_META,
  unorderedMeta,
  unorderedSituation,
  workDateRange,
} from "@/lib/daily-report-unordered-utils"
import {
  assignmentErrorMessage,
  findCreatedOrderGroup,
  isDifferentCustomer,
  planAssignment,
  sourceFromAssignment,
  sourceFromGroup,
} from "@/lib/unordered-assignment-utils"
import {
  DAILY_REPORT_WORK_META,
  UNORDERED_DESTINATION_META,
  UNORDERED_REFERENCE_DESTINATIONS,
  UNORDERED_REFERENCE_LABEL,
  UNORDERED_WORK_DESTINATIONS,
  dailyReportPageHref,
  unorderedGroupKey,
} from "@/lib/daily-report-worklist-utils"
import { DAILY_REPORT_NAME_EDITOR_ROLES } from "@/types/member"
import type {
  UnorderedAssignment,
  UnorderedAssignmentStatus,
  UnorderedCandidateOrder,
  UnorderedDestination,
  UnorderedGroup,
  UnorderedReviewKind,
} from "@/types/daily-report-unordered"

/** 一度に描画する行数。残りは「さらに表示」で出す */
const PAGE_SIZE = 50

/** 行に並べる引き当てられる受注の数。残りは「ほか n件」 */
const CANDIDATE_LINK_LIMIT = 5

/**
 * 開いている引き当てのダイアログ。③の行から引き当てる・引き当てた実績の引き当て先を変える。
 * `orders` は引き当てる受注を絞るとき（③から作った受注だけを確かめる。Issue #743）
 */
type AssignDialogState =
  | { kind: "assign"; group: UnorderedGroup; orders?: UnorderedCandidateOrder[] }
  | { kind: "retarget"; assignment: UnorderedAssignment }

/** 引き当てた実績の欄の見出し */
export const UNORDERED_ASSIGNED_LABEL = "引き当てた実績"

/**
 * ③「日報の実績を受注に引き当てる」の一覧（Issue #741、Epic #739。「受注を起票する」の行は作り置きのページへ移した。#794）。
 * 1行は (製品, 日報の顧客先, 行き先) のまとまりで、絞り込みは「やること」（行き先）。絞り込みの件数の合計は「すべて」と一致し、
 * 0件の絞り込みは出さない。確かめなくてよい実績（参考の行き先）は一覧の下に畳んで置き、件数に数えない。
 * 期間を変えたら絞り込み・表示件数を戻したいので、呼び出し側で期間を `key` に入れる。
 *
 * 「受注を起票する」の行から作った受注（`createdOrderId`、Issue #743）は、その受注に引き当てられる行があれば
 * 「#ID に引き当てますか？」を開く（承認前の受注は引き当てられないので開かない）。呼び出し側は取り直しが終わってから渡し、
 * 一度見たら `onCreatedOrderSeen` で消す（期間を変えて一覧を作り直したときに開き直さない）
 *
 */
export function UnorderedGroupList({
  groups,
  references,
  assignments = [],
  createdOrderId = null,
  onCreatedOrderSeen,
}: {
  /** ③の作業（`classifyDailyReportWorklist()` の `unordered`） */
  groups: UnorderedGroup[]
  /** 確かめなくてよい実績（同 `reference.unordered`） */
  references: UnorderedGroup[]
  /** ③から引き当てた実績（`GET /daily-reports/unordered` の `assignments`、Issue #742） */
  assignments?: UnorderedAssignment[]
  /** 「受注を起票する」の行から作った受注（Issue #743） */
  createdOrderId?: number | null
  onCreatedOrderSeen?: () => void
}) {
  const [visible, setVisible] = React.useState(PAGE_SIZE)
  const { data: member, isLoading: isMemberLoading } = useCurrentMember()
  const canEdit = member != null && DAILY_REPORT_NAME_EDITOR_ROLES.includes(member.role)
  const [dialog, setDialog] = React.useState<AssignDialogState | null>(null)

  // 作った受注への引き当てを確かめる（ロールを読み終えてから1回だけ）
  const [seenCreatedOrderId, setSeenCreatedOrderId] = React.useState<number | null>(null)
  if (createdOrderId !== null && !isMemberLoading && createdOrderId !== seenCreatedOrderId) {
    setSeenCreatedOrderId(createdOrderId)
    const target = canEdit ? findCreatedOrderGroup(groups, createdOrderId) : null
    if (target) setDialog({ kind: "assign", group: target.group, orders: [target.order] })
  }
  React.useEffect(() => {
    if (seenCreatedOrderId !== null) onCreatedOrderSeen?.()
  }, [seenCreatedOrderId, onCreatedOrderSeen])
  const add = useAddUnorderedAssignment()
  const retarget = useRetargetUnorderedAssignment()
  const cancel = useCancelUnorderedAssignment()

  // 引き当てた行は一覧から消えて unmount するので、ダイアログと結果の知らせは一覧が持ち、mutateAsync の結果で出す
  const undo = async (assignmentId: string) => {
    try {
      await cancel.mutateAsync(assignmentId)
      toast.success("元に戻しました")
    } catch (error) {
      toast.error(assignmentErrorMessage(error, "元に戻せませんでした"))
    }
  }

  /** ③の行を受注に引き当てる。成功したらトーストの「元に戻す」で取り消せる。失敗したら false */
  const assignTo = async (group: UnorderedGroup, order: UnorderedCandidateOrder) => {
    const label = candidateOrderLabel(order)
    try {
      const result = await add.mutateAsync({
        order_id: order.id,
        product_id: group.product_id,
        customer_id: group.customer_id,
        destination: group.destination === "allocate_other" ? "allocate_other" : "allocate_later",
      })
      return { id: result.id, label }
    } catch (error) {
      toast.error(assignmentErrorMessage(error, "引き当てられませんでした"))
      return null
    }
  }

  /** 受注ごとの「引き当てる」。足りない工程があるときだけ確認のダイアログを開き、無ければ1タップで引き当てる */
  const assignOne = async (group: UnorderedGroup, order: UnorderedCandidateOrder) => {
    if (planAssignment(group.processes, order).shortages.length > 0) {
      setDialog({ kind: "assign", group, orders: [order] })
      return
    }
    const done = await assignTo(group, order)
    if (done) {
      toast.success(`${done.label} に引き当てました`, {
        action: { label: "元に戻す", onClick: () => void undo(done.id) },
      })
    }
  }

  /** 区分の一括。受注が1件で足りない工程が無い行だけを、1件ずつ順に引き当てる */
  const assignBulk = async (rows: UnorderedGroup[]) => {
    let count = 0
    for (const group of rows) {
      const done = await assignTo(group, group.candidate_orders[0])
      if (!done) break
      count++
    }
    if (count > 0) toast.success(`${count}件を引き当てました`)
  }

  const confirm = async (order: UnorderedCandidateOrder) => {
    if (!dialog) return
    const label = candidateOrderLabel(order)
    try {
      if (dialog.kind === "assign") {
        const done = await assignTo(dialog.group, order)
        if (!done) return
        setDialog(null)
        toast.success(`${label} に引き当てました`, {
          action: { label: "元に戻す", onClick: () => void undo(done.id) },
        })
      } else {
        await retarget.mutateAsync({ assignmentId: dialog.assignment.id, orderId: order.id })
        setDialog(null)
        toast.success(`引き当て先を ${label} に変えました`)
      }
    } catch (error) {
      toast.error(assignmentErrorMessage(error, "引き当てられませんでした"))
    }
  }

  const cancelAssignment = async (assignment: UnorderedAssignment) => {
    try {
      await cancel.mutateAsync(assignment.id)
      toast.success("元に戻しました")
    } catch (error) {
      toast.error(assignmentErrorMessage(error, "引き当てを取り消せませんでした"))
    }
  }

  const counts = countByDestination(groups)
  const sections = UNORDERED_WORK_DESTINATIONS.filter((d) => (counts[d] ?? 0) > 0)
  // 進捗の分母は、この画面で引き当てられるものだけ（日報の修正・承認を待つ行は別に数える）
  const doneCount = assignments.filter((a) => a.status !== "cancel_pending").length
  const fixCount = counts.fix_report ?? 0
  const approveCount = counts.approve ?? 0
  const totalCount = doneCount + groups.length - fixCount - approveCount

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2" aria-label="日報の実績を受注に引き当てる">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <nav className="flex flex-wrap gap-1.5" aria-label="区分">
          {sections.map((d) => (
            <a
              key={d}
              href={`#${sectionAnchor(d)}`}
              className="inline-flex min-h-11 items-center gap-2 rounded-full border bg-card px-3.5 text-sm hover:border-foreground"
            >
              {UNORDERED_CHIP_LABEL[d] ?? UNORDERED_DESTINATION_META[d].label}
              <span className="text-xs font-bold tabular-nums text-muted-foreground">
                {counts[d] ?? 0}
              </span>
            </a>
          ))}
        </nav>
        <div className="w-full max-w-xs" data-testid="unordered-progress">
          <div className="mb-1.5 flex justify-between gap-3 text-sm text-muted-foreground">
            <span>
              {doneCount} / {totalCount} 件 引き当て済み
            </span>
            <span className="text-right">
              {[fixCount > 0 && `修正待ち ${fixCount}件`, approveCount > 0 && `承認待ち ${approveCount}件`]
                .filter(Boolean)
                .join("・")}
            </span>
          </div>
          <div
            className="h-2 overflow-hidden rounded bg-muted"
            role="progressbar"
            aria-label="引き当ての進み具合"
            aria-valuemin={0}
            aria-valuemax={totalCount}
            aria-valuenow={doneCount}
          >
            <div
              className="h-full bg-green-600"
              style={{ width: `${totalCount > 0 ? Math.min(100, (doneCount / totalCount) * 100) : 0}%` }}
            />
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        {groups.length === 0 && (
          <p className="rounded-lg border bg-card py-8 text-center text-sm text-muted-foreground">
            引き当てる実績はありません
          </p>
        )}
        {sections.map((destination) => {
          const rows = groups.filter((g) => g.destination === destination)
          const bulkRows =
            destination === "allocate_later" && canEdit
              ? rows.filter(
                  (g) =>
                    g.candidate_orders.length === 1 &&
                    planAssignment(g.processes, g.candidate_orders[0]).shortages.length === 0,
                )
              : []
          return (
            <DestinationSection
              key={destination}
              destination={destination}
              rows={rows}
              visible={visible}
              onShowMore={() => setVisible((v) => v + PAGE_SIZE)}
              onAssign={canEdit ? (group, order) => void assignOne(group, order) : undefined}
              isAssigning={add.isPending}
              bulkCount={bulkRows.length}
              onBulk={() => void assignBulk(bulkRows)}
            />
          )
        })}
        <UnorderedAssignments
          assignments={assignments}
          canEdit={canEdit}
          isCanceling={cancel.isPending}
          onCancel={(assignment) => void cancelAssignment(assignment)}
          onRetarget={(assignment) => setDialog({ kind: "retarget", assignment })}
        />
        <UnorderedReferences groups={references} />
      </div>

      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open && !add.isPending && !retarget.isPending) setDialog(null)
        }}
      >
        {dialog && (
          <UnorderedAssignDialog
            key={dialog.kind === "assign" ? unorderedGroupKey(dialog.group) : dialog.assignment.id}
            mode={dialog.kind}
            source={
              dialog.kind === "assign"
                ? sourceFromGroup(dialog.group)
                : sourceFromAssignment(dialog.assignment)
            }
            orders={
              dialog.kind === "assign"
                ? (dialog.orders ?? dialog.group.candidate_orders)
                : dialog.assignment.retarget_orders
            }
            isPending={add.isPending || retarget.isPending}
            onConfirm={(order) => void confirm(order)}
            onCancel={() => setDialog(null)}
          />
        )}
      </Dialog>
    </section>
  )
}

/** 区分のジャンプリンク・見出しのアンカー */
function sectionAnchor(destination: UnorderedDestination): string {
  return `unordered-${destination}`
}

/** ジャンプリンクの短い呼び名（無ければ見出しのまま） */
const UNORDERED_CHIP_LABEL: Partial<Record<UnorderedDestination, string>> = {
  allocate_later: "後の受注",
  allocate_other: "別の顧客",
}

/** 区分の見出しの下の1行 */
const UNORDERED_SECTION_SUB: Partial<Record<UnorderedDestination, string>> = {
  allocate_later: "受注が起票される前に作り始めた分です。起票後の受注に引き当てます。",
  allocate_other:
    "日報の顧客と受注の顧客が違います（橙の部分）。引き当て先を確認してから押してください。",
  approve: "承認前の受注があります。承認すると引き当てられます。",
  fix_report: "引き当てられない日報です。現場に修正を依頼します。",
}

/** 区分1つ分（見出し・件数・一括・行） */
function DestinationSection({
  destination,
  rows,
  visible,
  onShowMore,
  onAssign,
  isAssigning,
  bulkCount,
  onBulk,
}: {
  destination: UnorderedDestination
  rows: UnorderedGroup[]
  visible: number
  onShowMore: () => void
  onAssign?: (group: UnorderedGroup, order: UnorderedCandidateOrder) => void
  isAssigning: boolean
  /** 一括で引き当てられる行の数（2件以上のときだけ一括を出す） */
  bulkCount: number
  onBulk: () => void
}) {
  const headingId = `${sectionAnchor(destination)}-heading`
  return (
    <section id={sectionAnchor(destination)} aria-labelledby={headingId} className="scroll-mt-4 pt-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id={headingId} className="text-lg font-bold">
          {UNORDERED_DESTINATION_META[destination].label}
        </h2>
        <span className="rounded-full bg-muted px-2.5 py-0.5 text-sm font-bold tabular-nums text-muted-foreground">
          {rows.length}件
        </span>
        <span className="flex-1" />
        {onAssign && bulkCount >= 2 && (
          <Button size="lg" disabled={isAssigning} onClick={onBulk}>
            この区分の{bulkCount}件をまとめて引き当てる
          </Button>
        )}
      </div>
      <p className="mb-1 mt-1.5 text-sm text-muted-foreground">{UNORDERED_SECTION_SUB[destination]}</p>
      <ul aria-label={UNORDERED_DESTINATION_META[destination].label}>
        {rows.slice(0, visible).map((group) => (
          <AllocateRow
            key={unorderedGroupKey(group)}
            group={group}
            onAssign={onAssign}
            isAssigning={isAssigning}
          />
        ))}
      </ul>
      {rows.length > visible && (
        <div className="text-center">
          <Button variant="ghost" size="sm" onClick={onShowMore}>
            さらに表示（残り {rows.length - visible} 件）
          </Button>
        </div>
      )}
    </section>
  )
}

/**
 * ③の1行。左に日報（顧客・工程ごとの数量・加工日）、右に引き当て先の受注を並べて見比べる。
 * 日報の顧客と受注の顧客が違うときだけ、その顧客を橙で目立たせる。受注ごとに「引き当てる」を置く（Issue #797）
 */
function AllocateRow({
  group,
  onAssign,
  isAssigning,
}: {
  group: UnorderedGroup
  onAssign?: (group: UnorderedGroup, order: UnorderedCandidateOrder) => void
  isAssigning: boolean
}) {
  const reportCustomer =
    group.customer_name ?? (group.customer_raws.length > 0 ? group.customer_raws.join("、") : "空欄")
  const orders = group.destination === "approve" || group.destination === "fix_report" ? [] : group.candidate_orders
  const mismatch = (order: UnorderedCandidateOrder) => isDifferentCustomer(group, order)
  return (
    <li className="border-t py-4" data-testid="unordered-row">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="break-all text-base font-bold">{productLabel(group)}</h3>
        <span className="flex-1" />
        <RowQuantity group={group} />
      </div>
      {group.review && <p className="mt-1.5 text-sm">{reviewNote(group.review)}</p>}
      <div className="mt-3 grid items-stretch gap-3 sm:grid-cols-[minmax(0,1fr)_1.75rem_minmax(0,1fr)]">
        <div className="flex flex-col gap-2 rounded-lg bg-muted/50 px-4 py-3">
          <span className="text-xs text-muted-foreground">日報</span>
          <span>
            <span
              className={cn(
                "font-bold",
                orders.some(mismatch) &&
                  "inline-block rounded-md bg-orange-100 px-2 py-0.5 text-orange-900",
              )}
            >
              {reportCustomer}
            </span>
          </span>
          <ProcessQuantities group={group} />
          <span className="text-xs text-muted-foreground">{workDateRange(group)}</span>
          {group.destination !== "allocate_other" && (
            <p className="text-sm">{unorderedSituation(group)}</p>
          )}
        </div>
        <div className="hidden items-center justify-center text-muted-foreground sm:flex">
          <ArrowRight className="h-5 w-5" aria-hidden="true" />
        </div>
        <div className="flex flex-col gap-1 rounded-lg border px-4 py-3">
          <span className="text-xs text-muted-foreground">
            {orders.length > 0 ? "引き当て先の受注" : "次にやること"}
          </span>
          {orders.map((order) => (
            <div key={order.id} className="flex min-h-[3.25rem] flex-wrap items-center gap-x-3 gap-y-1.5">
              <div className="flex min-w-[7.5rem] flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
                <span
                  className={cn(
                    "font-bold",
                    mismatch(order) &&
                      "rounded-md bg-orange-100 px-2 py-0.5 text-orange-900",
                  )}
                >
                  {order.customer_name ?? "顧客不明"}
                </span>
                <Link
                  href={`/orders/${order.id}`}
                  className="font-mono text-sm text-muted-foreground underline underline-offset-2"
                >
                  {candidateOrderLabel(order)}
                </Link>
              </div>
              {onAssign && (
                <Button
                  variant="outline"
                  className="min-h-11 px-5 font-bold"
                  disabled={isAssigning}
                  aria-label={`${candidateOrderLabel(order)} に引き当てる`}
                  onClick={() => onAssign(group, order)}
                >
                  引き当てる
                </Button>
              )}
            </div>
          ))}
          {group.destination === "approve" && <DestinationLinks group={group} />}
          <FixReportRows group={group} />
        </div>
      </div>
    </li>
  )
}

/** ③の1行。品名・行き先・今の状態・工程ごとの数量・加工日の範囲と日報の顧客先、右に行の数量と行数 */
export function UnorderedGroupRow({
  group,
  onReview,
  isReviewing = false,
}: {
  group: UnorderedGroup
  /** 起票の行で確かめた結果を記録する（引き当てられるロールのときだけ。Issue #745） */
  onReview?: (kind: UnorderedReviewKind) => void
  isReviewing?: boolean
}) {
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-2 px-3 py-2.5" data-testid="unordered-row">
      <div className="min-w-[min(100%,16rem)] flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="break-all font-medium">{productLabel(group)}</span>
          <Badge variant="secondary">{UNORDERED_DESTINATION_META[group.destination].label}</Badge>
        </div>
        <p className="text-sm">{unorderedSituation(group)}</p>
        {group.review && (
          <p className="text-xs text-muted-foreground">{reviewNote(group.review)}</p>
        )}
        <ProcessQuantities group={group} />
        <DestinationLinks group={group} />
        <p className="text-xs text-muted-foreground">{unorderedMeta(group)}</p>
        <RegisterActions group={group} onReview={onReview} isReviewing={isReviewing} />
        <FixReportRows group={group} />
      </div>
      <RowQuantity group={group} />
    </li>
  )
}

export function ProcessQuantities({ group }: { group: UnorderedGroup }) {
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="工程ごとの数量">
      {group.processes.map((process) => (
        <li
          key={process.process_name}
          className="rounded-md border px-2 py-0.5 text-xs"
        >
          {process.process_name}{" "}
          <span className="tabular-nums">{process.qty.toLocaleString()}</span>
        </li>
      ))}
    </ul>
  )
}

export function RowQuantity({ group }: { group: UnorderedGroup }) {
  return (
    <span className="ml-auto text-right text-sm tabular-nums">
      {group.qty.toLocaleString()} 個
      <span className="block text-xs text-muted-foreground">
        {group.row_count.toLocaleString()} 行
      </span>
    </span>
  )
}

const LINK_CLASS = "text-primary underline underline-offset-2"

/**
 * 起票の行の操作（Issue #743）。製品・日報の顧客先・行の数量を入れて受注の作成を開き、作ったら③へ戻る。
 * その製品にまだ受注になっていない内示があれば、内示の詳細を開いて内示から受注にできる（日報の顧客先と同じ顧客の内示が先）。
 * 受注を起票しない分は、予備として残す（受注を作り終えた後に作った行）か見込みで作った（受注の無い製品の行）を記録する（Issue #745）
 */
function RegisterActions({
  group,
  onReview,
  isReviewing,
}: {
  group: UnorderedGroup
  onReview?: (kind: UnorderedReviewKind) => void
  isReviewing: boolean
}) {
  if (group.destination !== "register") return null
  const forecast = group.forecasts[0]
  const reviewKind = reviewKindForGroup(group)
  return (
    <div className="flex flex-wrap gap-2 pt-1">
      <Button size="sm" variant="outline" asChild>
        <Link href={newOrderHrefForUnorderedGroup(group)}>受注を起票する</Link>
      </Button>
      {forecast && (
        <Button size="sm" variant="outline" asChild>
          <Link href={`/orders/forecasts/${forecast.forecast_id}`}>内示を受注にする</Link>
        </Button>
      )}
      {onReview && (
        <Button
          size="sm"
          variant="outline"
          disabled={isReviewing}
          onClick={() => onReview(reviewKind)}
        >
          {UNORDERED_REVIEW_KIND_META[reviewKind].action}
        </Button>
      )}
    </div>
  )
}

/** 「日報を直してもらう」の行の元の日報の行（Issue #745）。開いたときだけ取得する */
function FixReportRows({ group }: { group: UnorderedGroup }) {
  const [open, setOpen] = React.useState(false)
  if (group.destination !== "fix_report") return null
  return (
    <div className="space-y-1 pt-1">
      <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        日報の行を見る
      </Button>
      {open && <ReportRowsTable group={group} />}
    </div>
  )
}

function ReportRowsTable({ group }: { group: UnorderedGroup }) {
  const { data: rows, isLoading, isError } = useUnorderedReportRows(group)
  if (isLoading) return <p className="py-2 text-sm text-muted-foreground">読み込み中...</p>
  if (isError || !rows) {
    return <p className="py-2 text-sm text-destructive">日報の行を取得できませんでした</p>
  }
  return (
    <div className="space-y-1">
      <Table aria-label="日報の行">
        <TableHeader>
          <TableRow>
            <TableHead>シート・行</TableHead>
            <TableHead>顧客先</TableHead>
            <TableHead>商品</TableHead>
            <TableHead>日報の工程</TableHead>
            <TableHead className="text-right">数量</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell className="text-xs">
                {row.sheet_name ?? "－"}
                {row.row_no !== null && ` ${row.row_no}行目`}
              </TableCell>
              <TableCell>{row.customer_raw ?? "－"}</TableCell>
              <TableCell>{row.product_raw ?? "－"}</TableCell>
              <TableCell>{row.process_raw ?? "－"}</TableCell>
              <TableCell className="text-right tabular-nums">{row.qty.toLocaleString()}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {rows.length >= UNORDERED_REPORT_ROWS_LIMIT && (
        <p className="text-xs text-muted-foreground">
          新しい順に {rows.length} 行を表示しています（全 {group.row_count} 行）
        </p>
      )}
    </div>
  )
}

const ASSIGNMENT_STATUS_META: Record<UnorderedAssignmentStatus, { label: string; className: string }> = {
  pending: { label: "反映待ち", className: "bg-amber-100 text-amber-800 hover:bg-amber-100" },
  applied: { label: "反映済み", className: "bg-green-100 text-green-800 hover:bg-green-100" },
  cancel_pending: {
    label: "取り消し・反映待ち",
    className: "bg-muted text-muted-foreground hover:bg-muted",
  },
}

/** 引き当てた日時（「12/6 14:05」） */
export function assignedAt(value: string): string {
  const date = new Date(value)
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}`
}

/**
 * ③から引き当てた実績（反映待ちと直近7日。Issue #742）。新しい順に並べ、
 * 各行から取り消す（引き当ては引き当て先を変えるも）ができる。引き当てた・記録した行は③の一覧から消えてここに移る
 */
function UnorderedAssignments({
  assignments,
  canEdit,
  isCanceling,
  onCancel,
  onRetarget,
}: {
  assignments: UnorderedAssignment[]
  canEdit: boolean
  isCanceling: boolean
  onCancel: (assignment: UnorderedAssignment) => void
  onRetarget: (assignment: UnorderedAssignment) => void
}) {
  const [open, setOpen] = React.useState(true)
  const entries = assignments
    .map((assignment) => ({ at: assignment.created_at, assignment }))
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
  if (entries.length === 0) return null
  return (
    <section aria-label={UNORDERED_ASSIGNED_LABEL} className="space-y-2">
      <button
        type="button"
        className="flex min-h-10 items-center gap-1 px-1 text-sm text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        {UNORDERED_ASSIGNED_LABEL}
        <span className="tabular-nums">{entries.length}件</span>
      </button>
      {open && (
        <ul className="space-y-2">
          {entries.map((entry) => {
            const { assignment } = entry
            const status = ASSIGNMENT_STATUS_META[assignment.status]
            const order = assignment.order
            const editable = canEdit && assignment.status !== "cancel_pending"
            return (
              <li
                key={assignment.id}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-green-200 bg-green-50 py-1.5 pl-4 pr-2"
                data-testid="unordered-assignment"
              >
                <Check className="h-5 w-5 shrink-0 text-green-600" aria-hidden="true" />
                <span className="break-all font-bold">
                  {assignment.product_name
                    ? productLabel({
                        product_id: assignment.product_id ?? 0,
                        product_name: assignment.product_name,
                        product_code: assignment.product_code,
                      })
                    : assignment.product_raws.join(" / ")}
                </span>
                <span className="min-w-[12rem] flex-1 text-sm text-green-900">
                  →{" "}
                  <Link href={`/orders/${assignment.order_id}`} className="underline underline-offset-2">
                    {order ? candidateOrderLabel(order) : `#${assignment.order_id}`}
                  </Link>
                  （{order?.customer_name ?? "顧客不明"}）に引き当てた・{assignment.qty.toLocaleString()} 個・
                  {assignedAt(assignment.created_at)}
                </span>
                <Badge className={status.className}>{status.label}</Badge>
                {editable && (
                  <>
                    <Button
                      variant="ghost"
                      className="min-h-11 text-green-900 underline"
                      disabled={isCanceling}
                      onClick={() => onCancel(assignment)}
                    >
                      元に戻す
                    </Button>
                    {assignment.retarget_orders.length > 0 && (
                      <Button
                        variant="ghost"
                        className="min-h-11 text-green-900 underline"
                        onClick={() => onRetarget(assignment)}
                      >
                        引き当て先を変える
                      </Button>
                    )}
                  </>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/** 確かめた結果を記録した行（Issue #745）。記録した結果・工程ごとの数量・記録した日時と加工日の範囲、右に今の行の数量 */
export function ReviewedRow({
  group,
  canEdit,
  isCanceling,
  onCancel,
}: {
  group: UnorderedGroup
  canEdit: boolean
  isCanceling: boolean
  onCancel: (reviewId: string) => void
}) {
  const review = group.review!
  return (
    <li
      className="flex flex-wrap items-start gap-x-4 gap-y-2 px-3 py-2.5"
      data-testid="unordered-review"
    >
      <div className="min-w-[min(100%,16rem)] flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="break-all font-medium">{productLabel(group)}</span>
          <Badge variant="secondary">{UNORDERED_REVIEW_KIND_META[review.kind].done}</Badge>
        </div>
        <ProcessQuantities group={group} />
        <p className="text-xs text-muted-foreground">
          {assignedAt(review.recorded_at)} に記録・{unorderedMeta(group)}
        </p>
        {canEdit && (
          <div className="pt-1">
            <Button
              size="sm"
              variant="outline"
              disabled={isCanceling}
              onClick={() => onCancel(review.id)}
            >
              取り消す
            </Button>
          </div>
        )}
      </div>
      <RowQuantity group={group} />
    </li>
  )
}

/**
 * 行き先に合ったリンク。引き当ての行は引き当てられる受注の詳細、承認の行は承認・起票の確認、
 * 起票の行はその製品のまだ受注になっていない内示（#732）。引き当ての操作は `AllocateRow`（#742 / #797）、起票の操作は `RegisterActions`（#743）
 */
function DestinationLinks({ group }: { group: UnorderedGroup }) {
  switch (group.destination) {
    case "allocate_later":
    case "allocate_other": {
      const shown = group.candidate_orders.slice(0, CANDIDATE_LINK_LIMIT)
      const rest = group.candidate_orders.length - shown.length
      if (shown.length === 0) return null
      return (
        <p className="text-xs">
          受注：
          {shown.map((order, i) => (
            <React.Fragment key={order.id}>
              {i > 0 && "、"}
              <Link href={`/orders/${order.id}`} className={LINK_CLASS}>
                {order.customer_name ?? "顧客不明"}・{candidateOrderLabel(order)}
              </Link>
            </React.Fragment>
          ))}
          {rest > 0 && `、ほか${rest}件`}
        </p>
      )
    }
    case "approve":
      return (
        <p className="flex flex-wrap gap-x-3 text-xs">
          <Link href="/orders/approval" className={LINK_CLASS}>
            承認
          </Link>
          <Link href="/orders/intake" className={LINK_CLASS}>
            起票の確認
          </Link>
        </p>
      )
    case "register":
      return <ProductForecastMarks forecasts={group.forecasts} />
    default:
      return null
  }
}

/**
 * 確かめなくてよい実績（出荷した受注の分・作り置き・予備の範囲）。一覧の下に畳んで置き、開くと行き先ごとに分けて並べる。
 * 件数は③と同じくまとまりの数（製品）
 */
function UnorderedReferences({ groups }: { groups: UnorderedGroup[] }) {
  const [open, setOpen] = React.useState(false)
  if (groups.length === 0) return null
  const unit = DAILY_REPORT_WORK_META.unordered.unit
  return (
    <section aria-label={UNORDERED_REFERENCE_LABEL} className="space-y-2">
      <button
        type="button"
        className="flex min-h-10 items-center gap-1 px-1 text-sm text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        {UNORDERED_REFERENCE_LABEL}
        <span className="tabular-nums">
          {groups.length}
          {unit}
        </span>
      </button>
      {open && (
        <div className="space-y-3 rounded-lg border bg-card px-3 py-3">
          {UNORDERED_REFERENCE_DESTINATIONS.map((destination) => {
            const items = groups.filter((g) => g.destination === destination)
            if (items.length === 0) return null
            const label = UNORDERED_DESTINATION_META[destination].label
            return (
              <section key={destination} aria-label={label} className="space-y-1">
                <h3 className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold">
                  {label}
                  <span className="text-xs font-normal text-muted-foreground">
                    {items.length}
                    {unit}
                  </span>
                  {destination === "ref_stock" && (
                    <Link
                      href={dailyReportPageHref("stock")}
                      className={`text-xs font-normal ${LINK_CLASS}`}
                    >
                      {label}を見る
                    </Link>
                  )}
                </h3>
                <ul className="divide-y divide-dashed">
                  {items.map((group) => (
                    <li
                      key={unorderedGroupKey(group)}
                      className="flex flex-wrap items-start gap-x-4 gap-y-1 py-1.5 text-sm"
                    >
                      <div className="min-w-[min(100%,16rem)] flex-1">
                        <span className="break-all">{productLabel(group)}</span>
                        <span className="block text-xs text-muted-foreground">
                          {unorderedSituation(group)}・{unorderedMeta(group)}
                        </span>
                      </div>
                      <RowQuantity group={group} />
                    </li>
                  ))}
                </ul>
              </section>
            )
          })}
        </div>
      )}
    </section>
  )
}

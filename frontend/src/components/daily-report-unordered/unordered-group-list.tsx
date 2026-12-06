"use client"

import * as React from "react"
import Link from "next/link"
import { ChevronDown, ChevronRight } from "lucide-react"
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
import { useAddUnorderedReview, useDeleteUnorderedReview } from "@/hooks/use-unordered-reviews"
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

type DestinationFilter = "all" | UnorderedDestination

/**
 * 開いている引き当てのダイアログ。③の行から引き当てる・引き当てた実績の引き当て先を変える。
 * `orders` は引き当てる受注を絞るとき（③から作った受注だけを確かめる。Issue #743）
 */
type AssignDialogState =
  | { kind: "assign"; group: UnorderedGroup; orders?: UnorderedCandidateOrder[] }
  | { kind: "retarget"; assignment: UnorderedAssignment }

/** 引き当てた実績・確かめた結果（#745）の欄の見出し */
export const UNORDERED_ASSIGNED_LABEL = "引き当てた・確かめた実績"

/**
 * ③「受注の無い製造を確かめる」の一覧（Issue #741、Epic #739）。
 * 1行は (製品, 日報の顧客先, 行き先) のまとまりで、絞り込みは「やること」（行き先）。絞り込みの件数の合計は「すべて」と一致し、
 * 0件の絞り込みは出さない。確かめなくてよい実績（参考の行き先）は一覧の下に畳んで置き、件数に数えない。
 * 期間を変えたら絞り込み・表示件数を戻したいので、呼び出し側で期間を `key` に入れる。
 *
 * 「受注を起票する」の行から作った受注（`createdOrderId`、Issue #743）は、その受注に引き当てられる行があれば
 * 「#ID に引き当てますか？」を開く（承認前の受注は引き当てられないので開かない）。呼び出し側は取り直しが終わってから渡し、
 * 一度見たら `onCreatedOrderSeen` で消す（期間を変えて一覧を作り直したときに開き直さない）
 *
 * 「受注を起票する」の行で予備として残す・見込みで作ったを記録すると（Issue #745）、行は「引き当てた・確かめた実績」に移る
 */
export function UnorderedGroupList({
  groups,
  references,
  assignments = [],
  reviewed = [],
  createdOrderId = null,
  onCreatedOrderSeen,
}: {
  /** ③の作業（`classifyDailyReportWorklist()` の `unordered`） */
  groups: UnorderedGroup[]
  /** 確かめなくてよい実績（同 `reference.unordered`） */
  references: UnorderedGroup[]
  /** ③から引き当てた実績（`GET /daily-reports/unordered` の `assignments`、Issue #742） */
  assignments?: UnorderedAssignment[]
  /** 確かめた結果を記録した行（同 `reviewed`、Issue #745） */
  reviewed?: UnorderedGroup[]
  /** 「受注を起票する」の行から作った受注（Issue #743） */
  createdOrderId?: number | null
  onCreatedOrderSeen?: () => void
}) {
  const [filter, setFilter] = React.useState<DestinationFilter>("all")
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
  const addReview = useAddUnorderedReview()
  const deleteReview = useDeleteUnorderedReview()

  // 引き当てた行は一覧から消えて unmount するので、ダイアログと結果の知らせは一覧が持ち、mutateAsync の結果で出す
  const undo = async (assignmentId: string) => {
    try {
      await cancel.mutateAsync(assignmentId)
      toast.success("元に戻しました")
    } catch (error) {
      toast.error(assignmentErrorMessage(error, "元に戻せませんでした"))
    }
  }

  const confirm = async (order: UnorderedCandidateOrder) => {
    if (!dialog) return
    const label = candidateOrderLabel(order)
    try {
      if (dialog.kind === "assign") {
        const { group } = dialog
        const result = await add.mutateAsync({
          order_id: order.id,
          product_id: group.product_id,
          customer_id: group.customer_id,
          destination: group.destination === "allocate_other" ? "allocate_other" : "allocate_later",
        })
        setDialog(null)
        toast.success(`${label} に引き当てました`, {
          action: { label: "元に戻す", onClick: () => void undo(result.id) },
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
      toast.success("引き当てを取り消しました")
    } catch (error) {
      toast.error(assignmentErrorMessage(error, "引き当てを取り消せませんでした"))
    }
  }

  // 確かめた結果を記録した行も一覧から消えて unmount するので、mutateAsync の結果で知らせる
  const undoReview = async (reviewId: string) => {
    try {
      await deleteReview.mutateAsync(reviewId)
      toast.success("元に戻しました")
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
        action: { label: "元に戻す", onClick: () => void undoReview(record.id) },
      })
    } catch (error) {
      toast.error(assignmentErrorMessage(error, "記録できませんでした"))
    }
  }

  const cancelReview = async (reviewId: string) => {
    try {
      await deleteReview.mutateAsync(reviewId)
      toast.success("取り消しました")
    } catch {
      toast.error("取り消せませんでした")
    }
  }

  const counts = countByDestination(groups)
  const options: { value: DestinationFilter; label: string; count: number }[] = [
    { value: "all", label: "すべて", count: groups.length },
    ...UNORDERED_WORK_DESTINATIONS.filter((d) => (counts[d] ?? 0) > 0).map((d) => ({
      value: d,
      label: UNORDERED_DESTINATION_META[d].label,
      count: counts[d] ?? 0,
    })),
  ]
  // 選んでいた行き先が0件になったら（取り直しで行が消えたとき）すべてに戻す
  const current: DestinationFilter = filter === "all" || (counts[filter] ?? 0) > 0 ? filter : "all"
  const filtered = current === "all" ? groups : groups.filter((g) => g.destination === current)

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2" aria-label="受注の無い製造">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="やることで絞り込む">
        {options.map((option) => (
          <Button
            key={option.value}
            variant={current === option.value ? "default" : "outline"}
            size="sm"
            aria-pressed={current === option.value}
            onClick={() => {
              setFilter(option.value)
              setVisible(PAGE_SIZE)
            }}
          >
            {option.label}
            <span className="tabular-nums opacity-70">{option.count}</span>
          </Button>
        ))}
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        {filtered.length === 0 ? (
          <p className="rounded-lg border bg-card py-8 text-center text-sm text-muted-foreground">
            確かめる製造はありません
          </p>
        ) : (
          <ul className="divide-y rounded-lg border bg-card" aria-label="やること">
            {filtered.slice(0, visible).map((group) => (
              <UnorderedGroupRow
                key={unorderedGroupKey(group)}
                group={group}
                onAssign={canEdit ? () => setDialog({ kind: "assign", group }) : undefined}
                onReview={canEdit ? (kind) => void review(group, kind) : undefined}
                isReviewing={addReview.isPending}
              />
            ))}
          </ul>
        )}
        {filtered.length > visible && (
          <div className="text-center">
            <Button variant="ghost" size="sm" onClick={() => setVisible((v) => v + PAGE_SIZE)}>
              さらに表示（残り {filtered.length - visible} 件）
            </Button>
          </div>
        )}
        <UnorderedAssignments
          assignments={assignments}
          reviewed={reviewed}
          canEdit={canEdit}
          isCanceling={cancel.isPending || deleteReview.isPending}
          onCancel={(assignment) => void cancelAssignment(assignment)}
          onRetarget={(assignment) => setDialog({ kind: "retarget", assignment })}
          onCancelReview={(reviewId) => void cancelReview(reviewId)}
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

/** ③の1行。品名・行き先・今の状態・工程ごとの数量・加工日の範囲と日報の顧客先、右に行の数量と行数 */
export function UnorderedGroupRow({
  group,
  onAssign,
  onReview,
  isReviewing = false,
}: {
  group: UnorderedGroup
  /** 引き当ての行から受注に引き当てる（引き当てられるロールのときだけ。Issue #742） */
  onAssign?: () => void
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
        {onAssign && <AssignButton group={group} onClick={onAssign} />}
        <RegisterActions group={group} onReview={onReview} isReviewing={isReviewing} />
        <FixReportRows group={group} />
      </div>
      <RowQuantity group={group} />
    </li>
  )
}

function ProcessQuantities({ group }: { group: UnorderedGroup }) {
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

function RowQuantity({ group }: { group: UnorderedGroup }) {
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

/** 引き当ての行の操作。受注が1件なら「#ID に引き当てる」、複数なら選ぶ */
function AssignButton({ group, onClick }: { group: UnorderedGroup; onClick: () => void }) {
  if (group.destination !== "allocate_later" && group.destination !== "allocate_other") return null
  const orders = group.candidate_orders
  if (orders.length === 0) return null
  return (
    <div className="pt-1">
      <Button size="sm" variant="outline" onClick={onClick}>
        {orders.length === 1
          ? `${candidateOrderLabel(orders[0])} に引き当てる`
          : "引き当てる受注を選ぶ"}
      </Button>
    </div>
  )
}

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
function assignedAt(value: string): string {
  const date = new Date(value)
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}`
}

/**
 * ③から引き当てた実績（反映待ちと直近7日。Issue #742）と、確かめた結果を記録した行（Issue #745）。新しい順に並べ、
 * 各行から取り消す（引き当ては引き当て先を変えるも）ができる。引き当てた・記録した行は③の一覧から消えてここに移る
 */
function UnorderedAssignments({
  assignments,
  reviewed,
  canEdit,
  isCanceling,
  onCancel,
  onRetarget,
  onCancelReview,
}: {
  assignments: UnorderedAssignment[]
  reviewed: UnorderedGroup[]
  canEdit: boolean
  isCanceling: boolean
  onCancel: (assignment: UnorderedAssignment) => void
  onRetarget: (assignment: UnorderedAssignment) => void
  onCancelReview: (reviewId: string) => void
}) {
  const [open, setOpen] = React.useState(true)
  const entries = [
    ...assignments.map((assignment) => ({
      kind: "assignment" as const,
      at: assignment.created_at,
      assignment,
    })),
    ...reviewed.flatMap((group) =>
      group.review ? [{ kind: "review" as const, at: group.review.recorded_at, group }] : [],
    ),
  ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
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
        <ul className="divide-y rounded-lg border bg-card">
          {entries.map((entry) => {
            if (entry.kind === "review") {
              return (
                <ReviewedRow
                  key={`review-${entry.group.review!.id}`}
                  group={entry.group}
                  canEdit={canEdit}
                  isCanceling={isCanceling}
                  onCancel={onCancelReview}
                />
              )
            }
            const { assignment } = entry
            const status = ASSIGNMENT_STATUS_META[assignment.status]
            const order = assignment.order
            const editable = canEdit && assignment.status !== "cancel_pending"
            return (
              <li
                key={assignment.id}
                className="flex flex-wrap items-start gap-x-4 gap-y-2 px-3 py-2.5"
                data-testid="unordered-assignment"
              >
                <div className="min-w-[min(100%,16rem)] flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="break-all font-medium">
                      {assignment.product_name
                        ? productLabel({
                            product_id: assignment.product_id ?? 0,
                            product_name: assignment.product_name,
                            product_code: assignment.product_code,
                          })
                        : assignment.product_raws.join(" / ")}
                    </span>
                    <Badge className={status.className}>{status.label}</Badge>
                  </div>
                  <p className="text-sm">
                    <Link href={`/orders/${assignment.order_id}`} className={LINK_CLASS}>
                      {order ? candidateOrderLabel(order) : `#${assignment.order_id}`}
                    </Link>
                    （{order?.customer_name ?? "顧客不明"}）に引き当て
                  </p>
                  <ul className="flex flex-wrap gap-1.5" aria-label="工程ごとに引き当てた数">
                    {assignment.processes.map((p) => (
                      <li key={p.process_name} className="rounded-md border px-2 py-0.5 text-xs">
                        {p.process_name}{" "}
                        <span className="tabular-nums">{p.qty.toLocaleString()}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="text-xs text-muted-foreground">
                    {assignedAt(assignment.created_at)} に引き当て・{workDateRange(assignment)}
                    {assignment.customer_raws.length > 0 &&
                      `・日報の顧客先 ${assignment.customer_raws.join("、")}`}
                  </p>
                  {editable && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isCanceling}
                        onClick={() => onCancel(assignment)}
                      >
                        取り消す
                      </Button>
                      {assignment.retarget_orders.length > 0 && (
                        <Button size="sm" variant="outline" onClick={() => onRetarget(assignment)}>
                          引き当て先を変える
                        </Button>
                      )}
                    </div>
                  )}
                </div>
                <span className="ml-auto text-right text-sm tabular-nums">
                  {assignment.qty.toLocaleString()} 個
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/** 確かめた結果を記録した行（Issue #745）。記録した結果・工程ごとの数量・記録した日時と加工日の範囲、右に今の行の数量 */
function ReviewedRow({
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
 * 起票の行はその製品のまだ受注になっていない内示（#732）。引き当ての操作は `AssignButton`（#742）、起票の操作は `RegisterActions`（#743）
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

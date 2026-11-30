"use client"

import * as React from "react"
import type { ReactNode } from "react"
import { ListPlus, Loader2 } from "lucide-react"
import { toast } from "sonner"
import {
  ConfirmMappingDialog,
  type PendingNameAction,
} from "@/components/daily-report-names/confirm-mapping-dialog"
import { ProcessPicker } from "@/components/daily-report-names/target-pickers"
import { ListStatus } from "@/components/daily-reports/daily-report-page-layout"
import { ProductRoutingsDialog } from "@/components/product-routings-dialog"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  useCreateNameAlias,
  useIgnoreName,
  useInvalidateProductProcesses,
  useUnignoreName,
} from "@/hooks/use-daily-report-names"
import { useProducts } from "@/hooks/use-products"
import { useCurrentMember } from "@/hooks/use-tenant-members"
import {
  useAddUntrackedProcessName,
  useRemoveUntrackedProcessName,
  useUntrackedProcessNames,
} from "@/hooks/use-untracked-process-names"
import { ApiError } from "@/lib/api-client"
import { formatWorkDate, nameMutationErrorMessage } from "@/lib/daily-report-name-utils"
import { DAILY_REPORT_ALIASES_LABEL } from "@/lib/daily-report-worklist-utils"
import {
  allInRouting,
  routingNamesOf,
  routingProcessOptions,
} from "@/lib/product-process-utils"
import { findUntrackedProcessName, UNTRACKED_PROCESS_LABEL } from "@/lib/untracked-process-utils"
import { cn } from "@/lib/utils"
import type {
  ProcessRaw,
  ProductProcessComparison,
  RoutingProcessRow,
  UnmatchedProcessRaw,
} from "@/types/daily-report-names"
import { UNTRACKED_PROCESS_EDITOR_ROLES } from "@/types/member"

/** 左右がそろったときのトーストの説明（行の状態の変化を知らせる） */
const ALIGNED_MESSAGE = "工程マスタと日報の行が揃いました"

/**
 * 表の列（本文の幅が広いときだけ列に並べる。狭いときは各セルに小見出しを付けて縦に並べる）。
 * Tailwind がクラスを拾えるよう、クラス名はそのまま書く
 */
const ROUTING_COLUMNS = "@[44rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_6.5rem_5.5rem]"
const RIGHT_ONLY_COLUMNS = "@[44rem]:grid-cols-[minmax(0,1.2fr)_6.5rem_minmax(0,1fr)]"

/** 確認待ちの操作（行ごとではなく画面で1つだけ持つ。Issue #645 と同じ考え方） */
type PendingOperation =
  | { type: "alias"; raw: UnmatchedProcessRaw; processNames: string[] }
  | { type: "ignore"; raw: UnmatchedProcessRaw }
  | UntrackedPending

/** 日報で追う／追わないの切り替え。`aligned` は切り替えると左右が揃うか（トーストで知らせる） */
type UntrackedPending =
  | { type: "untracked-add"; processName: string; aligned: boolean }
  | { type: "untracked-remove"; processName: string; id: number; aligned: boolean }

/**
 * ② 製品の工程を日報に合わせる: 製品の工程ルート（上）と、工程ルートに無い日報の工程（下）（Issue #708 / #716）。
 * 工程ルートの工程に結び付く日報の表記は同じ行に並べ、結び付かない表記・工程ルートに無い工程は下にまとめる。
 * できないロールにはボタンを出さない（日報で追うのチェックは操作できない状態で見せる）。
 *
 * - 工程名に結び付かない表記 → 工程を選ぶ（**この製品の工程ルートの工程だけ**。工程の別名、テナント共通）・対象外
 *   （`DAILY_REPORT_NAME_EDITOR_ROLES`）。工程マスタを正とし、日報の書き方に合わせた工程名へは結び付けさせない
 * - 工程ルートに無い工程 → この製品の工程に足す（工程ルートの編集。テナントのメンバー全員）
 * - 工程ルートの工程 → 日報で追うのチェック（`UNTRACKED_PROCESS_EDITOR_ROLES`）。日報で追わないのに実績がある行は合わない行
 * - 工程ルートが無い → 工程を登録する
 *
 * 列に並べるかは本文の幅で決める（`@container`。サイドバーを開いたタブレットでは縦に並ぶ）
 */
export function ProductProcessComparisonPanel({
  comparison,
  isLoading,
  isError,
  canEditNames,
}: {
  comparison: ProductProcessComparison | undefined
  isLoading: boolean
  isError: boolean
  canEditNames: boolean
}) {
  const { data: member } = useCurrentMember()
  const canEditUntracked = member != null && UNTRACKED_PROCESS_EDITOR_ROLES.includes(member.role)
  const { data: products } = useProducts()
  const { data: untrackedNames } = useUntrackedProcessNames()
  const invalidate = useInvalidateProductProcesses()
  const createAlias = useCreateNameAlias()
  const ignore = useIgnoreName()
  const unignore = useUnignoreName()
  const addUntracked = useAddUntrackedProcessName()
  const removeUntracked = useRemoveUntrackedProcessName()
  const [pending, setPending] = React.useState<PendingOperation | null>(null)
  /** 開いている工程ルートの編集（`processName` は追加のフォームに入れておく工程名） */
  const [routingEdit, setRoutingEdit] = React.useState<{ processName?: string } | null>(null)

  if (isLoading || isError || !comparison) {
    return <ListStatus isLoading={isLoading || !comparison} isError={isError} />
  }

  const product = products?.find((p) => p.id === comparison.product_id) ?? null
  const routingNames = routingNamesOf(comparison)
  const processOptions = routingProcessOptions(comparison)
  const busy =
    createAlias.isPending ||
    ignore.isPending ||
    addUntracked.isPending ||
    removeUntracked.isPending

  const confirmView: PendingNameAction | null =
    pending?.type === "alias"
      ? {
          type: "map",
          kind: "process",
          rawText: pending.raw.raw_text,
          targetLabel: pending.processNames.join("・"),
          otherProductCount: pending.raw.other_product_count,
        }
      : pending?.type === "ignore"
        ? {
            type: "ignore",
            kind: "process",
            rawText: pending.raw.raw_text,
            otherProductCount: pending.raw.other_product_count,
          }
        : null

  const onError = (fallback: string) => (error: unknown) =>
    toast.error(nameMutationErrorMessage(error, fallback))

  const confirmName = () => {
    if (pending?.type === "alias") {
      const { raw, processNames } = pending
      createAlias.mutate(
        { kind: "process", data: { raw_text: raw.raw_text, process_names: processNames } },
        {
          onSuccess: () => {
            setPending(null)
            toast.success(`日報の「${raw.raw_text}」を工程「${processNames.join("・")}」に結び付けました`, {
              description: allInRouting(processNames, routingNames) ? ALIGNED_MESSAGE : undefined,
            })
          },
          onError: onError("結び付けに失敗しました"),
        },
      )
    } else if (pending?.type === "ignore") {
      const { raw } = pending
      ignore.mutate(
        { kind: "process", raw_text: raw.raw_text, customer_raw: null },
        {
          onSuccess: (ignored) => {
            setPending(null)
            toast.success(`日報の「${raw.raw_text}」を対象外にしました`, {
              description: `「${DAILY_REPORT_ALIASES_LABEL}」の対象外からも戻せます`,
              action: {
                label: "元に戻す",
                onClick: () =>
                  unignore.mutateAsync(ignored.id).then(
                    () => toast.success(`日報の「${raw.raw_text}」を対象外から戻しました`),
                    (error: unknown) =>
                      toast.error(nameMutationErrorMessage(error, "対象外から戻せませんでした")),
                  ),
              },
            })
          },
          onError: onError("対象外にできませんでした"),
        },
      )
    }
  }

  // 日報で追わない工程の設定・解除。完了を待って閉じ、失敗したら開いたまま知らせる
  const confirmUntracked = async () => {
    if (pending?.type !== "untracked-add" && pending?.type !== "untracked-remove") return
    const { processName, aligned } = pending
    const description = aligned ? ALIGNED_MESSAGE : undefined
    try {
      if (pending.type === "untracked-add") {
        await addUntracked.mutateAsync(processName)
        toast.success(`工程「${processName}」を日報で追わない工程にしました`, { description })
      } else {
        await removeUntracked.mutateAsync(pending.id)
        toast.success(`工程「${processName}」を日報で追う工程に戻しました`, { description })
      }
      setPending(null)
      await invalidate()
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        toast.info(`工程「${processName}」は既に日報で追わない工程です`)
        setPending(null)
        await invalidate()
        return
      }
      console.error(error)
      toast.error("日報で追わない工程の設定に失敗しました")
    }
  }

  // 日報で追うのチェックを切り替える（確認を経て、同じ工程名のすべての製品に効く）
  const requestUntracked = (row: RoutingProcessRow) => {
    const hasActuals = row.raws.length > 0
    if (!row.untracked) {
      // 日報に出てこない工程を追わないにすると揃う。実績がある工程を追わないにすると合わない行になる
      setPending({ type: "untracked-add", processName: row.process_name, aligned: !hasActuals })
      return
    }
    const current = findUntrackedProcessName(untrackedNames, row.process_name)
    // 設定の一覧がまだ届いていない・別の画面で外された
    if (!current) {
      void invalidate()
      return
    }
    setPending({
      type: "untracked-remove",
      processName: row.process_name,
      id: current.id,
      aligned: hasActuals,
    })
  }

  const onRoutingSaved = (processName: string | undefined) => (saved: { process_name: string }[]) => {
    const names = saved.map((r) => r.process_name)
    if (processName && allInRouting([processName], names)) {
      toast.success(`工程「${processName}」をこの製品の工程に足しました`, {
        description: ALIGNED_MESSAGE,
      })
    } else {
      toast.success("変更を保存しました")
    }
    void invalidate()
  }

  const routingButton = (label: string, processName?: string) => (
    <Button
      variant="outline"
      size="sm"
      disabled={product === null}
      onClick={() => setRoutingEdit({ processName })}
    >
      <ListPlus />
      {label}
    </Button>
  )

  const rightOnlyCount = comparison.off_routing.length + comparison.unmatched.length

  return (
    <div className="@container flex flex-col gap-5">
      <section aria-labelledby="product-process-routings" className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="product-process-routings" className="text-base font-semibold">
            工程
          </h2>
          {comparison.has_routings && routingButton("工程を編集")}
        </div>
        <div className="rounded-lg border bg-card">
          {comparison.has_routings ? (
            <>
              <ColumnHeader
                columns={ROUTING_COLUMNS}
                labels={["工程マスタ", "日報の工程名", "最終報告日", "日報で追う"]}
                centerLast
              />
              <ul className="divide-y" aria-label="工程マスタの工程">
                {comparison.routings.map((row) => (
                  <li
                    key={row.routing_id}
                    aria-label={`${row.sequence_order} ${row.process_name}`}
                    // 左だけの工程は合わない工程に数えない（検査など日報に書かない工程がある）
                    {...rowProps(ROUTING_COLUMNS, row.untracked && row.raws.length > 0)}
                  >
                    <div className="min-w-0">
                      <CellLabel>工程マスタ</CellLabel>
                      <span
                        className={cn(
                          "flex items-baseline gap-2",
                          row.untracked && "text-muted-foreground",
                        )}
                      >
                        <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                          {row.sequence_order}
                        </span>
                        <span className="break-all font-medium">{row.process_name}</span>
                      </span>
                    </div>
                    <RawCells raws={row.raws} />
                    <label className="flex items-center gap-2 text-sm @[44rem]:justify-center">
                      <Checkbox
                        checked={!row.untracked}
                        disabled={!canEditUntracked || busy}
                        onCheckedChange={() => requestUntracked(row)}
                        aria-label={`「${row.process_name}」を日報で追う`}
                      />
                      <span aria-hidden className="text-muted-foreground @[44rem]:hidden">
                        日報で追う
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3">
              <p className="text-sm text-muted-foreground">工程が登録されていません</p>
              {routingButton("工程を登録する")}
            </div>
          )}
        </div>
      </section>

      <section aria-labelledby="product-process-right-only" className="space-y-2">
        <h2 id="product-process-right-only" className="text-base font-semibold">
          工程マスタに無い日報の工程
          <span className="ml-2 text-sm font-normal tabular-nums text-muted-foreground">
            {rightOnlyCount}工程
          </span>
        </h2>
        {rightOnlyCount === 0 ? (
          <p className="rounded-lg border bg-card py-6 text-center text-sm text-muted-foreground">
            ありません
          </p>
        ) : (
          <div className="rounded-lg border bg-card">
            <ColumnHeader
              columns={RIGHT_ONLY_COLUMNS}
              labels={["日報の工程名", "最終報告日", "結び付ける工程"]}
            />
            <ul className="divide-y" aria-label="工程マスタに無い日報の工程">
              {comparison.off_routing.map((row) => (
                <li
                  key={`off:${row.process_name}`}
                  aria-label={row.process_name}
                  {...rowProps(RIGHT_ONLY_COLUMNS, true)}
                >
                  <RawCells raws={row.raws} />
                  <TargetCell>
                    <span className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="break-all font-medium">{row.process_name}</span>
                      {row.untracked && <Badge variant="secondary">{UNTRACKED_PROCESS_LABEL}</Badge>}
                    </span>
                    {routingButton("この製品の工程に足す", row.process_name)}
                  </TargetCell>
                </li>
              ))}
              {comparison.unmatched.map((raw) => (
                <li
                  key={`raw:${raw.raw_text}`}
                  aria-label={raw.raw_text}
                  {...rowProps(RIGHT_ONLY_COLUMNS, true)}
                >
                  <RawCells raws={[raw]} />
                  <TargetCell>
                    {canEditNames ? (
                      <>
                        {processOptions.length > 0 && (
                          <ProcessPicker
                            triggerLabel="工程を選ぶ"
                            ariaLabel={`「${raw.raw_text}」に結び付ける工程を選ぶ`}
                            options={processOptions}
                            disabled={busy}
                            onSubmit={(processNames) =>
                              setPending({ type: "alias", raw, processNames })
                            }
                          />
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => setPending({ type: "ignore", raw })}
                        >
                          対象外
                        </Button>
                      </>
                    ) : (
                      <span className="text-sm text-muted-foreground">－</span>
                    )}
                  </TargetCell>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <ConfirmMappingDialog
        pending={confirmView}
        busy={busy}
        onConfirm={confirmName}
        onCancel={() => setPending(null)}
      />
      <UntrackedConfirmDialog
        pending={
          pending?.type === "untracked-add" || pending?.type === "untracked-remove" ? pending : null
        }
        busy={busy}
        onConfirm={confirmUntracked}
        onCancel={() => setPending(null)}
      />
      {/* 閉じている間に設備グループ等を取得しないよう、開くときだけ描画する */}
      {routingEdit !== null && product !== null && (
        <ProductRoutingsDialog
          product={product}
          open
          initialProcessName={routingEdit.processName}
          onSaved={onRoutingSaved(routingEdit.processName)}
          onOpenChange={(open) => {
            if (open) return
            setRoutingEdit(null)
            // ダイアログの中で日報で追わない工程を切り替えても、比較に反映する
            void invalidate()
          }}
        />
      )}
    </div>
  )
}

/**
 * 表の行の共通の属性（合わない行は左の線で示し、`data-mismatch` を付ける）。
 * 工程の表は1つの工程に日報の書き方が複数並ぶので上に揃え、操作のある表は1行なので中央に揃える
 */
function rowProps(columns: string, mismatch: boolean) {
  return {
    "data-mismatch": mismatch || undefined,
    className: cn(
      "grid gap-x-4 gap-y-1.5 px-3 py-2",
      columns === RIGHT_ONLY_COLUMNS ? "items-center" : "items-start",
      columns,
      mismatch && "border-l-4 border-l-amber-400 bg-amber-50/50 pl-2",
    ),
  }
}

/** 列の見出し（列に並ぶ幅のときだけ出す。縦に並ぶときは各セルの小見出し） */
function ColumnHeader({
  columns,
  labels,
  centerLast = false,
}: {
  columns: string
  labels: readonly string[]
  centerLast?: boolean
}) {
  return (
    <div
      aria-hidden
      className={cn(
        "hidden gap-x-4 border-b px-3 py-1.5 text-xs font-semibold text-muted-foreground @[44rem]:grid",
        columns,
      )}
    >
      {labels.map((label, i) => (
        <span key={label} className={cn(centerLast && i === labels.length - 1 && "text-center")}>
          {label}
        </span>
      ))}
    </div>
  )
}

/** 縦に並ぶ幅のときだけ出すセルの小見出し */
function CellLabel({ children }: { children: ReactNode }) {
  return (
    <span className="mb-0.5 block text-[11px] text-muted-foreground @[44rem]:hidden">
      {children}
    </span>
  )
}

/**
 * 日報の工程名と最終報告日（2列。列に並ぶ幅では表の列に揃える subgrid）。表記が無ければ「－」。
 * 1つの工程に複数の書き方が結び付くので、書き方ごとに1行
 */
function RawCells({ raws }: { raws: readonly ProcessRaw[] }) {
  return (
    <div className="min-w-0 @[44rem]:col-span-2 @[44rem]:grid @[44rem]:grid-cols-subgrid @[44rem]:gap-y-1">
      <CellLabel>日報の工程名</CellLabel>
      {raws.length === 0 ? (
        <span className="text-sm text-muted-foreground">－</span>
      ) : (
        raws.map((raw) => (
          <div
            key={raw.raw_text}
            className="flex flex-wrap items-baseline gap-x-2 text-sm @[44rem]:col-span-2 @[44rem]:grid @[44rem]:grid-cols-subgrid"
          >
            <span className="break-all font-medium">{raw.raw_text}</span>
            <span className="text-xs tabular-nums text-muted-foreground @[44rem]:text-sm">
              <span className="@[44rem]:hidden">最終報告日 </span>
              {formatWorkDate(raw.last_work_date)}
            </span>
          </div>
        ))
      )}
    </div>
  )
}

/** 結び付ける工程の列（操作を置く） */
function TargetCell({ children }: { children: ReactNode }) {
  return (
    <div className="min-w-0">
      <CellLabel>結び付ける工程</CellLabel>
      <div className="flex flex-wrap items-center gap-1.5">{children}</div>
    </div>
  )
}

function UntrackedConfirmDialog({
  pending,
  busy,
  onConfirm,
  onCancel,
}: {
  pending: UntrackedPending | null
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const isAdd = pending?.type === "untracked-add"
  return (
    <AlertDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onCancel()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isAdd ? "日報で追わない工程にしますか？" : "日報で追う工程に戻しますか？"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            工程「{pending?.processName ?? ""}」。同じ工程名の工程を持つすべての製品に効きます。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>キャンセル</AlertDialogCancel>
          <Button onClick={onConfirm} disabled={busy}>
            {busy && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
            {isAdd ? "日報で追わない" : "日報で追う"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

"use client"

import { useEffect, useRef, useState } from "react"
import { Pencil, Trash2, Plus, Loader2, Lock, ArrowUp, ArrowDown, X } from "lucide-react"
import { toast } from "sonner"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"
import { Badge } from "@/components/ui/badge"
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { ProductRoutingsHelp } from "@/components/product-routings-help"
import {
  useProcessRoutings,
  useUpdateProcessRouting,
  useBulkSaveProcessRoutings,
} from "@/hooks/use-process-routings"
import {
  useEquipmentGroups,
  formatGroupLabel,
  groupDisplayName,
  routingGroupOptionSections,
} from "@/lib/hooks/use-equipment-groups"
import { useSimulateOrder } from "@/hooks/use-orders"
import { useCurrentMember } from "@/hooks/use-tenant-members"
import {
  useAddUntrackedProcessName,
  useRemoveUntrackedProcessName,
  useUntrackedProcessNames,
} from "@/hooks/use-untracked-process-names"
import { ApiError } from "@/lib/api-client"
import { cn } from "@/lib/utils"
import {
  findUntrackedProcessName,
  normalizeProcessName,
} from "@/lib/untracked-process-utils"
import { UNTRACKED_PROCESS_EDITOR_ROLES } from "@/types/member"
import type { Product } from "@/types/product"
import type { ProcessRouting } from "@/types/process-routing"

interface ProductRoutingsDialogProps {
  product: Product | null
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 開いたときに追加のフォームへ入れておく工程名（日報の工程を製品の工程に足す。Issue #708） */
  initialProcessName?: string
  /**
   * 「変更を保存」が成功したとき。渡すと保存のトーストは呼び出し側が出す
   * （日報の工程と揃ったかを知らせる。Issue #708）
   */
  onSaved?: (routings: ProcessRouting[]) => void
}

/** モーダル内でのみ扱うローカル下書き工程。id が負値の場合は未保存の新規工程を表す。 */
interface DraftRouting {
  id: number
  process_name: string
  equipment_group_id: number | null
  setup_time_seconds: number
  unit_time_seconds: number
  is_confirmed: boolean
  confirmed_by: string | null
  confirmed_at: string | null
}

const toDraft = (routing: ProcessRouting): DraftRouting => ({
  id: routing.id,
  process_name: routing.process_name,
  equipment_group_id: routing.equipment_group_id,
  setup_time_seconds: routing.setup_time_seconds,
  unit_time_seconds: routing.unit_time_seconds,
  is_confirmed: routing.is_confirmed,
  confirmed_by: routing.confirmed_by,
  confirmed_at: routing.confirmed_at,
})

/** 「日報で追わない」の設定・解除の確認中の操作（Issue #681） */
type PendingUntracked =
  | { action: "add"; processName: string }
  | { action: "remove"; processName: string; id: number }

// 下書きの差分検知用に比較可能な形へ正規化する（並び順・追加・削除・編集・確定状態の変化を検知する）
const serializeDrafts = (drafts: DraftRouting[]) => JSON.stringify(drafts)

/**
 * 製品の製造工程ルーティング管理ダイアログ
 *
 * 工程の追加・編集・削除・並べ替えはローカルの下書き状態のみを更新し、
 * 「変更を保存」ボタン押下時にまとめてサーバーへ反映する。
 * 確定フラグの切り替えのみ、監査ログ（confirmed_by/confirmed_at）の正確性を優先し即時反映する。
 */
export function ProductRoutingsDialog({
  product,
  open,
  onOpenChange,
  initialProcessName,
  onSaved,
}: ProductRoutingsDialogProps) {
  // ローカル下書き状態
  const [draftRoutings, setDraftRoutings] = useState<DraftRouting[]>([])
  const [baselineRoutings, setBaselineRoutings] = useState<DraftRouting[]>([])
  const initializedRef = useRef(false)
  const nextTempIdRef = useRef(-1)

  // 編集状態
  const [editingId, setEditingId] = useState<number | null>(null)
  const [processName, setProcessName] = useState("")
  const [equipmentGroupId, setEquipmentGroupId] = useState<number | null | "">("")
  const [setupTime, setSetupTime] = useState<number | "">(0)
  const [unitTime, setUnitTime] = useState<number | "">(0)

  // 削除確認ダイアログの状態
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [routingToDelete, setRoutingToDelete] = useState<DraftRouting | null>(null)

  // 確定取消確認ダイアログの状態
  const [unconfirmDialogOpen, setUnconfirmDialogOpen] = useState(false)
  const [routingToUnconfirm, setRoutingToUnconfirm] = useState<DraftRouting | null>(null)

  // 未保存変更で閉じようとした場合の確認ダイアログ
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)

  // 個数からの目安
  const [estimateQuantity, setEstimateQuantity] = useState<number | "">(1000)

  // 日報で追わない工程の設定・解除の確認（Issue #681）
  const [pendingUntracked, setPendingUntracked] = useState<PendingUntracked | null>(null)

  // データ取得
  const { data: routings, isLoading: isLoadingRoutings } = useProcessRoutings(product?.id ?? null)
  const { data: equipmentGroups, isLoading: isLoadingGroups } = useEquipmentGroups()
  const { data: currentMember } = useCurrentMember()

  const isAdmin = currentMember?.role === "president"
  const canEditUntracked =
    !!currentMember?.role && UNTRACKED_PROCESS_EDITOR_ROLES.includes(currentMember.role)
  const { data: untrackedNames } = useUntrackedProcessNames()
  const addUntracked = useAddUntrackedProcessName()
  const removeUntracked = useRemoveUntrackedProcessName()
  const isUntrackedPending = addUntracked.isPending || removeUntracked.isPending

  // ミューテーション
  const updateMutation = useUpdateProcessRouting()
  const bulkSaveMutation = useBulkSaveProcessRoutings()
  const simulateMutation = useSimulateOrder()

  // ダイアログが開いたタイミングでサーバーの工程一覧を下書きへ1度だけ反映する
  // （確定トグル等によるクエリ再取得のたびに下書きが上書きされないようにするため）
  useEffect(() => {
    if (!open) {
      initializedRef.current = false
      resetForm()
      return
    }
    if (initializedRef.current || !routings) return

    const drafts = routings
      .slice()
      .sort((a, b) => a.sequence_order - b.sequence_order)
      .map(toDraft)
    setDraftRoutings(drafts)
    setBaselineRoutings(drafts)
    if (initialProcessName) setProcessName(initialProcessName)
    initializedRef.current = true
  }, [open, routings, initialProcessName])

  const isDirty = serializeDrafts(draftRoutings) !== serializeDrafts(baselineRoutings)

  // 個数・工程が変わったら500ms debounce でシミュレーション実行
  useEffect(() => {
    if (!product || !routings || routings.length === 0) return
    if (estimateQuantity === "" || estimateQuantity <= 0) return

    const timer = setTimeout(() => {
      simulateMutation.mutate({ product_id: product.id, quantity: estimateQuantity, standalone: true })
    }, 500)
    return () => clearTimeout(timer)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [estimateQuantity, routings, product?.id])

  // 工程 start〜end の経過日数を計算
  const estimateDays = (() => {
    const schedules = simulateMutation.data?.process_schedules
    if (!schedules || schedules.length === 0) return null
    const start = new Date(schedules[0].start_time)
    const end = new Date(schedules[schedules.length - 1].end_time)
    return Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24))
  })()

  // フォームをリセット
  const resetForm = () => {
    setEditingId(null)
    setProcessName("")
    setEquipmentGroupId("")
    setSetupTime(0)
    setUnitTime(0)
  }

  // 編集ボタンのハンドラ
  const handleEdit = (routing: DraftRouting) => {
    setEditingId(routing.id)
    setProcessName(routing.process_name)
    setEquipmentGroupId(routing.equipment_group_id)
    setSetupTime(routing.setup_time_seconds)
    setUnitTime(routing.unit_time_seconds)
  }

  // 下書きへの追加・更新ハンドラ（サーバー通信は行わない）
  const handleSave = () => {
    if (!processName.trim()) {
      toast.error("工程名を入力してください")
      return
    }
    if (equipmentGroupId === "") {
      toast.error("設備グループまたは「設備なし」を選択してください")
      return
    }
    if (setupTime === "" || setupTime < 0) {
      toast.error("段取り時間を入力してください")
      return
    }
    if (unitTime === "" || unitTime < 0) {
      toast.error("単位時間を入力してください")
      return
    }

    if (editingId !== null) {
      setDraftRoutings((prev) =>
        prev.map((r) =>
          r.id === editingId
            ? {
                ...r,
                process_name: processName,
                equipment_group_id: equipmentGroupId,
                setup_time_seconds: setupTime,
                unit_time_seconds: unitTime,
              }
            : r
        )
      )
      toast.success("工程を更新しました（未保存）")
    } else {
      const newRouting: DraftRouting = {
        id: nextTempIdRef.current--,
        process_name: processName,
        equipment_group_id: equipmentGroupId,
        setup_time_seconds: setupTime,
        unit_time_seconds: unitTime,
        is_confirmed: false,
        confirmed_by: null,
        confirmed_at: null,
      }
      setDraftRoutings((prev) => [...prev, newRouting])
      toast.success("工程を追加しました（未保存）")
    }
    resetForm()
  }

  // 上下ボタンによる並べ替え
  const moveRouting = (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction
    setDraftRoutings((prev) => {
      if (targetIndex < 0 || targetIndex >= prev.length) return prev
      const next = [...prev]
      ;[next[index], next[targetIndex]] = [next[targetIndex], next[index]]
      return next
    })
  }

  // 削除ボタンのハンドラ（確認ダイアログを開く）
  const handleDeleteClick = (routing: DraftRouting) => {
    setRoutingToDelete(routing)
    setDeleteConfirmOpen(true)
  }

  // 削除の実行（下書きから除去するのみ）
  const handleDeleteConfirm = () => {
    if (!routingToDelete) return

    setDraftRoutings((prev) => prev.filter((r) => r.id !== routingToDelete.id))
    if (editingId === routingToDelete.id) {
      resetForm()
    }
    toast.success("工程を削除しました（未保存）")
    setDeleteConfirmOpen(false)
    setRoutingToDelete(null)
  }

  // 確定トグルのハンドラ（即時反映）
  const handleConfirmToggle = async (routing: DraftRouting) => {
    if (routing.id < 0) return // 未保存の新規工程は確定操作不可

    if (routing.is_confirmed) {
      // 確定取消 → 確認ダイアログを表示
      setRoutingToUnconfirm(routing)
      setUnconfirmDialogOpen(true)
    } else {
      // 確定ON → 即時実行
      try {
        const updated = await updateMutation.mutateAsync({
          id: routing.id,
          data: { is_confirmed: true },
        })
        applyConfirmedState(updated)
        toast.success(`工程「${routing.process_name}」を確定しました`)
      } catch (error) {
        toast.error("確定操作に失敗しました")
        console.error(error)
      }
    }
  }

  // 確定取消の実行
  const handleUnconfirmConfirm = async () => {
    if (!routingToUnconfirm) return
    try {
      const updated = await updateMutation.mutateAsync({
        id: routingToUnconfirm.id,
        data: { is_confirmed: false },
      })
      applyConfirmedState(updated)
      toast.success(`工程「${routingToUnconfirm.process_name}」の確定を取り消しました`)
    } catch (error) {
      toast.error("確定取消に失敗しました")
      console.error(error)
    } finally {
      setUnconfirmDialogOpen(false)
      setRoutingToUnconfirm(null)
    }
  }

  // 確定状態の変更を下書き・基準状態の両方に反映する（保存前の他の編集内容は保持する）
  const applyConfirmedState = (updated: ProcessRouting) => {
    const patch = (list: DraftRouting[]) =>
      list.map((r) =>
        r.id === updated.id
          ? {
              ...r,
              is_confirmed: updated.is_confirmed,
              confirmed_by: updated.confirmed_by,
              confirmed_at: updated.confirmed_at,
            }
          : r
      )
    setDraftRoutings(patch)
    setBaselineRoutings(patch)
  }

  // 一括保存の実行
  const handleBulkSave = async () => {
    if (!product) return
    try {
      const result = await bulkSaveMutation.mutateAsync({
        productId: product.id,
        items: draftRoutings.map((r, index) => ({
          id: r.id > 0 ? r.id : null,
          process_name: r.process_name,
          equipment_group_id: r.equipment_group_id,
          sequence_order: index + 1,
          setup_time_seconds: r.setup_time_seconds,
          unit_time_seconds: r.unit_time_seconds,
        })),
      })
      const drafts = result
        .slice()
        .sort((a, b) => a.sequence_order - b.sequence_order)
        .map(toDraft)
      setDraftRoutings(drafts)
      setBaselineRoutings(drafts)
      if (onSaved) onSaved(result)
      else toast.success("変更を保存しました")
    } catch (error) {
      toast.error("変更の保存に失敗しました")
      console.error(error)
    }
  }

  // ダイアログを閉じようとした際のハンドラ（未保存の変更があれば確認を挟む）
  const handleOpenChange = (next: boolean) => {
    if (!next && isDirty) {
      setCloseConfirmOpen(true)
      return
    }
    onOpenChange(next)
  }

  // 確認ダイアログで「破棄して閉じる」を選択した場合
  const handleDiscardAndClose = () => {
    setCloseConfirmOpen(false)
    onOpenChange(false)
  }

  // 設備グループ名を取得
  const getEquipmentGroupName = (equipmentGroupId: number | null) => {
    if (equipmentGroupId === null) return "設備なし"
    const group = equipmentGroups?.find((g) => g.id === equipmentGroupId)
    return group ? groupDisplayName(group) : "不明"
  }

  const isPending = updateMutation.isPending || bulkSaveMutation.isPending

  // 「日報で追わない」の切り替え（確認ダイアログを開く。名前の単位なので未保存の工程でも設定できる）
  const handleUntrackedToggle = (processName: string) => {
    const name = normalizeProcessName(processName)
    if (!name) return
    const current = findUntrackedProcessName(untrackedNames, name)
    setPendingUntracked(
      current
        ? { action: "remove", processName: name, id: current.id }
        : { action: "add", processName: name },
    )
  }

  // 確認ダイアログの確定。完了を待って閉じ、失敗したら開いたまま知らせる
  const handleUntrackedConfirm = async () => {
    if (!pendingUntracked) return
    const { processName } = pendingUntracked
    try {
      if (pendingUntracked.action === "add") {
        await addUntracked.mutateAsync(processName)
        toast.success(`工程「${processName}」を日報で追わない工程にしました`)
      } else {
        await removeUntracked.mutateAsync(pendingUntracked.id)
        toast.success(`工程「${processName}」を日報で追う工程に戻しました`)
      }
      setPendingUntracked(null)
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // 別の画面で先に設定された
        toast.info(`工程「${processName}」は既に日報で追わない工程です`)
        setPendingUntracked(null)
        return
      }
      toast.error("日報で追わない工程の設定に失敗しました")
      console.error(error)
    }
  }

  return (
    <>
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[90dvh] max-w-6xl flex-col gap-3 overflow-y-auto">
        <DialogHeader className="shrink-0 pr-8">
          <div className="flex items-center gap-1">
            <DialogTitle>工程管理 - {product?.name}</DialogTitle>
            <ProductRoutingsHelp />
          </div>
          <DialogDescription className="sr-only">
            製品の工程の並び・設備グループ・時間を編集します
          </DialogDescription>
        </DialogHeader>

        {/* 工程の表（全幅。追加のフォームなどは表の下に置き、表の横幅を削らない。Issue #717） */}
        <section aria-labelledby="routings-heading" className="flex min-h-[12rem] flex-1 flex-col">
          <div className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2">
            <h3 id="routings-heading" className="text-sm font-semibold">
              登録済み工程
              {isDirty && (
                <span className="ml-2 text-xs font-normal text-amber-600">未保存の変更があります</span>
              )}
            </h3>
            <Button size="sm" onClick={handleBulkSave} disabled={!isDirty || isPending}>
              {bulkSaveMutation.isPending ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : null}
              変更を保存
            </Button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto rounded-md border">
            {isLoadingRoutings ? (
              <div className="flex h-full min-h-[8rem] items-center justify-center">
                <p className="text-sm text-muted-foreground">読み込み中...</p>
              </div>
            ) : draftRoutings.length > 0 ? (
              // shadcn の Table は自前の overflow の div を挟み sticky の見出しが効かないので素の table にする
              <table className="w-full min-w-[40rem] table-fixed text-sm">
                <TableHeader className="sticky top-0 z-10 bg-background">
                  <TableRow className="[&>th]:h-10 [&>th]:whitespace-nowrap [&>th]:px-2 [&>th]:text-xs">
                    <TableHead className="w-14">順序</TableHead>
                    <TableHead>工程名</TableHead>
                    <TableHead>設備グループ</TableHead>
                    <TableHead className="w-20 text-right">段取り(秒)</TableHead>
                    <TableHead className="w-24 text-right">単位時間(秒)</TableHead>
                    <TableHead className="w-12 text-center">確定</TableHead>
                    <TableHead className="w-20 text-center">日報で追う</TableHead>
                    <TableHead className="w-20 text-right">
                      <span className="sr-only">操作</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {draftRoutings.map((routing, index) => {
                    const untracked = !!findUntrackedProcessName(untrackedNames, routing.process_name)
                    return (
                      <TableRow
                        key={routing.id}
                        className={cn(
                          "[&>td]:px-2 [&>td]:py-2",
                          // 編集中の行（下のフォームで編集している工程）は左端に印を付ける
                          editingId === routing.id &&
                            "bg-muted hover:bg-muted [&>td:first-child]:shadow-[inset_3px_0_0_var(--color-primary)]",
                        )}
                      >
                        <TableCell className="font-medium">
                          <div className="flex items-center gap-1">
                            <span className="w-5 text-right tabular-nums">{index + 1}</span>
                            <div className="flex flex-col">
                              <button
                                type="button"
                                onClick={() => moveRouting(index, -1)}
                                disabled={index === 0 || bulkSaveMutation.isPending}
                                aria-label={`${routing.process_name}を上へ移動`}
                                className="disabled:opacity-25 disabled:cursor-not-allowed hover:text-primary"
                              >
                                <ArrowUp className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => moveRouting(index, 1)}
                                disabled={index === draftRoutings.length - 1 || bulkSaveMutation.isPending}
                                aria-label={`${routing.process_name}を下へ移動`}
                                className="disabled:opacity-25 disabled:cursor-not-allowed hover:text-primary"
                              >
                                <ArrowDown className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className={cn("break-words", untracked && "text-muted-foreground")}>
                              {routing.process_name}
                            </span>
                            {routing.id < 0 && (
                              <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-amber-500 text-amber-600 bg-amber-50">
                                未保存
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="break-words">
                          {getEquipmentGroupName(routing.equipment_group_id)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{routing.setup_time_seconds}</TableCell>
                        <TableCell className="text-right tabular-nums">{routing.unit_time_seconds}</TableCell>
                        <TableCell className="text-center">
                          {isAdmin ? (
                            <button
                              type="button"
                              onClick={() => handleConfirmToggle(routing)}
                              disabled={isPending || routing.id < 0}
                              aria-label={routing.is_confirmed ? "確定を取り消す" : "確定する"}
                              title={routing.id < 0 ? "保存後に確定できます" : undefined}
                              className={`w-5 h-5 rounded border-2 flex items-center justify-center mx-auto transition-colors ${
                                routing.is_confirmed
                                  ? "bg-green-500 border-green-500"
                                  : "bg-background border-input hover:border-green-400"
                              } disabled:opacity-50 disabled:cursor-not-allowed`}
                            >
                              {routing.is_confirmed && (
                                <svg className="w-3 h-3 text-white" fill="none" viewBox="0 0 12 12">
                                  <path d="M2 6l3 3 5-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                                </svg>
                              )}
                            </button>
                          ) : (
                            <div className="flex items-center justify-center" aria-label="管理者のみ操作可能">
                              <Lock className="h-3.5 w-3.5 text-muted-foreground" />
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-center">
                          {/* 日報で追う（工程名の単位。名前の単位なので未保存の工程でも切り替えられる。Issue #681） */}
                          <Checkbox
                            checked={!untracked}
                            disabled={!canEditUntracked || isUntrackedPending}
                            onCheckedChange={() => handleUntrackedToggle(routing.process_name)}
                            aria-label={`「${routing.process_name}」を日報で追う`}
                          />
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => handleEdit(routing)}
                              disabled={isPending}
                              aria-label={`${routing.process_name}を編集`}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => handleDeleteClick(routing)}
                              disabled={isPending}
                              aria-label={`${routing.process_name}を削除`}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </table>
            ) : (
              <div className="flex h-full min-h-[8rem] items-center justify-center">
                <p className="text-sm text-muted-foreground">工程が登録されていません</p>
              </div>
            )}
          </div>
        </section>

        {/* 工程の追加・編集（表の下に1行で置く。狭い幅では2列に折り返す） */}
        <section
          aria-labelledby="routing-form-heading"
          className={cn(
            "@container shrink-0 rounded-md border p-3",
            editingId !== null && "border-primary/50 bg-muted/30",
          )}
        >
          <h3 id="routing-form-heading" className="mb-2 text-sm font-semibold">
            {editingId !== null ? "工程を編集" : "工程を追加"}
          </h3>
          <div className="grid grid-cols-2 items-end gap-3 @[52rem]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_7rem_7rem_auto]">
            <div className="space-y-1.5">
              <Label htmlFor="process-name">工程名</Label>
              <Input
                id="process-name"
                value={processName}
                onChange={(e) => setProcessName(e.target.value)}
                placeholder="例: 切削加工"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="equipment-group">設備グループ</Label>
              {isLoadingGroups ? (
                <div className="flex h-10 items-center text-sm text-muted-foreground">読み込み中...</div>
              ) : (
                <select
                  id="equipment-group"
                  value={equipmentGroupId === null ? "none" : equipmentGroupId}
                  onChange={(e) => {
                    if (e.target.value === "") {
                      setEquipmentGroupId("")
                    } else if (e.target.value === "none") {
                      setEquipmentGroupId(null)
                    } else {
                      setEquipmentGroupId(Number(e.target.value))
                    }
                  }}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <option value="">選択してください</option>
                  <option value="none">設備なし</option>
                  {routingGroupOptionSections(equipmentGroups ?? [], equipmentGroupId).map((section) => (
                    <optgroup key={section.label} label={section.label}>
                      {section.groups.map((group) => (
                        <option key={group.id} value={group.id}>
                          {formatGroupLabel(group)}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="setup-time" className="whitespace-nowrap">段取り時間 (秒)</Label>
              <Input
                id="setup-time"
                type="number"
                min="0"
                value={setupTime}
                onChange={(e) => setSetupTime(e.target.value === "" ? "" : Number(e.target.value))}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="unit-time" className="whitespace-nowrap">単位時間 (秒)</Label>
              <Input
                id="unit-time"
                type="number"
                min="0"
                value={unitTime}
                onChange={(e) => setUnitTime(e.target.value === "" ? "" : Number(e.target.value))}
              />
            </div>

            <div className="col-span-2 flex gap-2 @[52rem]:col-span-1">
              <Button
                onClick={handleSave}
                disabled={!processName.trim() || equipmentGroupId === ""}
                className="flex-1 @[52rem]:flex-none"
              >
                {editingId !== null ? (
                  <>
                    <Pencil className="mr-2 h-4 w-4" />
                    更新
                  </>
                ) : (
                  <>
                    <Plus className="mr-2 h-4 w-4" />
                    追加
                  </>
                )}
              </Button>
              {editingId !== null && (
                <Button variant="outline" onClick={resetForm}>
                  キャンセル
                </Button>
              )}
            </div>
          </div>
        </section>

        {/* 個数からの目安・日報で追わない工程（表の横幅を削らないよう下に1行で並べる） */}
        <div className="@container shrink-0">
          <div className="grid gap-3 @[52rem]:grid-cols-[auto_minmax(0,1fr)]">
            <section aria-labelledby="estimate-heading" className="rounded-md border px-3 py-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <h3 id="estimate-heading" className="text-xs font-semibold">
                  個数からの目安
                </h3>
                <div className="flex items-center gap-1.5">
                  <Input
                    type="number"
                    min="1"
                    value={estimateQuantity}
                    onChange={(e) => {
                      if (e.target.value === "") {
                        setEstimateQuantity("")
                      } else {
                        const n = Number(e.target.value)
                        if (Number.isFinite(n)) setEstimateQuantity(n)
                      }
                    }}
                    disabled={!routings || routings.length === 0}
                    aria-label="目安の個数"
                    className="h-8 w-24 text-sm [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    placeholder="個数"
                    onWheel={(e) => e.currentTarget.blur()}
                    onKeyDown={(e) => {
                      if (
                        e.key === "e" || e.key === "E" ||
                        e.key === "+" || e.key === "-" ||
                        e.key === "ArrowUp" || e.key === "ArrowDown"
                      ) {
                        e.preventDefault()
                      }
                    }}
                  />
                  <span className="text-sm text-muted-foreground">個で</span>
                </div>
                <div className="min-w-[5rem] text-sm font-medium" aria-live="polite">
                  {!routings || routings.length === 0 ? (
                    <span className="text-muted-foreground">工程を登録すると計算できます</span>
                  ) : simulateMutation.isPending ? (
                    <span className="flex items-center gap-1 text-muted-foreground">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      計算中...
                    </span>
                  ) : simulateMutation.isError ? (
                    <span className="text-destructive">計算に失敗しました</span>
                  ) : estimateDays !== null && estimateQuantity !== "" && estimateQuantity >= 1 ? (
                    <strong>{estimateDays}日</strong>
                  ) : null}
                </div>
              </div>
            </section>

            {/* 日報で追わない工程（工程名の単位、全製品共通。Issue #681） */}
            <section aria-labelledby="untracked-heading" className="rounded-md border px-3 py-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <h3 id="untracked-heading" className="text-xs font-semibold whitespace-nowrap">
                  日報で追わない工程（全製品共通）
                </h3>
                {untrackedNames && untrackedNames.length > 0 ? (
                  <ul className="flex flex-wrap gap-1.5" aria-label="日報で追わない工程">
                    {untrackedNames.map((item) => (
                      <li key={item.id}>
                        <Badge variant="secondary" className="gap-1 pr-1 text-xs font-normal">
                          {item.process_name}
                          {canEditUntracked && (
                            <button
                              type="button"
                              onClick={() =>
                                setPendingUntracked({
                                  action: "remove",
                                  processName: item.process_name,
                                  id: item.id,
                                })
                              }
                              disabled={isUntrackedPending}
                              aria-label={`${item.process_name}を日報で追う工程に戻す`}
                              className="rounded-sm hover:text-destructive disabled:opacity-50"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          )}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">設定した工程はありません</p>
                )}
              </div>
            </section>
          </div>
        </div>
      </DialogContent>
    </Dialog>

    {/* 削除確認ダイアログ */}
    <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>工程の削除</AlertDialogTitle>
          <AlertDialogDescription>
            本当に工程「{routingToDelete?.process_name}」を削除しますか？
            「変更を保存」を押すまでサーバーには反映されません。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>キャンセル</AlertDialogCancel>
          <AlertDialogAction onClick={handleDeleteConfirm}>削除</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    {/* 確定取消確認ダイアログ */}
    <AlertDialog open={unconfirmDialogOpen} onOpenChange={setUnconfirmDialogOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>確定を取り消しますか？</AlertDialogTitle>
          <AlertDialogDescription>
            工程「{routingToUnconfirm?.process_name}」の確定を取り消します。
            再度確定するまで、この工程は未確定状態になります。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>キャンセル</AlertDialogCancel>
          <AlertDialogAction onClick={handleUnconfirmConfirm}>確定を取り消す</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    {/* 日報で追わない工程の設定・解除の確認（Issue #681） */}
    <AlertDialog
      open={pendingUntracked !== null}
      onOpenChange={(next) => {
        if (!next && !isUntrackedPending) setPendingUntracked(null)
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {pendingUntracked?.action === "add"
              ? "日報で追わない工程にしますか？"
              : "日報で追う工程に戻しますか？"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            工程「{pendingUntracked?.processName ?? ""}」。同じ工程名の工程を持つすべての製品に効きます。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isUntrackedPending}>キャンセル</AlertDialogCancel>
          <Button onClick={handleUntrackedConfirm} disabled={isUntrackedPending}>
            {isUntrackedPending && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
            {pendingUntracked?.action === "add" ? "日報で追わない" : "日報で追う"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    {/* 未保存変更の警告ダイアログ */}
    <AlertDialog open={closeConfirmOpen} onOpenChange={setCloseConfirmOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>保存されていない変更があります</AlertDialogTitle>
          <AlertDialogDescription>
            工程の追加・編集・削除・並べ替えの変更が保存されていません。
            破棄してモーダルを閉じますか？
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>キャンセル</AlertDialogCancel>
          <AlertDialogAction onClick={handleDiscardAndClose}>破棄して閉じる</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  )
}

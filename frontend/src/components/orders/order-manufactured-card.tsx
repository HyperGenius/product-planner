"use client"

import { useState } from "react"
import Link from "next/link"
import { toast } from "sonner"
import { PageHelp, PageHelpSection } from "@/components/page-help"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  useCancelManufacturedCorrection,
  useOrderManufactured,
  useRejectManufactured,
} from "@/hooks/use-order-manufactured"
import { useOrders } from "@/hooks/use-orders"
import { useCurrentMember } from "@/hooks/use-tenant-members"
import { ApiError } from "@/lib/api-client"
import { formatDeadlineDate, getReassignableOrders } from "@/lib/order-utils"
import { cn } from "@/lib/utils"
import type { Order } from "@/types/order"

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.message ? error.message : fallback
}

function orderLabel(order: Pick<Order, "id" | "order_no"> | undefined, id: number): string {
  return order?.order_no ?? `注文 #${id}`
}

function dateRange(first: string | null, last: string | null): string {
  const to = formatDeadlineDate(last) ?? "－"
  return first && first !== last ? `${formatDeadlineDate(first)}〜${to}` : to
}

function EvidenceRow({ name, dates, qty }: { name: string; dates: string; qty: number }) {
  return (
    <tr className="border-b last:border-0">
      <td className="py-2 pr-2">{name}</td>
      <td className="py-2 pr-2">{dates}</td>
      <td className="whitespace-nowrap py-2 text-right tabular-nums">{qty.toLocaleString()} 個</td>
    </tr>
  )
}

function ManufacturedHelp() {
  return (
    <PageHelp title="製造完了（推定）">
      <PageHelpSection title="製造完了になるとき">
        <p>
          日報の外観検査の良品数が受注数量に達した注文です。日報には注文番号が無いので、検査は同じ製品の直近のカシメが付いた注文の分とみなしています。
        </p>
        <p>製造完了日は、外観検査の最後の実績日です。</p>
      </PageHelpSection>
      <PageHelpSection title="別の注文の検査だったとき">
        <p>
          「この注文の検査ではない」から、正しい注文を選びます。直した結果は、日報を取り込んだ後もそのまま残ります。
        </p>
      </PageHelpSection>
      <PageHelpSection title="送品済みとの違い">
        <p>製造完了の注文は、まだ送品していない注文として「送品の消し込み」に残ります。</p>
      </PageHelpSection>
    </PageHelp>
  )
}

const NO_REASSIGN = "none"

function ReassignDialog({
  order,
  onClose,
}: {
  order: Order
  onClose: () => void
}) {
  const { data: orders, isLoading } = useOrders()
  const reject = useRejectManufactured(order.id)
  // 選ぶまで確定させない（既定値のまま押して、違う注文を製造完了にしないため）
  const [selected, setSelected] = useState<string | null>(null)
  const options = getReassignableOrders(order, orders)

  const handleConfirm = () => {
    const target = options.find((o) => String(o.id) === selected)
    reject.mutate(target?.id ?? null, {
      onSuccess: () => {
        toast.success(
          target
            ? `${orderLabel(target, target.id)} を製造完了にし、この注文を生産中に戻しました`
            : "この注文を生産中に戻しました",
        )
        onClose()
      },
      onError: (e) => toast.error(errorMessage(e, "製造完了を直せませんでした")),
    })
  }

  const optionClass = (value: string) =>
    cn(
      "flex min-h-11 cursor-pointer items-center gap-3 rounded-md border px-3 py-2 text-sm",
      selected === value && "border-neutral-950 bg-neutral-100",
    )

  return (
    <Dialog open onOpenChange={(open) => !open && !reject.isPending && onClose()}>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>正しい注文を選ぶ</DialogTitle>
          <DialogDescription>この検査は、どの注文の分でしたか</DialogDescription>
        </DialogHeader>
        <div
          role="radiogroup"
          aria-label="検査した注文"
          className="min-h-0 flex-1 space-y-2 overflow-y-auto"
        >
          {isLoading && <p className="text-sm text-muted-foreground">読み込み中...</p>}
          {options.map((o) => (
            <label key={o.id} className={optionClass(String(o.id))}>
              <input
                type="radio"
                name="reassign-order"
                value={o.id}
                checked={selected === String(o.id)}
                onChange={() => setSelected(String(o.id))}
              />
              <span className="min-w-0 flex-1 break-words font-medium">{orderLabel(o, o.id)}</span>
              <span className="tabular-nums">{(o.quantity ?? 0).toLocaleString()} 個</span>
              <span className="text-muted-foreground">
                納期 {formatDeadlineDate(o.desired_deadline) ?? "未設定"}
              </span>
            </label>
          ))}
          <label className={optionClass(NO_REASSIGN)}>
            <input
              type="radio"
              name="reassign-order"
              value={NO_REASSIGN}
              checked={selected === NO_REASSIGN}
              onChange={() => setSelected(NO_REASSIGN)}
            />
            <span>わからない・一覧に無い</span>
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={reject.isPending}>
            キャンセル
          </Button>
          <Button onClick={handleConfirm} disabled={selected === null || reject.isPending}>
            {reject.isPending ? "直しています..." : "この内容で直す"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * 受注詳細の「製造完了（推定）」（Issue #823）。推定の根拠（カシメ・検査の日と数量）を見せ、
 * 別の注文の検査だったときに付け替える。製造完了でも修正の記録も無い注文には出さない
 */
export function OrderManufacturedCard({ order }: { order: Order }) {
  const { data } = useOrderManufactured(order.id)
  const { data: member } = useCurrentMember()
  const canEdit = member?.role === "president" || member?.role === "order_handler"
  const { data: orders } = useOrders({ enabled: data?.correction != null })
  const cancel = useCancelManufacturedCorrection(order.id)
  const [dialogOpen, setDialogOpen] = useState(false)

  if (!data) return null
  const { evidence, correction } = data
  const isManufactured = order.status === "manufactured"
  if (!isManufactured && !correction) return null

  const isTarget = correction?.reassigned_order_id === order.id
  const otherId = isTarget ? correction?.order_id : correction?.reassigned_order_id

  const handleUndo = () => {
    if (!correction) return
    cancel.mutate(correction.id, {
      onSuccess: () => toast.success("製造完了の直しを元に戻しました"),
      onError: (e) => toast.error(errorMessage(e, "元に戻せませんでした")),
    })
  }

  return (
    <div className="rounded-lg border bg-card p-6 shadow-sm">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <h2 className="text-xl font-semibold">製造完了（推定）</h2>
          <ManufacturedHelp />
        </div>
        {canEdit && isManufactured && (
          <Button size="sm" variant="outline" onClick={() => setDialogOpen(true)}>
            この注文の検査ではない
          </Button>
        )}
      </div>

      {isManufactured && evidence && (
        <table className="w-full text-sm" aria-label="製造完了の根拠">
          <thead>
            <tr className="border-b text-left text-muted-foreground">
              <th className="py-2 pr-2 font-medium">工程</th>
              <th className="py-2 pr-2 font-medium">日報の日付</th>
              <th className="py-2 text-right font-medium">数量</th>
            </tr>
          </thead>
          <tbody>
            {evidence.assembly_on && (
              <EvidenceRow
                name={evidence.assembly_process_name ?? "－"}
                dates={dateRange(null, evidence.assembly_on)}
                qty={evidence.assembly_qty}
              />
            )}
            {evidence.inspection_last_on && (
              <EvidenceRow
                name={evidence.inspection_process_name ?? "外観検査"}
                dates={dateRange(evidence.inspection_first_on, evidence.inspection_last_on)}
                qty={evidence.inspection_qty}
              />
            )}
          </tbody>
        </table>
      )}

      {correction && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
          <p>
            {otherId != null ? (
              <>
                <Link href={`/orders/${otherId}`} className="font-medium underline">
                  {orderLabel(
                    orders?.find((o) => o.id === otherId),
                    otherId,
                  )}
                </Link>
                {isTarget ? " から付け替え済み" : " へ付け替え済み"}
              </>
            ) : (
              "製造完了を取り消し済み"
            )}
          </p>
          {canEdit && (
            <Button size="sm" variant="ghost" onClick={handleUndo} disabled={cancel.isPending}>
              元に戻す
            </Button>
          )}
        </div>
      )}

      {dialogOpen && <ReassignDialog order={order} onClose={() => setDialogOpen(false)} />}
    </div>
  )
}

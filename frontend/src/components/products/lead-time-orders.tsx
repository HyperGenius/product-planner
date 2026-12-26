"use client"

import { useState } from "react"
import Link from "next/link"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useSaveOrderLeadTimeOverride } from "@/hooks/use-product-lead-times"
import { ApiError } from "@/lib/api-client"
import { formatDeadlineDate, jstTodayIso } from "@/lib/order-utils"
import { formatDays, LEAD_TIME_SOURCE_LABELS } from "@/lib/product-lead-time-utils"
import { cn } from "@/lib/utils"
import type { OrderLeadTime, OrderLeadTimeOverride } from "@/types/product-lead-time"

function orderLabel(order: OrderLeadTime): string {
  return order.order_no ?? `注文 #${order.order_id}`
}

function useSaveOverride(productId: number) {
  const mutation = useSaveOrderLeadTimeOverride(productId)
  const save = (
    order: OrderLeadTime,
    override: Partial<OrderLeadTimeOverride>,
    message: string,
    onSaved?: () => void,
  ) =>
    mutation.mutate(
      {
        orderId: order.order_id,
        override: {
          excluded: order.excluded,
          completed_on: order.corrected_completed_on,
          ...override,
        },
      },
      {
        onSuccess: () => {
          toast.success(message)
          onSaved?.()
        },
        onError: (e) =>
          toast.error(e instanceof ApiError && e.message ? e.message : "注文を直せませんでした"),
      },
    )
  return { save, isPending: mutation.isPending }
}

function CompletedOnDialog({
  productId,
  order,
  onClose,
}: {
  productId: number
  order: OrderLeadTime
  onClose: () => void
}) {
  const [value, setValue] = useState(order.corrected_completed_on ?? order.completed_on ?? "")
  const { save, isPending } = useSaveOverride(productId)
  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>完了日を直す</DialogTitle>
          <DialogDescription>{orderLabel(order)}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <Label htmlFor="lead-time-completed-on">完了日</Label>
          <Input
            id="lead-time-completed-on"
            type="date"
            value={value}
            min={order.ordered_on ?? undefined}
            max={jstTodayIso()}
            onChange={(e) => setValue(e.target.value)}
          />
        </div>
        <DialogFooter>
          {order.corrected_completed_on !== null && (
            <Button
              variant="outline"
              className="sm:mr-auto"
              disabled={isPending}
              onClick={() =>
                save(order, { completed_on: null }, "完了日を元に戻しました", onClose)
              }
            >
              元の日付に戻す
            </Button>
          )}
          <Button variant="outline" onClick={onClose} disabled={isPending}>
            キャンセル
          </Button>
          <Button
            disabled={!value || isPending}
            onClick={() => save(order, { completed_on: value }, "完了日を直しました", onClose)}
          >
            {isPending ? "保存中..." : "保存する"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 日数の元になった注文。集計から外す・完了日を直す操作を持つ（Issue #824） */
export function LeadTimeOrders({
  productId,
  orders,
  canEdit,
}: {
  productId: number
  orders: OrderLeadTime[]
  canEdit: boolean
}) {
  const [editing, setEditing] = useState<OrderLeadTime | null>(null)
  const { save, isPending } = useSaveOverride(productId)

  if (orders.length === 0) {
    return <p className="text-sm text-muted-foreground">実績のある注文はまだありません</p>
  }
  return (
    <>
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-sm" aria-label="元になった注文">
          <thead>
            <tr className="border-b text-left text-muted-foreground">
              <th className="px-3 py-2 font-medium">注文</th>
              <th className="whitespace-nowrap px-3 py-2 font-medium">受注日</th>
              <th className="whitespace-nowrap px-3 py-2 font-medium">完了日</th>
              <th className="whitespace-nowrap px-3 py-2 text-right font-medium">日数</th>
              {canEdit && (
                <th className="px-3 py-2">
                  <span className="sr-only">操作</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => {
              const completedOn = order.corrected_completed_on ?? order.completed_on
              const source = order.corrected_completed_on !== null ? "corrected" : order.source
              return (
                <tr key={order.order_id} className="border-b last:border-0">
                  <td className="px-3 py-2">
                    <Link href={`/orders/${order.order_id}`} className="font-medium underline">
                      {orderLabel(order)}
                    </Link>
                    {order.quantity !== null && (
                      <span className="ml-2 whitespace-nowrap text-muted-foreground">
                        {order.quantity.toLocaleString("ja-JP")}個
                      </span>
                    )}
                    <div className="flex flex-wrap gap-1 empty:hidden">
                      {order.is_stock && <Badge variant="outline">作り置きの可能性</Badge>}
                      {order.excluded && <Badge variant="secondary">集計から外した注文</Badge>}
                      {order.is_pending && <Badge variant="secondary">反映待ち</Badge>}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">
                    {formatDeadlineDate(order.ordered_on) ?? "－"}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">
                    {formatDeadlineDate(completedOn) ?? "－"}
                    {source && (
                      <div className="text-xs text-muted-foreground">
                        {LEAD_TIME_SOURCE_LABELS[source]}
                      </div>
                    )}
                  </td>
                  <td
                    className={cn(
                      "whitespace-nowrap px-3 py-2 text-right tabular-nums",
                      order.excluded && "text-muted-foreground line-through",
                    )}
                  >
                    {formatDays(order.lead_days)}
                  </td>
                  {canEdit && (
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isPending}
                        aria-label={`${orderLabel(order)} の完了日を直す`}
                        onClick={() => setEditing(order)}
                      >
                        完了日を直す
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isPending}
                        aria-label={`${orderLabel(order)} を集計${order.excluded ? "に戻す" : "から外す"}`}
                        onClick={() =>
                          save(
                            order,
                            { excluded: !order.excluded },
                            order.excluded
                              ? `${orderLabel(order)} を集計に戻しました`
                              : `${orderLabel(order)} を集計から外しました`,
                          )
                        }
                      >
                        {order.excluded ? "集計に戻す" : "集計から外す"}
                      </Button>
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {editing && (
        <CompletedOnDialog productId={productId} order={editing} onClose={() => setEditing(null)} />
      )}
    </>
  )
}

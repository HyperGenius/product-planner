"use client"

import { useState } from "react"
import { AlertTriangle } from "lucide-react"
import { toast } from "sonner"
import { ApproveConfirmDialog } from "@/components/orders/approve-confirm-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useConfirmOrder, useSetDeadlineRiskResponse } from "@/hooks/use-orders"
import { ApiError } from "@/lib/api-client"
import { formatDeadlineShort, getCustomerDisplayName, getOrderProductName } from "@/lib/order-utils"
import {
  RISK_KIND_LABEL,
  RISK_KINDS,
  RISK_RESPONSE_LABEL,
  riskRowActions,
  type PresidentRiskRow,
  type PresidentRiskSummary,
  type RiskKind,
  type RiskRowAction,
} from "@/lib/president-dashboard-utils"
import type { Customer } from "@/types/customer"
import type { DeadlineRiskResponse, Order } from "@/types/order"
import type { Product } from "@/types/product"

const KIND_BADGE_CLASS: Record<RiskKind, string> = {
  pending: "bg-amber-100 text-amber-900 hover:bg-amber-100",
  approved: "bg-blue-100 text-blue-900 hover:bg-blue-100",
  delay: "bg-red-100 text-red-900 hover:bg-red-100",
}

type Tab = "all" | RiskKind

interface PresidentRiskListProps {
  summary: PresidentRiskSummary
  products: Product[] | undefined
  customers: Customer[] | undefined
}

/**
 * 納期に間に合わない注文（Issue #803）。区分のタブと、1タップで対応状況を残すボタン。
 * ボタンは固定幅の2列グリッドで、同じ意味のボタンを同じ列に置く（行ごとに位置がずれないように）。
 * 「承認する」だけ背景を黒にし、既存の承認確認ダイアログを開く（確認なしの承認はしない）
 */
export function PresidentRiskList({ summary, products, customers }: PresidentRiskListProps) {
  const [tab, setTab] = useState<Tab>("all")
  const [approveTarget, setApproveTarget] = useState<Order | null>(null)
  const respond = useSetDeadlineRiskResponse()
  const confirmOrder = useConfirmOrder()

  const { open, handled, openCountByKind } = summary
  const shown = open.filter((r) => tab === "all" || r.kind === tab)
  const tabs: { key: Tab; label: string; count: number }[] = [
    { key: "all", label: "すべて", count: open.length },
    ...RISK_KINDS.map((k) => ({ key: k as Tab, label: RISK_KIND_LABEL[k], count: openCountByKind[k] })),
  ]

  const setResponse = (order: Order, response: DeadlineRiskResponse | null) => {
    respond.mutate(
      { id: order.id, response },
      {
        onSuccess: () =>
          toast.success(response ? `${RISK_RESPONSE_LABEL[response]}にしました` : "元に戻しました"),
        onError: () => toast.error("更新に失敗しました"),
      },
    )
  }

  const approve = () => {
    if (!approveTarget) return
    confirmOrder.mutate(approveTarget.id, {
      onSuccess: () => {
        toast.success("承認しました")
        setApproveTarget(null)
      },
      onError: (error) => {
        toast.error(error instanceof ApiError ? error.message : "承認に失敗しました")
      },
    })
  }

  const runAction = (row: PresidentRiskRow, action: RiskRowAction) => {
    if (action.type === "approve") setApproveTarget(row.order)
    else setResponse(row.order, action.response)
  }

  const actionLabel = (action: RiskRowAction) =>
    action.type === "approve" ? "承認する" : RISK_RESPONSE_LABEL[action.response]

  return (
    <section className="space-y-3">
      <div className="rounded-lg border border-border bg-card p-5 shadow-sm">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-bold">納期に間に合わない注文</h2>
          <div className="flex flex-wrap gap-1.5">
            {tabs.map((t) => (
              <Button
                key={t.key}
                size="sm"
                variant={tab === t.key ? "default" : "outline"}
                className="min-h-11 rounded-full px-4"
                aria-pressed={tab === t.key}
                onClick={() => setTab(t.key)}
              >
                {t.label} {t.count}
              </Button>
            ))}
          </div>
        </div>

        {shown.length === 0 ? (
          <p className="py-7 text-center text-sm text-muted-foreground">
            対応が必要な注文はありません
          </p>
        ) : (
          <ul>
            {shown.map((row) => {
              const { order } = row
              return (
                <li
                  key={order.id}
                  className="flex flex-wrap items-center justify-between gap-3 border-t border-border py-3.5"
                >
                  <div className="min-w-0 flex-1 basis-72 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge className={KIND_BADGE_CLASS[row.kind]}>{RISK_KIND_LABEL[row.kind]}</Badge>
                      <span className="font-bold">
                        {customers ? getCustomerDisplayName(order.customer_id, customers) : "-"}
                      </span>
                      <span className="text-sm text-muted-foreground">
                        {getOrderProductName(order, products)}
                      </span>
                    </div>
                    <p className="flex flex-wrap items-center gap-x-1.5 text-sm">
                      <span>納期 {formatDeadlineShort(order.desired_deadline) ?? "-"}</span>
                      <span aria-hidden>・</span>
                      <span className="inline-flex items-center gap-1 font-bold text-red-700">
                        <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
                        {row.overrunDays}日{row.kind === "delay" ? "遅れ" : "超過見込み"}
                      </span>
                      <span aria-hidden>・</span>
                      <span>{row.detail}</span>
                    </p>
                  </div>
                  <div className="grid grid-cols-[repeat(2,9.25rem)] gap-2">
                    {riskRowActions(row.kind).map((action, i) =>
                      action ? (
                        <Button
                          key={i}
                          variant={action.type === "approve" ? "default" : "outline"}
                          className="min-h-11 w-full whitespace-nowrap px-2 font-bold"
                          disabled={respond.isPending}
                          onClick={() => runAction(row, action)}
                        >
                          {actionLabel(action)}
                        </Button>
                      ) : (
                        <span key={i} aria-hidden />
                      ),
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {handled.length > 0 && (
        <div className="rounded-lg border border-border bg-muted/50 p-4">
          <h3 className="mb-2 text-sm font-bold text-muted-foreground">
            対応中・対応済み {handled.length}件
          </h3>
          <ul>
            {handled.map((row) => (
              <li
                key={row.order.id}
                className="flex flex-wrap items-center justify-between gap-3 border-t border-border py-1.5"
              >
                <span className="min-w-0 flex-1 basis-64 text-sm">
                  {customers ? getCustomerDisplayName(row.order.customer_id, customers) : "-"}
                  {" ・ "}
                  {getOrderProductName(row.order, products)}
                  {" ・ 納期 "}
                  {formatDeadlineShort(row.order.desired_deadline) ?? "-"}
                </span>
                <div className="flex items-center gap-2">
                  <Badge variant="outline" className="bg-card">
                    {row.response ? RISK_RESPONSE_LABEL[row.response] : ""}
                  </Badge>
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-11"
                    disabled={respond.isPending}
                    onClick={() => setResponse(row.order, null)}
                  >
                    戻す
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <ApproveConfirmDialog
        order={approveTarget}
        products={products}
        isPending={confirmOrder.isPending}
        onConfirm={approve}
        onOpenChange={(o) => {
          if (!o) setApproveTarget(null)
        }}
      />
    </section>
  )
}

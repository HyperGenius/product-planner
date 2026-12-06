"use client"

import * as React from "react"
import { AlertTriangle, ArrowRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { formatWorkDate } from "@/lib/daily-report-name-utils"
import { candidateOrderLabel, workDateRange } from "@/lib/daily-report-unordered-utils"
import {
  isDifferentCustomer,
  orderRemaining,
  planAssignment,
  shortageMessage,
  type AssignmentPlan,
  type AssignmentSourceInfo,
} from "@/lib/unordered-assignment-utils"
import { cn } from "@/lib/utils"
import type { UnorderedCandidateOrder } from "@/types/daily-report-unordered"

/**
 * ③の行から受注に引き当てる確認・選択のダイアログ（Issue #742）。1件の受注は確認、複数は選んで引き当てる。
 * 引き当て先を変えるときも同じ部品を使う（`mode="retarget"`）。
 *
 * 日報の実績（表記）と受注（マスタ）を並べて人が見比べる（名称が合っているかは判定しない。#673 と同じ）。
 * 工程ごとの前後の数・足りない工程は `planAssignment()` で求め、ここは表示だけ。
 * 確定は `onConfirm` の完了を待って呼び出し側が閉じ、失敗したら開いたまま（呼び出し側がトーストを出す）。
 * 開いている間だけ描画する（開き直すと最初の受注を選んだ状態に戻る）
 */
export function UnorderedAssignDialog({
  mode,
  source,
  orders,
  isPending,
  onConfirm,
  onCancel,
}: {
  mode: "assign" | "retarget"
  /** 引き当て元（③の行、または付け替える前の引き当て） */
  source: AssignmentSourceInfo
  /** 引き当てられる受注（希望納期の早い順） */
  orders: UnorderedCandidateOrder[]
  isPending: boolean
  onConfirm: (order: UnorderedCandidateOrder) => void
  onCancel: () => void
}) {
  const [orderId, setOrderId] = React.useState<number | undefined>(orders[0]?.id)
  const order = orders.find((o) => o.id === orderId) ?? orders[0]
  const plan = order ? planAssignment(source.processes, order) : null
  const hasShortage = (plan?.shortages.length ?? 0) > 0
  const reservedShortageLines = Math.max(
    0,
    ...orders.map((o) => planAssignment(source.processes, o).shortages.length),
  )
  const cancelRef = React.useRef<HTMLButtonElement>(null)
  const single = orders.length === 1

  const title = single
    ? mode === "assign"
      ? `${candidateOrderLabel(orders[0])} に引き当てますか？`
      : `${candidateOrderLabel(orders[0])} に引き当て先を変えますか？`
    : mode === "assign"
      ? "引き当てる受注を選ぶ"
      : "引き当て先を変える"

  return (
    <DialogContent
      className="flex max-h-[85dvh] flex-col sm:max-w-[720px]"
      // 足りない工程があるときは、うっかり確定しないよう既定のフォーカスを［やめる］にする
      onOpenAutoFocus={(e) => {
        if (hasShortage) {
          e.preventDefault()
          cancelRef.current?.focus()
        }
      }}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>
          {order
            ? `${order.product_name ?? "製品不明"}${order.product_code ? `（${order.product_code}）` : ""}`
            : ""}
        </DialogDescription>
      </DialogHeader>

      <div className="-mx-6 min-h-0 flex-1 space-y-4 overflow-y-auto px-6">
        {!single && <OrderChoices orders={orders} selectedId={order?.id} onSelect={setOrderId} />}
        {order && plan && (
          <>
            <SourceTargetComparison source={source} order={order} />
            <QuantityChanges plan={plan} />
          </>
        )}
      </div>

      {/*
        確定の直前に必ず目に入るよう、本文のスクロールの外（ボタンの上）に置く。
        受注を選び直して警告が出たり消えたりしてもダイアログが動かないよう、受注のうち一番多い行数分の高さを空けておく
      */}
      {reservedShortageLines > 0 && (
        <div style={{ minHeight: `calc(${reservedShortageLines * 1.5 - 0.25}rem + 1rem + 2px)` }}>
          {plan && hasShortage && (
            <ul
              className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900"
              aria-label="足りない工程"
            >
              {plan.shortages.map((s) => (
                <li key={s.processName} className="flex gap-1.5">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  {shortageMessage(s)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <DialogFooter>
        <Button ref={cancelRef} variant="outline" onClick={onCancel} disabled={isPending}>
          やめる
        </Button>
        <Button
          onClick={() => order && onConfirm(order)}
          disabled={isPending || !order || !plan || plan.qty === 0}
        >
          {hasShortage ? "足りないまま引き当てる" : "引き当てる"}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

/** 受注の選択肢（注文番号・顧客・受注日・希望納期・残り）。件数で高さが変わらないよう枠は固定（#633） */
function OrderChoices({
  orders,
  selectedId,
  onSelect,
}: {
  orders: UnorderedCandidateOrder[]
  selectedId: number | undefined
  onSelect: (id: number) => void
}) {
  const name = React.useId()
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium">受注（{orders.length.toLocaleString()}件）</h3>
      <div className="h-36 overflow-y-auto rounded-md border">
        <table className="w-full text-sm" aria-label="引き当てる受注">
          <thead className="sticky top-0 z-10 bg-background">
            <tr className="border-b text-left text-xs text-muted-foreground">
              <th className="w-8 py-1.5 pl-2" />
              <th className="whitespace-nowrap py-1.5 pr-2 font-medium">注文番号</th>
              <th className="py-1.5 pr-2 font-medium">顧客</th>
              <th className="whitespace-nowrap py-1.5 pr-2 font-medium">受注日</th>
              <th className="whitespace-nowrap py-1.5 pr-2 font-medium">希望納期</th>
              <th className="whitespace-nowrap py-1.5 pr-2 text-right font-medium">残り</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => {
              const checked = order.id === selectedId
              const id = `${name}-${order.id}`
              return (
                <tr
                  key={order.id}
                  className={cn(
                    "cursor-pointer border-b last:border-0 hover:bg-muted/50",
                    checked && "bg-muted",
                  )}
                  onClick={() => onSelect(order.id)}
                >
                  <td className="py-1.5 pl-2">
                    <input
                      type="radio"
                      id={id}
                      name={name}
                      checked={checked}
                      onChange={() => onSelect(order.id)}
                      onClick={(e) => e.stopPropagation()}
                    />
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-2">
                    <label htmlFor={id} className="cursor-pointer">
                      {candidateOrderLabel(order)}
                    </label>
                  </td>
                  <td className="py-1.5 pr-2">{order.customer_name ?? "顧客不明"}</td>
                  <td className="whitespace-nowrap py-1.5 pr-2 tabular-nums">
                    {formatWorkDate(order.order_date)}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-2 tabular-nums">
                    {formatWorkDate(order.desired_deadline)}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-2 text-right tabular-nums">
                    {orderRemaining(order).toLocaleString()} 個
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}

/**
 * 引き当て元（日報の実績）と引き当て先（受注）を、製品・顧客・日付・番号の行にそろえて並べる。
 * 本文の幅が狭いときは各行の中で上下に並べる
 */
function SourceTargetComparison({
  source,
  order,
}: {
  source: AssignmentSourceInfo
  order: UnorderedCandidateOrder
}) {
  const product = order.product_name
    ? order.product_code
      ? `${order.product_name}（${order.product_code}）`
      : order.product_name
    : "製品不明"
  const rows: { label: string; from: string; to: string; highlight?: boolean }[] = [
    {
      label: "製品",
      from: source.product_raws.join(" / ") || "（品名なし）",
      to: product,
    },
    {
      label: "顧客",
      from: source.customer_raws.join(" / ") || source.customer_name || "（顧客先なし）",
      to: order.customer_name ?? "顧客不明",
      highlight: isDifferentCustomer(source, order),
    },
    {
      label: "日付",
      from: `加工日 ${workDateRange(source)}`,
      to: `受注日 ${formatWorkDate(order.order_date)}・希望納期 ${formatWorkDate(order.desired_deadline)}`,
    },
    {
      label: "番号",
      from: `日報 ${source.row_count.toLocaleString()} 行`,
      to: order.order_number ? `${order.order_number}（#${order.id}）` : `#${order.id}`,
    },
  ]
  return (
    <section className="@container space-y-1" aria-label="引き当て元と引き当て先">
      <div className="hidden grid-cols-[4rem_1fr_1fr] gap-x-3 border-b pb-1 text-xs text-muted-foreground @lg:grid">
        <span />
        <span>引き当て元（日報の実績）</span>
        <span>引き当て先（受注）</span>
      </div>
      {rows.map((row) => (
        <div
          key={row.label}
          data-testid={`comparison-${row.label}`}
          data-highlight={row.highlight ? "true" : undefined}
          className={cn(
            "grid grid-cols-[4rem_1fr] gap-x-3 border-b py-1.5 text-sm last:border-0 @lg:grid-cols-[4rem_1fr_1fr]",
            row.highlight && "rounded-md bg-amber-50 text-amber-900",
          )}
        >
          <span className="row-span-2 flex items-start gap-1 pl-1 text-xs font-medium text-muted-foreground @lg:row-span-1">
            {row.highlight && (
              <AlertTriangle
                className="h-3.5 w-3.5 shrink-0 text-amber-600"
                aria-label="顧客が違う"
              />
            )}
            {row.label}
          </span>
          <span className="break-words">
            <span className="mr-1 text-xs text-muted-foreground @lg:hidden">日報</span>
            {row.from}
          </span>
          <span className="break-words">
            <span className="mr-1 text-xs text-muted-foreground @lg:hidden">受注</span>
            {row.to}
          </span>
        </div>
      ))}
    </section>
  )
}

/** 工程ごとの引き当ての前 → 後。受注を選び直しても高さが変わらないよう枠は固定（#633） */
function QuantityChanges({ plan }: { plan: AssignmentPlan }) {
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium">工程ごとの数</h3>
      <div className="h-36 overflow-y-auto rounded-md border">
        <table className="w-full text-sm" aria-label="引き当ての前後">
          <thead className="sticky top-0 z-10 bg-background">
            <tr className="border-b text-left text-xs text-muted-foreground">
              <th className="py-1.5 pl-2 pr-2 font-medium">工程</th>
              <th className="py-1.5 pr-2 font-medium">受注の進捗（良品数 / 受注数）</th>
              <th className="py-1.5 pr-2 font-medium">日報の実績（引き当てられる数）</th>
            </tr>
          </thead>
          <tbody>
            {plan.rows.map((row) => (
              <tr key={row.processName} className="border-b last:border-0">
                <td className="py-1.5 pl-2 pr-2">{row.processName}</td>
                <td className="whitespace-nowrap py-1.5 pr-2 tabular-nums">
                  <Change
                    before={`${row.orderGoodBefore.toLocaleString()} / ${row.orderQuantity.toLocaleString()}`}
                    after={`${row.orderGoodAfter.toLocaleString()} / ${row.orderQuantity.toLocaleString()}`}
                    short={row.orderGoodAfter < row.orderQuantity}
                  />
                </td>
                <td className="whitespace-nowrap py-1.5 pr-2 tabular-nums">
                  <Change
                    before={row.actualBefore.toLocaleString()}
                    after={row.actualAfter.toLocaleString()}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function Change({ before, after, short }: { before: string; after: string; short?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="text-muted-foreground">{before}</span>
      <ArrowRight className="h-3 w-3 text-muted-foreground" aria-label="から" />
      <span className={cn("font-medium", short && "text-amber-700")}>{after}</span>
    </span>
  )
}

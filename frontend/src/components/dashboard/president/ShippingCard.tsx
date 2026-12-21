"use client"

import Link from "next/link"
import { buttonVariants } from "@/components/ui/button"
import { formatDeadlineShort, getCustomerDisplayName, getOrderProductName } from "@/lib/order-utils"
import { splitShippingPreview } from "@/lib/president-dashboard-utils"
import type { ShippingWorklistOrder } from "@/lib/shipping-worklist-utils"
import type { Customer } from "@/types/customer"
import type { Product } from "@/types/product"

interface PresidentShippingCardProps {
  /** ①送品済みにする の注文（`classifyShippingWorklist()` の結果） */
  rows: readonly ShippingWorklistOrder[]
  products: Product[] | undefined
  customers: Customer[] | undefined
}

/** 納期の早い順（納期なしは最後） */
function byDeadline(a: ShippingWorklistOrder, b: ShippingWorklistOrder): number {
  if (a.deadline === b.deadline) return 0
  if (a.deadline === null) return 1
  if (b.deadline === null) return -1
  return a.deadline.localeCompare(b.deadline)
}

/** 送品の消し込み（Issue #803）。5件まで出し、超える分は「その他 N件」にしてタイルの件数と合わせる */
export function PresidentShippingCard({ rows, products, customers }: PresidentShippingCardProps) {
  const { shown, restCount } = splitShippingPreview([...rows].sort(byDeadline))
  return (
    <section className="rounded-lg border border-border bg-card p-5 shadow-sm">
      <h2 className="mb-2 text-lg font-bold">送品の消し込み</h2>
      <ul>
        {shown.map((row) => (
          <li
            key={row.order.id}
            className="flex items-center justify-between gap-3 border-t border-border py-2.5"
          >
            <div className="min-w-0">
              <p className="truncate text-sm font-bold">
                {customers ? getCustomerDisplayName(row.order.customer_id, customers) : "-"}
              </p>
              <p className="truncate text-sm text-muted-foreground">
                {getOrderProductName(row.order, products)}
              </p>
            </div>
            <span
              className={`whitespace-nowrap text-sm font-bold ${
                row.daysRemaining !== null && row.daysRemaining < 0
                  ? "text-red-700"
                  : "text-muted-foreground"
              }`}
            >
              {row.daysRemaining !== null && row.daysRemaining < 0
                ? `${-row.daysRemaining}日超過`
                : `納期 ${formatDeadlineShort(row.deadline) ?? "-"}`}
            </span>
          </li>
        ))}
        {restCount > 0 && (
          <li className="border-t border-border py-2.5 text-sm font-bold text-muted-foreground">
            その他 {restCount}件
          </li>
        )}
        {rows.length === 0 && (
          <li className="border-t border-border py-4 text-center text-sm text-muted-foreground">
            送品済みにする注文はありません
          </li>
        )}
      </ul>
      <Link
        href="/orders/shipping"
        className={`${buttonVariants({ variant: "outline" })} mt-2 min-h-11 w-full font-bold`}
      >
        送品の消し込みを開く
      </Link>
    </section>
  )
}

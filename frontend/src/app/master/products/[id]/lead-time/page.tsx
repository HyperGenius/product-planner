"use client"

import { useState } from "react"
import Link from "next/link"
import { useParams } from "next/navigation"
import { ChevronLeft } from "lucide-react"
import { LeadTimeHelp } from "@/components/products/lead-time-help"
import { LeadTimeOrders } from "@/components/products/lead-time-orders"
import { LeadTimeStockSwitch } from "@/components/products/lead-time-stock-switch"
import {
  LeadTimeFigures,
  LeadTimeMonthlyTable,
  LeadTimeSegmentTable,
} from "@/components/products/lead-time-summary"
import { useProductLeadTime } from "@/hooks/use-product-lead-times"
import { useProducts } from "@/hooks/use-products"
import { useCurrentMember } from "@/hooks/use-tenant-members"
import { parseProductIdParam } from "@/lib/product-process-utils"
import { LEAD_TIME_EDITOR_ROLES } from "@/types/member"

/**
 * 製品1つの、受注から完了までの実績の日数（Issue #824）
 * URL: /master/products/[id]/lead-time
 */
export default function ProductLeadTimePage() {
  const params = useParams<{ id: string }>()
  const productId = parseProductIdParam(params?.id)
  const { data, isError } = useProductLeadTime(productId)
  const { data: products } = useProducts()
  const { data: member } = useCurrentMember()
  const [includesStock, setIncludesStock] = useState(false)

  const product = products?.find((p) => p.id === productId)
  const summary = data?.summaries.find((s) => s.includes_stock === includesStock)
  const canEdit = member != null && LEAD_TIME_EDITOR_ROLES.includes(member.role)

  return (
    <div className="space-y-6 py-6">
      <div>
        <Link
          href={productId === null ? "/master/products" : `/master/products?highlight=${productId}`}
          className="inline-flex items-center gap-0.5 text-sm text-muted-foreground hover:text-foreground"
        >
          <ChevronLeft className="h-4 w-4" />
          製品マスタ
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5">
            <h1 className="text-2xl font-bold tracking-tight">完了までの日数</h1>
            <LeadTimeHelp />
          </div>
          <LeadTimeStockSwitch checked={includesStock} onCheckedChange={setIncludesStock} />
        </div>
        {product && (
          <p className="mt-1 break-words">
            {product.code && <span className="mr-2 text-muted-foreground">{product.code}</span>}
            <span className="font-medium">{product.name}</span>
          </p>
        )}
      </div>

      {productId === null || isError ? (
        <p role="alert" className="text-sm text-destructive">
          日数を取得できませんでした
        </p>
      ) : !data ? (
        <p className="text-sm text-muted-foreground">読み込み中...</p>
      ) : (
        <>
          {summary ? (
            <LeadTimeFigures summary={summary} stats={data.stats} />
          ) : (
            <p className="text-sm text-muted-foreground">日数を出せる実績・工程がまだありません</p>
          )}
          <section className="space-y-2">
            <h2 className="text-lg font-semibold">区間ごとの日数</h2>
            <LeadTimeSegmentTable stats={data.stats} includesStock={includesStock} />
          </section>
          <section className="space-y-2">
            <h2 className="text-lg font-semibold">月ごとの推移</h2>
            <LeadTimeMonthlyTable stats={data.stats} includesStock={includesStock} />
          </section>
          <section className="space-y-2">
            <h2 className="text-lg font-semibold">元になった注文</h2>
            <LeadTimeOrders productId={productId} orders={data.orders} canEdit={canEdit} />
          </section>
        </>
      )}
    </div>
  )
}

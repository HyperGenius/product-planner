"use client"

import { useMemo } from "react"
import { useOrderProgressList } from "@/hooks/use-daily-report-progress"
import { useShippingRows } from "@/hooks/use-orders-shipping"
import type { DashboardMetrics } from "@/hooks/use-dashboard-metrics"
import {
  buildPresidentRiskRows,
  countApprovalRequests,
  summarizePresidentRisk,
} from "@/lib/president-dashboard-utils"
import { isShippingTarget } from "@/lib/shipping-candidate-utils"
import type { Customer } from "@/types/customer"
import type { Order } from "@/types/order"
import type { Product } from "@/types/product"
import { DashboardHeader } from "./DashboardHeader"
import { QuickActions } from "./QuickActions"
import { RecentOrders } from "./RecentOrders"
import { PresidentHelpDialog } from "./president/HelpDialog"
import { PresidentRiskList } from "./president/RiskList"
import { PresidentShippingCard } from "./president/ShippingCard"
import { PresidentSummaryTiles } from "./president/SummaryTiles"

interface PresidentDashboardProps {
  metrics: DashboardMetrics
  /** DashboardRouter が1回だけ取得した注文一覧 */
  orders: Order[] | undefined
  products: Product[] | undefined
  customers: Customer[] | undefined
  ordersLoading: boolean
  productsLoading: boolean
}

/**
 * president 向けダッシュボード（Issue #401、再構成は Issue #803）。
 *
 * 「今日、社長が判断すべきもの」を上に置く: 上段の3タイル（承認依頼・納期に間に合わない注文・送品の未消し込み）、
 * 納期に間に合わない注文（区分のタブ＋1タップで対応状況を残す）、送品の消し込み。
 * 判定・集計は `lib/president-dashboard-utils.ts`、送品の件数は「送品の消し込み」画面・サイドバーと同じ
 * `useShippingRows()`（①の件数が一致する）。データ取得は注文・製品・顧客を `DashboardRouter` に集約し、
 * 日報の進捗と弥生の送品はこのロールでしか使わないのでここで取る（同じクエリキーなので他の画面と共有される）。
 */
export function PresidentDashboard({
  metrics,
  orders,
  products,
  customers,
  ordersLoading,
  productsLoading,
}: PresidentDashboardProps) {
  // 送品の消し込みと同じ対象（生産中）・同じ指定で取り、クエリキーを共有する
  const targetOrderIds = useMemo(
    () => (orders ?? []).filter(isShippingTarget).map((o) => o.id),
    [orders],
  )
  const progress = useOrderProgressList(targetOrderIds, { keepPrevious: true })
  const shipping = useShippingRows(orders)

  const riskRows = useMemo(
    () => buildPresidentRiskRows(orders, progress.data?.items),
    [orders, progress.data],
  )
  const summary = useMemo(() => summarizePresidentRisk(riskRows), [riskRows])
  const approval = countApprovalRequests(orders, riskRows)

  const shippingReady = !shipping.isProgressLoading && !shipping.isShipmentError
  const loading = ordersLoading || !orders

  return (
    <div className="container mx-auto py-6 px-4 max-w-6xl">
      <DashboardHeader actions={<PresidentHelpDialog />} />
      <PresidentSummaryTiles
        loading={loading}
        approvalTotal={approval.total}
        approvalOverrun={approval.overrun}
        riskOpenCount={summary.open.length}
        shippingCount={shippingReady ? shipping.worklist.counts.ship : null}
      />
      <div className="mb-8 flex flex-wrap items-start gap-5">
        <div className="min-w-0 flex-[999_1_38rem]">
          <PresidentRiskList summary={summary} products={products} customers={customers} />
        </div>
        <div className="min-w-0 flex-1 basis-72">
          <PresidentShippingCard
            rows={shipping.worklist.ship}
            products={products}
            customers={customers}
          />
        </div>
      </div>
      <QuickActions />
      <RecentOrders
        recentOrders={metrics.recentOrders}
        products={products}
        ordersLoading={ordersLoading}
        productsLoading={productsLoading}
      />
    </div>
  )
}

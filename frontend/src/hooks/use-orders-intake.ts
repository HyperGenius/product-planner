"use client"

import { useEffect, useMemo, useRef } from "react"
import { toast } from "sonner"
import { useLocationHash } from "@/hooks/use-location-hash"
import { useOrders } from "@/hooks/use-orders"
import { useCurrentMember } from "@/hooks/use-tenant-members"
import { useProducts } from "@/hooks/use-products"
import { useCustomers } from "@/hooks/use-customers"
import {
  compareOrders,
  getIntakeCategory,
  INTAKE_CATEGORY_META,
  DEFAULT_SORT,
  INTAKE_CATEGORIES,
  toValidIntakeCategory,
  type IntakeCategory,
} from "@/lib/order-utils"
import type { Order } from "@/types/order"

/**
 * 「起票の確認」画面（Issue #555 / #654）のデータ。下書きを `getIntakeCategory()` の区分ごとに分け、
 * 区分内は希望納期の近い順に並べる。選択中の区分は URL のハッシュに持つ。
 * 行操作・一括操作は `useOrderActions()` / `useOrderBulkActions()` を使う
 */
export function useOrdersIntake() {
  const { data: orders, isLoading: ordersLoading } = useOrders()
  const { data: products, isLoading: productsLoading } = useProducts()
  const { data: customers, isLoading: customersLoading } = useCustomers()
  const { data: currentMember } = useCurrentMember()
  const currentUserRole = currentMember?.role ?? null
  const canShipOverdueDrafts =
    currentUserRole === "president" || currentUserRole === "platform_admin"

  const ordersByCategory = useMemo(() => {
    const grouped = Object.fromEntries(
      INTAKE_CATEGORIES.map((category) => [category, [] as Order[]])
    ) as Record<IntakeCategory, Order[]>
    for (const order of orders ?? []) {
      const category = getIntakeCategory(order)
      if (category) grouped[category].push(order)
    }
    for (const category of INTAKE_CATEGORIES) {
      grouped[category].sort((a, b) => compareOrders(a, b, DEFAULT_SORT))
    }
    return grouped
  }, [orders])

  const counts = useMemo(
    () =>
      Object.fromEntries(
        INTAKE_CATEGORIES.map((category) => [category, ordersByCategory[category].length])
      ) as Record<IntakeCategory, number>,
    [ordersByCategory]
  )
  const draftCount = INTAKE_CATEGORIES.reduce((sum, category) => sum + counts[category], 0)

  // 操作で区分が変わった下書きを、移った先の区分ごとにトーストで知らせる（Issue #756）。
  // 初回の読み込み・新しく現れた下書き・下書きでなくなった注文（承認依頼など）は対象にしない
  const previousCategories = useRef<Map<number, IntakeCategory> | null>(null)
  useEffect(() => {
    if (!orders) return
    const current = new Map<number, IntakeCategory>()
    const movedTo = new Map<IntakeCategory, number>()
    for (const order of orders) {
      const category = getIntakeCategory(order)
      if (!category) continue
      current.set(order.id, category)
      const before = previousCategories.current?.get(order.id)
      if (before && before !== category) movedTo.set(category, (movedTo.get(category) ?? 0) + 1)
    }
    previousCategories.current = current
    for (const [category, count] of movedTo) {
      const label = INTAKE_CATEGORY_META[category].label
      toast.info(count === 1 ? `${label} に移りました` : `${count}件が ${label} に移りました`)
    }
  }, [orders])

  const [hash, setHash] = useLocationHash()
  const selectedCategory = toValidIntakeCategory(hash, counts)

  // 一括操作（シミュ・承認依頼）の対象は「承認依頼を送る」の注文だけ
  const bulkTargetOrders = ordersByCategory.ready_to_request

  return {
    orders,
    products,
    customers,
    isLoading: ordersLoading || productsLoading || customersLoading,
    ordersByCategory,
    counts,
    draftCount,
    selectedCategory,
    selectCategory: setHash as (category: IntakeCategory) => void,
    bulkTargetOrders,
    currentUserRole,
    canShipOverdueDrafts,
  }
}

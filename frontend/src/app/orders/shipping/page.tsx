"use client"

import { useEffect, useMemo } from "react"
import { useRouter } from "next/navigation"
import { ListPageLayout } from "@/components/layout/list-page-layout"
import {
  ShippingCountChanges,
  ShippingDataLinks,
  ShippingPrerequisiteBanner,
  ShippingWorkQueue,
} from "@/components/orders/shipping/shipping-hub"
import { ShippingHelp } from "@/components/orders/shipping/shipping-help"
import { DataFreshness } from "@/components/orders/shipping/shipping-page-layout"
import { useLocationHash } from "@/hooks/use-location-hash"
import { useOrdersShipping } from "@/hooks/use-orders-shipping"
import { useShipmentFiles } from "@/hooks/use-shipment-files"
import { useShippingCountChanges } from "@/hooks/use-shipping-count-changes"
import { buildShippingCountSnapshot } from "@/lib/shipping-count-history"
import { shippingPageFromLegacyHash, shippingPageHref } from "@/lib/shipping-review-utils"
import { SHIPMENT_NAME_EDITOR_ROLES } from "@/types/shipment"
import { SHIPMENT_FILE_UPLOAD_ROLES } from "@/types/shipment-file"

/**
 * 送品の消し込み（Issue #557 / #692 / #693、Epic #690）
 * URL: /orders/shipping
 *
 * 順番と前提が見える作業キュー（ハブ）。件数は `classifyShippingWorklist()`（#691）の結果から出し、
 * 各作業の一覧は専用のページ（`/orders/shipping/<page>`、#693）に置く。ページの行も同じ結果から出すので件数と一致する。
 *
 * - 前提バナー: 弥生の名寄せが済んでいない得意先・商品と、送り先の受注を決められない明細があるときだけ出す
 * - ① 送品済みにする（ship）・② 出荷を確かめる（confirm）・③ 受注を起票する（register）・参考: 日報（daily-reports）
 * - 前回ハブを見たときからの件数の増減（#694。閲覧者ごとに sessionStorage で持つ）
 * - 弥生のデータ: 弥生の取り込み・名寄せの入口（#737。サイドメニューから移した。今までメニューを出していたロールにだけ出す）
 *
 * #692 の暫定の一覧のハッシュ（`#ship` 等）・#682 の `#candidates` で開かれたら、そのページへ移る（`shippingPageFromLegacyHash()`）。
 * 画面の文言は docs/ui-writing-guidelines.md に従う。仕組み・判定条件・抽出条件は `ShippingHelp`（見出しの横の「?」）に書く
 */
export default function OrdersShippingPage() {
  const router = useRouter()
  const [hash] = useLocationHash()
  const legacyPage = shippingPageFromLegacyHash(hash)
  useEffect(() => {
    if (legacyPage) router.replace(shippingPageHref(legacyPage))
  }, [legacyPage, router])

  const {
    counts,
    worklist,
    unmatched,
    latestSalesDate,
    isShipmentError,
    computedAt,
    isProgressError,
    currentUserRole,
  } = useOrdersShipping()

  // ロールが決まるまでは出さない（サイドメニューと同じ）
  const canImport =
    currentUserRole !== null &&
    (SHIPMENT_FILE_UPLOAD_ROLES as readonly string[]).includes(currentUserRole)
  const canEditNames =
    currentUserRole !== null &&
    (SHIPMENT_NAME_EDITOR_ROLES as readonly string[]).includes(currentUserRole)
  const shipmentFiles = useShipmentFiles({ enabled: canImport })

  const prerequisite = worklist.counts.prerequisite
  const snapshot = useMemo(
    () =>
      buildShippingCountSnapshot({
        customer: {
          value: prerequisite?.customer ?? null,
          isError: unmatched.isError,
          atLeast: worklist.truncated,
        },
        product: {
          value: prerequisite?.product ?? null,
          isError: unmatched.isError,
          atLeast: worklist.truncated,
        },
        ambiguous: counts.ambiguous,
        ship: counts.ship,
        confirm: counts.confirm,
        register: counts.register,
      }),
    [prerequisite, unmatched.isError, worklist.truncated, counts],
  )
  const countChanges = useShippingCountChanges(snapshot)

  return (
    <ListPageLayout title="送品の消し込み" help={<ShippingHelp />}>
      <DataFreshness
        latestSalesDate={latestSalesDate}
        isShipmentError={isShipmentError}
        computedAt={computedAt}
        isProgressError={isProgressError}
      />

      <ShippingPrerequisiteBanner
        counts={worklist.counts.prerequisite}
        isError={unmatched.isError}
        truncated={worklist.truncated}
      />

      <ShippingCountChanges changes={countChanges} />

      <div className="max-w-5xl">
        <ShippingWorkQueue counts={counts} />
      </div>

      <div className="max-w-5xl">
        <ShippingDataLinks
          importStatus={
            canImport
              ? {
                  lastReceivedAt: shipmentFiles.data?.last_received_at ?? null,
                  isLoading: shipmentFiles.isLoading,
                  isError: shipmentFiles.isError,
                }
              : undefined
          }
          showNames={canEditNames}
        />
      </div>
    </ListPageLayout>
  )
}

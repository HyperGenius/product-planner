"use client"

import { useEffect } from "react"
import { useRouter } from "next/navigation"

/**
 * 旧「弥生の取り込み」（`/orders/shipment-import`）・「弥生の名寄せ」（`/orders/shipment-names`）を開いたときに、
 * 送品の消し込みのハブの配下の新しい URL へ移す（Issue #737）。ブックマーク・Wiki の手順書からのリンクのため。
 *
 * 名寄せの `?from=shipping`（期間の既定）・`#customers` / `#products`（種別のタブ）を保つ。ハッシュはハイドレーションの後でないと
 * 読めない（`useLocationHash()` は最初にサーバーの値 "" を返す）ので、エフェクトの中で `window.location` を読む。
 * 移り先のパスは固定で、クエリ・ハッシュは `?` / `#` から始まる値をそのまま付けるだけなので、別のサイトへは移らない
 */
export function LegacyShipmentRedirect({ to }: { to: string }) {
  const router = useRouter()
  useEffect(() => {
    router.replace(`${to}${window.location.search}${window.location.hash}`)
  }, [to, router])
  return null
}

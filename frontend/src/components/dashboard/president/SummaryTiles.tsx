"use client"

import Link from "next/link"

interface TileProps {
  href?: string
  label: string
  children: React.ReactNode
}

function Tile({ href, label, children }: TileProps) {
  const body = (
    <div className="rounded-lg border border-border bg-card p-5 shadow-sm">
      <p className="mb-1 text-sm font-medium text-muted-foreground">{label}</p>
      {children}
    </div>
  )
  return href ? (
    <Link href={href} className="block transition-colors hover:[&>div]:bg-muted/40">
      {body}
    </Link>
  ) : (
    body
  )
}

function Count({ value, className }: { value: number | string; className?: string }) {
  return (
    <span className={`text-4xl font-bold ${className ?? ""}`}>
      {value}
      <span className="ml-1 text-sm font-medium text-muted-foreground">件</span>
    </span>
  )
}

interface PresidentSummaryTilesProps {
  loading: boolean
  /** 承認待ちの注文数 */
  approvalTotal: number
  /** そのうち納期に間に合わない見込みの数。0 なら併記しない */
  approvalOverrun: number
  /** 納期に間に合わない注文（対応中を除く） */
  riskOpenCount: number
  /** 送品の未消し込み（①送品済みにする）。数えられないときは null */
  shippingCount: number | null
}

/** 社長ダッシュボードの上段3タイル（Issue #803）。補足の文は置かず、定義はヘルプに書く */
export function PresidentSummaryTiles({
  loading,
  approvalTotal,
  approvalOverrun,
  riskOpenCount,
  shippingCount,
}: PresidentSummaryTilesProps) {
  return (
    <div className="mb-6 grid gap-4 sm:grid-cols-3">
      <Tile href="/orders/approval" label="承認依頼">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <Count value={loading ? "…" : approvalTotal} />
          {!loading && approvalOverrun > 0 && (
            <span className="text-sm font-bold text-red-700">
              (納期に間に合わない {approvalOverrun}件)
            </span>
          )}
        </div>
      </Tile>
      <Tile label="納期に間に合わない注文">
        <Count
          value={loading ? "…" : riskOpenCount}
          className={riskOpenCount > 0 ? "text-red-700" : ""}
        />
      </Tile>
      <Tile href="/orders/shipping" label="送品の未消し込み">
        <Count value={shippingCount === null ? "…" : shippingCount} />
      </Tile>
    </div>
  )
}

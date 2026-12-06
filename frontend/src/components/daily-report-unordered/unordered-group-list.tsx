"use client"

import * as React from "react"
import Link from "next/link"
import { ChevronDown, ChevronRight } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ProductForecastMarks } from "@/components/daily-report-coverage/product-forecast-marks"
import { productLabel } from "@/lib/daily-report-coverage-utils"
import {
  candidateOrderLabel,
  countByDestination,
  unorderedMeta,
  unorderedSituation,
} from "@/lib/daily-report-unordered-utils"
import {
  DAILY_REPORT_WORK_META,
  UNORDERED_DESTINATION_META,
  UNORDERED_REFERENCE_DESTINATIONS,
  UNORDERED_REFERENCE_LABEL,
  UNORDERED_WORK_DESTINATIONS,
  dailyReportPageHref,
  unorderedGroupKey,
} from "@/lib/daily-report-worklist-utils"
import type { UnorderedDestination, UnorderedGroup } from "@/types/daily-report-unordered"

/** 一度に描画する行数。残りは「さらに表示」で出す */
const PAGE_SIZE = 50

/** 行に並べる引き当てられる受注の数。残りは「ほか n件」 */
const CANDIDATE_LINK_LIMIT = 5

type DestinationFilter = "all" | UnorderedDestination

/**
 * ③「受注の無い製造を確かめる」の一覧（Issue #741、Epic #739）。
 * 1行は (製品, 日報の顧客先, 行き先) のまとまりで、絞り込みは「やること」（行き先）。絞り込みの件数の合計は「すべて」と一致し、
 * 0件の絞り込みは出さない。確かめなくてよい実績（参考の行き先）は一覧の下に畳んで置き、件数に数えない。
 * 期間を変えたら絞り込み・表示件数を戻したいので、呼び出し側で期間を `key` に入れる
 */
export function UnorderedGroupList({
  groups,
  references,
}: {
  /** ③の作業（`classifyDailyReportWorklist()` の `unordered`） */
  groups: UnorderedGroup[]
  /** 確かめなくてよい実績（同 `reference.unordered`） */
  references: UnorderedGroup[]
}) {
  const [filter, setFilter] = React.useState<DestinationFilter>("all")
  const [visible, setVisible] = React.useState(PAGE_SIZE)

  const counts = countByDestination(groups)
  const options: { value: DestinationFilter; label: string; count: number }[] = [
    { value: "all", label: "すべて", count: groups.length },
    ...UNORDERED_WORK_DESTINATIONS.filter((d) => (counts[d] ?? 0) > 0).map((d) => ({
      value: d,
      label: UNORDERED_DESTINATION_META[d].label,
      count: counts[d] ?? 0,
    })),
  ]
  // 選んでいた行き先が0件になったら（取り直しで行が消えたとき）すべてに戻す
  const current: DestinationFilter = filter === "all" || (counts[filter] ?? 0) > 0 ? filter : "all"
  const filtered = current === "all" ? groups : groups.filter((g) => g.destination === current)

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2" aria-label="受注の無い製造">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="やることで絞り込む">
        {options.map((option) => (
          <Button
            key={option.value}
            variant={current === option.value ? "default" : "outline"}
            size="sm"
            aria-pressed={current === option.value}
            onClick={() => {
              setFilter(option.value)
              setVisible(PAGE_SIZE)
            }}
          >
            {option.label}
            <span className="tabular-nums opacity-70">{option.count}</span>
          </Button>
        ))}
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        {filtered.length === 0 ? (
          <p className="rounded-lg border bg-card py-8 text-center text-sm text-muted-foreground">
            確かめる製造はありません
          </p>
        ) : (
          <ul className="divide-y rounded-lg border bg-card" aria-label="やること">
            {filtered.slice(0, visible).map((group) => (
              <UnorderedGroupRow key={unorderedGroupKey(group)} group={group} />
            ))}
          </ul>
        )}
        {filtered.length > visible && (
          <div className="text-center">
            <Button variant="ghost" size="sm" onClick={() => setVisible((v) => v + PAGE_SIZE)}>
              さらに表示（残り {filtered.length - visible} 件）
            </Button>
          </div>
        )}
        <UnorderedReferences groups={references} />
      </div>
    </section>
  )
}

/** ③の1行。品名・行き先・今の状態・工程ごとの数量・加工日の範囲と日報の顧客先、右に行の数量と行数 */
export function UnorderedGroupRow({ group }: { group: UnorderedGroup }) {
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-2 px-3 py-2.5" data-testid="unordered-row">
      <div className="min-w-[min(100%,16rem)] flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="break-all font-medium">{productLabel(group)}</span>
          <Badge variant="secondary">{UNORDERED_DESTINATION_META[group.destination].label}</Badge>
        </div>
        <p className="text-sm">{unorderedSituation(group)}</p>
        <ProcessQuantities group={group} />
        <DestinationLinks group={group} />
        <p className="text-xs text-muted-foreground">{unorderedMeta(group)}</p>
      </div>
      <RowQuantity group={group} />
    </li>
  )
}

function ProcessQuantities({ group }: { group: UnorderedGroup }) {
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="工程ごとの数量">
      {group.processes.map((process) => (
        <li
          key={process.process_name}
          className="rounded-md border px-2 py-0.5 text-xs"
        >
          {process.process_name}{" "}
          <span className="tabular-nums">{process.qty.toLocaleString()}</span>
        </li>
      ))}
    </ul>
  )
}

function RowQuantity({ group }: { group: UnorderedGroup }) {
  return (
    <span className="ml-auto text-right text-sm tabular-nums">
      {group.qty.toLocaleString()} 個
      <span className="block text-xs text-muted-foreground">
        {group.row_count.toLocaleString()} 行
      </span>
    </span>
  )
}

const LINK_CLASS = "text-primary underline underline-offset-2"

/**
 * 行き先に合ったリンク。引き当ての行は引き当てられる受注の詳細、承認の行は承認・起票の確認、
 * 起票の行はその製品のまだ受注になっていない内示（#732）。引き当て・起票の操作は #742 / #743 で足す
 */
function DestinationLinks({ group }: { group: UnorderedGroup }) {
  switch (group.destination) {
    case "allocate_later":
    case "allocate_other": {
      const shown = group.candidate_orders.slice(0, CANDIDATE_LINK_LIMIT)
      const rest = group.candidate_orders.length - shown.length
      if (shown.length === 0) return null
      return (
        <p className="text-xs">
          受注：
          {shown.map((order, i) => (
            <React.Fragment key={order.id}>
              {i > 0 && "、"}
              <Link href={`/orders/${order.id}`} className={LINK_CLASS}>
                {order.customer_name ?? "顧客不明"}・{candidateOrderLabel(order)}
              </Link>
            </React.Fragment>
          ))}
          {rest > 0 && `、ほか${rest}件`}
        </p>
      )
    }
    case "approve":
      return (
        <p className="flex flex-wrap gap-x-3 text-xs">
          <Link href="/orders/approval" className={LINK_CLASS}>
            承認
          </Link>
          <Link href="/orders/intake" className={LINK_CLASS}>
            起票の確認
          </Link>
        </p>
      )
    case "register":
      return <ProductForecastMarks forecasts={group.forecasts} />
    default:
      return null
  }
}

/**
 * 確かめなくてよい実績（出荷した受注の分・作り置き・予備の範囲）。一覧の下に畳んで置き、開くと行き先ごとに分けて並べる。
 * 件数は③と同じくまとまりの数（製品）
 */
function UnorderedReferences({ groups }: { groups: UnorderedGroup[] }) {
  const [open, setOpen] = React.useState(false)
  if (groups.length === 0) return null
  const unit = DAILY_REPORT_WORK_META.unordered.unit
  return (
    <section aria-label={UNORDERED_REFERENCE_LABEL} className="space-y-2">
      <button
        type="button"
        className="flex min-h-10 items-center gap-1 px-1 text-sm text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        {UNORDERED_REFERENCE_LABEL}
        <span className="tabular-nums">
          {groups.length}
          {unit}
        </span>
      </button>
      {open && (
        <div className="space-y-3 rounded-lg border bg-card px-3 py-3">
          {UNORDERED_REFERENCE_DESTINATIONS.map((destination) => {
            const items = groups.filter((g) => g.destination === destination)
            if (items.length === 0) return null
            const label = UNORDERED_DESTINATION_META[destination].label
            return (
              <section key={destination} aria-label={label} className="space-y-1">
                <h3 className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold">
                  {label}
                  <span className="text-xs font-normal text-muted-foreground">
                    {items.length}
                    {unit}
                  </span>
                  {destination === "ref_stock" && (
                    <Link
                      href={dailyReportPageHref("stock")}
                      className={`text-xs font-normal ${LINK_CLASS}`}
                    >
                      {label}を見る
                    </Link>
                  )}
                </h3>
                <ul className="divide-y divide-dashed">
                  {items.map((group) => (
                    <li
                      key={unorderedGroupKey(group)}
                      className="flex flex-wrap items-start gap-x-4 gap-y-1 py-1.5 text-sm"
                    >
                      <div className="min-w-[min(100%,16rem)] flex-1">
                        <span className="break-all">{productLabel(group)}</span>
                        <span className="block text-xs text-muted-foreground">
                          {unorderedSituation(group)}・{unorderedMeta(group)}
                        </span>
                      </div>
                      <RowQuantity group={group} />
                    </li>
                  ))}
                </ul>
              </section>
            )
          })}
        </div>
      )}
    </section>
  )
}

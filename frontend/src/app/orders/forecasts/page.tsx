"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ListPageLayout } from "@/components/layout/list-page-layout"
import { ScrollTable } from "@/components/scroll-table"
import { ForecastHelp } from "@/components/forecasts/forecast-help"
import { Badge } from "@/components/ui/badge"
import { TableCell, TableHead, TableRow } from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useForecasts } from "@/hooks/use-forecasts"
import {
  FORECAST_CERTAINTY_LABELS,
  FORECAST_ORDER_STATE_LABELS,
  FORECAST_VIEWS,
  filterForecasts,
  forecastProductLabel,
  formatForecastDate,
  formatForecastPeriod,
  formatForecastQuantity,
  type ForecastView,
} from "@/lib/forecast-utils"
import type { ForecastListItem } from "@/types/forecast"

function isForecastView(value: string): value is ForecastView {
  return FORECAST_VIEWS.some((view) => view.value === value)
}

/** 数量。手で直した後に届いた注文書の値が違えば並べる */
function QuantityCell({ item }: { item: ForecastListItem }) {
  const pending = item.pending_document
  return (
    <div className="text-right">
      <div className="tabular-nums">{formatForecastQuantity(item.quantity)}</div>
      {pending && (
        <div className="text-xs text-amber-700 tabular-nums">
          注文書 {formatForecastQuantity(pending.quantity)}
        </div>
      )}
    </div>
  )
}

/** 受注済みの数量。結び付いた受注があるときだけ出す（受注済みは緑、一部受注は数量だけ） */
function OrderedCell({ item }: { item: ForecastListItem }) {
  if (item.order_state === "none") return <div className="text-right text-muted-foreground">－</div>
  return (
    <div className="text-right">
      <div className="tabular-nums">{formatForecastQuantity(item.ordered_quantity)}</div>
      <div
        className={
          item.order_state === "ordered"
            ? "text-xs text-green-700"
            : "text-xs text-muted-foreground"
        }
      >
        {FORECAST_ORDER_STATE_LABELS[item.order_state]}
      </div>
    </div>
  )
}

/**
 * 内示（Issue #728 / #730、Epic #721）
 * URL: /orders/forecasts
 *
 * 注文書の内示・内々示から作った内示（#726）を期間の早い順に並べる。行の製品から詳細（/orders/forecasts/[id]）へ移り、
 * 数量・希望納期を直す・取り消す・受注にする。仕組み（作られ方・注文書で更新されるか）は `ForecastHelp` に書く
 */
export default function ForecastsPage() {
  const { data, isLoading, isError } = useForecasts()
  const [view, setView] = useState<ForecastView>("upcoming")
  const rows = useMemo(() => filterForecasts(data ?? [], view), [data, view])

  return (
    <ListPageLayout title="内示" help={<ForecastHelp />}>
      <Tabs value={view} onValueChange={(value) => isForecastView(value) && setView(value)}>
        <TabsList>
          {FORECAST_VIEWS.map((v) => (
            <TabsTrigger key={v.value} value={v.value}>
              {v.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <ScrollTable
        isLoading={isLoading}
        isError={isError}
        rowCount={rows.length}
        emptyState="該当する内示はありません"
        header={
          <TableRow>
            <TableHead className="w-40">期間</TableHead>
            <TableHead>顧客</TableHead>
            <TableHead>製品</TableHead>
            <TableHead className="w-20">確度</TableHead>
            <TableHead className="w-28 text-right">数量</TableHead>
            <TableHead className="w-28 text-right">受注済み</TableHead>
            <TableHead className="w-24">希望納期</TableHead>
          </TableRow>
        }
      >
        {rows.map((item) => (
          <TableRow key={item.id}>
            <TableCell className="whitespace-nowrap">
              {formatForecastPeriod(item.period_start, item.period_end)}
            </TableCell>
            <TableCell>{item.customer_name ?? "－"}</TableCell>
            <TableCell>
              <Link href={`/orders/forecasts/${item.id}`} className="text-primary hover:underline">
                {forecastProductLabel(item)}
              </Link>
              {item.product_id === null && (
                <Badge variant="outline" className="ml-2">
                  製品が未登録
                </Badge>
              )}
            </TableCell>
            <TableCell>{FORECAST_CERTAINTY_LABELS[item.certainty]}</TableCell>
            <TableCell>
              <QuantityCell item={item} />
            </TableCell>
            <TableCell>
              <OrderedCell item={item} />
            </TableCell>
            <TableCell className="whitespace-nowrap">
              {formatForecastDate(item.desired_deadline)}
            </TableCell>
          </TableRow>
        ))}
      </ScrollTable>
    </ListPageLayout>
  )
}

"use client"

import { useState } from "react"
import Link from "next/link"
import { useParams } from "next/navigation"
import { format } from "date-fns"
import { toast } from "sonner"
import { ApiError } from "@/lib/api-client"
import { ForecastEditDialog } from "@/components/forecasts/forecast-edit-dialog"
import { ForecastHelp } from "@/components/forecasts/forecast-help"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  useCanEditForecasts,
  useForecast,
  useLinkForecastOrder,
  useSetForecastCanceled,
  useUnlinkForecastOrder,
} from "@/hooks/use-forecasts"
import {
  FORECAST_CERTAINTY_LABELS,
  FORECAST_EVENT_LABELS,
  FORECAST_LINK_METHOD_LABELS,
  FORECAST_ORDER_STATE_LABELS,
  describeForecastEventValues,
  forecastOrderLabel,
  forecastProductLabel,
  formatForecastDate,
  formatForecastPeriod,
  formatForecastQuantity,
  newOrderHrefForForecast,
} from "@/lib/forecast-utils"
import { toPositiveInt } from "@/lib/order-prefill-utils"
import { getStatusLabel } from "@/lib/order-utils"
import type {
  ForecastCandidateOrder,
  ForecastDetail,
  ForecastLinkedOrder,
  ForecastUpdate,
} from "@/types/forecast"

const formatDateTime = (value: string | null) =>
  value ? format(new Date(value), "yyyy/M/d H:mm") : "－"

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5">{children}</dd>
    </div>
  )
}

function Summary({ forecast }: { forecast: ForecastDetail }) {
  return (
    <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
      <Field label="顧客">{forecast.customer_name ?? "－"}</Field>
      <Field label="期間">{formatForecastPeriod(forecast.period_start, forecast.period_end)}</Field>
      <Field label="確度">{FORECAST_CERTAINTY_LABELS[forecast.certainty]}</Field>
      <Field label="数量">
        <span className="tabular-nums">{formatForecastQuantity(forecast.quantity)}</span>
      </Field>
      <Field label="希望納期">{formatForecastDate(forecast.desired_deadline)}</Field>
      <Field label="受注済み">
        {forecast.order_state === "none" ? (
          FORECAST_ORDER_STATE_LABELS.none
        ) : (
          <span>
            <span className="tabular-nums">
              {formatForecastQuantity(forecast.ordered_quantity)}
            </span>
            <span
              className={
                forecast.order_state === "ordered"
                  ? "ml-2 text-green-700"
                  : "ml-2 text-muted-foreground"
              }
            >
              {FORECAST_ORDER_STATE_LABELS[forecast.order_state]}
            </span>
          </span>
        )}
      </Field>
    </dl>
  )
}

/** 結び付け・外しの確認で選んだ受注 */
type PendingLink =
  { kind: "link"; order: ForecastCandidateOrder } | { kind: "unlink"; order: ForecastLinkedOrder }

function OrderCells({
  order,
}: {
  order: Pick<
    ForecastLinkedOrder,
    "order_id" | "order_no" | "status" | "quantity" | "desired_deadline"
  >
}) {
  return (
    <>
      <TableCell>
        <Link href={`/orders/${order.order_id}`} className="text-primary hover:underline">
          {forecastOrderLabel(order)}
        </Link>
      </TableCell>
      <TableCell>{getStatusLabel(order.status)}</TableCell>
      <TableCell className="text-right tabular-nums">
        {formatForecastQuantity(order.quantity)}
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {formatForecastDate(order.desired_deadline)}
      </TableCell>
    </>
  )
}

function OrderTableHeader({ extra }: { extra?: React.ReactNode }) {
  return (
    <TableHeader>
      <TableRow>
        <TableHead>注文番号</TableHead>
        <TableHead className="w-24">状態</TableHead>
        <TableHead className="w-24 text-right">数量</TableHead>
        <TableHead className="w-24">希望納期</TableHead>
        {extra}
      </TableRow>
    </TableHeader>
  )
}

/** 結び付いた受注と、結び付いていない同じ製品の受注 */
function Orders({
  forecast,
  canEdit,
  onSelect,
}: {
  forecast: ForecastDetail
  canEdit: boolean
  onSelect: (pending: PendingLink) => void
}) {
  return (
    <div className="space-y-6">
      {forecast.links.length === 0 ? (
        <p className="text-sm text-muted-foreground">結び付いた受注はありません</p>
      ) : (
        <Table>
          <OrderTableHeader
            extra={
              <>
                <TableHead className="w-28">結び付け</TableHead>
                {canEdit && <TableHead className="w-20" />}
              </>
            }
          />
          <TableBody>
            {forecast.links.map((link) => (
              <TableRow key={link.order_id}>
                <OrderCells order={link} />
                <TableCell className="text-muted-foreground">
                  {FORECAST_LINK_METHOD_LABELS[link.method]}
                </TableCell>
                {canEdit && (
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onSelect({ kind: "unlink", order: link })}
                    >
                      外す
                    </Button>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {forecast.candidate_orders.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">結び付いていない受注</h3>
          <Table>
            <OrderTableHeader extra={canEdit && <TableHead className="w-28" />} />
            <TableBody>
              {forecast.candidate_orders.map((order) => (
                <TableRow key={order.order_id}>
                  <OrderCells order={order} />
                  {canEdit && (
                    <TableCell className="text-right">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => onSelect({ kind: "link", order })}
                      >
                        結び付ける
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}

/** 結び付け・外しの確認。完了を待って閉じ、失敗したら開いたままにする */
function LinkDialog({
  forecast,
  pending,
  onClose,
}: {
  forecast: ForecastDetail
  pending: PendingLink | null
  onClose: () => void
}) {
  const link = useLinkForecastOrder()
  const unlink = useUnlinkForecastOrder()
  const isPending = link.isPending || unlink.isPending
  const order = pending ? forecastOrderLabel(pending.order) : ""
  const linking = pending?.kind === "link"
  const handleConfirm = async () => {
    if (!pending) return
    try {
      if (pending.kind === "link") {
        await link.mutateAsync({ id: forecast.id, orderId: pending.order.order_id })
        toast.success(`受注 ${order} を結び付けました`)
      } else {
        await unlink.mutateAsync({ id: forecast.id, orderId: pending.order.order_id })
        toast.success(`受注 ${order} を外しました`)
      }
      onClose()
    } catch (error) {
      if (error instanceof ApiError && error.errorCode === "order_linked_to_another_forecast") {
        toast.error(`受注 ${order} は別の内示に結び付いています`)
        return
      }
      toast.error(linking ? "結び付けられませんでした" : "外せませんでした")
    }
  }
  return (
    <AlertDialog open={pending !== null} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {linking
              ? `受注 ${order} をこの内示に結び付けますか？`
              : `受注 ${order} をこの内示から外しますか？`}
          </AlertDialogTitle>
          <AlertDialogDescription className="sr-only">
            内示: {forecastProductLabel(forecast)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>キャンセル</AlertDialogCancel>
          <Button onClick={handleConfirm} disabled={isPending}>
            {linking ? "結び付ける" : "外す"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function Documents({ forecast }: { forecast: ForecastDetail }) {
  if (forecast.documents.length === 0) {
    return <p className="text-sm text-muted-foreground">注文書はありません</p>
  }
  return (
    <ul className="divide-y text-sm">
      {forecast.documents.map((doc) => (
        <li key={doc.attachment_id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-2">
          <span className="w-32 shrink-0 text-muted-foreground">
            {formatDateTime(doc.received_at)}
          </span>
          <span className="min-w-0 flex-1 truncate">
            {doc.signed_url ? (
              <a
                href={doc.signed_url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary hover:underline"
              >
                {doc.original_filename ?? "注文書"}
              </a>
            ) : (
              (doc.original_filename ?? "注文書")
            )}
          </span>
          <span className="tabular-nums">数量 {formatForecastQuantity(doc.quantity)}</span>
          {doc.delivery_date && <span>納期 {formatForecastDate(doc.delivery_date)}</span>}
        </li>
      ))}
    </ul>
  )
}

function History({ forecast }: { forecast: ForecastDetail }) {
  return (
    <ol className="divide-y text-sm">
      {forecast.events.map((event) => (
        <li key={event.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-2">
          <span className="w-32 shrink-0 text-muted-foreground">
            {formatDateTime(event.created_at)}
          </span>
          <span className="w-44 shrink-0 font-medium">{FORECAST_EVENT_LABELS[event.kind]}</span>
          <span className="text-muted-foreground">
            {describeForecastEventValues(event).join("・")}
          </span>
        </li>
      ))}
    </ol>
  )
}

/** 取り消し・解除の確認。完了を待って閉じ、失敗したら開いたままにする */
function CancelDialog({
  forecast,
  open,
  onOpenChange,
}: {
  forecast: ForecastDetail
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const setCanceled = useSetForecastCanceled()
  const canceling = forecast.status !== "canceled"
  const handleConfirm = async () => {
    try {
      await setCanceled.mutateAsync({ id: forecast.id, canceled: canceling })
      toast.success(canceling ? "内示を取り消しました" : "取り消しを解除しました")
      onOpenChange(false)
    } catch {
      toast.error(canceling ? "内示を取り消せませんでした" : "取り消しを解除できませんでした")
    }
  }
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {canceling ? "この内示を取り消しますか？" : "取り消しを解除しますか？"}
          </AlertDialogTitle>
          <AlertDialogDescription className="sr-only">
            内示: {forecastProductLabel(forecast)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={setCanceled.isPending}>キャンセル</AlertDialogCancel>
          <Button
            variant={canceling ? "destructive" : "default"}
            onClick={handleConfirm}
            disabled={setCanceled.isPending}
          >
            {canceling ? "取り消す" : "取り消しを解除する"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * 内示の詳細（Issue #728 / #730、Epic #721）
 * URL: /orders/forecasts/[id]
 *
 * 内示の値・結び付いた受注・反映した注文書・履歴を出し、数量・希望納期を直す・取り消す（解除する）・受注にする・
 * 受注を結び付ける・外す。
 * 手で直した後に届いた注文書の値が違えば並べ、その値で直せるようにする
 */
export default function ForecastDetailPage() {
  const params = useParams<{ id: string }>()
  const id = toPositiveInt(params?.id)
  const { data: forecast, isLoading, isError } = useForecast(id)
  const canEdit = useCanEditForecasts()
  const [editValues, setEditValues] = useState<ForecastUpdate | null>(null)
  const [cancelOpen, setCancelOpen] = useState(false)
  const [pendingLink, setPendingLink] = useState<PendingLink | null>(null)

  const back = (
    <Link href="/orders/forecasts" className="text-primary hover:underline">
      ← 内示
    </Link>
  )
  if (id === null || isError) {
    return (
      <div className="container mx-auto space-y-4">
        {back}
        <p className="text-red-600">内示を取得できませんでした</p>
      </div>
    )
  }
  if (isLoading || !forecast) {
    return (
      <div className="container mx-auto space-y-4">
        {back}
        <p className="text-muted-foreground">読み込み中...</p>
      </div>
    )
  }

  const canceled = forecast.status === "canceled"
  const pending = forecast.pending_document

  return (
    <div className="container mx-auto max-w-4xl space-y-4">
      <div>
        <div className="mb-1 text-sm">{back}</div>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-bold tracking-tight">{forecastProductLabel(forecast)}</h1>
          <ForecastHelp />
          {canceled && <Badge variant="secondary">取り消し</Badge>}
        </div>
      </div>

      <Card>
        <CardContent className="space-y-4 pt-6">
          <Summary forecast={forecast} />
          {pending && (
            <div className="flex flex-wrap items-center gap-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm">
              <span>
                {formatDateTime(pending.received_at)} の注文書: 数量{" "}
                {formatForecastQuantity(pending.quantity)}・希望納期{" "}
                {formatForecastDate(pending.desired_deadline)}
              </span>
              {canEdit && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setEditValues({
                      quantity: pending.quantity,
                      desired_deadline: pending.desired_deadline,
                    })
                  }
                >
                  注文書の値で直す
                </Button>
              )}
            </div>
          )}
          {canEdit && (
            <div className="flex flex-wrap gap-2">
              {!canceled && (
                <>
                  <Button asChild>
                    <Link href={newOrderHrefForForecast(forecast)}>受注にする</Link>
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() =>
                      setEditValues({
                        quantity: forecast.quantity,
                        desired_deadline: forecast.desired_deadline,
                      })
                    }
                  >
                    数量・希望納期を直す
                  </Button>
                </>
              )}
              <Button variant="outline" onClick={() => setCancelOpen(true)}>
                {canceled ? "取り消しを解除する" : "取り消す"}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">受注</CardTitle>
        </CardHeader>
        <CardContent>
          <Orders forecast={forecast} canEdit={canEdit} onSelect={setPendingLink} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">注文書</CardTitle>
        </CardHeader>
        <CardContent>
          <Documents forecast={forecast} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">履歴</CardTitle>
        </CardHeader>
        <CardContent>
          <History forecast={forecast} />
        </CardContent>
      </Card>

      <ForecastEditDialog
        forecastId={forecast.id}
        initialValues={editValues ?? { quantity: null, desired_deadline: null }}
        open={editValues !== null}
        onOpenChange={(open) => !open && setEditValues(null)}
      />
      <CancelDialog forecast={forecast} open={cancelOpen} onOpenChange={setCancelOpen} />
      <LinkDialog
        forecast={forecast}
        pending={pendingLink}
        onClose={() => setPendingLink(null)}
      />
    </div>
  )
}

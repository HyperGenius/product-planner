"use client"

import { useState } from "react"
import { Trash2 } from "lucide-react"
import { toast } from "sonner"
import { ApiError } from "@/lib/api-client"
import {
  useCreateCustomerTradeFlow,
  useCustomerTradeFlows,
  useDeleteCustomerTradeFlow,
} from "@/hooks/use-customer-trade-flows"
import type { CustomerTradeFlow } from "@/types/customer"
import { CustomerSelector } from "@/components/customer-selector"
import { ProductSelector } from "@/components/product-selector"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const productLabel = (flow: CustomerTradeFlow) =>
  [flow.product_code, flow.product_name].filter(Boolean).join(" - ")

/**
 * 商流（日報の顧客先と受注の顧客が違う製品）の一覧・登録・削除ダイアログ（Issue #744）
 *
 * 顧客のどちら側から見ても同じ一覧になるよう、顧客の行ではなく顧客マスタの見出しから開く
 */
export function CustomerTradeFlowsDialog({ open, onOpenChange }: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>商流</DialogTitle>
          <DialogDescription>
            日報の顧客先と受注の顧客が違う製品を登録すると、実績が受注の進捗に入ります。
          </DialogDescription>
        </DialogHeader>
        <TradeFlowsBody />
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            閉じる
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function TradeFlowsBody() {
  const [productId, setProductId] = useState("")
  const [reportCustomerId, setReportCustomerId] = useState("")
  const [orderCustomerId, setOrderCustomerId] = useState("")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const { data: flows, isLoading, error } = useCustomerTradeFlows()
  const createMutation = useCreateCustomerTradeFlow()
  const deleteMutation = useDeleteCustomerTradeFlow()

  const handleAdd = async () => {
    if (!productId || !reportCustomerId || !orderCustomerId) {
      setErrorMessage("製品・日報の顧客先・受注の顧客を選択してください")
      return
    }
    if (reportCustomerId === orderCustomerId) {
      setErrorMessage("日報の顧客先と受注の顧客には別の顧客を選択してください")
      return
    }
    setErrorMessage(null)
    try {
      await createMutation.mutateAsync({
        product_id: Number(productId),
        report_customer_id: Number(reportCustomerId),
        order_customer_id: Number(orderCustomerId),
      })
      toast.success("商流を登録しました。次の集計で受注の進捗に反映されます")
      setProductId("")
      setReportCustomerId("")
      setOrderCustomerId("")
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setErrorMessage("この商流は登録済みです")
      } else {
        toast.error("商流を登録できませんでした")
        console.error(e)
      }
    }
  }

  const handleDelete = async (flowId: string) => {
    try {
      await deleteMutation.mutateAsync(flowId)
      toast.success("商流を削除しました。次の集計で受注の進捗から外れます")
    } catch (e) {
      toast.error("商流を削除できませんでした")
      console.error(e)
    }
  }

  return (
    <>
      {error ? (
        <div className="text-sm text-red-500">商流を取得できませんでした</div>
      ) : isLoading ? (
        <div className="py-4 text-center text-sm">読み込み中...</div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto rounded-md border">
          <Table className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead>製品</TableHead>
                <TableHead className="w-[200px]">日報の顧客先</TableHead>
                <TableHead className="w-[200px]">受注の顧客</TableHead>
                <TableHead className="w-[60px]" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {flows && flows.length > 0 ? (
                flows.map((flow) => (
                  <TableRow key={flow.id}>
                    <TableCell className="truncate" title={productLabel(flow)}>
                      {productLabel(flow)}
                    </TableCell>
                    <TableCell className="truncate" title={flow.report_customer_name}>
                      {flow.report_customer_name}
                    </TableCell>
                    <TableCell className="truncate" title={flow.order_customer_name}>
                      {flow.order_customer_name}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => handleDelete(flow.id)}
                        disabled={deleteMutation.isPending}
                        aria-label={`${productLabel(flow)}の商流（${flow.report_customer_name}から${flow.order_customer_name}）を削除`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell colSpan={4} className="py-6 text-center">
                    商流が登録されていません
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}

      <div className="grid gap-3">
        <ProductSelector value={productId} onValueChange={setProductId} />
        <div className="grid gap-3 sm:grid-cols-2">
          <CustomerSelector
            label="日報の顧客先 *"
            placeholder="顧客を選択"
            value={reportCustomerId}
            onValueChange={setReportCustomerId}
          />
          <CustomerSelector
            label="受注の顧客 *"
            placeholder="顧客を選択"
            value={orderCustomerId}
            onValueChange={setOrderCustomerId}
          />
        </div>
        {errorMessage && (
          <p role="alert" className="text-sm text-red-500">
            {errorMessage}
          </p>
        )}
        <div className="flex justify-end">
          <Button onClick={handleAdd} disabled={createMutation.isPending}>
            {createMutation.isPending ? "登録中..." : "登録する"}
          </Button>
        </div>
      </div>
    </>
  )
}

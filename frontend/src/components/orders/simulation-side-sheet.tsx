"use client"

import Link from "next/link"
import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { SimulationResult } from "@/components/simulation-result"
import type { Order, OrderSimulateResponse } from "@/types/order"

interface SimulationSideSheetProps {
  open: boolean
  order: Order | null
  result: OrderSimulateResponse | null
  requestApprovalIsPending: boolean
  currentUserRole: string | null
  onClose: () => void
  onRequestApproval: (order: Order) => void
}

export function SimulationSideSheet({
  open,
  order,
  result,
  requestApprovalIsPending,
  currentUserRole,
  onClose,
  onRequestApproval,
}: SimulationSideSheetProps) {
  return (
    <Sheet open={open} onOpenChange={(isOpen) => { if (!isOpen) onClose() }}>
      <SheetContent
        side="right"
        className="flex flex-col w-[480px] sm:max-w-[480px] p-0"
        {...(order ? {} : { "aria-describedby": undefined })}
      >
        <SheetHeader className="px-6 py-4 border-b shrink-0">
          <SheetTitle>シミュレーション結果</SheetTitle>
          {order && (
            <SheetDescription>注文番号: {order.order_no}</SheetDescription>
          )}
        </SheetHeader>
        <div className="flex-1 overflow-y-auto px-6 py-4">
          <SimulationResult
            result={result}
            desiredDeadline={order?.desired_deadline}
          />
        </div>
        <SheetFooter className="px-6 py-4 border-t shrink-0 flex flex-row items-center justify-end gap-2">
          {order && (
            <Link
              href={`/orders/${order.id}`}
              className="mr-auto text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              受注の詳細を開く
            </Link>
          )}
          <Button variant="outline" onClick={onClose}>
            閉じる
          </Button>
          {currentUserRole === "order_handler" && (
            <Button
              disabled={requestApprovalIsPending || !order}
              onClick={() => {
                if (order) onRequestApproval(order)
              }}
            >
              承認依頼を送信
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}

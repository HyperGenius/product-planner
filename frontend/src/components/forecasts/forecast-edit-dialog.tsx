"use client"

import { useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useUpdateForecast } from "@/hooks/use-forecasts"
import type { ForecastUpdate } from "@/types/forecast"

interface ForecastEditDialogProps {
  forecastId: number
  /** 開いたときの値（今の値、または注文書の値） */
  initialValues: ForecastUpdate
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** 入力欄の数量。空欄は null、0以上の整数以外は undefined（保存できない） */
export function parseQuantityInput(value: string): number | null | undefined {
  const text = value.trim()
  if (text === "") return null
  if (!/^\d{1,10}$/.test(text)) return undefined
  const n = Number(text)
  return n <= 2_147_483_647 ? n : undefined
}

/** 数量・希望納期を直すダイアログ。保存が終わってから閉じ、失敗したら開いたままにする */
export function ForecastEditDialog({
  forecastId,
  initialValues,
  open,
  onOpenChange,
}: ForecastEditDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>数量・希望納期を直す</DialogTitle>
        </DialogHeader>
        {/* 開くたびに初期値から入力し直す */}
        {open && (
          <ForecastEditForm
            forecastId={forecastId}
            initialValues={initialValues}
            onDone={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function ForecastEditForm({
  forecastId,
  initialValues,
  onDone,
}: {
  forecastId: number
  initialValues: ForecastUpdate
  onDone: () => void
}) {
  const update = useUpdateForecast()
  const [quantity, setQuantity] = useState(
    initialValues.quantity === null ? "" : String(initialValues.quantity),
  )
  const [deadline, setDeadline] = useState(initialValues.desired_deadline ?? "")
  const parsedQuantity = parseQuantityInput(quantity)
  const invalid = parsedQuantity === undefined

  const handleSave = async () => {
    if (parsedQuantity === undefined) return
    try {
      await update.mutateAsync({
        id: forecastId,
        values: { quantity: parsedQuantity, desired_deadline: deadline || null },
      })
      toast.success("内示を直しました")
      onDone()
    } catch {
      toast.error("内示を直せませんでした")
    }
  }

  return (
    <>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="forecast-quantity">数量</Label>
          <Input
            id="forecast-quantity"
            inputMode="numeric"
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            aria-invalid={invalid}
          />
          {invalid && <p className="text-xs text-red-600">0以上の整数を入力してください</p>}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="forecast-deadline">希望納期</Label>
          <Input
            id="forecast-deadline"
            type="date"
            value={deadline}
            onChange={(e) => setDeadline(e.target.value)}
          />
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onDone} disabled={update.isPending}>
          キャンセル
        </Button>
        <Button onClick={handleSave} disabled={invalid || update.isPending}>
          保存する
        </Button>
      </DialogFooter>
    </>
  )
}

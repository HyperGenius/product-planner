"use client"

import { useId } from "react"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"

/** 作り置きらしい注文を含めた日数に切り替える（製品マスタの一覧と、完了までの日数の画面。Issue #824） */
export function LeadTimeStockSwitch({
  checked,
  onCheckedChange,
}: {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const id = useId()
  return (
    <div className="flex items-center gap-2">
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
      <Label htmlFor={id} className="whitespace-nowrap">
        作り置きを含める
      </Label>
    </div>
  )
}

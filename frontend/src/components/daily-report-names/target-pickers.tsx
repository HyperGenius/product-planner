"use client"

import * as React from "react"
import { Check, ChevronsUpDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useCustomers } from "@/hooks/use-customers"
import { useEquipments } from "@/hooks/use-equipments"
import { useProducts } from "@/hooks/use-products"
import { useMasterProcessNames, useProductCandidates } from "@/hooks/use-daily-report-names"
import {
  equipmentDetailLabel,
  equipmentDisplayName,
  equipmentSearchKeywords,
  sortEquipments,
} from "@/lib/equipment-utils"
import { orderedProductSummary } from "@/lib/ordered-product-utils"
import { cn } from "@/lib/utils"
import type { OrderedProductCandidate, ProductCandidate } from "@/types/daily-report-names"

/**
 * 日報の表記の対応付け先（設備・顧客・製品・工程）を選ぶコンボボックス (Issue #489)。
 * 未照合キューの「対応付け」と、登録済みの対応付けの「変更」で共用する。
 */

export interface TargetOption {
  id: number
  label: string
  hint?: string
  /** label の下に小さく出す補足（同名の設備を見分ける正式名称・メーカー等） */
  description?: string
  /** 検索対象の文字列（label・hint 以外。品番・正式名称等） */
  keywords?: string[]
}

export interface TargetGroup {
  heading?: string
  options: TargetOption[]
}

interface TargetComboboxProps {
  groups: TargetGroup[]
  triggerLabel: string
  searchPlaceholder: string
  emptyText: string
  onSelect: (id: number, label: string) => void
  selectedId?: number | null
  disabled?: boolean
  loading?: boolean
  /** 一覧の行ごとに置くので、どの表記の操作かを読み上げで分かるようにする */
  ariaLabel: string
  /** 開いた・閉じたとき（開いたときだけ候補を取得する等） */
  onOpenChange?: (open: boolean) => void
}

export function TargetCombobox({
  groups,
  triggerLabel,
  searchPlaceholder,
  emptyText,
  onSelect,
  selectedId = null,
  disabled = false,
  loading = false,
  ariaLabel,
  onOpenChange,
}: TargetComboboxProps) {
  const [open, setOpen] = React.useState(false)

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        onOpenChange?.(next)
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel}
          disabled={disabled || loading}
          className="max-w-[16rem] justify-between font-normal"
        >
          <span className="truncate">{loading ? "読み込み中..." : triggerLabel}</span>
          <ChevronsUpDown className="ml-1 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[28rem] max-w-[calc(100vw-2rem)] p-0" align="end">
        <Command
          filter={(_value, search, keywords) => {
            const needle = search.toLowerCase()
            return (keywords ?? []).some((k) => k.toLowerCase().includes(needle)) ? 1 : 0
          }}
        >
          <CommandInput placeholder={searchPlaceholder} />
          <CommandList>
            <CommandEmpty>{emptyText}</CommandEmpty>
            {groups.map((group, groupIndex) =>
              group.options.length === 0 ? null : (
                <CommandGroup key={group.heading ?? groupIndex} heading={group.heading}>
                  {group.options.map((option) => (
                    <CommandItem
                      // 候補と全件で同じ製品が2回出るので、cmdk の value はグループで一意にする
                      key={`${groupIndex}-${option.id}`}
                      value={`${groupIndex}-${option.id}`}
                      keywords={[option.label, option.hint ?? "", ...(option.keywords ?? [])]}
                      onSelect={() => {
                        setOpen(false)
                        onSelect(option.id, option.label)
                      }}
                    >
                      <Check
                        className={cn(
                          "mr-2 h-4 w-4 shrink-0",
                          selectedId === option.id ? "opacity-100" : "opacity-0",
                        )}
                      />
                      <span className="min-w-0">
                        <span className="block break-words">{option.label}</span>
                        {option.description && (
                          <span className="block break-words text-xs text-muted-foreground">
                            {option.description}
                          </span>
                        )}
                      </span>
                      {option.hint && (
                        <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">
                          {option.hint}
                        </span>
                      )}
                    </CommandItem>
                  ))}
                </CommandGroup>
              ),
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

interface SinglePickerProps {
  /** label は確認ダイアログに出す選択先の表示名 */
  onSelect: (id: number, label: string) => void
  selectedId?: number | null
  disabled?: boolean
  triggerLabel?: string
  ariaLabel: string
}

export function EquipmentPicker({
  triggerLabel = "設備を選択",
  ...props
}: SinglePickerProps) {
  const { data: equipments, isLoading } = useEquipments()
  const options = sortEquipments(equipments ?? [], "ledger_no").map((e) => ({
    id: e.id,
    label: equipmentDisplayName(e),
    hint: e.ledger_no != null ? `台帳No.${e.ledger_no}` : undefined,
    description: equipmentDetailLabel(e) ?? undefined,
    keywords: equipmentSearchKeywords(e),
  }))
  return (
    <TargetCombobox
      {...props}
      groups={[{ options }]}
      triggerLabel={triggerLabel}
      loading={isLoading}
      searchPlaceholder="設備名・呼称・台帳番号・メーカーで検索..."
      emptyText="設備が見つかりません"
    />
  )
}

export function CustomerPicker({
  triggerLabel = "顧客を選択",
  ...props
}: SinglePickerProps) {
  const { data: customers, isLoading } = useCustomers()
  const options = (customers ?? []).map((c) => ({
    id: c.id,
    label: c.name,
    hint: c.alias || undefined,
  }))
  return (
    <TargetCombobox
      {...props}
      groups={[{ options }]}
      triggerLabel={triggerLabel}
      loading={isLoading}
      searchPlaceholder="顧客名・略称で検索..."
      emptyText="顧客が見つかりません"
    />
  )
}

export function ProductPicker({
  triggerLabel = "他の製品から選択",
  orderedProducts = [],
  similarTo,
  ...props
}: SinglePickerProps & {
  /** 先頭の「受注の製品」に出す、その顧客の受注の製品（行内に並べた分を除く。Issue #704） */
  orderedProducts?: readonly OrderedProductCandidate[]
  /** 渡すと「似ている製品」（全製品の類似検索）を出す。開いたときだけ検索する */
  similarTo?: { rawText: string; customerId: number }
}) {
  const [opened, setOpened] = React.useState(false)
  const { data: products, isLoading } = useProducts()
  const { data: candidates } = useProductCandidates(
    similarTo?.rawText ?? "",
    similarTo?.customerId,
    opened && similarTo !== undefined,
  )
  const options = (products ?? [])
    .filter((p) => p.is_active)
    .map((p) => ({ id: p.id, label: p.name, hint: p.code ?? undefined }))
  const orderedOptions = orderedProducts.map((p) => ({
    id: p.product_id,
    label: p.name,
    hint: p.code ?? undefined,
    description: orderedProductSummary(p) || undefined,
    keywords: [p.order_number ?? "", p.customer_order_no ?? ""],
  }))
  // 似ている製品も、すべての製品と同じく品番を添える（類似度の数値は出さない。Issue #702）
  const codeById = new Map(options.map((o) => [o.id, o.hint]))
  const candidateOptions = (candidates ?? []).map((c) => ({
    id: c.product_id,
    label: c.name,
    hint: codeById.get(c.product_id),
    description: candidateOrderLabel(c),
  }))
  return (
    <TargetCombobox
      {...props}
      groups={[
        { heading: "受注の製品", options: orderedOptions },
        { heading: "似ている製品", options: candidateOptions },
        { heading: "すべての製品", options },
      ]}
      triggerLabel={triggerLabel}
      loading={isLoading}
      searchPlaceholder="製品名・品番で検索..."
      emptyText="製品が見つかりません"
      onOpenChange={(next) => {
        if (next) setOpened(true)
      }}
    />
  )
}

/**
 * 似ている製品（全製品が対象）に、その顧客の確定済み・生産中の受注の有無を添える (Issue #646)。
 * 受注なしでも選べる（確認ダイアログで受注が無いことを伝える）
 */
function candidateOrderLabel(candidate: ProductCandidate): string | undefined {
  if (candidate.open_order_count === undefined) return undefined
  return candidate.open_order_count > 0
    ? `受注あり ${candidate.open_order_count.toLocaleString()}注文`
    : "受注なし"
}

/** 選べる工程を絞るときの選択肢（`order` は工程ルートの順。名前の前に出す） */
export interface ProcessPickerOption {
  name: string
  order?: number
}

interface ProcessPickerProps {
  /** 現在の対応先（変更時）。日報の表記の一覧では空 */
  initialNames?: string[]
  onSubmit: (names: string[]) => void
  disabled?: boolean
  triggerLabel?: string
  ariaLabel: string
  /**
   * 選べる工程（製品の工程ルートの工程など）。渡したときはこの順に出し、マスタ全体の工程名を取得しない。
   * 省略時はマスタの工程名すべて
   */
  options?: readonly ProcessPickerOption[]
}

/** 工程は1つの表記が複数の工程を指しうる（1:N）ので、複数選択してから登録する */
export function ProcessPicker({
  initialNames = [],
  onSubmit,
  disabled = false,
  triggerLabel = "工程を選択",
  ariaLabel,
  options,
}: ProcessPickerProps) {
  const { data: masterNames, isLoading: isMasterLoading } = useMasterProcessNames({
    enabled: options === undefined,
  })
  const items: readonly ProcessPickerOption[] =
    options ?? (masterNames ?? []).map((name) => ({ name }))
  const isLoading = options === undefined && isMasterLoading
  const [open, setOpen] = React.useState(false)
  const [selected, setSelected] = React.useState<string[]>(initialNames)

  const toggle = (name: string) =>
    setSelected((current) =>
      current.includes(name) ? current.filter((n) => n !== name) : [...current, name],
    )

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        // 開き直したら現在の対応先から選び直す（前回の選びかけを持ち越さない）
        if (next) setSelected(initialNames)
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel}
          disabled={disabled || isLoading}
          className="max-w-[16rem] justify-between font-normal"
        >
          <span className="truncate">{isLoading ? "読み込み中..." : triggerLabel}</span>
          <ChevronsUpDown className="ml-1 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-0" align="end">
        <Command>
          <CommandInput placeholder="工程名で検索..." />
          <CommandList>
            <CommandEmpty>工程が見つかりません</CommandEmpty>
            <CommandGroup heading="複数選択できます">
              {items.map(({ name, order }) => (
                <CommandItem key={name} value={name} onSelect={() => toggle(name)}>
                  <Check
                    className={cn(
                      "mr-2 h-4 w-4 shrink-0",
                      selected.includes(name) ? "opacity-100" : "opacity-0",
                    )}
                  />
                  {order !== undefined && (
                    <span
                      aria-hidden
                      className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground"
                    >
                      {order}
                    </span>
                  )}
                  {name}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
        <div className="flex items-center justify-between gap-2 border-t p-2">
          <span className="truncate text-xs text-muted-foreground">
            {selected.length > 0 ? selected.join("・") : "未選択"}
          </span>
          <Button
            size="sm"
            disabled={selected.length === 0}
            onClick={() => {
              setOpen(false)
              onSubmit(selected)
            }}
          >
            決定
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

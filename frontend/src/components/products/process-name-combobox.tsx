"use client"

import * as React from "react"
import { Check, ChevronsUpDown, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"

interface ProcessNameComboboxProps {
  /** ラベルの htmlFor に合わせるトリガーの id */
  id?: string
  value: string
  onChange: (name: string) => void
  /** 選択肢の工程名（重複なし。この順に出す） */
  names: readonly string[]
  loading?: boolean
}

// 工程名と重ならない cmdk の value（新しい工程名の項目）
const NEW_NAME_VALUE = "__new_process_name__"

/** タッチ操作の端末か（開いたときに検索欄へフォーカスするとソフトキーボードで一覧が隠れる） */
function isCoarsePointer(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(pointer: coarse)").matches
    : false
}

/**
 * 工程名を登録済みの工程名から選ぶコンボボックス。
 * 一覧に無い名前は検索欄に入力して新しい工程名として使える（現場で工程名を打たずに済ませる）
 */
export function ProcessNameCombobox({
  id,
  value,
  onChange,
  names,
  loading = false,
}: ProcessNameComboboxProps) {
  const [open, setOpen] = React.useState(false)
  const [search, setSearch] = React.useState("")
  const typed = search.trim()
  const canUseTyped = typed !== "" && !names.includes(typed)

  const select = (name: string) => {
    onChange(name)
    setOpen(false)
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setSearch("")
      }}
    >
      <PopoverTrigger asChild>
        <Button
          id={id}
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="w-full justify-between font-normal"
        >
          <span className={cn("truncate", !value && "text-muted-foreground")}>
            {value || "工程名を選択"}
          </span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[var(--radix-popover-trigger-width)] min-w-[16rem] p-0"
        align="start"
        onOpenAutoFocus={(e) => {
          if (isCoarsePointer()) e.preventDefault()
        }}
      >
        <Command
          // 部分一致で絞る（cmdk 既定のあいまい一致だと、関係の薄い工程名まで残る）
          filter={(_value, query, keywords) => {
            const needle = query.trim().toLowerCase()
            return (keywords ?? []).some((k) => k.toLowerCase().includes(needle)) ? 1 : 0
          }}
        >
          <CommandInput
            value={search}
            onValueChange={setSearch}
            placeholder="工程名で検索・新しい工程名を入力"
          />
          <CommandList>
            {names.length === 0 && !canUseTyped && (
              <p className="py-6 text-center text-sm">
                {loading ? "読み込み中..." : "登録済みの工程名がありません"}
              </p>
            )}
            {names.length > 0 && (
              <CommandGroup heading="登録済みの工程名">
                {names.map((name) => (
                  <CommandItem
                    key={name}
                    value={name}
                    keywords={[name]}
                    onSelect={() => select(name)}
                  >
                    <Check
                      className={cn(
                        "mr-2 h-4 w-4 shrink-0",
                        value === name ? "opacity-100" : "opacity-0",
                      )}
                    />
                    <span className="break-words">{name}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {canUseTyped && (
              <CommandGroup forceMount>
                {/* 入力中に現れる項目は cmdk が古い keywords で絞ってしまうので、項目・グループとも
                    絞り込みの対象から外す（出すかどうかは canUseTyped で決めている） */}
                <CommandItem
                  value={NEW_NAME_VALUE}
                  forceMount
                  onSelect={() => select(typed)}
                >
                  <Plus className="mr-2 h-4 w-4 shrink-0" />
                  <span className="break-words">新しい工程名「{typed}」</span>
                </CommandItem>
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

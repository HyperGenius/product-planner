"use client"

import * as React from "react"
import { Check, ChevronRight, Plus, Search } from "lucide-react"
import { toast } from "sonner"
import { useAddNonOrderMark, useDeleteNonOrderMark } from "@/hooks/use-non-order-products"
import { CreateProductDialog } from "@/components/products/create-product-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  useAwaitingOrderNames,
  useAwaitOrderName,
  useCreateNameAlias,
  useCustomerOrderedProducts,
  useIgnoreName,
  useLinkNameToNewProduct,
  useUnignoreName,
  useUnlinkProductName,
} from "@/hooks/use-daily-report-names"
import { useProducts } from "@/hooks/use-products"
import {
  formatWorkDate,
  nameMutationErrorMessage,
  unmatchedNameKey,
} from "@/lib/daily-report-name-utils"
import {
  orderedProductSummary,
  rankOrderedProducts,
  trigramSimilarity,
} from "@/lib/ordered-product-utils"
import { guessProductCode } from "@/lib/product-code-utils"
import { cn } from "@/lib/utils"
import type { OrderedProductCandidate, UnmatchedName } from "@/types/daily-report-names"
import type { Product, SimilarProduct } from "@/types/product"

/** 候補として並べる受注の製品の数。残りは「他の製品を探す」から選ぶ */
const INLINE_CANDIDATE_COUNT = 3
/** 「他の製品を探す」で、入力前に出す日報の品名に近い製品の数 */
const SEARCH_SUGGEST_COUNT = 8
/** 「他の製品を探す」の結果の最大数 */
const SEARCH_RESULT_LIMIT = 20

interface DoneRecord {
  item: UnmatchedName
  /** 終えたときの一覧の位置（元に戻したときと同じ並びにするため） */
  index: number
  text: string
  /** 実績に反映される（製品につないだ）か */
  linked: boolean
  undo: () => Promise<unknown>
}

interface WorkflowRow {
  key: string
  item: UnmatchedName
  done: DoneRecord | null
}

/** 未処理の行に、終えた行を終えたときの位置で差し込む */
function mergeRows(
  items: readonly UnmatchedName[],
  doneMap: Readonly<Record<string, DoneRecord>>,
): WorkflowRow[] {
  const rows: WorkflowRow[] = items
    .filter((item) => !(unmatchedNameKey(item) in doneMap))
    .map((item) => ({ key: unmatchedNameKey(item), item, done: null }))
  const dones = Object.entries(doneMap).sort(([, a], [, b]) => a.index - b.index)
  for (const [key, done] of dones) {
    rows.splice(Math.min(done.index, rows.length), 0, { key, item: done.item, done })
  }
  return rows
}

function rowMeta(item: UnmatchedName): string {
  return [
    item.customer_raw ?? "（顧客先の空欄）",
    `${item.entry_count.toLocaleString()}明細`,
    `最終 ${formatWorkDate(item.last_work_date)}`,
  ].join(" ・ ")
}

/**
 * ① 日報の製品をつなぐ（製造部門向け）。今の1行だけを開き、候補の「つなぐ」を主役にする (Issue #792)。
 * 終えた行は「元に戻す」で戻せるので、確認ダイアログは出さない。
 * 行を開く順・候補の並びは表示のためだけで、近さで自動確定はしない（#488）
 */
export function ProductLinkWorkflow({ items }: { items: readonly UnmatchedName[] }) {
  const [doneMap, setDoneMap] = React.useState<Record<string, DoneRecord>>({})
  const [currentKey, setCurrentKey] = React.useState<string | null>(null)

  const rows = React.useMemo(() => mergeRows(items, doneMap), [items, doneMap])
  const pendingRows = rows.filter((r) => !r.done)
  const openKey =
    currentKey !== null && pendingRows.some((r) => r.key === currentKey)
      ? currentKey
      : (pendingRows[0]?.key ?? null)

  const doneRows = rows.filter((r) => r.done)
  const totalLines = rows.reduce((sum, r) => sum + r.item.entry_count, 0)
  const linkedLines = doneRows.reduce(
    (sum, r) => sum + (r.done?.linked ? r.item.entry_count : 0),
    0,
  )

  const finish = (item: UnmatchedName, record: Omit<DoneRecord, "item" | "index">) => {
    const key = unmatchedNameKey(item)
    const index = rows.findIndex((r) => r.key === key)
    const next = pendingRows.slice(pendingRows.findIndex((r) => r.key === key) + 1)[0]
    setDoneMap((current) => ({
      ...current,
      [key]: { ...record, item, index: Math.max(index, 0) },
    }))
    setCurrentKey(next?.key ?? null)
  }

  const undo = async (row: WorkflowRow) => {
    try {
      await row.done?.undo()
    } catch (error) {
      toast.error(nameMutationErrorMessage(error, "元に戻せませんでした"))
      return
    }
    setDoneMap((current) =>
      Object.fromEntries(Object.entries(current).filter(([key]) => key !== row.key)),
    )
    setCurrentKey(row.key)
  }

  return (
    <div className="space-y-3">
      <Progress
        done={doneRows.length}
        total={rows.length}
        linked={linkedLines}
        lines={totalLines}
      />
      {rows.length > 0 && pendingRows.length === 0 && (
        <p className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 font-medium text-emerald-900">
          すべての品名を処理しました
        </p>
      )}
      <ul className="space-y-2">
        {rows.map((row) => (
          <li key={row.key}>
            {row.done ? (
              <DoneRow row={row} onUndo={() => undo(row)} />
            ) : row.key === openKey ? (
              <OpenRow item={row.item} onDone={(record) => finish(row.item, record)} />
            ) : (
              <CollapsedRow item={row.item} onOpen={() => setCurrentKey(row.key)} />
            )}
          </li>
        ))}
      </ul>
      <AwaitingOrderList />
    </div>
  )
}

function Progress({
  done,
  total,
  linked,
  lines,
}: {
  done: number
  total: number
  linked: number
  lines: number
}) {
  return (
    <div className="max-w-sm space-y-1.5" role="group" aria-label="進み具合">
      <div className="flex justify-between gap-3 text-sm tabular-nums">
        <span>
          {done} / {total} 品名 完了
        </span>
        <span className="text-muted-foreground">
          実績に反映 {linked.toLocaleString()} / {lines.toLocaleString()} 明細
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full bg-emerald-600"
          style={{ width: total === 0 ? "0%" : `${Math.round((done / total) * 100)}%` }}
        />
      </div>
    </div>
  )
}

function DoneRow({ row, onUndo }: { row: WorkflowRow; onUndo: () => void }) {
  const [busy, setBusy] = React.useState(false)
  return (
    <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-emerald-200 bg-emerald-50 py-1.5 pl-4 pr-2">
      <Check className="h-5 w-5 shrink-0 text-emerald-700" aria-hidden />
      <span className="break-all font-bold">{row.item.raw_text}</span>
      <span className="min-w-0 flex-1 basis-48 text-sm text-emerald-900">→ {row.done?.text}</span>
      <Button
        variant="link"
        className="min-h-11 text-emerald-900"
        disabled={busy}
        aria-label={`「${row.item.raw_text}」を元に戻す`}
        onClick={() => {
          setBusy(true)
          Promise.resolve(onUndo()).finally(() => setBusy(false))
        }}
      >
        元に戻す
      </Button>
    </div>
  )
}

function CollapsedRow({ item, onOpen }: { item: UnmatchedName; onOpen: () => void }) {
  const { data: ordered } = useCustomerOrderedProducts(item.customer_id)
  const count = ordered?.length
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`「${item.raw_text}」を開く`}
      className="flex min-h-14 w-full flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border bg-card px-4 py-2 text-left hover:border-neutral-950 hover:bg-neutral-50"
    >
      <span className="min-w-0 flex-1 basis-60 break-all font-bold">{item.raw_text}</span>
      <span className="text-sm text-muted-foreground">{rowMeta(item)}</span>
      {count !== undefined && count !== 1 && (
        <span
          className={cn(
            "rounded-full px-2.5 py-0.5 text-xs font-bold",
            count > 0 ? "bg-neutral-100 text-neutral-900" : "bg-orange-100 text-orange-900",
          )}
        >
          {count > 1 ? "類似製品が複数" : "類似製品なし"}
        </span>
      )}
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  )
}

type OpenPanel = "search" | "none" | null

function OpenRow({
  item,
  onDone,
}: {
  item: UnmatchedName
  onDone: (record: Omit<DoneRecord, "item" | "index">) => void
}) {
  const customerId = item.customer_id
  const { data: orderedProducts } = useCustomerOrderedProducts(customerId)
  const ranked = React.useMemo(
    () => rankOrderedProducts(item.raw_text, orderedProducts ?? []),
    [item.raw_text, orderedProducts],
  )
  const candidates = ranked.slice(0, INLINE_CANDIDATE_COUNT)
  const hasCandidates = candidates.length > 0
  const notFound = orderedProducts !== undefined && !hasCandidates

  const [panel, setPanel] = React.useState<OpenPanel>(null)
  const [creating, setCreating] = React.useState(false)
  const createAlias = useCreateNameAlias()
  const linkNewProduct = useLinkNameToNewProduct()
  const awaitOrder = useAwaitOrderName()
  const ignore = useIgnoreName()
  const unignore = useUnignoreName()
  const unlink = useUnlinkProductName()
  const addNonOrderMark = useAddNonOrderMark()
  const deleteNonOrderMark = useDeleteNonOrderMark()
  const busy =
    createAlias.isPending ||
    linkNewProduct.isPending ||
    awaitOrder.isPending ||
    ignore.isPending ||
    unlink.isPending

  if (customerId === null) return null
  const showNone = panel === "none" || !hasCandidates

  const undoLink = () => unlink.mutateAsync({ customerId, rawText: item.raw_text })
  const fail = (fallback: string) => (error: unknown) =>
    toast.error(nameMutationErrorMessage(error, fallback))

  const link = (product: { id: number; name: string }) =>
    createAlias
      .mutateAsync({
        kind: "product",
        data: { raw_text: item.raw_text, customer_id: customerId, product_id: product.id },
      })
      .then(() => onDone({ text: `「${product.name}」につないだ`, linked: true, undo: undoLink }))
      .catch(fail("つなげませんでした"))

  const wait = () =>
    awaitOrder
      .mutateAsync(item)
      .then((created) =>
        onDone({
          text: "受注待ちにした",
          linked: false,
          undo: () => unignore.mutateAsync(created.id),
        }),
      )
      .catch(fail("受注待ちにできませんでした"))

  const exclude = () =>
    ignore
      .mutateAsync(item)
      .then((created) =>
        onDone({
          text: "対象外にした",
          linked: false,
          undo: () => unignore.mutateAsync(created.id),
        }),
      )
      .catch(fail("対象外にできませんでした"))

  // 製品を作ったら、そのまま日報の品名をその製品につなぐ。つなぐのだけ失敗したら製品は残す
  const linkCreated = async (product: Product) => {
    try {
      await linkNewProduct.mutateAsync({
        raw_text: item.raw_text,
        customer_id: customerId,
        product_id: product.id,
      })
      // 受注以外の生産なので、作り置きのページの「受注を起票するか作り置きにするか」には出さない（印だけ失敗しても続ける）
      const mark = await addNonOrderMark.mutateAsync(product.id).catch((error) => {
        console.error(error)
        return null
      })
      onDone({
        text: `製品「${product.name}」を登録してつないだ`,
        linked: true,
        undo: async () => {
          await undoLink()
          if (mark) await deleteNonOrderMark.mutateAsync(mark.id).catch(console.error)
        },
      })
    } catch (error) {
      console.error(error)
      toast.error(`製品「${product.name}」を登録しました。日報の品名はつなげませんでした`, {
        description: "「他の製品を探す」からつなげます",
      })
    }
  }

  return (
    <section
      aria-label={`「${item.raw_text}」`}
      className="rounded-xl border border-neutral-950 bg-card p-5 shadow-sm"
    >
      {creating && (
        <CreateProductDialog
          open
          onOpenChange={(open) => {
            if (!open) setCreating(false)
          }}
          title="製品を登録する"
          submitLabel="登録してつなぐ"
          submittingLabel="登録中..."
          initialValues={{ name: item.raw_text, code: guessProductCode(item.raw_text) }}
          context={
            <div className="rounded-md border bg-muted/30 p-3 text-sm text-foreground">
              <p className="text-xs text-muted-foreground">
                日報の品名（顧客先: {item.customer_raw ?? "空欄"}）
              </p>
              <p className="break-all font-medium">{item.raw_text}</p>
            </div>
          }
          onCreated={linkCreated}
          onSelectSimilar={(product: SimilarProduct) => {
            setCreating(false)
            void link({ id: product.id, name: product.name })
          }}
        />
      )}
      <h2 className="break-all text-lg font-bold">
        日報の製品名「
        <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-xl">{item.raw_text}</span>」
        {notFound ? "が見つかりませんでした" : "を選択してください"}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">{rowMeta(item)}</p>

      {hasCandidates && (
        <>
          <div className="mt-4" />
          <ul className="space-y-2">
            {candidates.map((product) => (
              <li key={product.product_id}>
                <ProductChoice
                  rawText={item.raw_text}
                  name={product.name}
                  code={product.code}
                  summary={orderedProductSummary(product)}
                  disabled={busy}
                  onChoose={() => link({ id: product.product_id, name: product.name })}
                />
              </li>
            ))}
          </ul>
        </>
      )}
      {notFound && <p className="mt-4 text-sm">次のどれかを選んでください。</p>}

      <div className="mt-4 flex flex-wrap items-center gap-3 border-t pt-4">
        <span className="text-sm text-muted-foreground">どれでもない場合</span>
        <Button
          variant="outline"
          className="min-h-11"
          aria-expanded={panel === "search"}
          onClick={() => setPanel(panel === "search" ? null : "search")}
        >
          <Search />
          他の製品を探す
        </Button>
        {hasCandidates && (
          <Button
            variant="outline"
            className="min-h-11"
            aria-expanded={panel === "none"}
            onClick={() => setPanel(panel === "none" ? null : "none")}
          >
            該当なし
          </Button>
        )}
      </div>

      {panel === "search" && (
        <ProductSearch
          rawText={item.raw_text}
          orderedProducts={ranked}
          disabled={busy}
          onChoose={(product) => link(product)}
        />
      )}

      {showNone && (
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <NoneChoice
            title="受注待ち"
            description="受注がまだ起票されていない。受注の起票を待ちます。"
            disabled={busy}
            onClick={wait}
          />
          <NoneChoice
            title="受注以外の生産"
            description="受注を伴わない生産。製品マスタに新しく登録します。"
            disabled={busy}
            icon={<Plus className="h-4 w-4" aria-hidden />}
            onClick={() => setCreating(true)}
          />
          <NoneChoice
            title="対象外"
            description="試作生産など、つながなくてよいもの。"
            disabled={busy}
            onClick={exclude}
          />
        </div>
      )}
    </section>
  )
}

function ProductChoice({
  rawText,
  name,
  code,
  summary,
  disabled,
  onChoose,
}: {
  rawText: string
  name: string
  code: string | null
  summary?: string
  disabled: boolean
  onChoose: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onChoose}
      aria-label={`「${rawText}」を「${name}」につなぐ`}
      className="flex min-h-16 w-full items-center gap-4 rounded-lg border border-input bg-background py-2.5 pl-4 pr-3 text-left hover:border-neutral-950 hover:bg-neutral-50 disabled:opacity-50"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="break-all font-bold">{name}</span>
          {code && (
            <span className="rounded border border-dashed bg-muted px-1.5 py-px font-mono text-xs">
              {code}
            </span>
          )}
        </span>
        {summary && <span className="text-sm text-muted-foreground">{summary}</span>}
      </span>
      <span
        aria-hidden
        className="inline-flex min-h-11 shrink-0 items-center rounded-lg bg-neutral-700 px-5 text-sm font-bold text-white"
      >
        つなぐ
      </span>
    </button>
  )
}

function NoneChoice({
  title,
  description,
  disabled,
  icon,
  onClick,
}: {
  title: string
  description: string
  disabled: boolean
  icon?: React.ReactNode
  onClick: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-24 flex-col items-start gap-1.5 rounded-lg border border-input bg-background p-4 text-left hover:border-neutral-950 hover:bg-neutral-50 disabled:opacity-50"
    >
      <span className="flex items-center gap-1.5 font-bold">
        {icon}
        {title}
      </span>
      <span className="text-sm leading-relaxed text-muted-foreground">{description}</span>
    </button>
  )
}

/** 入力前は日報の品名に近い製品、入力後は製品名・型番・受注番号で絞る。顧客の受注の製品を先に出す */
function ProductSearch({
  rawText,
  orderedProducts,
  disabled,
  onChoose,
}: {
  rawText: string
  orderedProducts: readonly OrderedProductCandidate[]
  disabled: boolean
  onChoose: (product: { id: number; name: string }) => void
}) {
  const [query, setQuery] = React.useState("")
  const { data: products, isLoading } = useProducts()
  const orderedById = React.useMemo(
    () => new Map(orderedProducts.map((p) => [p.product_id, p])),
    [orderedProducts],
  )

  const results = React.useMemo(() => {
    const needle = query.normalize("NFKC").trim().toLowerCase()
    const active = (products ?? []).filter((p) => p.is_active)
    const matches = (p: Product) => {
      const ordered = orderedById.get(p.id)
      return [p.name, p.code ?? "", ordered?.order_number ?? "", ordered?.customer_order_no ?? ""]
        .join("\n")
        .normalize("NFKC")
        .toLowerCase()
        .includes(needle)
    }
    const filtered = needle ? active.filter(matches) : active
    return filtered
      .map((p) => ({
        product: p,
        score: (orderedById.has(p.id) ? 1 : 0) + (needle ? 0 : trigramSimilarity(rawText, p.name)),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, needle ? SEARCH_RESULT_LIMIT : SEARCH_SUGGEST_COUNT)
      .map((r) => r.product)
  }, [products, query, rawText, orderedById])

  return (
    <div className="mt-3 space-y-2">
      <Input
        type="search"
        autoFocus
        aria-label="製品を検索"
        placeholder="製品名・型番・受注番号で検索"
        className="min-h-12 text-base"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {isLoading ? (
        <p className="text-sm text-muted-foreground">読み込み中...</p>
      ) : results.length === 0 ? (
        <p className="text-sm text-muted-foreground">製品が見つかりません</p>
      ) : (
        <ul className="space-y-2">
          {results.map((p) => {
            const ordered = orderedById.get(p.id)
            return (
              <li key={p.id}>
                <ProductChoice
                  rawText={rawText}
                  name={p.name}
                  code={p.code ?? null}
                  summary={ordered ? orderedProductSummary(ordered) : undefined}
                  disabled={disabled}
                  onChoose={() => onChoose({ id: p.id, name: p.name })}
                />
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/** 受注待ちにした表記。①の作業から外れているので、受注の起票後にここから戻してつなぐ */
function AwaitingOrderList() {
  const { data } = useAwaitingOrderNames()
  const unignore = useUnignoreName()
  if (!data || data.length === 0) return null
  return (
    <details className="rounded-lg border bg-card">
      <summary className="min-h-11 cursor-pointer px-4 py-2.5 font-medium">
        受注待ち {data.length}品名
      </summary>
      <ul className="divide-y border-t">
        {data.map((entry) => (
          <li key={entry.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5">
            <span className="min-w-0 flex-1 basis-60 break-all font-medium">{entry.raw_text}</span>
            <span className="text-sm text-muted-foreground">
              {entry.customer_raw ?? "（顧客先の空欄）"}
            </span>
            <Button
              variant="link"
              className="min-h-11"
              disabled={unignore.isPending}
              aria-label={`「${entry.raw_text}」を①に戻す`}
              onClick={() =>
                unignore.mutate(entry.id, {
                  onSuccess: () => toast.success(`「${entry.raw_text}」を戻しました`),
                  onError: (error) =>
                    toast.error(nameMutationErrorMessage(error, "戻せませんでした")),
                })
              }
            >
              戻す
            </Button>
          </li>
        ))}
      </ul>
    </details>
  )
}

"use client"

import { useMemo, useState, useEffect, useRef } from "react"
import Link from "next/link"
import { useSearchParams, useRouter } from "next/navigation"
import { AlertTriangle, Circle, Merge, MoreHorizontal, Plus, Search } from "lucide-react"
import { cn } from "@/lib/utils"
import { duplicateProductCodeMessage } from "@/lib/product-code-utils"
import { toast } from "sonner"
import {
  useProducts,
  useUpdateProduct,
  useDeleteProduct,
  useToggleProductActive,
} from "@/hooks/use-products"
import { useProductLeadTimes } from "@/hooks/use-product-lead-times"
import { useCurrentMember } from "@/hooks/use-tenant-members"
import { PRODUCT_MERGE_ROLES } from "@/types/member"
import {
  formatDays,
  hasFewSamples,
  isEstimatedLeadTime,
  leadTimeBasisLabel,
  productLeadTimeHref,
} from "@/lib/product-lead-time-utils"
import type { Product } from "@/types/product"
import type { ProductLeadTimeSummary } from "@/types/product-lead-time"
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { ProductRoutingsDialog } from "@/components/product-routings-dialog"
import { CreateProductDialog } from "@/components/products/create-product-dialog"
import { LeadTimeStockSwitch } from "@/components/products/lead-time-stock-switch"
import { SimilarProductsWarning } from "@/components/similar-products-warning"
import { ProductNameAliasHistoryDialog } from "@/components/product-name-alias-history-dialog"
import { MasterPagination } from "@/components/master-pagination"

const PAGE_SIZE = 20

/**
 * 図番・品名の表示用の値を返す。`name` は必須項目のため常にそのまま表示し、
 * `code`（任意項目）が NULL の行は「図番未設定」とする。検索フィルタと一覧表示の
 * 両方でこの関数を使い、表示ロジックを一元化する。
 *
 * `splitProductCodeName`（order-utils）は「code が NULL の行は name に図番相当の
 * 値が入っている」という受注一覧向けの前提を置いているが、製品マスタでは name は
 * 常に実際の品名であり、この前提に基づいて name を図番欄へ繰り上げると「品名未設定」
 * という誤った表示になる（品名は NOT NULL のため実際には常に設定されている）ため使わない。
 */
function resolveProductDisplay(p: Pick<Product, "code" | "name">): {
  displayCode: string | null
  displayName: string
} {
  return { displayCode: p.code, displayName: p.name }
}

type StatusFilter = "all" | "active" | "inactive" | "no_process"
type SortKey = "created_at" | "product_code" | "name"

const SORT_OPTIONS: { label: string; value: SortKey }[] = [
  { label: "並び順: 登録順", value: "created_at" },
  { label: "並び順: 図番順", value: "product_code" },
  { label: "並び順: 品名順", value: "name" },
]

/** 完了までの日数の真ん中の値（詳細の画面へのリンク）。注文の実績でない値は薄い色と「約」で見分ける */
function LeadTimeCell({ summary }: { summary: ProductLeadTimeSummary | undefined }) {
  if (!summary) return <span className="text-muted-foreground">－</span>
  const estimated = isEstimatedLeadTime(summary)
  const note =
    summary.basis !== "actual"
      ? leadTimeBasisLabel(summary)
      : [
          summary.manufactured_count > 0 && "推定を含む",
          hasFewSamples(summary) && "件数が少ない",
        ]
          .filter(Boolean)
          .join("・")
  return (
    <Link href={productLeadTimeHref(summary.product_id)} className="group block">
      {summary.days !== null && (
        <span
          className={cn(
            "tabular-nums underline-offset-4 group-hover:underline",
            estimated && "text-muted-foreground",
          )}
        >
          {estimated && "約"}
          {formatDays(summary.days)}
        </span>
      )}
      {note && <span className="block text-xs text-muted-foreground">{note}</span>}
    </Link>
  )
}

export default function ProductsPage() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const sortKey = (searchParams.get("sort") as SortKey) ?? "created_at"
  const page = Number(searchParams.get("page") ?? "1")
  const highlightId = Number(searchParams.get("highlight") ?? "") || null

  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false)
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false)
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false)
  const [isRoutingsDialogOpen, setIsRoutingsDialogOpen] = useState(false)
  const [isAliasHistoryDialogOpen, setIsAliasHistoryDialogOpen] = useState(false)
  const [isToggleActiveDialogOpen, setIsToggleActiveDialogOpen] = useState(false)
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null)
  const [toggleActiveTarget, setToggleActiveTarget] = useState<Product | null>(null)
  const [productName, setProductName] = useState("")
  const [productCode, setProductCode] = useState("")
  const [codeError, setCodeError] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  // 既定は有効な製品のみ表示。無効な製品は明示的にフィルタを切り替えたときだけ見える
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("active")

  const { data: products, isLoading, error } = useProducts()
  const [includesStock, setIncludesStock] = useState(false)
  const { data: leadTimes } = useProductLeadTimes(includesStock)
  const leadTimeByProduct = useMemo(
    () => new Map(leadTimes?.items.map((item) => [item.product_id, item])),
    [leadTimes],
  )
  const { data: currentMember } = useCurrentMember()
  const isAdmin =
    currentMember?.role === "president" || currentMember?.role === "platform_admin"
  const canMergeProducts =
    currentMember != null && PRODUCT_MERGE_ROLES.includes(currentMember.role)

  const updateMutation = useUpdateProduct()
  const deleteMutation = useDeleteProduct()
  const toggleActiveMutation = useToggleProductActive()

  const filteredProducts = useMemo(() => {
    if (!products) return []
    return products
      .filter((p) => {
        const { displayCode, displayName } = resolveProductDisplay(p)
        const q = searchQuery.toLowerCase()
        const matchesSearch =
          !q ||
          (displayCode?.toLowerCase().includes(q) ?? false) ||
          displayName.toLowerCase().includes(q)
        const matchesStatus =
          statusFilter === "all" ||
          (statusFilter === "active" && p.is_active) ||
          (statusFilter === "inactive" && !p.is_active) ||
          (statusFilter === "no_process" && !p.has_process)
        return matchesSearch && matchesStatus
      })
      .sort((a, b) => {
        if (sortKey === "created_at") return (a.created_at || "").localeCompare(b.created_at || "")
        if (sortKey === "product_code") return (a.code || "").localeCompare(b.code || "")
        return (a.name || "").localeCompare(b.name || "")
      })
  }, [products, searchQuery, statusFilter, sortKey])

  const pagedProducts = useMemo(() => {
    const offset = (page - 1) * PAGE_SIZE
    return filteredProducts.slice(offset, offset + PAGE_SIZE)
  }, [filteredProducts, page])

  // 検索語・状態フィルタが変わったら1ページ目に戻す（初回マウント時は除く）
  const isFirstFilterRender = useRef(true)
  useEffect(() => {
    if (isFirstFilterRender.current) {
      isFirstFilterRender.current = false
      return
    }
    if (page === 1) return
    const params = new URLSearchParams(searchParams.toString())
    params.set("page", "1")
    router.replace(`/master/products?${params.toString()}`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery, statusFilter])

  // highlight パラメータが指すページへ自動移動
  useEffect(() => {
    if (!highlightId || !filteredProducts.length) return
    const idx = filteredProducts.findIndex((p) => p.id === highlightId)
    if (idx === -1) return
    const targetPage = Math.floor(idx / PAGE_SIZE) + 1
    if (targetPage === page) return
    const params = new URLSearchParams(searchParams.toString())
    params.set("page", String(targetPage))
    router.replace(`/master/products?${params.toString()}`)
  }, [highlightId, filteredProducts, page, searchParams, router])

  // highlight 対象が無効な製品（既定フィルタでは非表示）なら、その行を見せるため
  // フィルタを「すべて」に切り替える。注文詳細などからの導線を成立させる
  useEffect(() => {
    if (!highlightId || !products) return
    const target = products.find((p) => p.id === highlightId)
    if (target && !target.is_active) setStatusFilter("all")
  }, [highlightId, products])

  // highlight 対象行へスクロール
  useEffect(() => {
    if (!highlightId) return
    const el = document.getElementById(`product-row-${highlightId}`)
    if (!el) return
    el.scrollIntoView({ behavior: "smooth", block: "center" })
  }, [highlightId, pagedProducts])

  const handleOpenCreateDialog = () => {
    setIsCreateDialogOpen(true)
  }

  const handleOpenEditDialog = (product: Product) => {
    setSelectedProduct(product)
    setProductName(product.name)
    setProductCode(product.code ?? "")
    setCodeError(null)
    setIsEditDialogOpen(true)
  }

  const handleOpenDeleteDialog = (product: Product) => {
    setSelectedProduct(product)
    setIsDeleteDialogOpen(true)
  }

  const handleOpenRoutingsDialog = (product: Product) => {
    setSelectedProduct(product)
    setIsRoutingsDialogOpen(true)
  }

  const handleOpenAliasHistoryDialog = (product: Product) => {
    setSelectedProduct(product)
    setIsAliasHistoryDialogOpen(true)
  }

  const handleOpenToggleActiveDialog = (product: Product) => {
    setToggleActiveTarget(product)
    setIsToggleActiveDialogOpen(true)
  }

  const handleConfirmToggleActive = async () => {
    if (!toggleActiveTarget) return
    try {
      await toggleActiveMutation.mutateAsync({
        id: toggleActiveTarget.id,
        is_active: !toggleActiveTarget.is_active,
      })
      toast.success(
        toggleActiveTarget.is_active
          ? `「${toggleActiveTarget.name}」を無効にしました`
          : `「${toggleActiveTarget.name}」を有効にしました`
      )
      setIsToggleActiveDialogOpen(false)
      setToggleActiveTarget(null)
    } catch {
      toast.error("状態の更新に失敗しました")
    }
  }

  const handleUpdate = async () => {
    if (!selectedProduct) return
    if (!productName.trim()) {
      toast.error("品名を入力してください")
      return
    }

    setCodeError(null)
    try {
      await updateMutation.mutateAsync({
        id: selectedProduct.id,
        data: {
          name: productName.trim(),
          // 空欄は null（図番クリア）で送る。空文字だと UNIQUE(tenant_id, code) で
          // 「図番未設定」が複数作れず更新が失敗しうる
          code: productCode.trim() || null,
        },
      })
      toast.success("製品を更新しました")
      setIsEditDialogOpen(false)
      setSelectedProduct(null)
    } catch (error) {
      const duplicate = duplicateProductCodeMessage(error)
      if (duplicate) setCodeError(duplicate)
      else toast.error("製品の更新に失敗しました")
      console.error(error)
    }
  }

  const handleDelete = async () => {
    if (!selectedProduct) return

    try {
      await deleteMutation.mutateAsync(selectedProduct.id)
      toast.success("製品を削除しました")
      setIsDeleteDialogOpen(false)
      setSelectedProduct(null)
    } catch (error) {
      toast.error("製品の削除に失敗しました")
      console.error(error)
    }
  }

  if (error) {
    return (
      <div className="py-10">
        <div className="text-red-500">
          エラーが発生しました: {error?.message || "不明なエラー"}
        </div>
      </div>
    )
  }

  return (
    <div className="py-10">
      <div className="mb-8 flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">製品マスタ</h1>
          <p className="text-muted-foreground">
            製品の一覧表示、作成、編集、削除を行います
          </p>
        </div>
        <div className="flex gap-2">
          {canMergeProducts && (
            <Button variant="outline" asChild>
              <Link href="/master/products/merge">
                <Merge className="mr-2 h-4 w-4" />
                重複の統合
              </Link>
            </Button>
          )}
          <Button onClick={handleOpenCreateDialog}>
            <Plus className="mr-2 h-4 w-4" />
            新規作成
          </Button>
        </div>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="図番・品名で検索..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9"
          />
        </div>
        <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v as StatusFilter)}>
          <SelectTrigger className="w-[120px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">すべて</SelectItem>
            <SelectItem value="active">有効</SelectItem>
            <SelectItem value="inactive">無効</SelectItem>
            <SelectItem value="no_process">工程未登録</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={sortKey}
          onValueChange={(v) => {
            const params = new URLSearchParams(searchParams.toString())
            params.set("sort", v)
            router.push(`?${params.toString()}`)
          }}
        >
          <SelectTrigger className="w-[160px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <LeadTimeStockSwitch checked={includesStock} onCheckedChange={setIncludesStock} />
      </div>

      {isLoading ? (
        <div className="text-center py-10">読み込み中...</div>
      ) : (
        <div className="rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>図番 / 品名</TableHead>
                <TableHead className="w-[140px]">完了までの日数</TableHead>
                <TableHead className="w-[140px]">8割が収まる日数</TableHead>
                <TableHead className="w-[110px]">工程</TableHead>
                <TableHead className="w-[100px]">状態</TableHead>
                <TableHead className="w-[50px]"></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {pagedProducts.length > 0 ? (
                pagedProducts.map((product) => {
                  const { displayCode, displayName } = resolveProductDisplay(product)
                  return (
                    <TableRow
                      key={product.id}
                      id={`product-row-${product.id}`}
                      className={cn(highlightId === product.id && "ring-2 ring-inset ring-primary bg-primary/5")}
                    >
                      <TableCell>
                        {/* 品名（name）は必須項目で製品を最も具体的に表す文字列のため主テキストで表示し、
                            図番（code）は任意項目（未設定あり）のため副次テキストにする */}
                        <div className="text-xs text-muted-foreground">
                          {displayCode ?? "図番未設定"}
                        </div>
                        <div className="text-sm font-medium">{displayName}</div>
                      </TableCell>
                      <TableCell>
                        <LeadTimeCell summary={leadTimeByProduct.get(product.id)} />
                      </TableCell>
                      <TableCell className="tabular-nums">
                        {formatDays(leadTimeByProduct.get(product.id)?.p80_days)}
                      </TableCell>
                      <TableCell>
                        {!product.has_process ? (
                          <div className="flex items-center gap-2">
                            <AlertTriangle className="h-3 w-3 text-orange-500" />
                            <span className="text-sm text-orange-500">未登録</span>
                          </div>
                        ) : product.has_unconfirmed_process ? (
                          <div className="flex items-center gap-2">
                            <AlertTriangle className="h-3 w-3 text-amber-500" />
                            <span className="text-sm text-amber-500">未確定あり</span>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2">
                            <Circle className="h-2 w-2 fill-current text-green-500" />
                            <span className="text-sm">確定済み</span>
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <Circle
                            className={`h-2 w-2 fill-current ${
                              product.is_active ? "text-green-500" : "text-gray-400"
                            }`}
                          />
                          <span className="text-sm">
                            {product.is_active ? "有効" : "無効"}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon-sm">
                              <MoreHorizontal className="h-4 w-4" />
                              <span className="sr-only">操作メニュー</span>
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onClick={() => handleOpenEditDialog(product)}>
                              編集
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => handleOpenRoutingsDialog(product)}>
                              工程管理
                            </DropdownMenuItem>
                            <DropdownMenuItem asChild>
                              <Link href={productLeadTimeHref(product.id)}>完了までの日数</Link>
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => handleOpenAliasHistoryDialog(product)}>
                              表記ゆれ履歴
                            </DropdownMenuItem>
                            {isAdmin && (
                              <DropdownMenuItem onClick={() => handleOpenToggleActiveDialog(product)}>
                                {product.is_active ? "無効化" : "有効化"}
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              className="text-destructive"
                              onClick={() => handleOpenDeleteDialog(product)}
                            >
                              削除
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  )
                })
              ) : (
                <TableRow>
                  <TableCell colSpan={6} className="text-center py-10">
                    {products && products.length === 0
                      ? "製品がありません"
                      : "条件に一致する製品がありません"}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      <MasterPagination totalCount={filteredProducts.length} pageSize={PAGE_SIZE} />

      {/* 作成ダイアログ */}
      <CreateProductDialog
        open={isCreateDialogOpen}
        onOpenChange={setIsCreateDialogOpen}
        onCreated={() => {
          toast.success("製品を作成しました")
        }}
      />

      {/* 編集ダイアログ */}
      <Dialog open={isEditDialogOpen} onOpenChange={setIsEditDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>製品の編集</DialogTitle>
            <DialogDescription>
              製品情報を編集します。変更したい項目を修正してください。
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <Label htmlFor="edit-code">図番（任意）</Label>
              <Input
                id="edit-code"
                value={productCode}
                onChange={(e) => {
                  setProductCode(e.target.value)
                  setCodeError(null)
                }}
                placeholder="例: A-001"
                aria-invalid={codeError ? true : undefined}
                aria-describedby={codeError ? "edit-code-error" : undefined}
              />
              {codeError && (
                <p id="edit-code-error" role="alert" className="text-sm text-destructive">
                  {codeError}
                </p>
              )}
            </div>
            <div className="grid gap-2">
              <Label htmlFor="edit-name">品名 *</Label>
              <Input
                id="edit-name"
                value={productName}
                onChange={(e) => setProductName(e.target.value)}
                placeholder="例: 製品A"
              />
            </div>
            <SimilarProductsWarning
              name={productName}
              excludeId={selectedProduct?.id ?? null}
              originalName={selectedProduct?.name}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsEditDialogOpen(false)}>
              キャンセル
            </Button>
            <Button onClick={handleUpdate} disabled={updateMutation.isPending}>
              {updateMutation.isPending ? "更新中..." : "更新"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 削除確認ダイアログ */}
      <Dialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>製品の削除</DialogTitle>
            <DialogDescription>
              本当に「{selectedProduct?.code || selectedProduct?.name}」を削除しますか？
              この操作は取り消せません。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsDeleteDialogOpen(false)}>
              キャンセル
            </Button>
            <Button
              variant="destructive"
              onClick={handleDelete}
              disabled={deleteMutation.isPending}
            >
              {deleteMutation.isPending ? "削除中..." : "削除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 有効/無効切り替え確認ダイアログ */}
      <Dialog open={isToggleActiveDialogOpen} onOpenChange={setIsToggleActiveDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {toggleActiveTarget?.is_active ? "無効化の確認" : "有効化の確認"}
            </DialogTitle>
            <DialogDescription asChild>
              <div>
                <p>
                  「{[toggleActiveTarget?.code, toggleActiveTarget?.name].filter(Boolean).join("（") + (toggleActiveTarget?.name ? "）" : "")}」を
                  {toggleActiveTarget?.is_active ? "無効化" : "有効化"}しますか？
                </p>
                {toggleActiveTarget?.is_active && (
                  <>
                    <p className="mt-2">無効化すると新規受注時の製品選択に表示されなくなります。</p>
                    <p>既存の受注・生産計画には影響しません。</p>
                  </>
                )}
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setIsToggleActiveDialogOpen(false)
                setToggleActiveTarget(null)
              }}
            >
              キャンセル
            </Button>
            <Button
              variant={toggleActiveTarget?.is_active ? "destructive" : "default"}
              onClick={handleConfirmToggleActive}
              disabled={toggleActiveMutation.isPending}
            >
              {toggleActiveMutation.isPending
                ? "処理中..."
                : toggleActiveTarget?.is_active ? "無効化する" : "有効化する"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 工程管理ダイアログ */}
      <ProductRoutingsDialog
        product={selectedProduct}
        open={isRoutingsDialogOpen}
        onOpenChange={setIsRoutingsDialogOpen}
      />

      {/* 表記ゆれ履歴ダイアログ */}
      <ProductNameAliasHistoryDialog
        product={selectedProduct}
        open={isAliasHistoryDialogOpen}
        onOpenChange={setIsAliasHistoryDialogOpen}
      />
    </div>
  )
}

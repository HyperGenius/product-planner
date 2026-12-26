"use client"

import type { ReactNode } from "react"
import { MasterPagination } from "@/components/master-pagination"
import { ScrollTable } from "@/components/scroll-table"
import { TableHead, TableRow } from "@/components/ui/table"
import { getDeadlineColumnLabel, type StatusFilter } from "@/lib/order-utils"

interface OrdersTableProps {
  isLoading: boolean
  /** 列見出しの行（`<TableRow>`）。行（children）の列と揃える */
  header: ReactNode
  /** 表示する行の数。0 なら表の代わりに emptyState を出す */
  rowCount: number
  /** 該当する注文が無いときの表示 */
  emptyState: ReactNode
  /** ページングの対象件数（絞り込み後の全件数）。pageSize と合わせて省略するとページングを出さない */
  totalCount?: number
  /** 1ページの件数。ページは URL の `?page=` で持つので、1画面に表を複数並べるときは省略する */
  pageSize?: number
  /**
   * 親の縦 flex（`ListPageLayout` の本文）の残りの高さを使うか。省略時は外枠を移していない画面向けに
   * 画面の高さからの当て推量（`max-h-[calc(100vh-20rem)]`）で上限を決める（Issue #671）
   */
  fill?: boolean
  /** 行（`OrderTableRow` 等） */
  children: ReactNode
}

/** `fill` しない画面の枠の上限。見出し・絞り込みの高さを当て推量している */
const LEGACY_MAX_HEIGHT_CLASS = "max-h-[calc(100vh-20rem)]"

/** 注文の表の外枠（読み込み中・空状態・スクロール領域・ページング。Issue #554。枠は `ScrollTable`、Issue #671） */
export function OrdersTable({
  isLoading,
  header,
  rowCount,
  emptyState,
  totalCount,
  pageSize,
  fill = false,
  children,
}: OrdersTableProps) {
  return (
    <>
      <ScrollTable
        isLoading={isLoading}
        rowCount={rowCount}
        emptyState={emptyState}
        header={header}
        className={fill ? undefined : LEGACY_MAX_HEIGHT_CLASS}
      >
        {children}
      </ScrollTable>

      {totalCount !== undefined && pageSize !== undefined && (
        <MasterPagination totalCount={totalCount} pageSize={pageSize} />
      )}
    </>
  )
}

/**
 * `OrderTableHeaderRow` の列数（選択・操作の列を出すとき）。行の間に見出し行（`colSpan`）を挟むときに使う。
 * 列を増減したらここも合わせる
 */
export const ORDER_TABLE_COLUMN_COUNT = 8

interface OrderTableHeaderRowProps {
  /** 納期カラムの見出し（「シミュ納期」/「確定納期」）の出し分けに使う */
  statusFilter: StatusFilter
  /** 選択列の見出し（全選択のチェックボックス等） */
  selectAll?: ReactNode
  /** 選択・操作の列を出すか。行の `OrderTableRow` と同じ値を渡す（Issue #558） */
  showActionColumns?: boolean
}

/** `OrderTableRow` の列に対応する見出しの行 */
export function OrderTableHeaderRow({
  statusFilter,
  selectAll,
  showActionColumns = true,
}: OrderTableHeaderRowProps) {
  // 縦向きタブレットの幅では、列の最小幅を保って表の枠の中で横にスクロールさせる（1文字ずつ折り返さないように。Issue #833）
  return (
    <TableRow>
      {showActionColumns && (
        <TableHead className="w-10">
          <div className="flex items-center justify-center">{selectAll}</div>
        </TableHead>
      )}
      <TableHead className="max-lg:min-w-24 max-lg:whitespace-nowrap">
        <div className="flex flex-col leading-tight">
          <span>注文番号</span>
          <span className="text-xs font-normal text-muted-foreground">顧客注番</span>
        </div>
      </TableHead>
      <TableHead className="max-lg:min-w-36">製品</TableHead>
      <TableHead className="max-lg:min-w-24">通称</TableHead>
      <TableHead className="text-right">数量</TableHead>
      <TableHead className="max-lg:whitespace-nowrap">
        <div className="flex flex-col leading-tight">
          <span>希望納期</span>
          <span className="text-xs font-normal text-muted-foreground">
            {getDeadlineColumnLabel(statusFilter)}
          </span>
        </div>
      </TableHead>
      <TableHead className="max-lg:whitespace-nowrap text-foreground">ステータス</TableHead>
      {showActionColumns && <TableHead className="text-right text-foreground">操作</TableHead>}
    </TableRow>
  )
}

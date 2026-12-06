"use client"

import { useRef, useState } from "react"
import Link from "next/link"
import { ChevronLeft, Upload } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { TableCell, TableHead, TableRow } from "@/components/ui/table"
import { ListPageLayout } from "@/components/layout/list-page-layout"
import { ShipmentImportHelp } from "@/components/orders/shipping/shipment-data-help"
import { ScrollTable } from "@/components/scroll-table"
import { useShipmentFiles, useUploadShipmentFile } from "@/hooks/use-shipment-files"
import { useCurrentMember } from "@/hooks/use-tenant-members"
import { formatDateTimeShort } from "@/lib/order-utils"
import { formatFileSize, validateShipmentFile } from "@/lib/shipment-file-utils"
import { describeShipmentFileParse, formatShipmentPeriod } from "@/lib/shipment-utils"
import { SHIPPING_HUB_HREF } from "@/lib/shipping-review-utils"
import { cn } from "@/lib/utils"
import {
  SHIPMENT_FILE_EXTENSIONS,
  SHIPMENT_FILE_UPLOAD_ROLES,
  type ShipmentFileItem,
} from "@/types/shipment-file"

const SOURCE_LABELS = { agent: "共有フォルダ", web: "アップロード" } as const

const PARSE_TONE_CLASS = {
  muted: "text-muted-foreground",
  ok: "text-foreground",
  warn: "text-amber-700",
  error: "text-red-600",
} as const

/**
 * 弥生販売のエクスポートの取り込み状況とアップロード（Issue #662 / #667）
 * URL: /orders/shipping/import（#737 で送品の消し込みのハブの配下へ移した。取り込みの経路・解析の説明は `ShipmentImportHelp`）
 *
 * 取り込みの本線は、事務PCが共有フォルダへ書き出したファイルを日報エージェント端末が回収する経路。
 * ここは最終取り込み日時・ファイルごとの解析結果（期間・明細の件数・エラー）の確認と、
 * 共有フォルダが使えないときの予備のアップロード。解析は cron が行う（アップロード直後は「解析待ち」）
 */
export default function ShipmentImportPage() {
  const { data, isLoading, isError } = useShipmentFiles()
  const { data: currentMember } = useCurrentMember()
  const upload = useUploadShipmentFile()
  const inputRef = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)

  const role = currentMember?.role ?? null
  const canUpload = role !== null && (SHIPMENT_FILE_UPLOAD_ROLES as readonly string[]).includes(role)
  const lastLabel = formatDateTimeShort(data?.last_received_at)

  const handleSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    const reason = validateShipmentFile(file)
    setError(reason)
    if (reason) return
    upload.mutate(file, {
      onSuccess: (result) =>
        toast.success(
          result.status === "stored"
            ? "取り込みました"
            : "同じ内容のファイルは取り込み済みです",
        ),
      onError: () => toast.error("アップロードに失敗しました"),
    })
  }

  return (
    <ListPageLayout
      back={
        <Link
          href={SHIPPING_HUB_HREF}
          className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground"
        >
          <ChevronLeft className="h-4 w-4" />
          送品の消し込み
        </Link>
      }
      title="弥生の取り込み"
      description="弥生販売からエクスポートした「得意先別売上明細表」のファイルの取り込み状況です"
      help={<ShipmentImportHelp />}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm">
          最終取り込み:{" "}
          <span className="font-medium">
            {isLoading ? "確認中…" : isError ? "取得できませんでした" : (lastLabel ?? "未取り込み")}
          </span>
        </p>
        {canUpload && (
          <div>
            <input
              ref={inputRef}
              type="file"
              accept={SHIPMENT_FILE_EXTENSIONS.join(",")}
              className="hidden"
              aria-label="売上伝票のファイルを選択"
              onChange={handleSelect}
            />
            <Button onClick={() => inputRef.current?.click()} disabled={upload.isPending}>
              <Upload className="mr-2 h-4 w-4" />
              {upload.isPending ? "アップロード中…" : "ファイルをアップロード"}
            </Button>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}

      <ScrollTable
        isLoading={isLoading}
        isError={isError}
        rowCount={data?.files.length ?? 0}
        emptyState="まだ取り込まれたファイルはありません"
        header={
          <TableRow>
            <TableHead>ファイル名</TableHead>
            <TableHead>取り込み経路</TableHead>
            <TableHead>サイズ</TableHead>
            <TableHead>取り込み日時</TableHead>
            <TableHead>期間</TableHead>
            <TableHead>解析の結果</TableHead>
          </TableRow>
        }
      >
        {data?.files.map((file) => (
          <TableRow key={file.id}>
            <TableCell className="font-medium">{file.file_name}</TableCell>
            <TableCell>
              <Badge variant="outline">{SOURCE_LABELS[file.source]}</Badge>
            </TableCell>
            <TableCell>{formatFileSize(file.size_bytes)}</TableCell>
            <TableCell>{formatDateTimeShort(file.received_at) ?? "－"}</TableCell>
            <TableCell>{formatShipmentPeriod(file) ?? "－"}</TableCell>
            <TableCell>
              <ParseResult file={file} />
            </TableCell>
          </TableRow>
        ))}
      </ScrollTable>
    </ListPageLayout>
  )
}

function ParseResult({ file }: { file: ShipmentFileItem }) {
  const { label, tone } = describeShipmentFileParse(file)
  return <span className={cn("text-sm", PARSE_TONE_CLASS[tone])}>{label}</span>
}

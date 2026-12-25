import type { ReactNode } from "react"
import type { InspectionLotDifference, InspectionSheetRow } from "@/types/daily-report-inspection-lots"

/** 日付のみの文字列（YYYY-MM-DD）を M/D にする */
function formatDay(day: string | null): string {
  if (!day) return "日付なし"
  const [, month, date] = day.split("-")
  return `${Number(month)}/${Number(date)}`
}

function formatDifference(value: number): string {
  return `${value > 0 ? "+" : "−"}${Math.abs(value).toLocaleString()}個`
}

/** 自動検査機と外観検査の数が合わないロットの一覧（Issue #820）。Excel の行を探せるようシート名と行番号を添える */
export function InspectionLotList({ lots }: { lots: InspectionLotDifference[] }) {
  if (lots.length === 0) {
    return (
      <div className="rounded-lg border bg-card p-8 text-center text-sm text-muted-foreground">
        数が合わないロットはありません
      </div>
    )
  }
  return (
    <div className="overflow-x-auto rounded-lg border bg-card">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            <th scope="col" className="px-3 py-2 font-medium">
              ロット
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              自動検査機の良品数
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              外観検査の検査数
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              差
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {lots.map((lot) => (
            <tr
              key={lot.visual_rows.map((r) => `${r.sheet_name}:${r.row_no}`).join("|")}
              className="align-top"
            >
              <th scope="row" className="px-3 py-2 text-left font-normal">
                <span className="font-semibold">{lot.lot}</span>
                <span className="block text-xs text-muted-foreground">
                  {[lot.product, lot.homeworker].filter(Boolean).join(" ・ ")}
                </span>
              </th>
              <QuantityCell qty={lot.auto_good_qty} day={lot.auto_date} rows={lot.auto_rows} />
              <QuantityCell qty={lot.visual_qty} day={lot.visual_date} rows={lot.visual_rows} />
              <td className="whitespace-nowrap px-3 py-2 text-right font-semibold tabular-nums text-amber-700">
                {formatDifference(lot.difference)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function QuantityCell({
  qty,
  day,
  rows,
}: {
  qty: number
  day: string | null
  rows: InspectionSheetRow[]
}): ReactNode {
  return (
    <td className="px-3 py-2 tabular-nums">
      {qty.toLocaleString()}個
      <span className="ml-2 text-xs text-muted-foreground">{formatDay(day)}</span>
      {rows.map((row) => (
        <span
          key={`${row.sheet_name}:${row.row_no}`}
          className="block text-xs text-muted-foreground"
        >
          {row.sheet_name} {row.row_no}行目
        </span>
      ))}
    </td>
  )
}

/**
 * 自動検査機と外観検査の数が合わないロットの型 (Issue #820)。
 * Backend の `app/models/daily_report_inspection_lots.py` と一致させること。
 */

/** 日報のどの行か */
export interface InspectionSheetRow {
  sheet_name: string
  /** Excel の行番号 */
  row_no: number
}

export interface InspectionLotDifference {
  lot: string
  /** 日報の表記（品番） */
  product: string | null
  /** null は内職者の欄が空のロット（機械で加工した分） */
  homeworker: string | null
  auto_date: string | null
  visual_date: string
  /** 自動検査機の良品数（投入数 − 不良数） */
  auto_good_qty: number
  /** 外観検査の検査数 */
  visual_qty: number
  /** visual_qty − auto_good_qty */
  difference: number
  auto_rows: InspectionSheetRow[]
  visual_rows: InspectionSheetRow[]
}

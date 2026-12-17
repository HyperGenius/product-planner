import type { ProductForecastMark } from "@/types/daily-report-progress"

/**
 * 日報の実績の③「受注の無い製造を確かめる」の行き先（Issue #740 / #741、Epic #739）。
 * Backend の `app/models/daily_report_unordered.py` と揃える
 */

/** 実績の行き先（次にやること）。`ref_*` は確かめなくてよい実績（参考） */
export type UnorderedDestination =
  | "fix_report"
  | "ref_shipped"
  | "ref_stock"
  | "allocate_later"
  | "allocate_other"
  | "approve"
  | "ref_spare"
  | "register"
  /** ①の「受注以外の生産」で登録した製品の、受注を起票するはずだった行（参考。Issue #794） */
  | "ref_non_order"

/**
 * 「受注を起票する」の行で確かめた結果（Issue #745）。
 * spare: 予備として残す（受注数を超えて作った行） / speculative: 見込みで作った（受注の無い製品の行）
 */
export type UnorderedReviewKind = "spare" | "speculative"

/** 確かめた結果の記録（Issue #745） */
export interface UnorderedReviewRecord {
  id: string
  kind: UnorderedReviewKind
  /** 記録したときの行の数量（すべての期間の実績での、工程のうち一番多い数） */
  qty: number
  /** タイムスタンプ（ISO 8601） */
  recorded_at: string
}

export interface UnorderedProcess {
  /** マスタの工程名 */
  process_name: string
  row_count: number
  qty: number
}

/** 引き当てられる受注の工程（日報で追う工程だけ） */
export interface CandidateOrderProcess {
  process_name: string
  good_qty: number
  /** 受注数 − 良品数（0未満は0） */
  remaining: number
}

export interface UnorderedCandidateOrder {
  id: number
  order_number: string | null
  product_name: string | null
  product_code: string | null
  customer_id: number | null
  /** 顧客の通称（無ければ名称） */
  customer_name: string | null
  /** 日付のみ（"YYYY-MM-DD"、JST の暦日） */
  order_date: string | null
  desired_deadline: string | null
  quantity: number
  /** 工程ルートの順 */
  processes: CandidateOrderProcess[]
}

/** (製品, 日報の顧客先, 行き先) ごとのまとまり。同じ製品の工程違いは1つにまとまる */
export interface UnorderedGroup {
  product_id: number
  product_name: string | null
  product_code: string | null
  /** 日報の顧客先（照合できた顧客）。照合できていない実績は null で1つにまとめる */
  customer_id: number | null
  /** 顧客の通称（無ければ名称） */
  customer_name: string | null
  destination: UnorderedDestination
  row_count: number
  /** 行の数量。工程の合計ではなく最大の工程の数 */
  qty: number
  /** 日付のみ（"YYYY-MM-DD"） */
  first_work_date: string | null
  last_work_date: string | null
  /** 工程ごとの行数・数量（工程ルートの順） */
  processes: UnorderedProcess[]
  /** 日報の表記（品名・顧客先。重複を除く） */
  product_raws: string[]
  customer_raws: string[]
  /** 日報の顧客先と同じ顧客のその製品の確定済み・生産中の受注の件数・受注数の合計 */
  open_order_count: number
  open_order_quantity: number
  /** その製品の出荷済み・完了の受注の最後の出荷日（日付のみ） */
  last_shipped_on: string | null
  /** allocate_later / allocate_other のとき、引き当てられる受注（希望納期の早い順。それ以外は空） */
  candidate_orders: UnorderedCandidateOrder[]
  /** register のとき、その製品のまだ受注になっていない内示（それ以外は空） */
  forecasts: ProductForecastMark[]
  /**
   * register のとき、その行で確かめた結果の記録（Issue #745）。`items` では記録した後に数量が増えた行、
   * `reviewed` では今の数量が記録した数量以下の行に付く
   */
  review: UnorderedReviewRecord | null
}

/** ③から引き当てた行き先 */
export type UnorderedAssignmentDestination = Extract<
  UnorderedDestination,
  "allocate_later" | "allocate_other"
>

/**
 * ③からの引き当ての状態（Issue #742）。
 * pending: 引き当てた後、まだ反映されていない / applied: 反映済み /
 * cancel_pending: 反映済みの引き当てを取り消し、まだ反映されていない
 */
export type UnorderedAssignmentStatus = "pending" | "applied" | "cancel_pending"

export interface UnorderedAssignmentProcess {
  process_name: string
  /** 足した数 */
  qty: number
  /** 足す前の (受注, 工程) の引き当ての数 */
  previous_qty: number
}

/** ③から受注に引き当てた実績（「引き当てた・確かめた実績」の1行。Issue #742） */
export interface UnorderedAssignment {
  id: string
  order_id: number
  /** 引き当て先の受注（取り消し等で読めなければ null） */
  order: UnorderedCandidateOrder | null
  product_id: number | null
  product_name: string | null
  product_code: string | null
  /** 引き当てた③の行の日報の顧客先（照合できた顧客） */
  customer_id: number | null
  customer_name: string | null
  destination: UnorderedAssignmentDestination
  /** 引き当てたときの③の行の日報の表記・加工日の範囲（日付のみ）・行数 */
  product_raws: string[]
  customer_raws: string[]
  first_work_date: string | null
  last_work_date: string | null
  row_count: number
  /** 工程ごとに足した数（工程ルートの順） */
  processes: UnorderedAssignmentProcess[]
  /** 工程のうち一番多い数 */
  qty: number
  status: UnorderedAssignmentStatus
  /** タイムスタンプ（ISO 8601） */
  created_at: string
  canceled_at: string | null
  /** 引き当て先を変えられる受注（希望納期の早い順） */
  retarget_orders: UnorderedCandidateOrder[]
}

/** GET /daily-reports/unordered */
export interface DailyReportUnordered {
  /** 割り付けの最終計算日時。一度も計算していなければ null */
  computed_at: string | null
  /** 加工日の絞り込みの開始日。すべての期間なら null */
  since: string | null
  /** 数量の多い順。反映待ちの引き当ての分は差し引いてある */
  items: UnorderedGroup[]
  /** ③からの引き当て（反映待ち・直近7日。引き当てた日時の新しい順） */
  assignments: UnorderedAssignment[]
  /** 確かめた結果を記録し、今の数量が記録した数量以下の「受注を起票する」の行（Issue #745）。③の件数に数えない */
  reviewed: UnorderedGroup[]
  /** ①の「受注以外の生産」で登録した製品の印（Issue #794）。`ref_non_order` の行の取り消しに使う */
  non_order_marks: NonOrderMark[]
}

/** 受注以外の生産の印（Issue #794） */
export interface NonOrderMark {
  id: string
  product_id: number
}

/** POST /daily-reports/unordered/assignments。引き当てる数はサーバーが求める */
export interface UnorderedAssignmentInput {
  order_id: number
  product_id: number
  customer_id: number | null
  destination: UnorderedAssignmentDestination
}

/** POST /daily-reports/unordered/assignments（・retarget・DELETE）の結果 */
export interface UnorderedAssignmentResult {
  id: string
  order_id: number
  processes: UnorderedAssignmentProcess[]
}

/** POST /daily-reports/unordered/reviews。数量はサーバーが求める（Issue #745） */
export interface UnorderedReviewInput {
  product_id: number
  customer_id: number | null
  kind: UnorderedReviewKind
}

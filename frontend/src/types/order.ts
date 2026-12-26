/** 納期リスクへの対応状況（Issue #803） */
export type DeadlineRiskResponse = 'customer_negotiating' | 'acknowledged'

/** 受注種別（Issue #493）。`repair` は修理・メンテナンス・洗浄など製品を持たない作業依頼 */
export type OrderType = 'production' | 'repair'

/**
 * 注文のデータ型
 */
export interface Order {
  id: number
  /**
   * 受注種別。`repair`（修理）は製品・工程・設備を持たず、実施開始日（scheduling_start_date）と
   * 完了予定日（simulated_deadline）を受注担当者が入力する。作成後は変更できない（Issue #493）。
   * API は常に返すが、既存のテストフィクスチャが持たないため optional にしている（未指定は生産として扱う）。
   * `repair` は修理のほかメンテナンス・洗浄など、製品を持たない作業依頼の注文も含む（Issue #494）
   */
  order_type?: OrderType
  /** 件名・作業内容のフリーテキスト（修理で使う。Issue #493） */
  work_description?: string | null
  order_no: string | null
  /** 顧客側の注文番号／注文No.（Issue #366。観察用・社内採番の order_no とは別物） */
  customer_order_no?: string | null
  product_id: number | null
  extracted_product_name?: string | null
  customer_id?: number
  /**
   * 数量。メール起票（source_type='email'）で数量を抽出できなかった場合は `null`（0 ではない）で
   * 保存され、担当者が後から確認する運用（migration 20260618000000_gmail_intake_v2.sql で
   * NOT NULL を解除）。この状態の受注は基本的に status='draft'。表示側は null セーフに扱うこと（Issue #414）
   */
  quantity: number | null
  desired_deadline?: string // 日付のみ (YYYY-MM-DD)、時刻情報は持たない
  confirmed_deadline?: string // 承認確定時に算出される完成予定日 (YYYY-MM-DD)。承認前は未設定
  /**
   * `POST /orders/{id}/simulate` が算出した完成見込み日 (YYYY-MM-DD)。承認前の「シミュ納期」表示に使う。
   * product_id / quantity / desired_deadline / scheduling_start_date の編集で is_scheduled とともにクリアされる（Issue #394）
   */
  simulated_deadline?: string
  /** 製造完了日（YYYY-MM-DD）。日報の外観検査の最後の実績日で、送品日とは別物。推定値（Issue #823） */
  manufactured_on?: string | null
  /** 受注起票日（システムに受注が登録された日時）。作業開始日とは別物（Issue #372） */
  order_date?: string | null
  /** 作業開始日（工場が着手する日、YYYY-MM-DD）。未設定なら実行日時から着手。過去日は president / platform_admin のみ設定可（Issue #372） */
  scheduling_start_date?: string | null
  /**
   * 作業開始日がシステムによる自動補完（処理日 JST の翌日）なら true。cron の自動起票・
   * 作業開始日未設定でのシミュ実行時に立ち、手動設定で false に戻る。承認時に過去日なら
   * 承認日の翌日へ繰り上げる対象（Issue #477）
   */
  scheduling_start_date_auto?: boolean
  status: 'draft' | 'pending_approval' | 'confirmed' | 'in_progress' | 'manufactured' | 'shipped' | 'completed' | 'canceled'
  /** 承認依頼を送信した日時 (ISO 8601 / timestamptz)。pending_approval 以外・既存データでは未設定（Issue #402） */
  approval_requested_at?: string | null
  /** 承認依頼者の auth.users.id（非正規化。Issue #402） */
  approval_requested_by?: string | null
  /** 承認依頼者の表示名（profiles.full_name、なければ email）。不明時は null（Issue #402） */
  approval_requested_by_name?: string | null
  /** 承認確定（confirm 操作）を行った日時 (ISO 8601 / timestamptz)。承認前・既存データでは未設定 */
  confirmed_at?: string | null
  rejection_reason?: string | null
  /**
   * 社長ダッシュボードの「納期に間に合わない注文」への対応状況（Issue #803）。`orders.status` とは別の軸。
   * `customer_negotiating` = 顧客と調整中、`acknowledged` = 確認済み。null / 未設定 = 未対応
   */
  deadline_risk_response?: DeadlineRiskResponse | null
  /** 対応状況を最後に変えた日時 (ISO 8601 / timestamptz) */
  deadline_risk_responded_at?: string | null
  customer_certainty: 'confirmed' | 'forecast' | 'forecast_tentative' | null
  is_scheduled: boolean
  has_no_routings?: boolean
  has_unconfirmed_routings?: boolean
  source_type: 'manual' | 'email'
  source_raw?: string
  source_attachment_id?: string | null
  tenant_id: string
  created_at: string | null
  updated_at: string | null
}

/**
 * 注文作成時のデータ型
 */
export interface OrderCreate {
  order_no?: string
  /** 修理（`order_type: 'repair'`）では送らない（送ると 422 `repair_order_product_not_allowed`） */
  product_id?: number
  customer_id?: number
  /** 修理では送らない */
  quantity?: number
  desired_deadline?: string
  /** 作業開始日 (YYYY-MM-DD)。null で解除。過去日は president / platform_admin のみ（Issue #372）。修理では実施開始日 */
  scheduling_start_date?: string | null
  /** 受注種別。省略時は生産。作成後は生産の下書き→修理等への変更（`convert-to-repair`、Issue #568）だけができる */
  order_type?: OrderType
  /** 件名・作業内容（修理で使う） */
  work_description?: string
  /** 承認前の完了予定日 (YYYY-MM-DD)。修理でのみ受け付ける（生産はシミュレーションで算出） */
  simulated_deadline?: string
}

/**
 * 生産の下書きを修理等へ変更するときのデータ型（`POST /orders/{id}/convert-to-repair`、Issue #568）。
 * 修理等の編集ダイアログと同じ項目を送り、入力値で置き換える（空欄は `null` で消す）
 */
export interface OrderConvertToRepair {
  order_no: string | null
  customer_id: number | null
  desired_deadline: string | null
  work_description: string
  scheduling_start_date: string | null
  simulated_deadline: string | null
}

/**
 * 注文更新時のデータ型
 *
 * PATCH は送ったキーだけを更新するので、空欄に戻す項目は `null` を送る
 * （`undefined` は JSON からキーごと落ちて更新されない。Issue #518）。
 * 受注番号・希望納期・顧客はいずれも任意項目で、空に戻すと「情報不足」
 * （`incomplete`）扱いの下書きに戻る（Issue #518。元々メール起票の下書き等で
 * これらが未設定の受注は存在するため、既存の運用と整合する）
 */
export interface OrderUpdate {
  order_no?: string | null
  product_id?: number
  customer_id?: number | null
  quantity?: number
  desired_deadline?: string | null
  /** 作業開始日 (YYYY-MM-DD)。null で解除。過去日は president / platform_admin のみ（Issue #372） */
  scheduling_start_date?: string | null
  /** 件名・作業内容（修理のみ。空欄に戻すときは null。Issue #494） */
  work_description?: string | null
  /** 承認前の完了予定日（修理のみ。空欄に戻すときは null。Issue #494） */
  simulated_deadline?: string | null
}

/**
 * 手動メール起票（Issue #358）の1明細
 * 顧客・本文・添付は全明細で共有し、明細ごとに品番・数量・納期を持つ（分納対応）
 */
export interface ManualEmailIntakeLineItem {
  product_id?: number
  quantity: number
  desired_deadline?: string
  extracted_product_name?: string
  /** 顧客側の注文番号／注文No.（Issue #366。Backend は str | None）*/
  customer_order_no?: string | null
}

/**
 * 手動メール起票リクエスト（multipart の payload フィールドに JSON で渡す）
 */
export interface ManualEmailIntakeRequest {
  order_no?: string
  customer_id?: number
  customer_certainty?: 'confirmed' | 'forecast' | 'forecast_tentative'
  source_raw?: string
  line_items: ManualEmailIntakeLineItem[]
}

/**
 * 手動メール起票のレスポンス
 */
export interface ManualEmailIntakeResponse {
  staging_attachment_id: string
  created_orders: Order[]
}

/**
 * 注文シミュレーション要求のデータ型
 */
export interface OrderSimulateRequest {
  product_id: number
  quantity: number
  desired_deadline?: string
  standalone?: boolean
  /** 作業開始日 (YYYY-MM-DD)。未指定なら実行日時から着手。過去日は president / platform_admin のみ（Issue #372） */
  scheduling_start_date?: string
}

/**
 * 工程スケジュール（シミュレーション結果の一部）
 */
export interface ProcessSchedule {
  process_name: string
  start_time: string // ISO 8601形式
  end_time: string // ISO 8601形式
  equipment_name?: string
}

/**
 * 注文シミュレーション結果のデータ型
 * routing_status が "no_routing" の場合、calculated_deadline / is_feasible は null
 */
export interface OrderSimulateResponse {
  routing_status?: "no_routing" | "unconfirmed"
  calculated_deadline: string | null // ISO 8601形式
  is_feasible: boolean | null // 希望納期に間に合うか
  process_schedules: ProcessSchedule[]
}

/**
 * 一括シミュレーション結果の1件分
 */
export interface BulkSimulateResult {
  orderId: number
  orderNo: string
  desiredDeadline?: string // ユーザー希望納期 (ISO 8601形式)
  result: OrderSimulateResponse | null // null = シミュレーション失敗
}

/**
 * 注文分割時の1明細分のデータ型
 */
export interface OrderSplitLineItem {
  product_id: number
  quantity: number
  desired_deadline: string
  customer_id?: number
  customer_certainty?: 'confirmed' | 'forecast' | 'forecast_tentative'
  extracted_product_name?: string
}

/**
 * 注文分割リクエストのデータ型
 */
export interface OrderSplitRequest {
  line_items: OrderSplitLineItem[]
}

/**
 * 注文分割結果のデータ型
 */
export interface OrderSplitResponse {
  original_order_id: number
  created_orders: Order[]
}

/**
 * 重複起票（`errorCode === "duplicate_order"`）時にバックエンドが返す衝突先レコードの識別情報。
 * 生の DB 制約名・例外文言は含まない（Issue #415 PR2）
 */
export interface ConflictingOrder {
  id: number
  order_no: string | null
  customer_name: string | null
  product_name: string | null
  quantity: number | null
  deadline_date: string | null
  status: Order['status']
}

/**
 * 一括承認結果の1件分
 */
export interface OrderBulkApproveResultItem {
  order_id: number
  status: 'confirmed' | 'error'
  detail?: unknown
}

/**
 * 一括承認結果のデータ型
 */
export interface OrderBulkApproveResponse {
  results: OrderBulkApproveResultItem[]
}

/**
 * 納期超過の下書き受注を一括で送品済みにした結果のデータ型（Issue #367）
 */
export interface ShipOverdueDraftsResponse {
  shipped_count: number
  order_ids: number[]
}

/**
 * 承認ワークフロー監査ログのデータ型（iso_officer / president / platform_admin のみ閲覧可）
 */
export interface OrderApprovalLog {
  id: string
  order_id: number
  order_number: string | null
  action:
    | 'request_approval'
    | 'approve'
    | 'reject'
    | 'withdraw'
    | 'ship_without_routing'
    | 'convert_to_repair'
  actor_user_id: string
  actor_full_name: string | null
  actor_email: string | null
  reason: string | null
  created_at: string
}

/**
 * 受信受注メール1件の処理結果を固定した3値の観点（Issue #422）。
 * サーバー側（`_derive_email_intake_outcome`）で導出される。フロントでは再計算しない。
 *
 * - `created`: 1件以上の注文が新規起票された（通常フロー。レビューして確定）
 * - `forecast`: 内示だけの注文書。受注にせず内示として記録した（スキップに紛れないよう分ける。Issue #722）
 * - `skipped`: 正常に処理されたが意図的に起票しなかった（重複・対象外等。基本対応不要）
 * - `failed`: 抽出・処理が完了できず起票に至らなかった（手動起票・再送など対応必須）
 */
export type EmailIntakeOutcome = 'created' | 'forecast' | 'skipped' | 'failed'

/**
 * 受信受注メール（order_attachments のステージング行）ごとの処理結果サマリ（Issue #357）
 *
 * 「パースは成功したが起票0件」（全明細が重複スキップ等）のケースを、
 * メーラーを開かずに追跡できるようにするための一覧用データ型。
 * `outcome` は運用者が取るべきアクションを1つの軸に固定したもの（Issue #422）。
 * `parse_status` 等の生フィールドは詳細（展開表示）用に残す。
 */
export interface EmailIntakeResult {
  id: string
  received_at: string
  customer_id: number | null
  customer_name: string | null
  original_filename: string | null
  has_attachment: boolean
  content_type: string | null
  parse_status: string
  gmail_message_id: string | null
  gmail_url: string | null
  signed_url: string | null
  created_order_count: number
  /** この注文書から記録した内示の件数（Issue #722） */
  forecast_count: number
  created_order_ids: number[]
  parse_log_reasons: string[]
  /** parse_status / created_order_count / parse_log_reasons からの導出値（Issue #422） */
  outcome: EmailIntakeOutcome
  /** outcome='created' だが要確認（品番未照合・複数受注の疑い等） */
  needs_attention: boolean
  /** 読み取り不能PDF等で中身が空の下書きだけが起票された（outcome='failed'） */
  empty_draft: boolean
}

/**
 * 注文添付ファイルのデータ型
 */
export interface OrderAttachment {
  id: string
  order_id: number
  storage_path: string
  original_filename: string
  content_type: string | null
  size_bytes: number | null
  parse_status:
    | 'pending'
    | 'success'
    /** 画像PDF（FAX等）から読み取って起票した（数量・納期の確認を促す。Issue #520） */
    | 'success_image'
    | 'failed_encrypted'
    | 'failed_image'
    | 'failed_no_attachment'
  signed_url: string
  created_at: string
}

/**
 * 顧客不明（customer_id NULL）の注文を紐づけるときに出す情報（Issue #609）。
 * `GET /orders/{id}/customer-link-context`
 */
export interface OrderCustomerLinkContext {
  /** 元メールの差出人アドレス。取り込み時に保存していない注文（移行前）は null */
  sender_email: string | null
  /** 差出人が既に担当者として登録されている顧客。別の顧客を選ぶと 409 になる */
  contact_owner_customer_id: number | null
  /** 差出人と同じドメインの担当者を持つ顧客。候補の表示のみで自動では確定しない */
  candidate_customer_ids: number[]
  /** 同じ差出人の、顧客不明の下書き注文（この注文を除く） */
  same_sender_order_count: number
}

/** `POST /orders/{id}/link-customer` のリクエスト */
export interface OrderLinkCustomerRequest {
  customer_id: number
  register_contact: boolean
  apply_to_same_sender: boolean
}

export interface OrderLinkCustomerResponse {
  contact_registered: boolean
  sender_email: string | null
  linked_order_ids: number[]
  /** 他の注文と重複するため紐づけなかった注文 */
  skipped_order_ids: number[]
  linked_staging_count: number
}

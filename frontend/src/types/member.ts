export type MemberRole =
  | "president"
  | "iso_officer"
  | "order_handler"
  | "platform_admin"

/**
 * 承認監査ログ（/orders/approval-logs）の閲覧を許可するロール。
 * ページ側の `canView` 判定とサイドバーメニューの表示制御で共通利用する。
 */
export const ORDER_APPROVAL_LOG_VIEWER_ROLES: MemberRole[] = [
  "iso_officer",
  "president",
  "platform_admin",
]

export interface TenantMember {
  user_id: string
  email: string
  full_name: string | null
  role: MemberRole
}

export interface MemberCreate {
  email: string
  password: string
  full_name: string
  role: MemberRole
}

export interface MemberUpdate {
  full_name?: string
  role?: MemberRole
}

export interface MemberPasswordResetResponse {
  user_id: string
  new_password: string
}

/**
 * 日報の名寄せ（別名辞書の登録・変更・削除、対象外の登録・解除）と、作り置きの推定への指摘（Issue #591）を
 * 操作できるロール。Backend `routers/daily_reports/name_matching.py` の `_ALIAS_EDITOR_ROLES` と揃える（Issue #488 / #489）。
 */
export const DAILY_REPORT_NAME_EDITOR_ROLES: MemberRole[] = [
  "order_handler",
  "president",
  "platform_admin",
]

/**
 * 顧客の担当者（メールアドレス）を追加・削除できるロール。
 * Backend `routers/master/customer_contacts.py` の `_CONTACT_EDITOR_ROLES` と揃える（Issue #611）。
 * 担当者は Gmail 取り込みの顧客突合を左右するので、別名辞書の編集者と同じ事務担当者に限る
 */
export const CUSTOMER_CONTACT_EDITOR_ROLES: MemberRole[] = [
  "order_handler",
  "president",
  "platform_admin",
]

/**
 * 商流（日報の顧客先と受注の顧客が違う製品）を登録・削除できるロール。
 * Backend `routers/master/customer_trade_flows.py` の `_EDITOR_ROLES`・RLS と揃える（Issue #744）
 */
export const CUSTOMER_TRADE_FLOW_EDITOR_ROLES: MemberRole[] = [
  "order_handler",
  "president",
  "platform_admin",
]

/**
 * 重複製品の統合（/master/products/merge）を操作できるロール。
 * Backend `services/product_merge_service.py` の `MERGE_EDITOR_ROLES` と揃える（Issue #515）。
 */
export const PRODUCT_MERGE_ROLES: MemberRole[] = ["president", "platform_admin"]

/**
 * 重複顧客の統合（顧客マスタの「顧客の統合」）を操作できるロール。
 * Backend `services/customer_merge_service.py` の `MERGE_EDITOR_ROLES` と揃える（Issue #610）。
 */
export const CUSTOMER_MERGE_ROLES: MemberRole[] = ["president", "platform_admin"]

/**
 * 日報で追わない工程（検査など）を設定・解除できるロール（工程ルートの画面、Issue #681）。
 * Backend `routers/master/untracked_process_names.py` の `UNTRACKED_PROCESS_EDITOR_ROLES` と揃える。
 * 工程マスタを持つ社長とプラットフォーム管理者に限る
 */
export const UNTRACKED_PROCESS_EDITOR_ROLES: MemberRole[] = ["president", "platform_admin"]

/**
 * 生産スケジュールの開始・終了を変更できるロール（ガントの詳細シートの「操作」）。
 * Backend `services/schedule_shift_service.py` の `SCHEDULE_EDITOR_ROLES` と揃える（Issue #581 / #582）。
 * 承認系の操作と同じく platform_admin を含めない。生産管理者のロールができたらここに足す
 */
export const SCHEDULE_EDITOR_ROLES: MemberRole[] = ["president"]

/**
 * 顧客ごとの抽出指示（取り込み設定）の編集・試し読み・履歴の閲覧ができるロール。
 * Backend `routers/master/customer_extraction_prompt.py` の `_EXTRACTION_PROMPT_EDITOR_ROLES` と
 * RPC `save_customer_extraction_prompt` と揃える（Issue #602）。当面は開発・運用者だけ
 */
export const EXTRACTION_PROMPT_EDITOR_ROLES: MemberRole[] = ["platform_admin"]

/**
 * 受注から完了までの実績の日数で、注文を集計から外す・完了日を直すことができるロール（Issue #824）。
 * Backend `routers/master/product_lead_times.py` の `LEAD_TIME_EDITOR_ROLES`・RLS と揃える
 */
export const LEAD_TIME_EDITOR_ROLES: MemberRole[] = [
  "order_handler",
  "president",
  "platform_admin",
]

import { addDays, startOfWeek, parseISO } from "date-fns"
import { ja } from "date-fns/locale"
import type { EmailIntakeResult, Order, OrderType } from "@/types/order"
import type { Product } from "@/types/product"
import type { Customer } from "@/types/customer"
import type { MemberRole } from "@/types/member"

/** 「すべての注文」のタブ。`orders.status` だけに限定する（#215 / Issue #558） */
export type StatusFilter = "" | Order["status"]
export type SortKey = "created_at_desc" | "created_at_asc" | "desired_deadline_asc"

export const STATUS_TABS: { label: string; value: StatusFilter }[] = [
  { label: "すべて", value: "" },
  { label: "下書き", value: "draft" },
  { label: "承認待ち", value: "pending_approval" },
  { label: "確定済", value: "confirmed" },
  { label: "生産中", value: "in_progress" },
  { label: "製造完了", value: "manufactured" },
  { label: "送品済み", value: "shipped" },
  { label: "完了", value: "completed" },
  { label: "キャンセル", value: "canceled" },
]

export const DEFAULT_SORT: SortKey = "desired_deadline_asc"

export const SORT_OPTIONS: { label: string; value: SortKey }[] = [
  { label: "登録日（新しい順）", value: "created_at_desc" },
  { label: "登録日（古い順）", value: "created_at_asc" },
  { label: "希望納期（近い順）", value: "desired_deadline_asc" },
]

/**
 * 修理注文か（Issue #493）。製品・工程を持たないので、`product_id` が NULL でも製品未照合ではない。
 * バックエンドの `repair_order_service.is_repair_order()` と同じ判定。
 * `repair` は修理のほかメンテナンス・洗浄など、製品を持たない作業依頼も含む（Issue #494）
 */
export function isRepairOrder(order: Order): boolean {
  return order.order_type === "repair"
}

/** 画面に出す種別の呼び名。DB の値は `repair` のまま、メンテナンス・洗浄なども含めて「修理等」と呼ぶ */
export const ORDER_TYPE_LABELS: Record<OrderType, string> = {
  production: "生産",
  repair: "修理等",
}

/** 件名が空の修理注文に出す表示 */
const REPAIR_SUBJECT_FALLBACK = "（件名なし）"

/** 修理注文の件名。`work_description` の先頭の空でない行（複数行の内訳は詳細で見る） */
export function getRepairSubject(order: Order): string {
  const firstLine = (order.work_description ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "")
  return firstLine ?? REPAIR_SUBJECT_FALLBACK
}

/** 一覧の種別の絞り込み（`?type=`）。未指定は生産 */
export type OrderTypeFilter = OrderType

export const DEFAULT_ORDER_TYPE_FILTER: OrderTypeFilter = "production"

export const ORDER_TYPE_FILTER_VALUES: readonly OrderTypeFilter[] = ["production", "repair"]

/**
 * `?type=` の値を検証する。URL は直接編集できる入力なので、未知の値は生産にクランプする
 * （`toValidStatusFilter()` と同じ方式。Issue #494）
 */
export function toValidOrderTypeFilter(raw: string | null): OrderTypeFilter {
  return ORDER_TYPE_FILTER_VALUES.find((value) => value === raw) ?? DEFAULT_ORDER_TYPE_FILTER
}

/** 注文が選んだ種別に当たるか（`order_type` 未指定は生産） */
export function matchesOrderType(order: Order, type: OrderTypeFilter): boolean {
  return isRepairOrder(order) === (type === "repair")
}

/**
 * 生産の下書きを修理等へ変更できるか（Issue #568）。取り込みで種別を誤った注文を直すための操作で、
 * サーバー（`POST /orders/{id}/convert-to-repair`）と同じく生産の `draft` に限る。ロールの制限は編集と同じく無い
 */
export function canConvertToRepair(order: Order): boolean {
  return order.status === "draft" && !isRepairOrder(order)
}

/**
 * 修理注文が承認依頼できない理由（できるなら null）。実施開始日と完了予定日が両方入るまで押せない
 * （サーバーの 422 `repair_dates_missing` と同じ条件）。入力するのは受注担当者
 */
export function getRepairApprovalBlockReason(order: Order): string | null {
  const missing: string[] = []
  if (!order.scheduling_start_date) missing.push("実施開始日")
  if (!order.simulated_deadline) missing.push("完了予定日")
  return missing.length > 0 ? `${missing.join("と")}を入力すると承認依頼できます` : null
}

/** 製品名の代わりに出す注文の品名。修理は件名、生産は製品名（Issue #494） */
export function getOrderProductName(order: Order, products?: Product[]): string {
  if (isRepairOrder(order)) return getRepairSubject(order)
  return getProductName(order.product_id, products, order.extracted_product_name)
}

/** 一覧の製品セルの分解済みデータ。修理は件名を1行目に出し、製品未確定の警告扱いにしない */
export function getOrderProductDisplayParts(
  order: Order,
  products?: Product[]
): ProductDisplayParts {
  if (isRepairOrder(order)) {
    return { primary: getRepairSubject(order), secondary: null, unresolved: false }
  }
  return getProductDisplayParts(order.product_id, products, order.extracted_product_name)
}

/**
 * 「製品はマッチ済みだが工程（process_routings）が1件も無いため起票（シミュレーション／承認）
 * できない」下書き受注か（Issue #406）。バックエンドの `has_no_routings` 集約をそのまま使う。
 *
 * 受注詳細ページ（`orders/[id]/page.tsx` の `hasNoRouting`）と判定を揃える:
 *  - `product_id` 未マッチの受注も `has_no_routings` が true になるが、それは「製品未確定」
 *    バッジ側で扱うため除外する（バッジの二重表示を防ぐ）
 *  - すでに `is_scheduled`／確定以降のステータスは「過去に工程があった」等でノイズになるため対象外
 *    （＝未シミュレーションの draft のみを対象にする）
 *
 * フィルタータブは追加しない（`orders.status` のみに限定する設計方針 #215）。
 * この状態は一覧行のバッジと「起票の確認」画面（Issue #555）で認知させる。
 */
export function isNoRoutingOrder(order: Order): boolean {
  return (
    !isRepairOrder(order) &&
    order.has_no_routings === true &&
    order.product_id !== null &&
    order.status === "draft" &&
    !order.is_scheduled
  )
}

/**
 * 社長が「工程未入力の下書き」を送品済みにできるか（Issue #547）。
 *
 * 工程を入力できるようになるまでの暫定の例外処理。バックエンドの判定
 * （`draft` かつ `has_no_routings`）に揃えるため、`isNoRoutingOrder()` と違って
 * 製品未照合（`product_id` が null）の受注・シミュ済みの受注も対象に含める。
 */
export function canShipWithoutRouting(
  order: Order,
  role: MemberRole | null,
): boolean {
  return (
    role === "president" &&
    order.status === "draft" &&
    !isRepairOrder(order) &&
    order.has_no_routings === true
  )
}

/**
 * 承認待ちの注文を承認・一括承認できるか。承認は社長だけで platform_admin を含めない
 * （Issue #323）。注文一覧（`OrderTableRow`）と「承認」画面（Issue #556）で共有する
 */
export function canApproveOrder(order: Order, role: MemberRole | null): boolean {
  return order.status === "pending_approval" && role === "president"
}

/** 承認待ちの注文を差し戻せるか（承認と同じく社長だけ） */
export function canRejectOrder(order: Order, role: MemberRole | null): boolean {
  return order.status === "pending_approval" && role === "president"
}

/**
 * 承認依頼を取り下げられるか（受注担当だけ）。バックエンドの `withdraw-approval` と同じく
 * 依頼者本人かは見ない
 */
export function canWithdrawApproval(order: Order, role: MemberRole | null): boolean {
  return order.status === "pending_approval" && role === "order_handler"
}

/**
 * まだ送品していない（承認確定から送品済みにするまでの）ステータス。製造完了（Issue #823）は作業が終わっているだけで
 * 未送品なので、送品の対象に含める。作業が残っている注文を数えるときは `IN_PRODUCTION_STATUSES` を使う
 */
export const UNSHIPPED_STATUSES: readonly Order["status"][] = [
  "confirmed",
  "in_progress",
  "manufactured",
]

/**
 * 確定済・生産中・製造完了の注文を送品済みにできるか（社長・受注担当。`POST /orders/{id}/ship`）。
 * 注文一覧（`OrderTableRow`）と「送品の消し込み」画面（Issue #557）で共有する
 */
export function canShipOrder(order: Order, role: MemberRole | null): boolean {
  return (
    UNSHIPPED_STATUSES.includes(order.status) &&
    (role === "president" || role === "order_handler")
  )
}

/**
 * 承認依頼の古い順（Issue #556）。`approval_requested_at` が未設定（Issue #402 以前の既存データ）の
 * 注文は末尾に置き、同じ日時・どちらも未設定なら注文 ID の昇順にする
 */
export function compareApprovalRequests(a: Order, b: Order): number {
  const at = a.approval_requested_at ? Date.parse(a.approval_requested_at) : NaN
  const bt = b.approval_requested_at ? Date.parse(b.approval_requested_at) : NaN
  const aMissing = Number.isNaN(at)
  const bMissing = Number.isNaN(bt)
  if (aMissing !== bMissing) return aMissing ? 1 : -1
  if (!aMissing && at !== bt) return at - bt
  return a.id - b.id
}

/**
 * タイムスタンプ（承認依頼日時等）を JST の "M/D HH:mm"（当年以外は "YY/M/D HH:mm"）で表示する。
 * 解釈できない値は null
 */
export function formatDateTimeShort(datetimeIso: string | null | undefined): string | null {
  if (!datetimeIso) return null
  const date = new Date(datetimeIso)
  if (Number.isNaN(date.getTime())) return null
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Tokyo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  )
  const day = formatDeadlineShort(`${parts.year}-${parts.month}-${parts.day}`)
  return `${day} ${parts.hour}:${parts.minute}`
}

/**
 * 「起票の確認」画面での下書きの区分。データの状態ではなく「誰の番で、次に何をするか」で分ける（Issue #654）。
 * 並び順（`INTAKE_CATEGORIES`）はカードの並びで、受注担当の作業 → 他の人の作業待ちの順
 */
export type IntakeCategory =
  | "rejected"
  | "needs_product"
  | "needs_customer"
  | "needs_deadline"
  | "ready_to_request"
  | "waiting_routing"

export const INTAKE_CATEGORIES: readonly IntakeCategory[] = [
  "rejected",
  "needs_product",
  "needs_customer",
  "needs_deadline",
  "ready_to_request",
  "waiting_routing",
]

export interface IntakeCategoryMeta {
  /** 次の操作（動詞）で書く */
  label: string
  /** 一覧の上に出す、次の操作の案内 */
  description: string
  /** カードの補足（件数の内訳が無いときに出す） */
  hint: string
  /**
   * 他の人の作業待ちか。色の意味は「受注担当の番」と「待ち（グレー）」の2つだけにし、
   * 区分ごとの色は持たない（色に意味が無いと凡例を足しても読めないため）
   */
  waiting: boolean
}

export const INTAKE_CATEGORY_META: Record<IntakeCategory, IntakeCategoryMeta> = {
  rejected: {
    label: "差し戻し",
    description: "社長から差し戻された下書きです。差し戻し理由に対応して、承認依頼を送り直してください。",
    hint: "理由に対応して依頼し直す",
    waiting: false,
  },
  needs_product: {
    label: "製品を選ぶ",
    description:
      "製品・数量が決まっていません。編集で入力してください。製品マスタに無い製品は、製品マスタに登録してから選んでください。",
    hint: "製品マスタから選ぶ",
    waiting: false,
  },
  needs_customer: {
    label: "顧客を選ぶ",
    description: "顧客が決まっていません。編集で顧客マスタから選んでください。",
    hint: "顧客マスタから選ぶ",
    waiting: false,
  },
  needs_deadline: {
    label: "納期を入力する",
    description: "希望納期が決まっていません。編集で入力してください。",
    hint: "希望納期を入力する",
    waiting: false,
  },
  ready_to_request: {
    label: "承認依頼を送る",
    description:
      "完成見込み（シミュ納期）と希望納期を見比べて、問題なければ承認依頼を送ってください。完成見込みが無い注文は、先にシミュレーションを実行してください。",
    hint: "完成見込みを見て依頼する",
    waiting: false,
  },
  waiting_routing: {
    label: "工程の登録待ち",
    description:
      "製品に工程が登録されていないため、完成見込みを出せません。社長が製品マスタで工程を登録すると「承認依頼を送る」へ移ります。",
    hint: "社長が製品マスタで工程を登録する",
    waiting: true,
  },
}

/**
 * 下書きの区分（Issue #654 / #756）。下書き以外は null。判定の優先順は
 * 差し戻し → 製品を選ぶ → 工程の登録待ち → 顧客を選ぶ → 納期を入力する → 承認依頼を送る。
 * 1件の下書きは最初に当たった区分にだけ入れ、複数の区分に重複して出さない
 * - 差し戻しは他の問題があっても差し戻しに入れる（足りない項目・工程未入力は行の表示で分かる）。
 *   差し戻し理由は承認依頼の送信でクリアされるので、依頼し直していない下書きだけが入る
 * - 製品を選ぶは製品と数量（数量が無いとシミュレーションできない。`auto_simulate_intake_order()` も飛ばす）。
 *   `has_no_routings` は `product_id` が NULL のときも true なので、製品の判定を工程の判定より先に置く
 * - 工程の登録待ちは顧客・納期の判定より先。工程が無い下書きは顧客・納期が欠けていても工程の登録待ちにだけ出す
 * - 工程の登録待ちは `isNoRoutingOrder()` ではなく `has_no_routings` を直接見る（シミュ済も含める）
 * - 修理等は製品・数量・工程を持たないので、製品を選ぶ・工程の登録待ちに入れない。修理の `is_scheduled` は
 *   実施開始日と完了予定日がそろっているかで立つので、承認依頼を送るの中で日付の入力を案内する
 */
export function getIntakeCategory(order: Order): IntakeCategory | null {
  if (order.status !== "draft") return null
  if (order.rejection_reason?.trim()) return "rejected"
  const isRepair = isRepairOrder(order)
  if (!isRepair && (order.product_id == null || order.quantity == null)) return "needs_product"
  if (!isRepair && order.has_no_routings === true) return "waiting_routing"
  if (!order.customer_id) return "needs_customer"
  if (!order.desired_deadline) return "needs_deadline"
  return "ready_to_request"
}

/**
 * 区分のカードに出す件数の内訳（Issue #654）。内訳が無いときは null（カードには `hint` を出す）
 * - 承認依頼を送る: 完成見込みが希望納期に間に合わない件数・完成見込みが無い件数
 * - 工程の登録待ち: 製品の数（工程の登録は製品ごとの作業なので）
 */
export function summarizeIntakeCategory(
  category: IntakeCategory,
  orders: Order[]
): { text: string; isAlert: boolean } | null {
  if (orders.length === 0) return null
  switch (category) {
    case "ready_to_request": {
      const late = orders.filter((o) => isDeadlineOverdue(o, o.simulated_deadline)).length
      const noForecast = orders.filter((o) => !o.is_scheduled).length
      const parts = [
        late > 0 ? `希望納期に間に合わない ${late}件` : null,
        noForecast > 0 ? `完成見込みなし ${noForecast}件` : null,
      ].filter((part): part is string => part !== null)
      return parts.length > 0 ? { text: parts.join("・"), isAlert: late > 0 } : null
    }
    case "waiting_routing":
      return { text: `${groupOrdersByProduct(orders).length}製品`, isAlert: false }
    case "rejected":
    case "needs_product":
    case "needs_customer":
    case "needs_deadline":
      return null
  }
}

/**
 * 注文を製品ごとにまとめる（「工程の登録待ち」は製品ごとの作業なので。Issue #654）。
 * 製品の並びは、入力の並びで最初に出てきた順（希望納期の近い順に並べた注文を渡せば、最も近い製品が先）
 */
export function groupOrdersByProduct(
  orders: Order[]
): { productId: number | null; orders: Order[] }[] {
  const groups = new Map<number | null, Order[]>()
  for (const order of orders) {
    const key = order.product_id ?? null
    const group = groups.get(key)
    if (group) group.push(order)
    else groups.set(key, [order])
  }
  return Array.from(groups, ([productId, grouped]) => ({ productId, orders: grouped }))
}

/**
 * URL のハッシュから選択中の区分を決める（Issue #654）。ハッシュは外部入力なので既知の区分と照合する。
 * 不正な値・未指定・0件で隠れた差し戻しを指しているときは、件数のある最初の区分にする
 */
export function toValidIntakeCategory(
  hash: string,
  counts: Record<IntakeCategory, number>
): IntakeCategory {
  const value = hash.replace(/^#/, "")
  const selected = INTAKE_CATEGORIES.find((category) => category === value)
  if (selected && (selected !== "rejected" || counts.rejected > 0)) return selected
  return INTAKE_CATEGORIES.find((category) => counts[category] > 0) ?? "needs_product"
}

/** 「起票の確認」画面で数える起票失敗メールの期間（日数、Issue #555） */
export const RECENT_FAILED_EMAIL_INTAKE_DAYS = 7

/**
 * 直近 `days` 日に受信して起票に失敗したメール（`outcome === "failed"`）の件数（Issue #555）。
 * 失敗したメールには「対応済み」の状態が無く、手動起票しても件数が減らないため、期間で区切って数える
 */
export function countRecentFailedEmailIntakes(
  results: EmailIntakeResult[],
  now: Date = new Date(),
  days: number = RECENT_FAILED_EMAIL_INTAKE_DAYS
): number {
  const since = now.getTime() - days * 24 * 60 * 60 * 1000
  return results.filter((r) => {
    if (r.outcome !== "failed") return false
    const receivedAt = new Date(r.received_at).getTime()
    return !Number.isNaN(receivedAt) && receivedAt >= since
  }).length
}

/**
 * 「すべての注文」のタブで注文を絞り込む。「下書き」タブはシミュ済みの下書きも含む（Issue #558）。
 */
export function filterOrder(order: Order, statusFilter: StatusFilter): boolean {
  if (!statusFilter) return true
  return order.status === statusFilter
}

/**
 * 一覧の顧客・製品フィルタ（Issue #546）。`null` は未指定（絞り込まない）。
 * ID が一致する注文だけを通すので、顧客不明（customer_id NULL）・製品未照合／修理注文
 * （product_id NULL）は指定中は表示されない。
 */
export function matchesCustomerProductFilter(
  order: Order,
  customerId: number | null,
  productId: number | null
): boolean {
  if (customerId !== null && order.customer_id !== customerId) return false
  if (productId !== null && order.product_id !== productId) return false
  return true
}

/**
 * `?customer=` / `?product=` の値を ID に変換する。URL は直接編集できる入力なので、
 * 正の整数以外、およびマスタ（取得済みのとき）に無い ID は未指定（null）にクランプする。
 * `validIds` が undefined（マスタ取得前）のときは形式の検証だけ行う。
 */
export function toValidMasterId(
  raw: string | null,
  validIds?: ReadonlySet<number>
): number | null {
  if (raw === null || !/^[1-9]\d*$/.test(raw)) return null
  const id = Number(raw)
  if (!Number.isSafeInteger(id)) return null
  if (validIds && !validIds.has(id)) return null
  return id
}

/**
 * 日付のみを表す文字列 (例: "2026-10-01" や "2026-10-01T00:00:00")
 * をタイムゾーンの影響を受けずに "yyyy/MM/dd" 表示へ整形する。
 * `new Date()` でパースすると環境のタイムゾーンによって日付がずれるため使用しない。
 */
export function formatDeadlineDate(dateStr: string | null | undefined): string | null {
  if (!dateStr) return null
  return dateStr.slice(0, 10).replace(/-/g, "/")
}

/**
 * 納期日付を一覧向けに短縮表示する（Issue #397）。
 * 当年（JST基準）は "M/D"、それ以外の年は "YY/M/D"。
 * 日付として解釈できない文字列は `formatDeadlineDate` の結果にフォールバックする。
 */
export function formatDeadlineShort(dateStr: string | null | undefined): string | null {
  if (!dateStr) return null
  const iso = dateStr.slice(0, 10)
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return formatDeadlineDate(dateStr)
  const [, year, month, day] = m
  const mm = String(Number(month))
  const dd = String(Number(day))
  const currentYear = jstTodayIso().slice(0, 4)
  return year === currentYear ? `${mm}/${dd}` : `${year.slice(2)}/${mm}/${dd}`
}

/**
 * 日付のみを表す文字列を `<input type="date">` が要求する "YYYY-MM-DD" 形式に整形する。
 */
export function toDateInputValue(dateStr: string | null | undefined): string {
  if (!dateStr) return ""
  return dateStr.slice(0, 10)
}

/**
 * ローカルタイムの「今日」を "YYYY-MM-DD" 形式で返す。
 * `toISOString()` は UTC 変換で日付がずれるため使わない。
 */
export function localTodayIso(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

/**
 * Asia/Tokyo タイムゾーンの「今日」を "YYYY-MM-DD" 形式で返す。
 * 作業開始日 (scheduling_start_date) の過去日判定はバックエンドが
 * `datetime.now(JST).date()` 基準のため、フロント側もJSTに揃える（Issue #372）。
 * `en-CA` ロケールは常に "YYYY-MM-DD" 形式で出力する。
 */
export function jstTodayIso(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Tokyo" })
}

/**
 * Asia/Tokyo タイムゾーンの「明日」を "YYYY-MM-DD" 形式で返す（Issue #477）。
 * 作業開始日の既定値。バックエンドの `default_scheduling_start_date()`（JST の今日 + 1日）
 * と、同じ画面の過去日判定（`jstTodayIso()`）に基準を揃える。
 * 暦日の翌日をそのまま返し、稼働日への繰り上げはスケジューラに任せる。
 */
export function jstTomorrowIso(): string {
  const d = new Date(`${jstTodayIso()}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

/**
 * "YYYY-MM-DD" 形式かつ実在する日付か検証する。
 * バックエンドの `date.fromisoformat` 相当のチェックで、`2026-13-40` のような
 * 不正な文字列を弾く（文字列比較だけだと不正日付が「納期超過」と誤判定されるため）。
 */
export function isValidIsoDate(dateStr: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr)
  if (!m) return false
  const [, y, mo, d] = m
  const dt = new Date(`${dateStr}T00:00:00Z`)
  return (
    dt.getUTCFullYear() === Number(y) &&
    dt.getUTCMonth() + 1 === Number(mo) &&
    dt.getUTCDate() === Number(d)
  )
}

/**
 * 納期を過ぎたまま残っている下書き受注か判定する（Issue #367）。
 * 「status === 'draft' かつ 希望納期が有効な日付として設定済み かつ 希望納期 < 今日」。
 * 不正な日付文字列はバックエンドと同様に対象外（false）とする。
 */
export function isOverdueDraft(order: Order, todayIso: string = localTodayIso()): boolean {
  if (order.status !== "draft") return false
  if (!order.desired_deadline) return false
  const deadline = order.desired_deadline.slice(0, 10)
  if (!isValidIsoDate(deadline)) return false
  return deadline < todayIso
}

/**
 * 「確定納期」を出す（＝確定以降の）ステータス。これ以外は「シミュ納期」を出す（Issue #394）。
 * `confirmed_deadline` は承認確定時にしか書き込まれないため、承認前は常に空になる。
 * そのフェーズの関心事（＝シミュレーション上いつ完成するか）に合わせてカラムを出し分ける。
 */
const CONFIRMED_DEADLINE_STATUSES: readonly Order["status"][] = [
  "confirmed",
  "in_progress",
  "manufactured",
  "shipped",
  "completed",
]

/** 受注単体（タブ文脈なし。受注詳細・承認モーダル）で「シミュ納期」を表示すべきか。 */
export function usesSimulatedDeadlineForOrder(order: Order): boolean {
  return !CONFIRMED_DEADLINE_STATUSES.includes(order.status)
}

/**
 * 一覧カラムのヘッダ文言。
 * 「すべて」タブはステータスの混ざった行が並ぶので汎用の「納期」にし、値は行ごとに
 * `usesSimulatedDeadlineForOrder` で正しい方を出す（既定のタブなので、下書きの行を空欄にしない。Issue #558）。
 */
export function getDeadlineColumnLabel(statusFilter: StatusFilter): string {
  if (!statusFilter) return "納期"
  return CONFIRMED_DEADLINE_STATUSES.includes(statusFilter) ? "確定納期" : "シミュ納期"
}

/** そのタブで表示すべき納期値（未設定なら null）。 */
export function getDeadlineForTab(order: Order, statusFilter: StatusFilter): string | null {
  const status = statusFilter || order.status
  const raw = CONFIRMED_DEADLINE_STATUSES.includes(status)
    ? order.confirmed_deadline
    : order.simulated_deadline
  return raw ?? null
}

/**
 * 表示中の納期（シミュ納期 or 確定納期）が希望納期より後（遅延）か。
 * どちらかが未設定、または不正な日付文字列なら false（強調しない）。
 */
export function isDeadlineOverdue(
  order: Order,
  deadline: string | null | undefined
): boolean {
  if (!deadline || !order.desired_deadline) return false
  const actual = deadline.slice(0, 10)
  const desired = order.desired_deadline.slice(0, 10)
  if (!isValidIsoDate(actual) || !isValidIsoDate(desired)) return false
  return actual > desired
}

/**
 * 確定納期を遅れとして強調するか。製造完了日がある注文は計画ではなく実績（製造完了日）で納期を見るので、
 * 確定納期は強調しない（Issue #823）
 */
export function isPlannedDeadlineOverdue(
  order: Order,
  deadline: string | null | undefined
): boolean {
  return !order.manufactured_on && isDeadlineOverdue(order, deadline)
}

/**
 * 製造完了を付け替えられる注文（Issue #823）。同じ製品の確定済・生産中の注文を納期の早い順に並べる
 */
export function getReassignableOrders(order: Order, orders: Order[] | undefined): Order[] {
  if (order.product_id === null) return []
  return (orders ?? [])
    .filter(
      (o) =>
        o.id !== order.id &&
        o.product_id === order.product_id &&
        !isRepairOrder(o) &&
        (o.status === "confirmed" || o.status === "in_progress")
    )
    .sort((a, b) => compareOrders(a, b, "desired_deadline_asc"))
}

/**
 * 一括承認の確認モーダル用（Issue #617）。シミュ納期が希望納期を超過する注文を先頭へ寄せ、
 * 件数を数える。超過内・超過外のそれぞれの順序は入力のまま（安定）。
 */
export function partitionOverdueBySimulatedDeadline(orders: Order[]): {
  sorted: Order[]
  overdueCount: number
} {
  const overdue = orders.filter((o) => isDeadlineOverdue(o, o.simulated_deadline))
  const rest = orders.filter((o) => !isDeadlineOverdue(o, o.simulated_deadline))
  return { sorted: [...overdue, ...rest], overdueCount: overdue.length }
}

export type OrderUrgency = "today" | "this_week" | "next_week_or_later" | "unset"

/**
 * 緊急度強調の対象外にするステータス（Issue #461）。
 * すでに対応不要（製造完了は残っている作業が無い）なため、納期が近くても強調しない。
 */
const URGENCY_EXCLUDED_STATUSES: readonly Order["status"][] = [
  "manufactured",
  "shipped",
  "completed",
  "canceled",
]

/**
 * 一覧行の緊急度を算出する（Issue #461）。
 * 表示中の納期（`getDeadlineForTab`。無ければ `desired_deadline`）を基準に、
 * `jstTodayIso()` からの残日数で分類する:
 *  - `today`: 当日〜納期超過
 *  - `this_week`: 今日より後かつ今週中（日曜始まり、Issue #404 の `weekStart`/`weekEnd` と同じ定義）
 *  - `next_week_or_later`: 来週以降
 *  - `unset`: 納期が未設定、または不正な日付文字列
 * `manufactured` / `shipped` / `completed` / `canceled` は対応不要のため `null`（強調対象外）を返す。
 */
export function getOrderUrgency(
  order: Order,
  statusFilter: StatusFilter,
  todayIso: string = jstTodayIso()
): OrderUrgency | null {
  if (URGENCY_EXCLUDED_STATUSES.includes(order.status)) return null

  const rawDeadline = getDeadlineForTab(order, statusFilter) ?? order.desired_deadline ?? null
  if (!rawDeadline) return "unset"
  const deadline = rawDeadline.slice(0, 10)
  if (!isValidIsoDate(deadline)) return "unset"

  if (deadline <= todayIso) return "today"

  const weekStart = startOfWeek(parseISO(todayIso), { locale: ja })
  const weekEnd = addDays(weekStart, 7)
  return parseISO(deadline) < weekEnd ? "this_week" : "next_week_or_later"
}

export function compareOrders(a: Order, b: Order, sortKey: SortKey): number {
  if (sortKey === "created_at_desc" || sortKey === "created_at_asc") {
    if (!a.created_at && !b.created_at) return 0
    if (!a.created_at) return 1
    if (!b.created_at) return -1
    const timeA = new Date(a.created_at).getTime()
    const timeB = new Date(b.created_at).getTime()
    return sortKey === "created_at_desc" ? timeB - timeA : timeA - timeB
  }
  if (!a.desired_deadline && !b.desired_deadline) return 0
  if (!a.desired_deadline) return 1
  if (!b.desired_deadline) return -1
  return a.desired_deadline.localeCompare(b.desired_deadline)
}

/**
 * 図番（code）と品名（name）を「1行目＝図番／2行目＝品名」の2段表示用に分解する。
 * 未移行データ（`code` が NULL で `name` に図番が入っている行）は name を1行目へ繰り上げ、
 * 2行目は null にする。製品マスタ一覧（`master/products` の `resolveProductDisplay`）と
 * 表示ヒューリスティックを共通化する（全テナントの図番が揃ったら撤去予定）。
 */
export function splitProductCodeName(
  code: string | null | undefined,
  name: string
): { primary: string; secondary: string | null } {
  return {
    primary: code || name,
    secondary: code ? name : null,
  }
}

/**
 * 製品IDから製品名を取得。productIdがnull（自動起票時に製品未マッチ）の場合は、
 * 抽出済みの生テキスト（extractedProductName）があればそれをフォールバック表示する。
 */
export function getProductName(
  productId: number | null,
  products?: Product[],
  extractedProductName?: string | null
): string {
  if (productId == null) {
    return extractedProductName ? `${extractedProductName}（製品未確定）` : "不明"
  }
  const product = products?.find((p) => p.id === productId)
  if (!product) return "不明"
  const { primary, secondary } = splitProductCodeName(product.code, product.name)
  return secondary ? `${primary} - ${secondary}` : primary
}

export interface ProductDisplayParts {
  /** 1行目に出す文字列（図番。未移行データ・製品未確定時は品名／生テキスト） */
  primary: string
  /** 2行目に出す品名。1行目に品名を繰り上げた場合や未設定なら null */
  secondary: string | null
  /** 製品マスタと未突合（product_id が null／マスタに存在しない） */
  unresolved: boolean
}

/**
 * 注文一覧の製品セルを「図番／品名」の2行で表示するための分解済みデータを返す（Issue #397）。
 * productId が null（自動起票で製品未マッチ）の場合は extractedProductName をフォールバック表示する。
 */
export function getProductDisplayParts(
  productId: number | null,
  products?: Product[],
  extractedProductName?: string | null
): ProductDisplayParts {
  if (productId == null) {
    return {
      primary: extractedProductName ? `${extractedProductName}（製品未確定）` : "不明",
      secondary: null,
      unresolved: true,
    }
  }
  const product = products?.find((p) => p.id === productId)
  if (!product) {
    return { primary: "不明", secondary: null, unresolved: true }
  }
  const { primary, secondary } = splitProductCodeName(product.code, product.name)
  return { primary, secondary, unresolved: false }
}

/**
 * 顧客IDから顧客名を取得
 */
export function getCustomerName(customerId: number | undefined, customers?: Customer[]): string {
  if (!customerId) return "-"
  const customer = customers?.find((c) => c.id === customerId)
  return customer ? customer.name : "不明"
}

/**
 * 顧客IDから「通称（alias）」を優先して表示名を取得する（Issue #397）。
 * alias 未設定なら正式名（name）にフォールバックする。注文一覧の「通称」カラム用。
 */
export function getCustomerDisplayName(
  customerId: number | undefined,
  customers?: Customer[]
): string {
  if (!customerId) return "-"
  const customer = customers?.find((c) => c.id === customerId)
  if (!customer) return "不明"
  return customer.alias?.trim() || customer.name
}

/**
 * 表示用の実効ステータス。
 * `orders.status` の値そのものではなく、「シミュレーション完了・未確定」
 * (status='draft' かつ is_scheduled) を `simulated` として区別するための
 * フロントエンド専用の派生値。DB スキーマ・API・`Order["status"]` 型は変更しない。
 */
export type EffectiveOrderStatus = Order["status"] | "simulated"

/**
 * 注文の実効ステータスを算出する。
 * status='draft' かつ is_scheduled（`POST /orders/{id}/simulate` 成功後に立つ）なら
 * `simulated`。それ以外は元の status をそのまま返す。
 */
export function getEffectiveOrderStatus(order: Order): EffectiveOrderStatus {
  if (order.status === "draft" && order.is_scheduled) return "simulated"
  return order.status
}

/**
 * ステータスの日本語ラベルを取得
 */
export function getStatusLabel(status: EffectiveOrderStatus): string {
  const statusLabels: Record<EffectiveOrderStatus, string> = {
    draft: "下書き",
    simulated: "シミュ済",
    pending_approval: "承認待ち",
    confirmed: "確定",
    in_progress: "生産中",
    manufactured: "製造完了",
    shipped: "送品済み",
    completed: "完了",
    canceled: "キャンセル",
  }
  return statusLabels[status] || status
}

/**
 * ステータスバッジの Tailwind クラスを取得
 */
export function getStatusBadgeClass(status: EffectiveOrderStatus): string {
  const classes: Record<EffectiveOrderStatus, string> = {
    draft:             "bg-yellow-100 text-yellow-800 hover:bg-yellow-100",
    simulated:         "bg-indigo-100 text-indigo-800 hover:bg-indigo-100",
    pending_approval:  "bg-orange-100 text-orange-800 hover:bg-orange-100",
    confirmed:         "bg-green-100 text-green-800 hover:bg-green-100",
    in_progress:       "bg-sky-100 text-sky-800 hover:bg-sky-100",
    manufactured:      "bg-emerald-100 text-emerald-800 hover:bg-emerald-100",
    shipped:           "bg-teal-100 text-teal-800 hover:bg-teal-100",
    completed:         "bg-blue-100 text-blue-800 hover:bg-blue-100",
    canceled:          "bg-gray-100 text-gray-500 hover:bg-gray-100",
  }
  return classes[status] ?? ""
}

/**
 * 顧客側の確度（PDF/メール文面から抽出した内示・内々示・確定の別）の日本語ラベルを取得。
 * ProductPlanner側のワークフローステータス(status)とは独立した参考情報。
 */
export function getCertaintyLabel(certainty: NonNullable<Order["customer_certainty"]>): string {
  const certaintyLabels: Record<NonNullable<Order["customer_certainty"]>, string> = {
    confirmed: "顧客確定",
    forecast: "内示",
    forecast_tentative: "内々示",
  }
  return certaintyLabels[certainty] || certainty
}

/**
 * 顧客側の確度バッジの Tailwind クラスを取得
 */
export function getCertaintyBadgeClass(
  certainty: NonNullable<Order["customer_certainty"]>
): string {
  const classes: Record<NonNullable<Order["customer_certainty"]>, string> = {
    confirmed:           "bg-green-50 text-green-700 hover:bg-green-50",
    forecast:            "bg-orange-100 text-orange-800 hover:bg-orange-100",
    forecast_tentative:  "bg-purple-100 text-purple-800 hover:bg-purple-100",
  }
  return classes[certainty] ?? ""
}

/**
 * source_raw 中の最初に見つかった「件名: ...」行(先頭とは限らない)を件名として
 * 切り出し、その行より後ろを本文として返す。件名行が見つからない場合は全体を
 * 本文として扱う。
 */
export function splitSubjectAndBody(sourceRaw?: string | null): {
  subject?: string
  body?: string
} {
  if (!sourceRaw) return {}
  const match = sourceRaw.match(/^件名[:：]\s*(.*)$/m)
  if (!match || match.index == null) return { body: sourceRaw }
  const subject = match[1].trim()
  const body = sourceRaw.slice(match.index + match[0].length).replace(/^\s+/, "")
  return { subject: subject || undefined, body: body || undefined }
}

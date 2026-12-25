import { STOCK_LABEL } from "@/lib/daily-report-stock-utils"
import type {
  DailyReportCoverage,
  UnallocatedCategory,
  UnallocatedGroup,
} from "@/types/daily-report-progress"
import type { ProductProcessMismatch, UnmatchedName } from "@/types/daily-report-names"
import type { StockEstimates } from "@/types/daily-report-stock"
import type {
  DailyReportUnordered,
  UnorderedDestination,
  UnorderedGroup,
} from "@/types/daily-report-unordered"
import { groupProductsByCustomerRaw, type CustomerRawGroups } from "@/lib/daily-report-name-utils"

/**
 * 日報の実績（仮称）のハブの振り分け（Issue #707、Epic #701）。
 *
 * 日報の表記（`GET /daily-reports/unmatched-names`）と未割当の実績のまとめを「次に何をするか」で振り分ける。
 * ②の行は製品の工程ルートと日報の工程が合わない製品（`GET /daily-reports/product-processes`、#708）、
 * ③の行は受注の無い製造の行き先（`GET /daily-reports/unordered`、#740 / #741）。どの表記・まとめも、前提・① 日報の製品をつなぐ・
 * ② 製品の工程を日報に合わせる・③ 日報の実績を受注に引き当てる・④ 受注を起票するか作り置きにするか決める・参考（確かめなくてよい実績）・対象外の**どれか1か所にだけ**置く
 * （送品の消し込みの #691 と同じ考え方）。
 *
 * ハブの件数と各ページの行は、必ず `classifyDailyReportWorklist()` の結果から出す（別々に数えない）。
 * 分類ルール表は docs/features/daily-report-hub.md
 */

// ---------------------------------------------------------------------------
// ページと URL
// ---------------------------------------------------------------------------

/** ハブ */
export const DAILY_REPORT_HUB_HREF = "/master/daily-reports"

/** ハブの名前（仮称。マスタのタブ・サイドバー・見出しで使う） */
export const DAILY_REPORT_HUB_TITLE = "日報の実績"

/** ハブから開くページ（`/master/daily-reports/<page>`） */
export const DAILY_REPORT_PAGES = [
  "customers",
  "products",
  "processes",
  "unordered",
  "stock",
  "inspections",
  "aliases",
] as const
export type DailyReportPage = (typeof DAILY_REPORT_PAGES)[number]

export function dailyReportPageHref(page: DailyReportPage): string {
  return `${DAILY_REPORT_HUB_HREF}/${page}`
}

/**
 * 旧「日報の照合状況」（`/master/daily-report-coverage`）のハッシュ（#639 のカード）の移り先（ハッシュは外部入力）。
 * - `#unallocated`（未割当）→ ③。工程ルートに無い工程の実績は②にあるが、カードの既定の中身は③に近い
 * - `#routing`（工程マスタ未登録）→ ②
 * - `#stock`（作り置き）→ 作り置き
 * - `#unmatched`（未照合）・空・知らない値 → ハブ（未照合は前提・①・②に分かれたため）
 */
export function dailyReportHrefFromLegacyCoverageHash(hash: string): string {
  const value = hash.replace(/^#/, "")
  const page: DailyReportPage | null =
    value === "unallocated"
      ? "unordered"
      : value === "routing"
        ? "processes"
        : value === "stock"
          ? "stock"
          : null
  return page ? dailyReportPageHref(page) : DAILY_REPORT_HUB_HREF
}

// ---------------------------------------------------------------------------
// 行き先・見出し・単位（1か所に置く）
// ---------------------------------------------------------------------------

/** 振り分けの行き先 */
export type DailyReportPlacement =
  | "prerequisite"
  | "products"
  | "processes"
  | "unordered"
  | "stock"
  | "reference"
  | "excluded"

/** 作業のキュー（依存関係の順に並べる） */
export type DailyReportWorkKind = Extract<
  DailyReportPlacement,
  "products" | "processes" | "unordered" | "stock"
>

export const DAILY_REPORT_WORK_KINDS: readonly DailyReportWorkKind[] = [
  "products",
  "processes",
  "unordered",
  "stock",
]

export interface DailyReportWorkMeta {
  /** 見出し・ボタン（動詞で書く） */
  label: string
  /** 件数の単位 */
  unit: string
}

/**
 * 作業ごとの見出しと件数の単位。
 * - ① 日報の (顧客先, 商品名) の組が1行（製品の別名は顧客単位）
 * - ② 製品が1行
 * - ③ (製品, 日報の顧客先, 行き先) のまとまりが1行（同じ製品の工程違いは1行。#741）。参考の行き先は数えない
 * - ④ 受注を起票するか作り置きにするかを決める (製品, 日報の顧客先) が1行（作り置きのページ。#794）
 */
export const DAILY_REPORT_WORK_META: Record<DailyReportWorkKind, DailyReportWorkMeta> = {
  products: { label: "日報の製品をつなぐ", unit: "品名" },
  processes: { label: "製品の工程を日報に合わせる", unit: "製品" },
  unordered: { label: "日報の実績を受注に引き当てる", unit: "製品" },
  stock: { label: `受注を起票するか${STOCK_LABEL}にするか決める`, unit: "製品" },
}

/** 前提の種類 */
export type DailyReportPrerequisiteKind = "customer" | "product"

/**
 * 前提の見出しと単位（Issue #703）。
 * - customer: アプリに未登録の日報の顧客先。その顧客先の製品は顧客先のまとまりの中に出し、別に数えない
 * - product: 顧客先が空欄・対象外の日報の製品（顧客を選べないので、対象外にだけできる）
 */
export const DAILY_REPORT_PREREQUISITE_META: Record<DailyReportPrerequisiteKind, DailyReportWorkMeta> = {
  customer: { label: "日報の顧客先", unit: "顧客先" },
  product: { label: "顧客先が空欄・対象外の日報の製品", unit: "品名" },
}

/** 前提のまとまりの中の製品の単位（顧客先の見出しに出す） */
export const DAILY_REPORT_PREREQUISITE_PRODUCT_UNIT = "品名"

/** 参考: 作り置き（推定）。推定は (製品, 工程) ごとに出るので、製品の数で数える */
export const DAILY_REPORT_STOCK_META: DailyReportWorkMeta = {
  label: `${STOCK_LABEL}（推定）`,
  unit: "製品",
}

/** 自動検査機と外観検査の数が合わないロット（Issue #820）。①〜④の順とは関係なく、あるときだけハブに出す */
export const DAILY_REPORT_INSPECTION_META: DailyReportWorkMeta = {
  label: "検査の数が合わないロット",
  unit: "ロット",
}

/**
 * ③の行き先（次にやること）の見出し（Issue #741、Epic #739）。行き先の決め方は `DailyReportHelp` に書く。
 * - unordered: ③の作業。絞り込みに並べ、件数に数える
 * - reference: 確かめなくてよい実績。一覧の下に畳んで置き、件数に数えない
 * - stock: 受注を起票するか作り置きにするか決める作業。作り置きのページに置き、④として件数に数える（#794）
 * - stockReference: ①の「受注以外の生産」の製品の行。作り置きのページに畳んで置き、件数に数えない（#794）
 */
export type UnorderedPlacement = "unordered" | "reference" | "stock" | "stockReference"

export const UNORDERED_DESTINATION_META: Record<
  UnorderedDestination,
  { label: string; placement: UnorderedPlacement }
> = {
  allocate_later: { label: "後の受注に引き当てる", placement: "unordered" },
  allocate_other: { label: "別の顧客の受注に引き当てる", placement: "unordered" },
  register: { label: `受注を起票するか${STOCK_LABEL}にするか`, placement: "stock" },
  approve: { label: "承認する", placement: "unordered" },
  fix_report: { label: "日報を直してもらう", placement: "unordered" },
  ref_shipped: { label: "出荷した受注の分", placement: "reference" },
  ref_stock: { label: STOCK_LABEL, placement: "reference" },
  ref_spare: { label: "予備の範囲", placement: "reference" },
  ref_non_order: { label: "受注以外の生産", placement: "stockReference" },
}

/** ③の絞り込みの順 */
export const UNORDERED_WORK_DESTINATIONS: readonly UnorderedDestination[] = [
  "allocate_later",
  "allocate_other",
  "approve",
  "fix_report",
]

/** 確かめなくてよい実績の並びの順 */
export const UNORDERED_REFERENCE_DESTINATIONS: readonly UnorderedDestination[] = [
  "ref_shipped",
  "ref_stock",
  "ref_spare",
]

/** 予備の範囲の割合（%）。Backend の `SPARE_RATIO`（`services/daily_report_unordered.py`）と揃える */
export const UNORDERED_SPARE_PERCENT = 5

/** 確かめなくてよい実績の見出し */
export const UNORDERED_REFERENCE_LABEL = "確かめなくてよい実績"

/** ③のまとまり1行のキー */
export function unorderedGroupKey(
  group: Pick<UnorderedGroup, "product_id" | "customer_id" | "destination">,
): string {
  return JSON.stringify([group.product_id, group.customer_id, group.destination])
}

/** 参考: 登録済みの対応付け・対象外（管理のためのページ） */
export const DAILY_REPORT_ALIASES_LABEL = "登録済みの対応付け・対象外"

// ---------------------------------------------------------------------------
// 振り分け
// ---------------------------------------------------------------------------

/**
 * 日報の表記の行き先。
 * - 顧客先: 前提（顧客先が決まらないと製品を結び付けられない）
 * - 製品: 顧客先が決まっていれば①、決まっていなければ前提
 * - 工程: ②（製品の比較の画面の右の「工程名に結び付かない表記」に出す。#708）
 * - 設備: 対象外（割り付けに使わない。#709 で設備マスタ側へ移す。それまでは登録済みの対応付けのページに置く）
 */
export function placeUnmatchedName(
  item: Pick<UnmatchedName, "kind" | "customer_id">,
): Extract<DailyReportPlacement, "prerequisite" | "products" | "processes" | "excluded"> {
  switch (item.kind) {
    case "customer":
      return "prerequisite"
    case "product":
      return item.customer_id === null ? "prerequisite" : "products"
    case "process":
      return "processes"
    case "equipment":
      return "excluded"
  }
}

/**
 * 照合状況の未割当の分類の行き先。工程に関する未割当（製品の工程ルートに無い工程・日報で追わない工程の実績）は②
 * （製品の比較の画面の右だけの工程・日報で追わない工程の行に出る。#708）。
 * それ以外の実績は③だが、③の行は照合状況のまとめではなく `GET /daily-reports/unordered` の行き先から出す（#741）ので、
 * `classifyDailyReportWorklist()` は照合状況のまとめのうち②の分だけを使う
 */
export const UNALLOCATED_CATEGORY_PLACEMENT: Record<
  UnallocatedCategory,
  Extract<DailyReportPlacement, "processes" | "unordered">
> = {
  untracked_process: "processes",
  no_routing_process: "processes",
  other_customer_order: "unordered",
  unapproved_order: "unordered",
  closed_order_only: "unordered",
  no_order: "unordered",
  before_order_date: "unordered",
  stocked: "unordered",
  exceeds_order_qty: "unordered",
  no_work_date: "unordered",
}

export interface DailyReportWorklistCounts {
  /** 表記の一覧が届いていない間は null。未登録の顧客先の数（前提のページのまとまりの数） */
  customer: number | null
  /** 顧客先が空欄・対象外の日報の製品の数（未登録の顧客先の製品は数えない） */
  prerequisiteProduct: number | null
  products: number | null
  /** 製品の工程の突き合わせが届いていない間は null */
  processProducts: number | null
  /** ③の行き先が届いていない間は null。参考の行き先は数えない */
  unordered: number | null
  /** ④（受注を起票するか作り置きにするか）。③の行き先が届いていない間は null */
  stockOrders: number | null
}

export interface DailyReportWorklist {
  prerequisite: {
    /** アプリに未登録の日報の顧客先 */
    customers: UnmatchedName[]
    /** 顧客先が決まっていない日報の製品 */
    products: UnmatchedName[]
    /** 上の2つを顧客先ごとにまとめたもの（前提のページの一覧。Issue #703） */
    groups: CustomerRawGroups
  }
  /** ① 日報の製品をつなぐ */
  products: UnmatchedName[]
  /**
   * ② 製品の工程を日報に合わせる。ページの行・件数は `products`（工程ルートと日報の工程が合わない製品）。
   * 工程の表記・工程に関する未割当は製品の比較の画面に含まれるので、別の行にしない（#708）
   */
  processes: {
    /** 工程ルートと日報の工程が合わない製品（合わない工程の明細の多い順） */
    products: ProductProcessMismatch[]
    /** 工程マスタに無い日報の工程の表記（製品の比較の右に出る） */
    names: UnmatchedName[]
    /** 工程に関する未割当のまとめ（製品の比較の右だけの工程・日報で追わない工程に出る） */
    unallocated: UnallocatedGroup[]
  }
  /** ③ 日報の実績を受注に引き当てる（数量の多い順。参考の行き先を除く） */
  unordered: UnorderedGroup[]
  /** ④ 受注を起票するか作り置きにするかを決める（数量の多い順。作り置きのページに置く。#794） */
  stockOrders: UnorderedGroup[]
  /** 参考: 確かめなくてよい実績（③の一覧の下に畳んで置く。件数に数えない）と、受注以外の生産の製品の行（作り置きのページ。#794） */
  reference: { unordered: UnorderedGroup[]; nonOrder: UnorderedGroup[] }
  /** 対象外（日報の設備） */
  excluded: { names: UnmatchedName[] }
  counts: DailyReportWorklistCounts
}

export interface DailyReportWorklistSources {
  /** `GET /daily-reports/unmatched-names`（出現件数の多い順） */
  unmatchedNames?: readonly UnmatchedName[]
  /** `GET /daily-reports/coverage`（②の工程に関する未割当だけを使う） */
  coverage?: DailyReportCoverage
  /** `GET /daily-reports/unordered`（③と参考） */
  unordered?: DailyReportUnordered
  /** `GET /daily-reports/product-processes`（合わない工程の明細の多い順） */
  productProcesses?: readonly ProductProcessMismatch[]
}

/** 日報の表記と未割当のまとめを、分類ルール表どおりに振り分ける */
export function classifyDailyReportWorklist(
  sources: DailyReportWorklistSources,
): DailyReportWorklist {
  const worklist: DailyReportWorklist = {
    prerequisite: { customers: [], products: [], groups: { unregistered: [], unresolved: [] } },
    products: [],
    processes: { products: [], names: [], unallocated: [] },
    unordered: [],
    stockOrders: [],
    reference: { unordered: [], nonOrder: [] },
    excluded: { names: [] },
    counts: {
      customer: null,
      prerequisiteProduct: null,
      products: null,
      processProducts: null,
      unordered: null,
      stockOrders: null,
    },
  }

  for (const item of sources.unmatchedNames ?? []) {
    switch (placeUnmatchedName(item)) {
      case "prerequisite":
        if (item.kind === "customer") worklist.prerequisite.customers.push(item)
        else worklist.prerequisite.products.push(item)
        break
      case "products":
        worklist.products.push(item)
        break
      case "processes":
        worklist.processes.names.push(item)
        break
      case "excluded":
        worklist.excluded.names.push(item)
        break
    }
  }

  worklist.prerequisite.groups = groupProductsByCustomerRaw(
    worklist.prerequisite.customers,
    worklist.prerequisite.products,
  )

  for (const group of sources.coverage?.groups ?? []) {
    if (UNALLOCATED_CATEGORY_PLACEMENT[group.category] === "processes") {
      worklist.processes.unallocated.push(group)
    }
  }
  for (const group of sources.unordered?.items ?? []) {
    switch (UNORDERED_DESTINATION_META[group.destination].placement) {
      case "unordered":
        worklist.unordered.push(group)
        break
      case "stock":
        worklist.stockOrders.push(group)
        break
      case "stockReference":
        worklist.reference.nonOrder.push(group)
        break
      case "reference":
        worklist.reference.unordered.push(group)
        break
    }
  }
  worklist.processes.products = [...(sources.productProcesses ?? [])]

  if (sources.unmatchedNames) {
    worklist.counts.customer = worklist.prerequisite.groups.unregistered.length
    worklist.counts.prerequisiteProduct = worklist.prerequisite.groups.unresolved.reduce(
      (sum, group) => sum + group.products.length,
      0,
    )
    worklist.counts.products = worklist.products.length
  }
  if (sources.productProcesses) {
    worklist.counts.processProducts = worklist.processes.products.length
  }
  if (sources.unordered) {
    worklist.counts.unordered = worklist.unordered.length
    worklist.counts.stockOrders = worklist.stockOrders.length
  }
  return worklist
}

/** 作り置きの推定の製品の数（参考の件数） */
export function countStockProducts(stock: Pick<StockEstimates, "items">): number {
  return new Set(stock.items.map((item) => item.product_id)).size
}

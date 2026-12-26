"use client"

import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { DAILY_REPORT_COVERAGE_QUERY_KEY } from "@/hooks/use-daily-report-coverage"
import { DAILY_REPORT_STOCK_QUERY_KEY } from "@/hooks/use-daily-report-stock"
import { FORECASTS_QUERY_KEY } from "@/hooks/use-forecasts"
import { SHIPMENTS_QUERY_KEY } from "@/hooks/use-shipments"
import { ApiError, apiClient } from "@/lib/api-client"
import { createClient } from "@/utils/supabase/client"
import type {
  DeadlineRiskResponse,
  EmailIntakeResult,
  ManualEmailIntakeRequest,
  ManualEmailIntakeResponse,
  Order,
  OrderApprovalLog,
  OrderAttachment,
  OrderBulkApproveResponse,
  OrderConvertToRepair,
  OrderCreate,
  OrderCustomerLinkContext,
  OrderLinkCustomerRequest,
  OrderLinkCustomerResponse,
  OrderSimulateRequest,
  OrderSimulateResponse,
  OrderSplitRequest,
  OrderSplitResponse,
  OrderUpdate,
  ShipOverdueDraftsResponse,
} from "@/types/order"

// クエリキーを定数化
const ORDERS_QUERY_KEY = ["orders"]

/**
 * 注文を変えたあとに、注文の一覧と弥生の突合（`["shipments"]`）を取り直す。
 * 突合は受注の顧客・製品・納期・注文番号・ステータスから参照のたびに求めるので、注文を作る・直す・送品済みにすると
 * 送品の消し込みの件数（①③・前提）が変わる。無効化しないと staleTime の間は古い件数のまま出る（Issue #694）
 */
export function invalidateOrdersAndShipments(queryClient: QueryClient) {
  queryClient.invalidateQueries({ queryKey: ORDERS_QUERY_KEY })
  queryClient.invalidateQueries({ queryKey: SHIPMENTS_QUERY_KEY })
  // 内示の受注済み数量は結び付けた受注から都度求め、結び付けは受注の作成・変更で決まる（Issue #730）
  queryClient.invalidateQueries({ queryKey: FORECASTS_QUERY_KEY })
  // 日報の実績の受注の無い製造・作り置きに並べる内示も、受注済みかどうかが変わる（Issue #732）
  queryClient.invalidateQueries({ queryKey: DAILY_REPORT_COVERAGE_QUERY_KEY })
  queryClient.invalidateQueries({ queryKey: DAILY_REPORT_STOCK_QUERY_KEY })
}

/**
 * 注文一覧を取得するフック
 *
 * @param options.refetchInterval 自動再取得の間隔(ms)。現場ダッシュボード（Issue #440）等、
 *   常時表示前提の画面から指定する想定。未指定時は自動再取得しない
 * @param options.enabled false なら取得しない（サイドバーの件数バッジを出さないロール等）
 */
export function useOrders(options?: { refetchInterval?: number; enabled?: boolean }) {
  return useQuery<Order[]>({
    queryKey: ORDERS_QUERY_KEY,
    queryFn: () => apiClient<Order[]>("/orders"),
    refetchInterval: options?.refetchInterval,
    enabled: options?.enabled,
  })
}

/**
 * 注文をシミュレーションするフック
 */
export function useSimulateOrder() {
  return useMutation({
    mutationFn: (data: OrderSimulateRequest) =>
      apiClient<OrderSimulateResponse>("/orders/simulate", {
        method: "POST",
        body: JSON.stringify(data),
      }),
  })
}

/**
 * 注文を作成するフック
 */
export function useCreateOrder() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: OrderCreate) =>
      apiClient<Order>("/orders", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      // 注文一覧を再取得
      invalidateOrdersAndShipments(queryClient)
    },
  })
}

/**
 * 自動パースできない受注メールを、本文（source_raw）・添付ファイル付きで手動起票するフック
 * （Issue #358）。1メールから複数明細（分納）をまとめて `source_type='email'` で起票する。
 *
 * multipart/form-data を送るため apiClient（JSON 固定）は使わず直接 fetch する。
 */
export function useCreateEmailOrderIntake() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      payload,
      files,
    }: {
      payload: ManualEmailIntakeRequest
      files: File[]
    }): Promise<ManualEmailIntakeResponse> => {
      const supabase = createClient()
      const {
        data: { session },
      } = await supabase.auth.getSession()
      const token = session?.access_token
      if (!token) {
        throw new Error("Unauthorized")
      }
      const tenantId =
        typeof window !== "undefined"
          ? localStorage.getItem("currentTenantId")
          : null

      const formData = new FormData()
      formData.append("payload", JSON.stringify(payload))
      for (const file of files) {
        formData.append("files", file, file.name)
      }

      const response = await fetch(
        `${process.env.NEXT_PUBLIC_API_URL}/orders/email-intake`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            ...(tenantId && { "x-tenant-id": tenantId }),
          },
          body: formData,
        },
      )

      if (!response.ok) {
        const errorData = (await response.json().catch(() => ({}))) as {
          detail?: unknown
        }
        // FastAPI の 422（ValidationError）は detail が配列になり、ApiError では
        // 文字列でない detail が 'API Request Failed' に潰れてしまう。
        // 表示用に detail をメッセージ文字列へ正規化してから ApiError に渡す。
        if (Array.isArray(errorData.detail)) {
          const message =
            errorData.detail
              .map((d) =>
                d && typeof d === "object" && "msg" in d
                  ? String((d as { msg: unknown }).msg)
                  : String(d),
              )
              .join(" / ") || "入力内容を確認してください"
          throw new ApiError(response.status, { ...errorData, detail: message })
        }
        throw new ApiError(response.status, errorData)
      }
      return response.json()
    },
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
    },
  })
}

/**
 * 注文を更新するフック
 */
export function useUpdateOrder() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: OrderUpdate }) =>
      apiClient<Order>(`/orders/${id}`, {
        method: "PATCH",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
    },
  })
}

/**
 * 納期リスクへの対応状況（顧客と調整中・確認済み）を書くフック（Issue #803、president 限定）。
 * `response` が null なら印を外して未対応に戻す。ステータスは変えない
 */
export function useSetDeadlineRiskResponse() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, response }: { id: number; response: DeadlineRiskResponse | null }) =>
      apiClient<Order>(`/orders/${id}/deadline-risk-response`, {
        method: "PUT",
        body: JSON.stringify({ response }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ORDERS_QUERY_KEY })
    },
  })
}

/**
 * 顧客不明の注文を紐づけるときの情報（差出人・同じドメインの候補）を取得するフック（Issue #609）
 *
 * 編集ダイアログを開いている間だけ取得する（`enabled`）。キーは `["orders", ...]` 配下なので、
 * 紐づけ後の `["orders"]` の無効化でまとめて取り直される。
 */
export function useOrderCustomerLinkContext(orderId: number | undefined, enabled: boolean) {
  return useQuery<OrderCustomerLinkContext>({
    queryKey: ["orders", "customer-link-context", orderId],
    queryFn: () => apiClient<OrderCustomerLinkContext>(`/orders/${orderId}/customer-link-context`),
    enabled: enabled && orderId !== undefined,
  })
}

/**
 * 顧客不明の注文に既存の顧客を紐づけるフック（Issue #609）
 * 差出人アドレスを担当者として登録し、同じアドレスの注文をまとめて紐づけ直せる
 */
export function useLinkOrderCustomer() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ orderId, ...data }: OrderLinkCustomerRequest & { orderId: number }) =>
      apiClient<OrderLinkCustomerResponse>(`/orders/${orderId}/link-customer`, {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
    },
  })
}

/**
 * 注文を承認するフック（president限定）
 * スケジュールを作成し、注文ステータスをconfirmedにする
 */
export function useConfirmOrder() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (orderId: number) =>
      apiClient(`/orders/${orderId}/confirm`, {
        method: "POST",
      }),
    onSuccess: () => {
      // 注文一覧とスケジュール一覧を再取得
      invalidateOrdersAndShipments(queryClient)
      queryClient.invalidateQueries({ queryKey: ["schedules"] })
    },
  })
}

/**
 * 下書き注文の承認依頼を送信するフック（order_handler限定）
 * 注文ステータスを draft -> pending_approval にする
 */
export function useRequestApproval() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (orderId: number) =>
      apiClient<Order>(`/orders/${orderId}/request-approval`, {
        method: "POST",
      }),
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
    },
  })
}

/**
 * 承認待ちの注文を差し戻すフック（president限定）
 * 注文ステータスを pending_approval -> draft に差し戻す（理由は任意）
 */
export function useRejectOrder() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, reason }: { id: number; reason?: string }) =>
      apiClient<Order>(`/orders/${id}/reject`, {
        method: "POST",
        body: JSON.stringify({ reason: reason ?? null }),
      }),
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
    },
  })
}

/**
 * 承認依頼を取り下げるフック（order_handler限定）
 * 誤って送信した承認依頼を自分で取り消し、注文ステータスを pending_approval -> draft に戻す
 */
export function useWithdrawApproval() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (orderId: number) =>
      apiClient<Order>(`/orders/${orderId}/withdraw-approval`, {
        method: "POST",
      }),
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
    },
  })
}

/**
 * 確定済 / 生産中の注文を送品済みにするフック（president / order_handler）
 * 注文ステータスを confirmed / in_progress -> shipped にする
 */
export function useShipOrder() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (orderId: number) =>
      apiClient<Order>(`/orders/${orderId}/ship`, {
        method: "POST",
      }),
    onSuccess: (_data, orderId) => {
      invalidateOrdersAndShipments(queryClient)
      queryClient.invalidateQueries({ queryKey: ["orders", orderId] })
    },
  })
}

/**
 * 工程未入力の下書き注文を送品済みにする暫定の例外処理（president 限定、Issue #547）
 */
export function useShipOrderWithoutRouting() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (orderId: number) =>
      apiClient<Order>(`/orders/${orderId}/ship-without-routing`, {
        method: "POST",
      }),
    onSuccess: (_data, orderId) => {
      invalidateOrdersAndShipments(queryClient)
      queryClient.invalidateQueries({ queryKey: ["orders", orderId] })
    },
  })
}

/**
 * 取り込みで生産として起票された下書きを修理等へ変更するフック（Issue #568）
 */
export function useConvertOrderToRepair() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: OrderConvertToRepair }) =>
      apiClient<Order>(`/orders/${id}/convert-to-repair`, {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
    },
  })
}

/**
 * 納期を過ぎたまま残っている下書き注文をまとめて送品済みにするフック
 * （president / platform_admin 限定、Issue #367）
 */
export function useShipOverdueDrafts() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: () =>
      apiClient<ShipOverdueDraftsResponse>("/orders/ship-overdue-drafts", {
        method: "POST",
      }),
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
    },
  })
}

/**
 * 複数の承認待ち注文をまとめて承認するフック（president限定）
 */
export function useApproveOrdersBulk() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (orderIds: number[]) =>
      apiClient<OrderBulkApproveResponse>("/orders/approve-bulk", {
        method: "POST",
        body: JSON.stringify({ order_ids: orderIds }),
      }),
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
      queryClient.invalidateQueries({ queryKey: ["schedules"] })
    },
  })
}

/**
 * 承認ワークフロー（承認依頼送信・承認・差し戻し・取り下げ）の監査ログを取得するフック
 * （iso_officer / president / platform_admin のみ閲覧可）
 *
 * 呼び出し側は、閲覧権限を持つロールであることが確定してから
 * `enabled: true` を渡すこと。閲覧不可ロール（order_handler等）で
 * 常時リクエストしてしまうと、成功しない403アクセスがAPIに飛び続けてしまう。
 */
export function useApprovalLogs(options?: { enabled?: boolean }) {
  return useQuery<OrderApprovalLog[]>({
    queryKey: ["orders", "approval-logs"],
    queryFn: () => apiClient<OrderApprovalLog[]>("/orders/approval-logs"),
    enabled: options?.enabled ?? true,
  })
}

/**
 * 受信した受注メール（order_attachments のステージング行）ごとの処理結果一覧を取得するフック
 * （Issue #357）。起票0件・スキップ理由・元PDFリンクをまとめて確認できる。
 */
export function useEmailIntakeResults() {
  return useQuery<EmailIntakeResult[]>({
    queryKey: ["orders", "email-intake-results"],
    queryFn: () =>
      apiClient<EmailIntakeResult[]>("/orders/email-intake-results"),
    refetchInterval: 1000 * 60,
  })
}

/**
 * 承認ワークフローの監査ログをCSVとしてダウンロードする
 * （JSONを返さないエンドポイントのため apiClient は使わず直接fetchする）
 */
export async function downloadApprovalLogsCsv(): Promise<void> {
  const supabase = createClient()
  const {
    data: { session },
  } = await supabase.auth.getSession()
  const token = session?.access_token
  if (!token) {
    throw new Error("Unauthorized")
  }
  const tenantId =
    typeof window !== "undefined" ? localStorage.getItem("currentTenantId") : null

  const response = await fetch(
    `${process.env.NEXT_PUBLIC_API_URL}/orders/approval-logs/export`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(tenantId && { "x-tenant-id": tenantId }),
      },
    },
  )
  if (!response.ok) {
    throw new Error("承認履歴のCSV出力に失敗しました")
  }

  const blob = await response.blob()
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = "approval_logs.csv"
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

/**
 * 注文を削除するフック
 */
export function useDeleteOrder() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (orderId: number) =>
      apiClient(`/orders/${orderId}`, { method: "DELETE" }),
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
      queryClient.invalidateQueries({ queryKey: ["schedules"] })
    },
  })
}

/**
 * 注文を1件取得するフック
 */
export function useOrder(orderId: number) {
  return useQuery<Order>({
    queryKey: ["orders", orderId],
    queryFn: () => apiClient<Order>(`/orders/${orderId}`),
    enabled: !!orderId,
  })
}

/**
 * 注文の保存済みシミュレーション結果（工程スケジュール）を取得するフック
 *
 * シミュ済み（is_scheduled かつ simulated_deadline あり）でなければ null。
 * キーは ["orders"] 配下なので、注文を変えるミューテーションの無効化で再取得される。
 */
export function useOrderSimulation(orderId: number, options?: { enabled?: boolean }) {
  return useQuery<OrderSimulateResponse | null>({
    queryKey: orderSimulationQueryKey(orderId),
    queryFn: () => apiClient<OrderSimulateResponse | null>(`/orders/${orderId}/simulation`),
    enabled: !!orderId && (options?.enabled ?? true),
  })
}

/** 保存済みのシミュレーション結果を取り出す（行の［結果を見る］用。キャッシュがあればそれを使う。Issue #801） */
export function useFetchOrderSimulation() {
  const queryClient = useQueryClient()
  return (orderId: number) =>
    queryClient.fetchQuery({
      queryKey: orderSimulationQueryKey(orderId),
      queryFn: () => apiClient<OrderSimulateResponse | null>(`/orders/${orderId}/simulation`),
      staleTime: 30_000,
    })
}

function orderSimulationQueryKey(orderId: number) {
  return ["orders", orderId, "simulation"]
}

/**
 * 注文に紐づく添付ファイル一覧を取得するフック
 */
export function useOrderAttachments(orderId: number) {
  return useQuery<OrderAttachment[]>({
    queryKey: ["orders", orderId, "attachments"],
    queryFn: () => apiClient<OrderAttachment[]>(`/orders/${orderId}/attachments`),
    enabled: !!orderId,
  })
}

/**
 * 誤って1件にマージされた下書き注文を、同じソースを参照するN件の下書きに分割するフック
 */
export function useSplitOrder() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: OrderSplitRequest }) =>
      apiClient<OrderSplitResponse>(`/orders/${id}/split`, {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      invalidateOrdersAndShipments(queryClient)
    },
  })
}

/**
 * 既存の注文IDでシミュレーションを実行するフック
 *
 * 引数に数値を渡すと受注に保存済みの作業開始日を使う。
 * `{ orderId, schedulingStartDate }` を渡すと作業開始日を上書きしてシミュレーションする（Issue #372）。
 */
type SimulateByIdArg = number | { orderId: number; schedulingStartDate?: string }

export function useSimulateOrderById() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (arg: SimulateByIdArg) => {
      const orderId = typeof arg === "number" ? arg : arg.orderId
      const schedulingStartDate =
        typeof arg === "number" ? undefined : arg.schedulingStartDate
      return apiClient<OrderSimulateResponse>(`/orders/${orderId}/simulate`, {
        method: "POST",
        body: schedulingStartDate
          ? JSON.stringify({ scheduling_start_date: schedulingStartDate })
          : undefined,
      })
    },
    onSuccess: (result, arg) => {
      // 保存された工程スケジュールは実行結果と同じなので、再取得を待たずに詳細へ出す
      const orderId = typeof arg === "number" ? arg : arg.orderId
      queryClient.setQueryData(orderSimulationQueryKey(orderId), result)
      // シミュ実行で simulated_deadline と（未設定なら補完された）作業開始日が保存されるため、
      // 詳細（["orders", id]）だけでなく一覧（["orders"]）にも反映させる（Issue #477）。
      // ["orders"] は前方一致で詳細キーも含む。
      queryClient.invalidateQueries({ queryKey: ORDERS_QUERY_KEY })
    },
  })
}

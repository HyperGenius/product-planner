import { beforeEach, describe, expect, it } from "vitest"
import { http, HttpResponse } from "msw"
import { render, screen, waitFor, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE } from "@/test-utils/msw/handlers"
import type { MemberRole } from "@/types/member"
import type { EmailIntakeResult } from "@/types/order"
import EmailIntakeResultsPage from "./page"

/**
 * 受信受注メールの処理結果を「起票 / スキップ / 失敗」の3値（サーバー導出の `outcome`）で
 * 表示することの回帰テスト（Issue #422 PR-2）。
 * かつて `parse_status='success'` を「パース成功」バッジで出していたため、
 * 「成功なのにスキップ理由あり・起票0件」が矛盾して見えていた。
 */

function makeResult(overrides: Partial<EmailIntakeResult>): EmailIntakeResult {
  return {
    id: "att-1",
    received_at: "2026-09-01T00:00:00+00:00",
    customer_id: 1,
    customer_name: "顧客A社",
    original_filename: "order.pdf",
    has_attachment: true,
    content_type: "application/pdf",
    parse_status: "success",
    gmail_message_id: "dummy_message_id_1",
    gmail_url: "https://mail.google.com/mail/u/0/#all/dummy_message_id_1",
    signed_url: "https://signed/1",
    created_order_count: 0,
    forecast_count: 0,
    created_order_ids: [],
    parse_log_reasons: [],
    outcome: "skipped",
    needs_attention: false,
    empty_draft: false,
    ...overrides,
  }
}

function mockResults(rows: EmailIntakeResult[]): void {
  server.use(
    http.get(`${API_BASE}/orders/email-intake-results`, () =>
      HttpResponse.json(rows),
    ),
  )
}

function mockCurrentMemberRole(role: MemberRole): void {
  server.use(
    http.get(`${API_BASE}/tenant/members/me`, () =>
      HttpResponse.json({
        user_id: "u-1",
        email: "member@example.com",
        full_name: "テスト メンバー",
        role,
      }),
    ),
  )
}

function getRow(name: string | RegExp): HTMLElement {
  return screen.getByRole("row", { name }).closest("tr") as HTMLElement
}

describe("EmailIntakeResultsPage", () => {
  beforeEach(() => {
    // 既定は platform_admin（元メールリンクの表示制御を別テストで検証する）
    mockCurrentMemberRole("platform_admin")
  })

  it("parse_status='success' でもスキップ理由あり・起票0件なら『スキップ』と表示する", async () => {
    mockResults([
      makeResult({
        outcome: "skipped",
        parse_log_reasons: ["non_order_email"],
      }),
    ])

    render(<EmailIntakeResultsPage />)

    const row = await waitFor(() => getRow(/顧客A社/))
    expect(within(row).getByText("スキップ")).toBeInTheDocument()
    expect(within(row).getByText("対象外メール")).toBeInTheDocument()
    // 旧仕様の「パース成功」バッジは出さない
    expect(screen.queryByText("パース成功")).not.toBeInTheDocument()
  })

  it("内示だけの注文書は『スキップ』ではなく『内示 N件』と表示する（Issue #722）", async () => {
    mockResults([
      makeResult({
        outcome: "forecast",
        forecast_count: 3,
        parse_log_reasons: ["forecast_recorded"],
      }),
    ])

    render(<EmailIntakeResultsPage />)

    const row = await waitFor(() => getRow(/顧客A社/))
    expect(within(row).getByText("内示 3件")).toBeInTheDocument()
    expect(within(row).queryByText("スキップ")).not.toBeInTheDocument()
  })

  it("起票した注文書に内示もあれば受注と内示の件数を並べる（Issue #722）", async () => {
    mockResults([
      makeResult({
        outcome: "created",
        created_order_count: 2,
        created_order_ids: [1, 2],
        forecast_count: 4,
        parse_log_reasons: ["forecast_recorded"],
      }),
    ])

    render(<EmailIntakeResultsPage />)

    const row = await waitFor(() => getRow(/顧客A社/))
    expect(within(row).getByText("起票 2件・内示 4件")).toBeInTheDocument()
  })

  it("品番未照合でも下書きが起票された行は『起票 N件』＋『要確認』で表示する", async () => {
    mockResults([
      makeResult({
        outcome: "created",
        needs_attention: true,
        created_order_count: 1,
        created_order_ids: [1001],
        parse_log_reasons: ["no_product_match"],
      }),
    ])

    render(<EmailIntakeResultsPage />)

    const row = await waitFor(() => getRow(/顧客A社/))
    expect(within(row).getByText("起票 1件")).toBeInTheDocument()
    expect(within(row).getByText("要確認")).toBeInTheDocument()
    expect(within(row).getByText("品番照合失敗")).toBeInTheDocument()
    expect(within(row).getByRole("link", { name: "#1001" })).toHaveAttribute(
      "href",
      "/orders/1001",
    )
  })

  it("受注と数量・注文番号が違う明細のある注文書は、起票0件でも『要確認』と依頼の一覧へのリンクを出す（Issue #734）", async () => {
    mockResults([
      makeResult({
        outcome: "skipped",
        needs_attention: true,
        parse_log_reasons: ["order_change_suspected"],
      }),
    ])

    render(<EmailIntakeResultsPage />)

    const row = await waitFor(() => getRow(/顧客A社/))
    expect(within(row).getByText("スキップ")).toBeInTheDocument()
    expect(within(row).getByText("要確認")).toBeInTheDocument()
    expect(within(row).getByText("受注と数量・注文番号が違う")).toBeInTheDocument()
    expect(within(row).getByRole("link", { name: "顧客に確認する" })).toHaveAttribute(
      "href",
      "/orders/delivery-requests",
    )
  })

  it("読み取り不能PDFの行は『失敗』＋空の下書きの注意書きを表示する", async () => {
    mockResults([
      makeResult({
        outcome: "failed",
        empty_draft: true,
        created_order_count: 1,
        created_order_ids: [1002],
        parse_log_reasons: ["failed_encrypted"],
      }),
    ])

    render(<EmailIntakeResultsPage />)

    const row = await waitFor(() => getRow(/顧客A社/))
    expect(within(row).getByText("失敗")).toBeInTheDocument()
    expect(within(row).getByText("暗号化PDF")).toBeInTheDocument()
    expect(within(row).getByText(/空の下書きを起票済み/)).toBeInTheDocument()
  })

  it("通常の起票行は件数と注文リンクを表示する", async () => {
    mockResults([
      makeResult({
        outcome: "created",
        created_order_count: 2,
        created_order_ids: [1003, 1004],
      }),
    ])

    render(<EmailIntakeResultsPage />)

    const row = await waitFor(() => getRow(/顧客A社/))
    expect(within(row).getByText("起票 2件")).toBeInTheDocument()
    expect(within(row).queryByText("要確認")).not.toBeInTheDocument()
    expect(within(row).getByRole("link", { name: "#1003" })).toBeInTheDocument()
    expect(within(row).getByRole("link", { name: "#1004" })).toBeInTheDocument()
  })

  it("結果が空なら空状態メッセージを表示する", async () => {
    mockResults([])

    render(<EmailIntakeResultsPage />)

    expect(
      await screen.findByText("受信受注メールはまだありません"),
    ).toBeInTheDocument()
  })

  it("platform_admin は元メール（Gmail）リンクを表示する", async () => {
    mockCurrentMemberRole("platform_admin")
    mockResults([makeResult({})])

    render(<EmailIntakeResultsPage />)

    const row = await waitFor(() => getRow(/顧客A社/))
    expect(within(row).getByRole("link", { name: /メール/ })).toHaveAttribute(
      "href",
      "https://mail.google.com/mail/u/0/#all/dummy_message_id_1",
    )
    // PDF（署名付きURL）は全ロールで表示する
    expect(within(row).getByRole("link", { name: "PDF" })).toBeInTheDocument()
  })

  it("platform_admin 以外は元メールリンクを表示せず PDF リンクは残す", async () => {
    mockCurrentMemberRole("order_handler")
    mockResults([makeResult({})])

    render(<EmailIntakeResultsPage />)

    const row = await waitFor(() => getRow(/顧客A社/))
    expect(
      within(row).queryByRole("link", { name: /メール/ }),
    ).not.toBeInTheDocument()
    expect(within(row).getByRole("link", { name: "PDF" })).toBeInTheDocument()
  })

  it("platform_admin 以外で PDF も無ければセルは「-」表示になる", async () => {
    mockCurrentMemberRole("president")
    mockResults([
      makeResult({ signed_url: null, has_attachment: false }),
    ])

    render(<EmailIntakeResultsPage />)

    const row = await waitFor(() => getRow(/顧客A社/))
    expect(
      within(row).queryByRole("link", { name: /メール/ }),
    ).not.toBeInTheDocument()
    expect(within(row).queryByRole("link", { name: "PDF" })).not.toBeInTheDocument()
  })
})

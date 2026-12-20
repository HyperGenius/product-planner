import { describe, expect, it } from "vitest"
import userEvent from "@testing-library/user-event"
import { render, screen } from "@/test-utils/render"
import type { BulkSimulateResult } from "@/types/order"
import { BulkSimulateSummaryDialog } from "./bulk-simulate-summary-dialog"

function makeResults(count: number, feasible = true): BulkSimulateResult[] {
  return Array.from({ length: count }, (_, i) => ({
    orderId: i + 1,
    orderNo: `O-${i + 1}`,
    result: {
      is_feasible: feasible,
      calculated_deadline: "2026-10-05T09:00:00",
    } as BulkSimulateResult["result"],
  }))
}

describe("BulkSimulateSummaryDialog", () => {
  it("結果が入れ替わると1ページ目・NGのみ表示オフに戻る (Issue #551)", async () => {
    const user = userEvent.setup()
    const onClose = () => {}
    const { rerender } = render(
      <BulkSimulateSummaryDialog results={makeResults(6)} onClose={onClose} />,
    )

    await user.click(screen.getByRole("button", { name: "次へ →" }))
    expect(screen.getByText(/2\/2ページ/)).toBeInTheDocument()
    await user.click(screen.getByRole("checkbox", { name: "NGのみ表示" }))

    // 閉じる（results = null）→ 別の結果で開き直す
    rerender(<BulkSimulateSummaryDialog results={null} onClose={onClose} />)
    rerender(<BulkSimulateSummaryDialog results={makeResults(2)} onClose={onClose} />)

    expect(screen.getByText(/1\/1ページ/)).toBeInTheDocument()
    expect(screen.getByText("O-1")).toBeInTheDocument()
    expect(screen.getByText("O-2")).toBeInTheDocument()
    expect(screen.getByRole("checkbox", { name: "NGのみ表示" })).not.toBeChecked()
  })

  it("結果が差し替わって総ページ数が減っても空表示にならない", async () => {
    const user = userEvent.setup()
    const onClose = () => {}
    const { rerender } = render(
      <BulkSimulateSummaryDialog results={makeResults(6)} onClose={onClose} />,
    )
    await user.click(screen.getByRole("button", { name: "次へ →" }))

    rerender(<BulkSimulateSummaryDialog results={makeResults(2)} onClose={onClose} />)

    expect(screen.getByText(/1\/1ページ/)).toBeInTheDocument()
    expect(screen.getByText("O-1")).toBeInTheDocument()
  })

  describe("納期不可の行（Issue #801）", () => {
    const overResults = (): BulkSimulateResult[] => [
      {
        orderId: 1,
        orderNo: "O-1",
        desiredDeadline: "2026-12-04",
        result: {
          is_feasible: false,
          calculated_deadline: "2026-12-08T17:00:00",
          process_schedules: [
            { process_name: "切断", start_time: "2026-12-01T09:00:00", end_time: "2026-12-03T17:00:00" },
            { process_name: "プレス", start_time: "2026-12-04T09:00:00", end_time: "2026-12-05T12:00:00" },
            { process_name: "検査", start_time: "2026-12-05T13:00:00", end_time: "2026-12-08T17:00:00" },
          ],
        },
      },
    ]

    it("超過日数と、希望納期を過ぎる最初の工程を1行で出し、開くと工程に印を付ける", async () => {
      const user = userEvent.setup()
      render(<BulkSimulateSummaryDialog results={overResults()} onClose={() => {}} />)

      expect(screen.getByTestId("overrun-summary")).toHaveTextContent("超過 4日")
      expect(screen.queryByRole("list", { name: "工程スケジュール" })).not.toBeInTheDocument()

      await user.click(screen.getByRole("button", { name: "O-1の工程を見る" }))
      const items = screen.getByRole("list", { name: "工程スケジュール" }).querySelectorAll("li")
      expect(Array.from(items).map((li) => li.getAttribute("data-over"))).toEqual([null, "true", "true"])
      expect(items[1]).toHaveTextContent("ここから超過")

      await user.click(screen.getByRole("button", { name: "O-1の工程を閉じる" }))
      expect(screen.queryByRole("list", { name: "工程スケジュール" })).not.toBeInTheDocument()
    })
  })

  it("0件の区分（納期OK・納期不可・失敗）はアイコンも説明も出さない (Issue #801)", () => {
    render(<BulkSimulateSummaryDialog results={makeResults(2)} onClose={() => {}} />)
    expect(screen.getByText("納期OK 2件")).toBeInTheDocument()
    expect(screen.queryByText(/納期不可/)).not.toBeInTheDocument()
    expect(screen.queryByText(/失敗/)).not.toBeInTheDocument()
  })
})

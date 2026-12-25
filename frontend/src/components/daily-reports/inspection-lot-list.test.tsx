import { describe, expect, it } from "vitest"
import { render, screen, within } from "@/test-utils/render"
import type { InspectionLotDifference } from "@/types/daily-report-inspection-lots"
import { InspectionLotList } from "./inspection-lot-list"

const LOT: InspectionLotDifference = {
  lot: "C-9",
  product: "X100",
  homeworker: "内職A",
  auto_date: "2026-09-10",
  visual_date: "2026-09-11",
  auto_good_qty: 6000,
  visual_qty: 5800,
  difference: -200,
  auto_rows: [{ sheet_name: "2609自動検査機結果", row_no: 12 }],
  visual_rows: [
    { sheet_name: "2609検査部門X100", row_no: 20 },
    { sheet_name: "2609検査部門X100", row_no: 21 },
  ],
}

describe("InspectionLotList（Issue #820）", () => {
  it("2つの数・差と、日報のシートと行を並べる", () => {
    render(<InspectionLotList lots={[LOT]} />)

    const row = screen.getByRole("row", { name: /C-9/ })
    expect(row).toHaveTextContent("X100 ・ 内職A")
    expect(row).toHaveTextContent("6,000個9/10")
    expect(row).toHaveTextContent("5,800個9/11")
    expect(row).toHaveTextContent("−200個")
    expect(within(row).getByText("2609自動検査機結果 12行目")).toBeInTheDocument()
    expect(within(row).getByText("2609検査部門X100 21行目")).toBeInTheDocument()
  })

  it("内職者・自動検査日が空でも、外観検査の方が多くても表示できる", () => {
    render(
      <InspectionLotList
        lots={[{ ...LOT, homeworker: null, auto_date: null, visual_qty: 6200, difference: 200 }]}
      />,
    )
    const row = screen.getByRole("row", { name: /C-9/ })
    expect(row).toHaveTextContent("日付なし")
    expect(row).toHaveTextContent("+200個")
  })

  it("無いときは、無いことを出す", () => {
    render(<InspectionLotList lots={[]} />)
    expect(screen.getByText("数が合わないロットはありません")).toBeInTheDocument()
  })
})

import { describe, expect, it } from "vitest"
import { render, screen } from "@/test-utils/render"
import { PresidentSummaryTiles } from "./SummaryTiles"

describe("PresidentSummaryTiles", () => {
  const base = { loading: false, approvalTotal: 5, approvalOverrun: 3, riskOpenCount: 7, shippingCount: 7 }

  it("承認依頼に、納期に間に合わない件数を併記する", () => {
    render(<PresidentSummaryTiles {...base} />)
    expect(screen.getByText("(納期に間に合わない 3件)")).toBeInTheDocument()
  })

  it("納期に間に合わない承認依頼が 0 件なら併記しない", () => {
    render(<PresidentSummaryTiles {...base} approvalOverrun={0} />)
    expect(screen.queryByText(/納期に間に合わない \d+件/)).not.toBeInTheDocument()
  })

  it("送品の件数を数えられない間は「…」を出す", () => {
    render(<PresidentSummaryTiles {...base} shippingCount={null} />)
    expect(screen.getByText("送品の未消し込み").parentElement).toHaveTextContent("…")
  })
})

import { describe, expect, it } from "vitest"
import { simulationOverrun } from "@/lib/simulation-overrun-utils"

const schedule = (process_name: string, end: string) => ({
  process_name,
  start_time: "2026-12-01T09:00:00",
  end_time: end,
})

describe("simulationOverrun", () => {
  const result = {
    process_schedules: [
      schedule("切断", "2026-12-03T17:00:00"),
      schedule("プレス", "2026-12-05T12:00:00"),
      schedule("検査", "2026-12-08T17:00:00"),
    ],
  }

  it("希望納期の日より後に終わる工程と、最初の工程・超過日数を返す", () => {
    expect(simulationOverrun(result, "2026-12-04")).toEqual({
      overDays: 4,
      overIndexes: [1, 2],
      first: { index: 1, processName: "プレス" },
    })
  })

  it("希望納期の当日に終わる工程は超過に数えない", () => {
    expect(simulationOverrun(result, "2026-12-08")).toBeNull()
  })

  it("希望納期が無い・結果が無いときは null", () => {
    expect(simulationOverrun(result, undefined)).toBeNull()
    expect(simulationOverrun(null, "2026-12-04")).toBeNull()
  })
})

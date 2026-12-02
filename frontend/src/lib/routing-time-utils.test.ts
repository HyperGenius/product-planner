import { describe, expect, it } from "vitest"
import { formatRoutingSeconds } from "./routing-time-utils"

describe("formatRoutingSeconds", () => {
  it.each([
    [0, "－"],
    [-1, "－"],
    [Number.NaN, "－"],
    [4, "4秒"],
    [2.5, "2.5秒"],
    [0.1234, "0.1234秒"],
    [60, "1分"],
    [90, "1分30秒"],
    [1800, "30分"],
    [3600, "1時間"],
    [3605, "1時間5秒"],
    [5400, "1時間30分"],
    [90.5, "1分30.5秒"],
  ])("%s 秒 → %s", (seconds, expected) => {
    expect(formatRoutingSeconds(seconds)).toBe(expected)
  })
})

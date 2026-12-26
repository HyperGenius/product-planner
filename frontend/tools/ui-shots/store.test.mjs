import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { collect, hasShots, isValidIssue, prune, saveScreen, writeViewer } from "./store.mjs"

let root
let staged

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ui-shots-test-"))
  staged = fs.mkdtempSync(path.join(os.tmpdir(), "ui-shots-staged-"))
  fs.writeFileSync(path.join(staged, "list--pc.png"), "png")
})
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(staged, { recursive: true, force: true })
})

const NOW = new Date("2026-12-26T00:00:00Z")
const daysAgo = (days) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000)

function save(issue, overrides = {}) {
  return saveScreen(root, {
    issue,
    title: `題名${issue}`,
    phase: "before",
    screen: "product-master",
    stagedDir: staged,
    meta: { title: "製品マスタ", states: [] },
    now: NOW,
    ...overrides,
  })
}

describe("saveScreen", () => {
  it("撮り直すと前の画像を残さず入れ替える", () => {
    const dir = save("1", { phase: "after" })
    fs.writeFileSync(path.join(dir, "old--pc.png"), "png")

    save("1", { phase: "after", title: null })

    expect(fs.readdirSync(dir).sort()).toEqual(["list--pc.png", "meta.json"])
    expect(hasShots(root, "1", "before", "product-master")).toBe(false)
    // 題名を取れなかったときは前の題名を残す
    expect(collect(root)[0].title).toBe("題名1")
  })
})

describe("prune", () => {
  it("14日を過ぎた Issue だけを消す", () => {
    save("1", { now: daysAgo(15) })
    save("2", { now: daysAgo(14) })

    expect(prune(root, NOW)).toEqual(["1"])

    expect(fs.existsSync(path.join(root, "1"))).toBe(false)
    expect(hasShots(root, "2", "before", "product-master")).toBe(true)
  })

  it("このツールが作っていないファイル・フォルダは残す", () => {
    save("1", { now: daysAgo(30) })
    fs.writeFileSync(path.join(root, "1", "memo.txt"), "メモ")
    fs.mkdirSync(path.join(root, "photos", "before"), { recursive: true })
    fs.writeFileSync(path.join(root, "photos", "before", "a.png"), "png")

    prune(root, NOW)

    expect(fs.readdirSync(path.join(root, "1"))).toEqual(["memo.txt"])
    expect(fs.existsSync(path.join(root, "photos", "before", "a.png"))).toBe(true)
  })
})

describe("writeViewer", () => {
  it("新しい Issue から並べ、題名のタグでページが壊れない", () => {
    save("1", { now: daysAgo(3) })
    save("2", { title: "</script><b>$&", now: daysAgo(1) })

    const html = fs.readFileSync(writeViewer(root), "utf8")

    expect(collect(root).map(({ issue }) => issue)).toEqual(["2", "1"])
    expect(html).not.toContain("__DATA__")
    expect(html).toContain("\\u003c/script>\\u003cb>$&")
  })
})

it.each([
  ["831", true],
  ["product-list", true],
  ["../etc", false],
  ["", false],
  ["-x", false],
])("Issue の指定 %s", (value, expected) => {
  expect(isValidIssue(value)).toBe(expected)
})

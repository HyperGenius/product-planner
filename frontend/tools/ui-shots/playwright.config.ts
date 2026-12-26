import path from "node:path"
import { defineConfig } from "@playwright/test"

/** 撮影専用の設定（Issue #831）。`npm run shots`（cli.mjs）から使う。`npm run test:e2e` では動かない */
const work = process.env.UI_SHOTS_WORK
if (!work) throw new Error("npm run shots から実行してください")

export default defineConfig({
  testDir: "../../e2e/shots",
  testMatch: "*.shots.ts",
  outputDir: path.join(work, "playwright"),
  globalSetup: "./login.ts",
  fullyParallel: true,
  workers: 3,
  timeout: 60_000,
  reporter: [["line"]],
  use: {
    baseURL: process.env.E2E_BASE_URL,
    storageState: path.join(work, "auth.json"),
    timezoneId: "Asia/Tokyo",
    locale: "ja-JP",
  },
})

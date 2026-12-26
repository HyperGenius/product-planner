import type { Page } from "@playwright/test"
import { defineShots } from "../../tools/ui-shots/kit"

/** 顔認証・指紋認証の設定。一覧は Supabase Auth から取るので、その応答を固定する */

const PASSKEYS = [
  {
    id: "passkey-1",
    friendly_name: "iCloud Keychain",
    created_at: "2026-12-01T03:00:00Z",
    last_used_at: "2026-12-25T03:00:00Z",
  },
  { id: "passkey-2", friendly_name: "Google Password Manager", created_at: "2026-12-20T03:00:00Z" },
]

const mockPasskeys = (items: typeof PASSKEYS | []) => (page: Page) =>
  page.route(/\/auth\/v1\/passkeys\/?(\?|$)/, (route) => route.fulfill({ json: items }))

defineShots({
  screen: "passkeys",
  title: "顔・指紋認証の設定",
  api: {},
  states: [
    {
      id: "empty",
      title: "未登録",
      path: "/settings/passkeys",
      setup: mockPasskeys([]),
      ready: (page) => page.getByText("登録済みの端末はありません"),
      viewports: ["phone", "tablet-portrait", "pc"],
    },
    {
      id: "list",
      title: "登録済み",
      path: "/settings/passkeys",
      setup: mockPasskeys(PASSKEYS),
      ready: (page) => page.getByText("iCloud Keychain"),
      viewports: ["phone", "tablet-portrait", "pc"],
    },
    {
      id: "delete",
      title: "削除の確認",
      path: "/settings/passkeys",
      setup: mockPasskeys(PASSKEYS),
      ready: (page) => page.getByText("iCloud Keychain"),
      prepare: async (page) => {
        await page.getByRole("button", { name: "iCloud Keychainを削除する" }).click()
        await page.getByRole("alertdialog").waitFor()
      },
      viewports: ["phone"],
    },
  ],
})

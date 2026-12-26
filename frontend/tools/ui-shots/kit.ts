import fs from "node:fs"
import path from "node:path"
import { test, type Locator, type Page } from "@playwright/test"
import type { MemberRole } from "@/types/member"

/** 撮影の共通部品（Issue #831）。シナリオは `e2e/shots/<画面>.shots.ts` で `defineShots()` を呼ぶ */

const VIEWPORTS = {
  pc: { label: "PC", width: 1920, height: 1080 },
  "tablet-landscape": { label: "タブレット横", width: 1180, height: 820 },
  "tablet-portrait": { label: "タブレット縦", width: 820, height: 1180 },
  phone: { label: "スマートフォン", width: 390, height: 844 },
} as const
type ViewportId = keyof typeof VIEWPORTS
/** `viewports` を書かない状態で撮る幅。スマートフォンは、そこで使う画面だけ指定して撮る */
const DEFAULT_VIEWPORTS: ViewportId[] = ["pc", "tablet-landscape", "tablet-portrait"]

/**
 * API のパス（クエリは除く。"/products/1/lead-time" の形）→ GET の応答。
 * 値には `src/types` の型を付ける（API の形が変わったときに型エラーで気づくため）。クエリで変えるときは関数にする
 */
export type ApiMocks = Record<string, unknown | ((url: URL) => unknown)>

interface ShotState {
  /** ファイル名に使う英数字 */
  id: string
  /** ビューアに出す名前（「通常」「0件」など） */
  title: string
  path: string
  /** この状態だけ変える応答 */
  api?: ApiMocks
  /** 画面のロール。既定はシナリオの role */
  role?: MemberRole
  /** 撮ってよい状態になったら見える要素。データが入った後に出るものを選ぶ */
  ready: (page: Page) => Locator
  /** 画面を開く前にする準備（ログアウトする、Supabase の応答を固定するなど） */
  setup?: (page: Page) => Promise<unknown>
  /** `ready` の後にする操作（ダイアログを開くなど） */
  prepare?: (page: Page) => Promise<void>
  /** 見えている範囲だけでなく、ページの下まで撮る */
  fullPage?: boolean
  viewports?: ViewportId[]
}

interface ShotScenario {
  /** ファイル名（`<screen>.shots.ts`）と同じにする */
  screen: string
  title: string
  api: ApiMocks
  /** 既定は president */
  role?: MemberRole
  /** 今日の日付で見た目が変わる画面で固定する日時 */
  now?: string
  states: ShotState[]
}

export function defineShots(scenario: ShotScenario) {
  const targets = scenario.states.flatMap((state) =>
    (state.viewports ?? DEFAULT_VIEWPORTS).map((viewport) => ({ state, viewport })),
  )
  targets.forEach(({ state, viewport }, order) => {
    test(`${scenario.title} ${state.title} ${VIEWPORTS[viewport].label}`, async ({ page }) => {
      const { label, width, height } = VIEWPORTS[viewport]
      const unmocked = await mockApi(page, { ...scenario.api, ...state.api }, state.role ?? scenario.role ?? "president")
      if (scenario.now) await page.clock.setFixedTime(new Date(scenario.now))
      await page.setViewportSize({ width, height })
      // 画面が落ちたら、ready の時間切れを待たずに理由を出して失敗させる（応答の形が合わないときに起きる）
      const crashed = new Promise<never>((_, reject) =>
        page.once("pageerror", (error) =>
          reject(new Error(`画面でエラー: ${error.message}\n応答を用意していない API: ${[...unmocked].join(", ")}`)),
        ),
      )
      crashed.catch(() => {})
      const open = async () => {
        await state.setup?.(page)
        await page.goto(state.path)
        await state.ready(page).waitFor()
        await state.prepare?.(page)
        await waitForScrollEnd(page)
      }
      await Promise.race([open(), crashed])
      await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" })
      await page.evaluate(() => document.fonts.ready)

      const overflow = await page.evaluate(measureOverflow)
      const dir = path.join(process.env.UI_SHOTS_WORK ?? "", "shots", scenario.screen)
      const name = `${state.id}--${viewport}`
      await page.screenshot({
        path: path.join(dir, `${name}.png`),
        fullPage: state.fullPage ?? false,
        animations: "disabled",
      })
      fs.writeFileSync(
        path.join(dir, `${name}.json`),
        JSON.stringify({
          screenTitle: scenario.title,
          expected: targets.length,
          order,
          state: state.id,
          title: state.title,
          unmocked: [...unmocked],
          shot: { viewport, label, width, height, file: `${name}.png`, ...overflow },
        }),
      )
    })
  })
}

/**
 * 画面の幅からはみ出した量と、縦にスクロールする量（ブラウザの中で動く）。
 * ページの外枠が `overflow-x: hidden` で、はみ出すと scrollWidth に出ないまま右側が切れるので、要素の位置から求める。
 * 表の枠など、中でスクロールする要素・文字を省略する要素の中身は数えない
 */
function measureOverflow() {
  const root = document.documentElement
  let overflowX = 0
  const visit = (el: Element) => {
    const rect = el.getBoundingClientRect()
    if (rect.width > 0) overflowX = Math.max(overflowX, Math.round(rect.right - root.clientWidth))
    const { overflowX: mode } = getComputedStyle(el)
    const isPageFrame = mode === "hidden" && rect.width >= root.clientWidth
    if (mode !== "visible" && !isPageFrame) return
    for (const child of el.children) visit(child)
  }
  visit(document.body)
  return { overflowX, scrollY: Math.max(0, root.scrollHeight - root.clientHeight) }
}

/** 強調した行への移動など、滑らかなスクロールが止まるまで待つ */
async function waitForScrollEnd(page: Page) {
  const positions = () =>
    page.evaluate(() =>
      [document.documentElement, ...document.querySelectorAll("*")].map((el) => el.scrollTop).join(),
    )
  let before = await positions()
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(150)
    const after = await positions()
    if (after === before) return
    before = after
  }
}

/** すべての API を固定応答にする。用意の無い GET は []、書き込みは {} を返す */
async function mockApi(page: Page, mocks: ApiMocks, role: MemberRole): Promise<Set<string>> {
  const unmocked = new Set<string>()
  const all: ApiMocks = {
    "/tenant/members/me": { user_id: "user-1", email: "test@example.com", full_name: "テスト", role },
    ...mocks,
  }
  await page.route(`${process.env.UI_SHOTS_API_URL}/**`, async (route) => {
    const url = new URL(route.request().url())
    if (route.request().method() !== "GET") return route.fulfill({ json: {} })
    if (!(url.pathname in all)) {
      unmocked.add(url.pathname)
      return route.fulfill({ json: [] })
    }
    const mock = all[url.pathname]
    return route.fulfill({ json: typeof mock === "function" ? mock(url) : mock })
  })
  return unmocked
}

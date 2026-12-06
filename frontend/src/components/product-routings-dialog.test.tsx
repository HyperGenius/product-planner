import { describe, expect, it } from "vitest"
import { http, HttpResponse } from "msw"
import { render, screen, userEvent, waitFor, within } from "@/test-utils/render"
import { server } from "@/test-utils/msw/server"
import { API_BASE, sampleProducts } from "@/test-utils/msw/handlers"
import type { ProcessRouting } from "@/types/process-routing"
import { ProductRoutingsDialog } from "./product-routings-dialog"

const PRODUCT = sampleProducts[0]

function routing(
  id: number,
  sequence_order: number,
  process_name: string,
  times: { setup?: number; unit?: number } = {},
): ProcessRouting {
  return {
    id,
    product_id: PRODUCT.id,
    process_name,
    equipment_group_id: null,
    sequence_order,
    setup_time_seconds: times.setup ?? 0,
    unit_time_seconds: times.unit ?? 1,
    is_confirmed: true,
    confirmed_by: null,
    confirmed_at: null,
    tenant_id: "tenant-1",
    created_at: "2026-09-01T00:00:00Z",
    updated_at: "2026-09-01T00:00:00Z",
  }
}

function setup(role = "president", masterProcessNames: string[] = []) {
  let untrackedRequested = false
  server.use(
    http.get(`${API_BASE}/daily-reports/process-names`, () => HttpResponse.json(masterProcessNames)),
    http.get(`${API_BASE}/tenant/members/me`, () =>
      HttpResponse.json({ user_id: "u-1", email: "member@example.com", full_name: "テスト", role }),
    ),
    http.get(`${API_BASE}/process-routings`, () =>
      HttpResponse.json([
        routing(11, 1, "プレス", { setup: 1800, unit: 4 }),
        routing(12, 2, "検査", { setup: 0, unit: 90 }),
      ]),
    ),
    http.get(`${API_BASE}/equipment-groups`, () => HttpResponse.json([])),
    http.post(`${API_BASE}/orders/simulate`, () => HttpResponse.json({ process_schedules: [] })),
    http.get(`${API_BASE}/untracked-process-names`, () => {
      untrackedRequested = true
      return HttpResponse.json([])
    }),
  )
  render(<ProductRoutingsDialog product={PRODUCT} open onOpenChange={() => {}} />)
  return { untrackedRequested: () => untrackedRequested }
}

function rowOf(processName: string): HTMLElement {
  return screen.getByRole("row", { name: `${processName}を編集` })
}

describe("ProductRoutingsDialog のレイアウト（Issue #717）", () => {
  it("工程の表の横に追加のフォームを並べず、仕組みの説明はヘルプに置く", async () => {
    setup()
    const user = userEvent.setup()
    const dialog = await screen.findByRole("dialog")
    await screen.findByRole("cell", { name: "プレス" })

    // 表・追加のフォーム・目安は縦に並ぶ（表の右に別の列を作らない）
    const table = within(dialog).getByRole("table")
    const form = within(dialog).getByRole("region", { name: "工程を追加" })
    expect(table.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(table.closest(".grid")).toBeNull()

    // 仕組みの説明はダイアログの本文に書かない
    for (const text of ["単体換算", "定期集計", "サーバーに反映", "上下ボタン"]) {
      expect(dialog).not.toHaveTextContent(text)
    }

    await user.click(within(dialog).getByRole("button", { name: "ヘルプを開く" }))
    const help = await screen.findByRole("dialog", { name: "工程管理" })
    expect(help).toHaveTextContent("「変更を保存」を押したときにまとめて反映します")
    expect(help).toHaveTextContent("行を押すと、表の下のフォームでその工程を編集・削除できます")
  })

  it("段取り時間・単位時間は分・時間に直して出し、見出しに単位を書かない", async () => {
    setup()
    await screen.findByRole("cell", { name: "プレス" })
    const headers = screen.getAllByRole("columnheader").map((th) => th.textContent)
    expect(headers).toEqual(["順序", "工程名", "設備グループ", "段取り", "1個あたり", "確定"])

    const press = within(rowOf("プレス")).getAllByRole("cell").map((td) => td.textContent)
    expect(press.slice(3, 5)).toEqual(["30分", "4秒"])
    const inspection = within(rowOf("検査")).getAllByRole("cell").map((td) => td.textContent)
    expect(inspection.slice(3, 5)).toEqual(["－", "1分30秒"])
  })

  it("日報で追うかの設定は出さず、取得もしない（日報の実績の画面で設定する）", async () => {
    const { untrackedRequested } = setup()
    await screen.findByRole("cell", { name: "プレス" })

    expect(screen.queryByRole("checkbox")).toBeNull()
    expect(screen.queryByText(/日報で追わない工程/)).toBeNull()
    expect(untrackedRequested()).toBe(false)
  })
})

describe("ProductRoutingsDialog の行での編集・削除（Issue #717）", () => {
  it("行を押すと下のフォームが編集に切り替わる", async () => {
    setup()
    const user = userEvent.setup()

    await user.click(await screen.findByRole("cell", { name: "プレス" }))

    const form = screen.getByRole("region", { name: "工程を編集" })
    expect(within(form).getByLabelText("工程名")).toHaveTextContent("プレス")
    expect(within(form).getByLabelText("段取り (秒)")).toHaveValue(1800)
    expect(within(form).getByRole("button", { name: "更新" })).toBeInTheDocument()
    expect(rowOf("プレス")).toHaveAttribute("aria-selected", "true")

    // キャンセルで追加に戻る
    await user.click(within(form).getByRole("button", { name: "キャンセル" }))
    expect(screen.getByRole("region", { name: "工程を追加" })).toBeInTheDocument()
    expect(rowOf("プレス")).toHaveAttribute("aria-selected", "false")
  })

  it("行にフォーカスして Enter でも編集に切り替わる", async () => {
    setup()
    const user = userEvent.setup()
    await screen.findByRole("cell", { name: "検査" })

    rowOf("検査").focus()
    await user.keyboard("{Enter}")

    expect(within(screen.getByRole("region", { name: "工程を編集" })).getByLabelText("工程名")).toHaveTextContent("検査")
  })

  it("行の中の並べ替えのボタンを押しても編集に切り替わらない", async () => {
    setup()
    const user = userEvent.setup()

    await user.click(await screen.findByRole("button", { name: "検査を上へ移動" }))

    expect(screen.getByRole("region", { name: "工程を追加" })).toBeInTheDocument()
    const names = screen.getAllByRole("row").slice(1).map((tr) => tr.getAttribute("aria-label"))
    expect(names).toEqual(["検査を編集", "プレスを編集"])
  })

  it("編集中のフォームから削除でき、確認してから表から消す", async () => {
    setup()
    const user = userEvent.setup()

    await user.click(await screen.findByRole("cell", { name: "検査" }))
    const form = screen.getByRole("region", { name: "工程を編集" })
    await user.click(within(form).getByRole("button", { name: "削除" }))

    const confirm = await screen.findByRole("alertdialog")
    expect(confirm).toHaveTextContent("検査")
    await user.click(within(confirm).getByRole("button", { name: "削除" }))

    await waitFor(() => expect(screen.queryByRole("row", { name: "検査を編集" })).toBeNull())
    expect(screen.getByRole("region", { name: "工程を追加" })).toBeInTheDocument()
    expect(screen.getByText("未保存の変更があります")).toBeInTheDocument()
  })

  it("追加のフォームには削除を出さない", async () => {
    setup()
    await screen.findByRole("cell", { name: "プレス" })

    const form = screen.getByRole("region", { name: "工程を追加" })
    expect(within(form).queryByRole("button", { name: "削除" })).toBeNull()
  })
})

describe("ProductRoutingsDialog の工程名の選択", () => {
  const MASTER_NAMES = ["検査", "切削加工", "プレス"]

  async function openProcessNamePicker(user: ReturnType<typeof userEvent.setup>) {
    await screen.findByRole("cell", { name: "プレス" })
    const form = screen.getByRole("region", { name: "工程を追加" })
    await user.click(within(form).getByRole("combobox", { name: "工程名" }))
    return form
  }

  // 設備グループの <select> の option と分けるため、工程名の一覧（cmdk の listbox）に絞る
  function optionNames() {
    return within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent)
  }

  it("登録済みの工程名から選んで追加できる", async () => {
    setup("president", MASTER_NAMES)
    const user = userEvent.setup()

    const form = await openProcessNamePicker(user)
    await waitFor(() => expect(optionNames()).toEqual(MASTER_NAMES))
    await user.click(screen.getByRole("option", { name: "切削加工" }))

    const trigger = within(form).getByRole("combobox", { name: "工程名" })
    expect(trigger).toHaveTextContent("切削加工")
    await user.selectOptions(within(form).getByLabelText("設備グループ"), "none")
    await user.click(within(form).getByRole("button", { name: "追加" }))

    expect(await screen.findByRole("row", { name: "切削加工を編集" })).toBeInTheDocument()
    // 追加したらフォームは空に戻る
    expect(trigger).toHaveTextContent("工程名を選択")
  })

  it("検索欄で絞り込み、一覧に無い工程名は新しい工程名として使える", async () => {
    setup("president", MASTER_NAMES)
    const user = userEvent.setup()

    const form = await openProcessNamePicker(user)
    await waitFor(() => expect(optionNames()).toEqual(MASTER_NAMES))
    const search = screen.getByPlaceholderText("工程名で検索・新しい工程名を入力")

    // 一部が合う工程名を残し、入力した名前もそのまま使えるようにする
    await user.type(search, "切削")
    expect(optionNames()).toEqual(["切削加工", "新しい工程名「切削」"])

    // 登録済みと同じ名前なら新しい工程名としては出さない
    await user.clear(search)
    await user.type(search, "検査")
    expect(optionNames()).toEqual(["検査"])

    await user.clear(search)
    await user.type(search, " バリ取り ")
    await user.click(screen.getByRole("option", { name: "新しい工程名「バリ取り」" }))
    expect(within(form).getByRole("combobox", { name: "工程名" })).toHaveTextContent("バリ取り")

    // 未保存で足した工程名も、次からは選択肢に出る
    await user.selectOptions(within(form).getByLabelText("設備グループ"), "none")
    await user.click(within(form).getByRole("button", { name: "追加" }))
    await screen.findByRole("row", { name: "バリ取りを編集" })
    await user.click(within(form).getByRole("combobox", { name: "工程名" }))
    await waitFor(() => expect(optionNames()).toEqual([...MASTER_NAMES, "バリ取り"]))
  })

  it("行を押して編集するときは、その工程名に印を付ける", async () => {
    setup("president", MASTER_NAMES)
    const user = userEvent.setup()

    await user.click(await screen.findByRole("cell", { name: "検査" }))
    const form = screen.getByRole("region", { name: "工程を編集" })
    await user.click(within(form).getByRole("combobox", { name: "工程名" }))

    const selected = await screen.findByRole("option", { name: "検査" })
    expect(selected.querySelector("svg")).not.toHaveClass("opacity-0")
    expect(screen.getByRole("option", { name: "プレス" }).querySelector("svg")).toHaveClass("opacity-0")
  })
})

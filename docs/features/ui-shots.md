# 画面の変更前後の撮影（Issue #831）

UI を変えるときに、変更前後の画面をダミーデータで撮り、1枚の HTML で見比べる開発用のツール。

## 役割の範囲

| 確かめること | 場所 |
|---|---|
| Issue の意図が画面に反映されているか | 手元（このツール） |
| 実際のデータで正しく動くか | 本番環境（相当） |

API の応答はすべてダミーなので、撮影できたことは、API・DB・実データで動くことを意味しない。

## 使い方

`frontend/` で実行する。前提はローカルの Supabase（ログインに使う）と `.env.local` だけで、バックエンドは起動しなくてよい。
worktree に `.env.local` が無ければ、元のリポジトリのものを読む。

```bash
npm run shots -- before 831 product-master   # 変更前（現状）
npm run shots -- after 831 product-master    # 変更後
npm run shots -- open                        # ビューアを開く
```

| オプション | 動作 |
|---|---|
| `--force` | 撮影済みの「変更前」を撮り直す（付けなければ残す） |
| `--no-open` | 撮影の後にビューアを開かない |

Claude Code からはスキル `/ui-shots`（`.claude/skills/ui-shots/SKILL.md`）で使う。

## 動き

1. `NEXT_PUBLIC_SUPABASE_URL` がローカルでなければ中止する
2. 空いているポートで `next dev` を起動し、1回だけログインする
3. シナリオの状態 × 画面の幅（PC 1920・タブレット横 1180・タブレット縦 820）を撮る。スマートフォン（390）は、状態の `viewports` に指定したときだけ撮る。API（`localhost:8000`）は外へ出さず、
   用意した応答を返す。用意の無い GET は `[]`、書き込みは `{}` を返し、`[]` を返したパスを最後に出す
4. 全部撮れた画面だけ、保存先の画像と入れ替える。1枚でも失敗したら前の画像を残す
5. 起動した `next dev` を止め、古い画像を片付け、ビューアを作り直して開く

同じフォルダで `npm run dev` が動いていると、Next.js が2つ目の起動を断ることがある。そのときは止めてから撮る。

## 保存先と片付け

`~/Pictures/product-planner-shots/`（環境変数 `UI_SHOTS_DIR` で変えられる）。どの worktree から撮っても同じ場所に入る。

- 「変更前」は最初の1回を残し、「変更後」は撮るたびに置き換える
- 最後の撮影から14日たった Issue の画像を、次に撮ったときに消す。消すのは印（`.ui-shots.json`）のある Issue のフォルダの
  `before` / `after` だけで、ほかのファイルは残す

## ビューア

`index.html` 1枚で、サーバーは要らない。Issue・画面・状態・画面の幅を選ぶ。

| 操作 | 動作 |
|---|---|
| ← / → | 画面の幅 → 状態 → 画面の順に進む |
| 画像をクリック | 等倍で開く |
| 拡大中の ↑ / ↓ | 変更前と変更後を同じ位置で切り替える |

画像の上に、横のはみ出し・縦スクロールの量を出す。ページの外枠が `overflow-x: hidden` なので、横のはみ出しはページの
`scrollWidth` では分からない（右側が切れるだけになる）。要素の位置から測っている。

## シナリオを足す

`frontend/e2e/shots/<画面>.shots.ts` で `defineShots()` を呼ぶ（手本は `product-master.shots.ts`）。`npm run test:e2e` では動かない。

- `api` のダミーデータは変数に `src/types` の型を付ける。API の形が変わったときに `tsc` で気づける
- 応答の形が合わず画面が落ちると、理由と、応答を用意していない API を出してすぐ失敗する。`[]` でなくオブジェクトを返す API は `api` に足す
- 日付で見た目が変わる画面は `now` で今日を固定する
- 前からある `page.route()` で撮る E2E（`shipping-pages.spec.ts` など）はそのまま残している。その画面を次に直すときに移す

## 関連ファイル

| ファイル | 役割 |
|---|---|
| `frontend/tools/ui-shots/cli.mjs` | コマンド。起動・撮影・停止 |
| `frontend/tools/ui-shots/kit.ts` | シナリオの共通部品 `defineShots()` |
| `frontend/tools/ui-shots/login.ts` / `playwright.config.ts` | ログイン・撮影用の Playwright の設定 |
| `frontend/tools/ui-shots/store.mjs` | 保存・片付け・ビューアの生成 |
| `frontend/tools/ui-shots/viewer.html` | ビューアのひな形 |
| `frontend/e2e/shots/` | 画面ごとのシナリオ |

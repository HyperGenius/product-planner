# CLAUDE.md — `frontend/` での作業ガイドライン

Next.js + TanStack Query + shadcn/ui のフロントエンド全体に効く規約。業務領域ごとの注意は `.claude/rules/` にある（該当するファイルを開くと読み込まれる。一覧はルートの `CLAUDE.md`）。E2E は [e2e/CLAUDE.md](e2e/CLAUDE.md)。

## 開発ツール

- **TypeScript は 7（Issue #842）**: 6 までの JavaScript API が無いので、`typescript` を `import` して使うツールは対応を確かめてから足す
  （[docs/features/frontend-dev-tools.md](../docs/features/frontend-dev-tools.md)）
- **Node.js・Next.js・React・TypeScript の版を上げるとき**: [docs/infra/frontend-versions.md](../docs/infra/frontend-versions.md) の制約と順番を見て、同じ PR で表を更新する
- **Node.js は 24（Issue #845）**: 版は `.nvmrc`（手元・CI）と `package.json` の `engines`（Vercel）の2か所に書く。上げるときは両方と `@types/node` をそろえる
- **リクエストの入口は `src/proxy.ts`（Issue #850）**: Next.js 16 で `middleware.ts` から改名された。`middleware.ts` を作り直さない。
  実行環境は Node.js 固定で、`runtime` を指定するとビルドが失敗する
- **lint は Oxlint（Issue #837）**: 抑制は `// oxlint-disable-next-line <ルール> -- <理由>` と書く。ただし既存の
  `eslint-disable-next-line react-hooks/exhaustive-deps` は `oxlint-disable` に書き換えない（React Compiler がこの文字列を読んで
  そのコンポーネントを最適化から外しているため、書き換えるとビルド結果が変わる）
- **`@supabase/supabase-js`・`@supabase/ssr` を上げるとき（Issue #847）**: 2つの組み合わせ（`ssr` の peer dependency）を確かめ、
  `e2e/auth-login.spec.ts`（メール・PIN・ログアウト）と `e2e/passkey-login.spec.ts` を流す
- **ログアウトは `signOut({ scope: "local" })`（Issue #863）**: 既定の `global` は、ほかの端末もログアウトさせ、通信に失敗すると
  Cookie が残る。全端末のログアウトは開発者が `scripts/logout-user-prod.sh` で行う（[docs/features/device-trust-pin-auth.md](../docs/features/device-trust-pin-auth.md)）

## データ取得・型・日付

- **データ取得**: TanStack Query (`useQuery` / `useMutation`) で統一。`useEffect` でのフェッチ禁止
- Union 文字列型（`Order["status"]` 等）でルックアップテーブルを引くときは `Record<string, T>` ではなく
  `Record<Order["status"], T>` で全ケースを明示する。値が増えたときに型エラーで気づける（PR #409）
- **URL クエリを Union 型にキャストするとき（`?status=` 等）**: `searchParams.get(...) as StatusFilter`
  のように無検証で `as` キャストすると、URL 直接編集・ブックマーク由来の未知の値で「該当なし」の誤表示や
  タブの選択状態不整合を起こす（Issue #460 PR #465 Copilotレビュー指摘）。既知の値の集合
  （`STATUS_TABS` の値＋タブ非表示の派生フィルタ等）と照合し、外れていたらデフォルト値へクランプする
  ヘルパー関数を挟むこと（`use-orders-page.ts` の `toValidStatusFilter()` が実装例。廃止した値を別の値へ寄せるのもここで行う）。同様に、ロール等の
  Union 型を受け取る関数は引数を `Role | string` のように広げず `Role | null` のまま保つ（`string` を混ぜると
  呼び出し側のタイプミスをコンパイル時に検知できなくなる）
- **日付文字列のパース（Frontend）**: `orders` の `confirmed_deadline` / `simulated_deadline` /
  `desired_deadline` / `scheduling_start_date` / `order_date` 等は**日付のみ（`"YYYY-MM-DD"`、時刻を持たない）**。
  `new Date("2026-09-08")` は **UTC 深夜**として解釈されるため、端末のタイムゾーン次第で日付が前日にズレる
  （「今日の納期」カウントや一覧の表示日付が1日ずれる）。日付のみのフィールドは必ず
  `parseISO()`（`date-fns`、ローカル深夜として解釈）でパースする。`created_at` 等の**タイムスタンプ**
  （時刻・TZ 付き）は `new Date()` で可（PR #409）
- **Tailwind クラス文字列から特定のクラスを抽出するとき**: `"bg-red-600 text-white hover:bg-red-600"` のような
  複数クラスをまとめて持つ定数（例: `DeadlineBadge.tsx` の `STATUS_CLASS`）から特定の役割のクラス（背景色等）
  だけを取り出して別の要素（凡例のスウォッチ等）に使い回す場合、`.split(" ")[0]` のような**位置依存**の抽出は
  クラスの並び順を変えただけで壊れる。`.split(" ").find((c) => c.startsWith("bg-"))` のように**接頭辞で検索**
  する（Issue #444 の凡例実装、PR #449 Copilotレビュー指摘）

## 単体テスト（Vitest）

- **フロントエンド単体テスト**: Vitest + React Testing Library + MSW（`frontend/vitest.config.mts`）。
  Playwright（`frontend/e2e/`）とは物理的に分離し、テストは対象コードにコロケーション配置（`Foo.tsx` の隣に `Foo.test.tsx`）。
  - HTTP は必ず MSW 経由。TanStack Query を使うフック／コンポーネントは `@/test-utils/render` の
    `render` / `renderHook`（`retry: false` 済み。生 RTL を直接使うと失敗クエリでテストがハングする）を使う
  - 応答を宣言していないリクエストがあるとテストが失敗する（Issue #857）。多くの画面が引く API は `test-utils/msw/handlers.ts` に
    既定（0件）を、そのテストだけのものは `server.use()` に書く
  - 認証（`@/utils/supabase/client`）は `vitest.setup.ts` で全テスト共通モック済み。セッション状態は
    `@/test-utils/supabase` の `setSupabaseSession()`、パスキーの応答は `passkeyAuth` で制御する（各テストで `vi.mock` し直さない）
  - `NEXT_PUBLIC_API_URL` / MSW の `API_BASE` は `.env.local.sample`・CI と同じ `http://localhost:8000`
    （`/api` を付けない。`apiClient` が `NEXT_PUBLIC_API_URL + endpoint` で組む）
  - 日付ロジックのテストは端末 TZ 非依存に書く（`new Date(y, m, d)` でローカル深夜を作る等）
  - 詳細・基盤メンテ時の注意（`@testing-library/dom` を明示 devDep 化、`export *` 禁止、`vite-tsconfig-paths` 不使用の理由）は
    [docs/features/frontend-unit-testing.md](../docs/features/frontend-unit-testing.md)

## 一覧・表

- **一覧が中心の画面の外枠（Issue #671）**: ページを画面の高さに収めて表の中だけをスクロールさせる。外枠は `ListPageLayout`
  （`components/layout/list-page-layout.tsx`。高さ `100dvh − 6.75rem` はここ1か所）、表は `ScrollTable`（`components/scroll-table.tsx`。
  見出しの固定・読み込み中／エラー／0件）、注文の表は `OrdersTable` に `fill` を付ける。`max-h-[calc(100vh-Nrem)]` のような当て推量や、
  画面ごとの `h-[calc(100dvh-...)]` を新しく書かない（マスタのタブの下に置く画面は `belowMasterNav` を付ける）。`ListPageLayout` の中では `container py-6 px-4` を付けず、`Tabs` には `min-h-0 flex-1`、
  `TabsContent` には `flex min-h-0 flex-col` を付ける。タブレット用に部品を分けない（縦が低いときは表の最低の高さ 16rem を超えた分だけページがスクロールする）。
  jsdom はレイアウトを計算しないので、スクロールの見え方は Playwright でページの `scrollHeight` と枠の `scrollTop` を測って確かめる
- **幅が狭いとき（縦向きタブレット 820px、Issue #833）**: 本文の `<main>`（`authenticated-layout.tsx`）は `min-w-0` で画面の幅に収めている。外すと表の最小幅まで
  `<main>` が広がり、外枠が `overflow-x: hidden` なので右側が切れてスクロールもできない。表は枠（`overflow-auto`）の中で横スクロールさせ、
  列が1文字ずつ折り返さないよう見出しに `max-lg:min-w-*` / `max-lg:whitespace-nowrap` を付ける（`orders-table.tsx`。
  `max-lg:` 無しだと横向き 1180px でも表が広がり、右端の承認ボタン等が枠の外へ隠れる）。見出しとボタンの行は `flex-wrap`、
  数の多いタブは `max-w-full overflow-x-auto` にする。はみ出しは `npm run shots` が測る
- **ダイアログの説明（Issue #857）**: 見出しの下の説明文は `<p>` ではなく `DialogDescription` / `SheetDescription` で書く。説明文が無いときは
  `aria-describedby={undefined}` を付ける（付けないと Radix が警告を出す）。`AlertDialog` は `undefined` でも警告が出るので、
  `AlertDialogDescription`（画面に出さないなら `className="sr-only"`）を必ず置く
- **スクロールする表の見出しを `sticky` にするとき**: shadcn の `Table` は自前で `overflow-auto` の div を挟むので、その外側のスクロール
  コンテナに対して `sticky top-0` が効かない。スクロール領域の中では素の `<table>`（`TableHeader` / `TableRow` 等は流用可）を使う。
  ダイアログは `max-h-[85dvh] flex flex-col` ＋ 表の領域 `min-h-0 flex-1 overflow-y-auto` にすると低い画面でもフッターが重ならない
  （`bulk-approve-confirm-dialog.tsx`、Issue #617）
- **一覧のセルを折り返さず省略するとき**: shadcn の `Table` は自動レイアウトなので、`td` の `truncate` / `max-w-*` は効かない
  （列が文字列の長さまで広がる）。`<Table className="table-fixed">` にして見出しの幅で列幅を決める（Issue #503）
- **一覧の行全体をクリック可能にするとき**: 行内の `DropdownMenu` / `Popover` の中身はポータルに描画されるが、React の合成イベントは
  ポータルからも React ツリー上の親（行）へ伝播するので、メニュー項目のクリックで行の `onClick` も発火する。行のハンドラでは
  `e.currentTarget.contains(e.target)` で DOM 上の行外（ポータル）のクリックを除外し、行内のボタン・リンク等も `closest()` で除外する
  （前例は受注一覧の `order-table-row.tsx`、Issue #527）。確定済み注文の確認モーダルは編集モーダルと外枠
  （`components/orders/order-dialog-layout.tsx`）を共有しているので、どちらかの見た目を変えるときはここを直す

## ダイアログ・入力部品

- **ダイアログで表の横にフォーム・カードの列を並べない**: 工程管理ダイアログ（`ProductRoutingsDialog`）は表の右に追加フォーム等の列を置いていたため、
  8列の表が残りの幅に押し込まれ、工程名・設備グループが1文字ずつ縦に折り返した（Issue #717）。表は全幅にし、フォーム・補助の情報は表の下に置く
  （本文の幅で `@container` で折り返す）。固定幅の列の見出しは `whitespace-nowrap`、表には `min-w-*` を付けて縮みすぎたら枠の中で横スクロールさせる。
  見た目は `e2e/product-routings-dialog-layout.spec.ts` のように3つの幅で列幅・見出しの高さを測って確かめる。
  このダイアログは行ごとの編集・削除のアイコンを置かず、行を押すと下のフォームが編集に切り替わり、削除もフォームに置く（列を減らすため）。
  段取り・1個あたりの時間は表だけ `formatRoutingSeconds()` で分・時間に直し、入力・保存は秒のまま
- **ページの説明（定義・判定条件・状態の移り変わり）は見出しの横の「?」に置く**: 共通部品 `PageHelp` / `PageHelpSection`（`components/page-help.tsx`）を
  見出しの横に置く（`DashboardHeader` の `help`、`ListPageLayout` の `help`）。「見方」「ヘルプ」のような文字ボタンや、画面ごとに作ったヘルプのダイアログは作らない
  （送品の消し込みの `ShippingHelp`、社長ダッシュボードの `PresidentHelp` が前例。Issue #803）。文言の方針は [docs/ui-writing-guidelines.md](../docs/ui-writing-guidelines.md) の7章
- **確認ダイアログで非同期処理の完了を待つとき**: `AlertDialogAction` はクリックした時点で閉じるので、ミューテーションの完了を待って
  閉じたい（失敗時は開いたまま残したい）場合は `AlertDialogFooter` に普通の `Button` を置き、成功時に `open` を false にする（Issue #503）
- **マスタを選ぶ検索付きコンボボックス（`Popover` + `Command`）**: 件数が増えうるマスタの選択は `Select` を使わずこちらにする
  （`SelectContent` は最大高さが無く、ダイアログ内で画面からはみ出す。Issue #509）。`CommandItem` の `value` を ID にするときは、
  表示名・略称等を `keywords` に渡して `Command` の `filter` で照合する（cmdk 既定は `value` 照合なので ID で検索されてしまう）。
  任意項目は「選択を解除」項目を `keywords` 無しで置くと検索中は自動で隠れる。分割ダイアログ等で1画面に複数並ぶ部品はラベルと
  トリガーの `id` を固定にせず `React.useId()` にする（前例は `components/customer-selector.tsx`）。
  入力した文字で現れる項目（「新しい工程名「…」」のように一覧に無い値を使う項目）は、cmdk が入力前の `keywords` で絞って隠すので、
  出す条件を自前で決めて `CommandItem` と、それを入れた `CommandGroup` の両方に `forceMount` を付ける（グループは中の項目が絞り込みに
  1つも当たらないと隠れる）。この場合 `CommandEmpty` は項目の数に `forceMount` 分を数えないので、空の表示も自前で出す（`components/products/process-name-combobox.tsx`）
- **工程などで中身が切り替わるダイアログ（Issue #633）**: 切り替えで件数が変わるリスト（引き当て元の候補）は、`DialogContent` が
  中央寄せのため高さの変化で上下とも動く。リストは固定高＋`overflow-y-auto` の枠に入れ、0件でも枠を消さずに空表示を枠内に出す。
  見出しに件数を出して隠れた分に気づけるようにする。折り返す説明文には `min-h-*` を付ける
- **Radix の `Dialog` の中身の DOM にマウント時に触れるとき**: ポータルは最初の描画の後に中身を DOM へ入れるので、ダイアログの
  フォームの `useEffect(..., [])` では `ref.current` が null。コールバック ref（`useCallback(node => ..., [])`）で要素が付いた時点に動かす。
  スクロール枠の中の行を見せるときは `scrollIntoView` ではなく枠の `scrollTop` を動かす（ダイアログ本体までスクロールする）。
  登録前の注意は本文のスクロールの外（ボタンの上）に置き、`DialogContent` は `flex max-h-[85dvh] flex-col` ＋本文 `min-h-0 flex-1 overflow-y-auto`

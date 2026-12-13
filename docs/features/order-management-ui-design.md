# 受注管理画面 UI 設計ガイド

受注管理画面（`/orders`）を「ユーザーの関心ごとベース」で再設計する際の設計思想・改善方針・実装パターンをまとめる。

---

## 設計の基本方針

受注管理は「今何をすべきか」が常にわかる画面を目指す。マスタ管理が「探して編集する」操作主体であるのに対し、受注管理は「未対応の受注を見つけて次の行動を取る」ことが主体。

1. **関心ごとを先に見せる** — 画面上部に「対応が必要な受注」のサマリーを表示し、一覧を下にスクロールする前に状況を把握できるようにする
2. **欠けた情報を促す** — 入力が任意のフィールド（顧客・希望納期）が未設定の注文は警告を表示し、補完を促す
3. **次のアクションを文脈で変える** — 注文のステータス・シミュレーション実行状況に応じて表示するボタンを変える
4. **確定納期を永続化する** — シミュレーション確定時に算出された生産完了予定日を `confirmed_deadline` として保存し、一覧で参照できるようにする

---

## 一覧の画面の外枠とスクロール（Issue #671）

一覧が中心の画面は、ページを画面の高さに収めて**表の中だけ**をスクロールさせる。見出し・案内・タブ・絞り込みは常に画面内に残る。

| 部品 | 役割 |
|---|---|
| `components/layout/list-page-layout.tsx`（`ListPageLayout`） | 見出し（タイトル・説明・右の操作）と本文の縦 flex。高さ `h-[calc(100dvh-6.75rem)]`（レイアウトのヘッダー 3.75rem ＋ 上下の余白 3rem を引いた値）をここ1か所に持つ |
| `components/scroll-table.tsx`（`ScrollTable`） | 枠・スクロール・見出しの行の固定・読み込み中／エラー／0件の表示。既定は親の縦 flex の残りの高さ（`min-h-64 flex-1`）を使う |
| `components/orders/orders-table.tsx`（`OrdersTable`） | 注文の表。枠は `ScrollTable`。`fill` を付けると `ListPageLayout` の残りの高さを使い、付けない画面は従来の `max-h-[calc(100vh-20rem)]` |

- `ScrollTable` は shadcn の `Table` ではなく素の `<table>` で組む（shadcn の `Table` は内側に `overflow-auto` の div を挟むので、見出しの `sticky` が外側の枠に対して効かない。#671 以前の `OrdersTable` は見出しが固定されていなかった）。`TableHeader` / `TableRow` / `TableCell` はそのまま使える。見出しの下線は `border-collapse` だと行と一緒にスクロールするので影で引く
- `ListPageLayout` を使う画面では `container mx-auto py-6 px-4` を付けない（余白はレイアウト `authenticated-layout.tsx` が持つ。二重に付けると高さの計算がずれる）
- `Tabs` で一覧を切り替えるときは、`Tabs` に `min-h-0 flex-1`、`TabsContent` に `flex min-h-0 flex-col` を付ける（無いと flex の子が内容の高さまで伸びてページが動く）
- 縦が低い画面（タブレットの縦向き等）で表の領域が 16rem を下回るときは、はみ出した分だけページ側がスクロールする。タブレット用に部品を分けない
- 適用済み: 送品の消し込み・弥生の名寄せ。日報の名寄せ（#643）・生産スケジュール（#578）は同じ高さの計算を各画面に書いている。すべての注文・起票の確認・承認は `OrdersTable` の `fill` 無し。触るときに移す

---

## 現状の課題

| 課題 | 詳細 |
|---|---|
| 確定ボタンのみ | 下書き注文への操作が「確定」しかない。再シミュレーション・編集ができない |
| 欠損情報が見えない | 顧客未設定・希望納期未設定の注文が視覚的に区別されない |
| 確定納期が保存されない | confirm 実行後に生産完了予定日が DB に残らず、一覧で確認できない |
| ステータスフィルターなし | draft/confirmed/completed/canceled を絞り込む手段がない |
| 注文の編集手段がない | 一度作成した注文を修正するには API を直接叩くしかない |

---

## 注文一覧ページ改善設計 (`/orders`)

> [!NOTE]
> Epic #553 で作業の入口を「起票の確認」「承認」「送品の消し込み」の各画面に分け、`/orders` は検索と履歴のための
> 「すべての注文」に整理した（Issue #558）。この節のアテンションカード・「対応が必要」タブ・行の作業ボタンは
> 当時の設計の記録として残している。現在の構成は「[すべての注文](#すべての注文orders、issue-558)」を参照。

### ページ構成

```
[ページヘッダー] 受注管理                     [+ 新規注文]

┌─────────────────────────────────────────────────────────┐
│  アテンションカード（サマリー）                          │
│  ┌─────────────────────┐  ┌────────────────────────────┐│
│  │ 下書き               │  │ 情報不足                   ││
│  │ 3件 未確定           │  │ 2件（顧客・希望納期 未設定）││
│  │ [下書きを見る]       │  │ [確認する]                 ││
│  └─────────────────────┘  └────────────────────────────┘│
└─────────────────────────────────────────────────────────┘

[ステータスフィルター: すべて | 下書き | 確定済 | 完了 | キャンセル]

[注文テーブル]

[ページネーション]
```

### アテンションカード

> Issue #558 で削除した（`order-notification-cards.tsx`）。下書きの区分・情報不足・工程未入力は「起票の確認」（Issue #555）で扱う。

画面上部に 2 枚のサマリーカードを並べる。

**カード1: 下書き件数 (STEP 2)**
- `status === 'draft'` の件数を表示
- カード自体はクリック不可（ナビゲーション役割なし）
- カード内の「下書きを確定する →」ボタンを押すとステータスフィルターを「下書き」に絞り込み

**カード2: 情報不足件数 (STEP 1)**
- `customer_id === null` または `desired_deadline === null` の件数を表示（ステータス問わず）
- カード自体はクリック不可（ナビゲーション役割なし）
- 「情報不足」はフィルタータブに存在しないため、カードは件数の認知・注意喚起のみを担う
  - 内訳（顧客未設定 N 件 / 希望納期未設定 N 件）を補足テキストで表示する

件数が 0 の場合はカードを非表示にする（画面を圧迫しない）。

### ステータスフィルター

URL クエリパラメータ `?status=` で管理（マスタ画面と同じパターン）。

フィルタータブは `orders.status` の値のみに限定する。「情報不足」「工程未確認」は `orders.status` に存在しない派生的な概念であり、同列に扱うと軸が混在してユーザーを混乱させる（詳細は「設計上の決定事項」参照）。

| フィルター値 | 表示ラベル | 対象 |
|---|---|---|
| (なし) | すべて | 全注文（既定） |
| `draft` | 下書き | status='draft'（シミュ済みの下書きを含む） |
| `pending_approval` | 承認待ち | status='pending_approval' |
| `confirmed` | 確定済 | status='confirmed' |
| `in_progress` | 生産中 | status='in_progress' |
| `shipped` | 送品済み | status='shipped' |
| `completed` | 完了 | status='completed' |
| `canceled` | キャンセル | status='canceled' |

`?status=` が無いときは「すべて」。Issue #460 で既定にしていた「対応が必要」（`action_required`、ロールごとに自分が操作すべき注文）と、
Issue #392 の「シミュ済」（`simulated`）タブは Issue #558 で廃止した。古い URL は `toValidStatusFilter()`（`use-orders-page.ts`）で
次のように扱う。

| 古い `?status=` | 扱い |
|---|---|
| `simulated` | 「下書き」（シミュ済みの下書きは「下書き」タブに含めた） |
| `action_required` / `incomplete` | 「すべて」（既知の値以外はクランプする方針どおり） |

納期列は「すべて」タブではステータスの混ざった行が並ぶので、見出しを汎用の「納期」にし、値は行ごとに
`usesSimulatedDeadlineForOrder()` の判定でシミュ納期／確定納期を出し分ける（既定のタブで下書きの行を空欄にしないため）。
ステータスのタブでは、確定以降なら「確定納期」、それ以外は「シミュ納期」（`getDeadlineColumnLabel` / `getDeadlineForTab`）。

### テーブル設計

横に長く冗長だったため、Issue #397 で関連情報を2行表示に畳んで列数を減らし、視認性を上げた。

| 列 | 表示内容 | 補足 |
|---|---|---|
| 注文番号<br>顧客注番 | 1行目 order_no（+ 自動起票アイコン）<br>2行目 customer_order_no（`text-xs text-muted-foreground`。無ければ `-`） | 旧「注文番号」列と「顧客注文番号」列を統合（Issue #397） |
| 製品 | 1行目 図番（code）<br>2行目 品名（name、`text-xs text-muted-foreground`） | 製品マスタ一覧と同じ2行表示。`getProductDisplayParts()` / `splitProductCodeName()`。未移行データ（code=NULL）は品名を1行目へ繰り上げ |
| 通称 | 顧客の通称（`customer.alias`）/ ⚠ 未設定 | 旧「顧客」列。`alias` 未設定時は正式名（`customer.name`）にフォールバック（`getCustomerDisplayName()`）。顧客未設定時は警告アイコン |
| 数量 | quantity（3桁カンマ区切り、`toLocaleString("ja-JP")`） | |
| 希望納期<br>シミュ納期 / 確定納期 | 1行目 desired_deadline / ⚠ 未設定<br>2行目 タブ依存の納期（Issue #394-B）/ `-` | 旧「希望納期」列と「シミュ納期 / 確定納期」列を統合（Issue #397）。日付は当年 `M/D`・他年 `YY/M/D` に短縮（`formatDeadlineShort()`。`title` 属性でフル日付）。遅延強調は2行目（実績側）にのみ適用 |
| ステータス | バッジ（色分け）+ 顧客側の確度バッジ | 下記参照。確度が「顧客確定」(`customer_certainty === "confirmed"`) の行は確度バッジを非表示にしノイズを減らす（Issue #397） |
| 自動起票 | メール受信で起票された行はメールアイコンのみ（旧: アイコン + 「自動起票」ラベル）+ 行背景 `bg-blue-50/60`。意味は Tooltip「自動起票（メール受信）」で担保（Issue #397） | 注文番号セルの1行目に表示 |

**シミュ納期 / 確定納期カラムのタブ依存出し分け（Issue #394-B）**

`confirmed_deadline` は承認確定時（`POST /orders/{id}/confirm`）にしか書き込まれないため、承認前（下書き・シミュ済・承認待ち）の行では常に空になる。そのフェーズで社長が知りたいのは「シミュレーション上いつ完成する見込みか（＝希望納期に間に合うか）」なので、タブに応じてこのカラムを出し分ける。

| タブ（`StatusFilter`） | ヘッダ | 値 |
|---|---|---|
| 下書き / シミュ済 / 承認待ち / キャンセル | 「シミュ納期」 | `simulated_deadline`（Issue #394-A で永続化） |
| すべて / 確定済 / 送品済み / 完了 | 「確定納期」 | `confirmed_deadline` |

- 判定は `lib/order-utils.ts` の `usesSimulatedDeadline(statusFilter)` / `getDeadlineColumnLabel` / `getDeadlineForTab`。受注詳細・承認モーダルなどタブ文脈のない画面は `usesSimulatedDeadlineForOrder(order)`（`confirmed` / `shipped` / `completed` 以外はシミュ納期）で出し分ける。
- 表示中の納期（シミュ納期・確定納期のどちらでも）が `desired_deadline` より後の行は、その値を**赤字（`text-destructive` + 太字）**で表示する（`isDeadlineOverdue(order, deadline)`。クライアント側の日付文字列比較、不正日付は非強調）。
- 承認確認モーダル（単体 `approve-confirm-dialog.tsx` / 一括 `bulk-approve-confirm-dialog.tsx`）・受注詳細（`orders/[id]/page.tsx`）・新規作成のシミュ結果プレビュー（`orders/new/page.tsx`）も「シミュ納期」表記に統一。
| 操作 | プライマリボタン + ケバブメニュー | 下記参照 |

**ステータスバッジ配色**

| ステータス | ラベル | バッジカラー |
|---|---|---|
| `draft` | 下書き | `bg-yellow-100 text-yellow-800` |
| `pending_approval` | 承認待ち | `bg-orange-100 text-orange-800` |
| `confirmed` | 確定済 | `bg-green-100 text-green-800` |
| `shipped` | 送品済み | `bg-teal-100 text-teal-800` |
| `completed` | 完了 | `bg-blue-100 text-blue-800` |
| `canceled` | キャンセル | `bg-gray-100 text-gray-500` |

`confirmed` の注文には「送品済みにする」ボタン（`president` / `order_handler` のみ）を表示し、`POST /orders/{id}/ship` で `shipped` へ遷移させる。

**見出し行の固定表示（Issue #463）**

行数が多い状態でページ全体をスクロールすると列見出し行が画面外に流れて見えなくなっていたため、テーブルを包む `div` に `max-h-[calc(100vh-20rem)] overflow-y-auto` を付与してテーブル本体のみを内部スクロール化し、`TableHeader` に `sticky top-0 z-10 bg-card` を付けて見出し行を画面内に固定した（ダイアログ内スクロール領域での先例は `product-routings-dialog.tsx`）。ページ全体のヘッダー・通知カード・フィルタタブ・ページネーションはこのスクロール領域の外にあるため、位置は変わらない。共通コンポーネント `components/ui/table.tsx` 自体は変更しておらず、`className` で個別ページからスタイルを上書きしているため他の一覧画面（マスタ系等）には影響しない。

**読む列/触る列のスタイル分離（Issue #462）**

全列が同じ文字色・太さだと、識別のための静的情報（注文番号・製品・通称・数量・希望納期）と操作の起点になる情報（ステータス・操作列）が同じ視覚的重みで並んでしまう。`OrderTableRow` の各 `TableCell` で以下のように区別する。

- 読む列（識別情報）: セル本体のテキストを `text-muted-foreground` にする（注文番号セル本体・製品名・通称・数量・希望納期の2行目=タブ依存納期）。ただし未設定を示す警告表示（`AlertCircle` + `text-yellow-500`、顧客・数量・希望納期セル）と、納期超過の強調（`font-semibold text-destructive`）はアクションを促す要素のため対象外（控えめ化しない）
- 触る列（アクションの起点）: ステータスバッジ列・操作列はセル側で色を変えず、`TableCell` のデフォルト文字色（`text-foreground`）のままにする。他列を `text-muted-foreground` にした結果、相対的にコントラストが上がって視線を誘導する。バッジ配色自体（`getStatusBadgeClass` 等）は変更しない。ヘッダー行（`page.tsx`）もステータス・操作の2列だけ `TableHead` のデフォルト（`text-muted-foreground`）を明示的に `text-foreground` で上書きし、見出しの時点から強弱を出す

**緊急度の段階的な行背景色（Issue #461）**

一覧をスクロールするだけで「今日／今週対応が必要な行」を視認できるよう、表示中の納期（`getDeadlineForTab(order, statusFilter)`。無ければ `desired_deadline`）を基準に行背景を段階的に強調する。

- 判定は `lib/order-utils.ts` の `getOrderUrgency(order, statusFilter, todayIso = jstTodayIso())`。`jstTodayIso()` からの残日数で `today`（当日〜納期超過）／`this_week`（今週中。日曜始まりの暦週で `date-fns` の `startOfWeek(..., { locale: ja })` と揃える。ダッシュボード `use-dashboard-metrics.ts` の `weekStart`/`weekEnd` と同じ定義）／`next_week_or_later`（来週以降）／`unset`（納期未設定・不正な日付文字列）に分類する
- `shipped` / `completed` / `canceled` は既に対応不要なため対象外（`null` を返し強調しない）
- 行背景（`order-table-row.tsx` の `rowClassName`）の優先順位（高い順）: バルクシミュレーション失敗行（`hasBulkSimFailed`、赤系ボーダー+背景）＞ 緊急度（`today` = `bg-red-50` / `this_week` = `bg-amber-50`）＞ 自動起票行（`isEmailOrder`、`bg-blue-50/60`）。自動起票かどうかは注文番号セルのメールアイコンで別途判別できるため、背景色の優先度は最下位でよい
- グルーピング（見出し行方式）はページネーション（20件/ページ）を跨ぐとグループが分断されるため見送り、段階的な背景色案を採用した

### アクション体系

> 「すべての注文」（Issue #558）では作業ボタンを出さない。下表は「起票の確認」「承認」「送品の消し込み」で `visibleActions` により
> 絞って出す操作の元になっている。

注文の状態・ロールによってプライマリアクションを切り替える。操作カラムを圧縮するため、
主要アクション以外（取り下げ・差し戻し・送品済みにする・再シミュレーション・編集）は
ケバブメニューへ寄せ、常時表示するボタンは最大1個に抑える（Issue #397）。

| 状態 / ロール | プライマリボタン | ケバブメニュー |
|---|---|---|
| `draft` かつ `is_scheduled=false`（メール起票） | 確認 | 編集 / 削除 |
| `draft` かつ `is_scheduled=false`（手動起票） | シミュレーション実行 | 編集 / 削除 |
| `draft` かつ `is_scheduled=true` / `order_handler` | 承認依頼を送信 | 再シミュレーション / 編集 / 削除 |
| `pending_approval` / `order_handler` | (なし) | 取り下げ / 削除 |
| `pending_approval` / `president` | 承認 | 差し戻し / 削除 |
| `confirmed` / `president`・`order_handler` | (なし) | 送品済みにする / 削除 |
| `completed` | (なし) | (メニューなし) |
| その他 | (なし) | 削除 |

**確定済み・生産中の行のクリック（Issue #527）**
`confirmed` / `in_progress` は編集できないため、行（`TableRow`）のクリックで読み取り専用の確認モーダル（`OrderViewDialog`）を開く。
行は `tabIndex=0` で、フォーカスして Enter / Space でも開ける（`aria-label="注文 {注文番号} の内容を確認"`）。
- 行内の操作要素（ボタン・リンク・メニュー項目等。`order-table-row.tsx` の `INTERACTIVE_SELECTOR`）のクリックでは開かない
- ケバブメニューの項目はポータルに描画されるが、React の合成イベントはポータルからも行まで伝播する。行の DOM に含まれない
  クリック（`!e.currentTarget.contains(e.target)`）は無視して、「送品済みにする」「削除」で確認モーダルが開かないようにしている
- キー操作は `e.target === e.currentTarget`（行そのものにフォーカスがあるとき）だけ扱う
- Issue #558 から、`visibleActions` に `view` を含む行（「すべての注文」）は全ステータスでクリックできる。`view` を含めない画面
  （「起票の確認」等）の行はクリックしても何も起きない（`tabIndex` も付けない）

**シミュレーション実行**（`POST /orders/{order_id}/simulate`）の結果は、画面右からスライドインするサイドシート（shadcn/ui `Sheet`）で表示する。Sheet フッターに「閉じる」「この内容で確定」ボタンを固定表示し、シミュレーション結果を確認後に confirm へ移行する。同時に開けるシートは 1 件のみで、別の注文のシミュレーション実行で自動的に切り替わる。

### 入力不足の警告表示

```tsx
// 顧客未設定
{!order.customer_id && (
  <TooltipProvider>
    <Tooltip>
      <TooltipTrigger>
        <AlertCircle className="h-3 w-3 text-yellow-500" />
      </TooltipTrigger>
      <TooltipContent>顧客が設定されていません</TooltipContent>
    </Tooltip>
  </TooltipProvider>
)}
```

---

## 新規注文ページ改善設計 (`/orders/new`)

### ステップ表示

現在はフォームとシミュレーション結果が横並びになっているが、「何をするべきか」が分かりにくい。ステップインジケーターで手順を明示する。

```
① 注文情報入力  →  ② シミュレーション実行  →  ③ 確認・確定
```

各ステップのアクティブ状態：
- ① 初期表示時はアクティブ
- ② シミュレーション実行後にアクティブ
- ③ シミュレーション結果が出たらアクティブ（確定ボタンが有効化）

### 入力フォームの改善

**必須フィールドのマーキング**

必須: 製品・数量  
任意（ただし推奨）: 注文番号・顧客・希望納期

注文番号は #155 で任意化済み。空白の場合は NULL で保存される。

**任意フィールドへの促し**

希望納期が空のままシミュレーション実行ボタンを押した場合、インラインヒントを表示する：

```
ℹ 希望納期を入力すると、納期に間に合うかどうかを判定できます
```

顧客が未設定の場合も同様のヒントを表示。

### 確定前確認画面

シミュレーション結果が表示された後、確定ボタンを押す前に以下の情報をサマリー表示する：

- 注文番号・製品・数量
- 希望納期 vs 確定納期（計算値）
- 間に合う / 間に合わない のバッジ
- 未入力フィールドの警告（「このまま確定しますか？」）

---

## 注文編集ダイアログ（新規追加）

一覧ページのケバブメニュー「編集」から開くダイアログ。マスタ管理と同じ Dialog パターンを使用。

### 編集可能フィールド

| フィールド | 編集可否 | 備考 |
|---|---|---|
| 注文番号 | ✅ | ユニーク制約あり |
| 製品 | ✅ | 変更後は is_scheduled をリセット |
| 顧客 | ✅ | |
| 数量 | ✅ | 変更後は is_scheduled をリセット |
| 希望納期 | ✅ | |
| ステータス | ❌ | 専用操作（確定・キャンセル）経由 |

**製品・数量を変更した場合の注意**
スケジュール計算結果が無効になる。変更後は「再シミュレーションが必要です」の警告を表示し、is_scheduled を false にリセットする。

エンドポイント: `PATCH /orders/{order_id}`（実装済み）

**保存時の重複（UNIQUE 衝突）ハンドリング (#415 PR1 / PR2)**
`orders` には UNIQUE が2本あり、編集ダイアログはどちらの列も変更できる:

| 制約 | キー | 発生条件 |
|---|---|---|
| `orders_dedupe_key` | `(tenant_id, customer_id, product_id, deadline_date)` | 顧客／製品／希望納期を既存注文と一致させた |
| `orders_dedupe_key_unmatched_product` | `(tenant_id, customer_id, deadline_date, extracted_product_name)`（`product_id IS NULL`） | 製品未マッチ注文で顧客／希望納期／抽出製品名を既存注文と一致させた |
| `orders_tenant_id_order_number_idx` | `(tenant_id, order_number)`（`order_number IS NOT NULL`） | 注文番号を既存注文と一致させた |

- バックエンド: `BaseRepository.update()` / `create()` はいずれも Postgres の unique_violation（`23505`）を `DuplicateRecordError`（`constraint` に元の例外文言＝制約名を保持）へ変換する（PR1 で `update()`、PR2 で `create()` を統一。`create()` は以前 `ValueError` を投げていたため、生の DB 制約文言を含んだメッセージがそのまま 400 detail に載っていた）。
- 4 経路（`PATCH /orders/{id}` / `POST /orders` / `POST /orders/email-intake` / `POST /orders/{id}/split`）すべてで **409 Conflict** の構造化 detail を共通ヘルパー `_duplicate_order_conflict_exception()`（`routers/transaction/orders/_shared.py`）で組み立てる。`DuplicateRecordError.constraint` に `order_number` が含まれるかで振り分ける:
  - dedupe_key 系: `{"error": "duplicate_order", "message": "同じ 顧客 × 製品 × 納期 の注文がすでに存在します", "conflicting_order": {...}}`
  - 注文番号: `{"error": "duplicate_order_number", "message": "この注文番号はすでに使用されています"}`（`conflicting_order` は付与しない）
  - `conflicting_order`（`id` / `order_no` / `customer_name` / `product_name` / `quantity` / `deadline_date` / `status`）は `OrderRepository.find_dedupe_conflict()` で衝突先レコードを再検索して組み立てる（RLS 下のユーザー JWT クライアントで顧客名・製品名も解決）。衝突先が見つからない場合（同時更新等）は `conflicting_order` を省略し固定文言のみ返す。
  - `POST /orders/email-intake` は明細単位で作成するため、`line_item_index`（0始まり）を detail に追加し、どの明細が重複したか判別できるようにしている。
  - レスポンスに生の DB 制約名・例外文言は含めない。
- フロントエンド: `ApiError`（`lib/api-client.ts`）に `errorCode`（`detail.error`）に加え `conflictingOrder`（`detail.conflicting_order`）・`lineItemIndex`（`detail.line_item_index`、email-intake のみ）の getter を追加した（#415 PR3）。
- `duplicate_order`（dedupe_key 系）は共通コンポーネント `DuplicateOrderDialog`（`components/orders/duplicate-order-dialog.tsx`）で衝突先レコードの識別情報（注文番号・顧客名・製品名・数量・希望納期・ステータス）を一覧表示する。情報表示専用（フッターは「閉じる」のみ）で、マージ等の自動解決は行わない。`conflicting_order` が取得できなかった場合（同時更新等）は固定文言のみ表示する。
- `duplicate_order_number`（注文番号重複）は `conflicting_order` を持たないため従来通りトースト表示のまま（`DuplicateOrderDialog` は使わない）。
- 4 呼び出し元すべてで `errorCode === "duplicate_order"` を判定して `DuplicateOrderDialog` を開く: `EditOrderDialog`（以前は注文番号欄の下に「この注文番号はすでに使用されています」というインライン文言を、`message` に `"400"` / `"duplicate"` / `"already"` を含むかどうかという曖昧な判定で出しており、dedupe_key 衝突でも「注文番号が重複」と誤表示していた。この分岐と state は PR1 で削除済み）／`SplitOrderDialog`／`orders/new/page.tsx`（`POST /orders` の下書き保存・確定、`POST /orders/email-intake`。email-intake のみ `lineItemIndex` を渡し「明細 N: 」を案内文に含める）。

**内部状態のリセット**
`EditOrderDialog` は開くたびに `key` に `editDialogGeneration`（ダイアログを開く操作のたびにインクリメントするカウンタ）を含めて再マウントされる。同一注文を「未保存でキャンセル→再オープン」した場合でも、DB上の値で初期化し直される (#277)。

### 編集モーダルの参照用 ReadOnly 項目（Issue #565）

`EditOrderDialog` には、編集対象ではない次の3項目を読み取り専用で表示する（PATCH には含めない）。`ReadOnlyField`（`components/orders/read-only-field.tsx`）は `OrderViewDialog` と共有し、`id` は `useId()` ベースの `fieldId()` で付ける。

- **受注日**: `order_date ?? created_at` を `formatDeadlineDate()` で `yyyy/MM/dd` 表示（受注詳細ページと同じフォールバック）。作業開始日（`scheduling_start_date`）とは別物（Issue #372）。
- **顧客注番**: `customer_order_no`。未設定なら「未設定」。社内採番の「注文番号（`order_no`、編集可）」とはラベルで区別する。
- **抽出した製品名**: `extracted_product_name`。`product_id == null` のときだけ表示し、製品確定済み・修理注文（`order_type === 'repair'`）では行ごと出さない。`ProductSelector` で製品を選ぶ際の手がかり。

確認モーダル（`OrderViewDialog`）への同3項目の追加は本Issueのスコープ外。
一覧ページ (`orders/page.tsx`) は `key={`${selectedOrder.id}-${editDialogGeneration}`}`、注文詳細ページ (`orders/[id]/page.tsx`) は `key={editDialogGeneration}` を使用。

**希望納期・確定納期の日付/時刻の扱い (#293)**
`desired_deadline`（DB上は `deadline_date`）・`confirmed_deadline` はいずれも「日付のみ」(`YYYY-MM-DD`) で、時刻情報を持たない。`new Date(dateStr)` でパースして `format` すると環境のタイムゾーンによって存在しない時刻が表示されてしまうため、`lib/order-utils.ts` の `formatDeadlineDate`（表示用、文字列の先頭10文字をそのまま整形）・`toDateInputValue`（`<input type="date">` バインド用）に処理を統一した。`EditOrderDialog` と新規注文作成ページの希望納期入力欄も `type="datetime-local"` から `type="date"` に変更している。`BulkSimulateSummaryDialog` の希望納期表示も同様に対応済み。なお、シミュレーション結果の `calculated_deadline` はスケジューラが計算した実際の日時（時刻を持つ）のため対象外。

**Dialog 内プルダウンのマウスホイールスクロール不具合 (#319)**
`Dialog`（`@radix-ui/react-dialog`）が modal 表示中に行うボディスクロールロック（`react-remove-scroll`）は、`Portal` 経由で `document.body` 直下に描画される要素へのホイールイベントもブロックしてしまう。このため `ProductSelector`（`Popover` + `Command`）・`CustomerSelector`（当時は `Select`。#509 で `Popover` + `Command` に変更）を `Dialog` 内（`EditOrderDialog`・`SplitOrderDialog`）で使うと、一覧をマウスホイールでスクロールできない不具合があった（矢印キーでの操作は影響を受けないため気づきにくい）。
対応として、共通コンポーネント側でスクロール対象要素に対しネイティブ（非 passive）の `wheel` イベントリスナーを登録し、`scrollTop` を直接更新することでロックを迂回している。
- `frontend/src/components/ui/command.tsx` の `CommandList`
- `frontend/src/components/ui/select.tsx` の `SelectContent`（内部の `SelectPrimitive.Viewport`）

いずれも共通 UI コンポーネント側の対応のため、`Dialog` 内外を問わず両セレクタを使う画面すべてに適用される。

**顧客選択の検索付きコンボボックス化 (#509)**
顧客数が増え、`Select` のプルダウン（`SelectContent` は `position="popper"` で最大高さの指定が無く、項目数ぶん伸びる）が編集・分割ダイアログでブラウザの表示領域からはみ出していた。`CustomerSelector`（`components/customer-selector.tsx`）を `ProductSelector` と同じ `Popover` + `Command` に置き換え、候補リストは `CommandList` の `max-h-[300px]` でポップオーバー内スクロールにした。共通部品のため、編集ダイアログ・分割ダイアログ・新規受注・メール起票のすべてに反映される。
- 検索は顧客名（`name`）・略称（`alias`）の部分一致（大文字小文字無視）。`CommandItem` の `value` は顧客 ID なので、`keywords` に名前・略称を渡し `Command` の `filter` で照合する（cmdk 既定の `value` 照合だと ID で検索されてしまう）
- 顧客は任意項目なので、選択中のときだけ先頭に「選択を解除」を出し、選ぶと `onValueChange("")` を呼ぶ。`keywords` を持たないので検索中は出ない
- 該当なしは「顧客が見つかりません」、顧客0件は「顧客が登録されていません」。下書き顧客（`status === "draft"`）は候補・トリガーの両方に「下書き」バッジを出す
- トリガーとラベルの `id` は `React.useId()`。分割ダイアログのように1画面に複数並ぶため、固定 `id` だと重複してラベルのクリックが1つ目に飛ぶ
- `value` / `onValueChange`（空文字＝未選択）の props は従来どおりで、呼び出し側の変更は無い

---

## 注文の確認ダイアログ（読み取り専用、Issue #527）

「すべての注文」で行をクリックすると開くダイアログ（`components/orders/order-view-dialog.tsx`）。当初は確定済み・生産中だけが対象で、
Issue #558 から全ステータスで開く。

- 外枠（幅・メール起票時の参照元メール2カラム・ヘッダー・フッター）は編集ダイアログと共通の `OrderDialogLayout`
  （`components/orders/order-dialog-layout.tsx`）を使い、見た目を揃える。外枠を変えるときはこのファイルだけを直す
- 項目は編集ダイアログと同じ順（注文番号 / 製品 / 顧客 / 数量 / 希望納期 / 作業開始日）に、納期・ステータス・顧客側の確度を足す。
  納期は確定以降なら「確定納期」、承認前は「シミュ納期」（`usesSimulatedDeadlineForOrder()`）。ステータスはシミュ済みの下書きを「シミュ済」で出す（`getEffectiveOrderStatus()`）。
  入力欄は `Input` の `readOnly` で、製品・顧客はコンボボックスではなく表示名を入れる。入力用の注記（「（任意）」「*」・作業開始日の説明・警告）は出さない
- 未設定の項目は空欄＋プレースホルダ「未設定」（メール起票で顧客不明なら「顧客不明」、Issue #521）。確度 NULL は「－」（Issue #474）
- フッターは「閉じる」と「詳細ページを開く」（`/orders/{id}`）。保存ボタンは無い
- `use-order-actions.ts` は表示中の注文を **ID**（`viewingOrderId`）で持ち、`orders` から引き直す。送品済み等で一覧が再取得されたときに古い内容を出さないため
- 編集ダイアログに `readOnly` フラグを足す案は採らなかった（保存・409 の重複ハンドリング・作業開始日の権限チェック等、編集専用の処理が多いため）

---

## 一覧の顧客・製品フィルタ（Issue #546）

受注一覧（`/orders`）のフィルタバーに、顧客・製品の検索付きコンボボックス（`components/orders/filter-combobox.tsx`、`Popover` + `Command`）を追加した。Backend の変更は無く、`GET /orders` の全件をフロントで絞り込む。

- 状態は URL クエリ `?customer=<id>` / `?product=<id>`。ステータスタブ・並び替えと AND で組み合わせる。変更時は `setParam` が `page` を消して 1 ページ目に戻る
- `toValidMasterId()`（`lib/order-utils.ts`）が正の整数以外・マスタに存在しない ID を未指定にクランプする。判定は `matchesCustomerProductFilter()`（ID 一致）で、`filterOrder()` のシグネチャは変えず `useOrdersPage` の `filteredOrders` で後段に適用する
- 顧客不明（`customer_id` NULL）・製品未照合（`product_id` NULL）・修理注文は、該当フィルタを指定中は表示されない（「顧客未設定」「未照合の部分一致」は対象外）
- 該当なしのときは「顧客・製品の絞り込みを解除」ボタンを出す。2 つを同時に消すため `clearMasterFilters()`（`setParam` を続けて呼ぶと 2 回目が古い `searchParams` で 1 回目を巻き戻すので 1 回の `router.push` にまとめる）

## 起票の確認（`/orders/intake`、Issue #555）

Epic #553 の1画面目。受注担当・ISO担当が、起票された下書きを確認して承認依頼まで進める。Backend の変更は無く、`GET /orders` と `GET /orders/email-intake-results` の全件をフロントで区分する。

### 下書きの区分（Issue #654 で組み直し）

#555 では注文データの欠けている項目で5区分（製品未確定・工程未登録・情報不足・シミュ未実行・シミュ納期の確認）に分けていたが、
次のずれがあったため、#654 で **「誰の番で、次に何をするか」** の4区分に組み直した。

- 担当者が違う作業が同じ扱いで並んでいた（工程の登録は製品マスタの作業で、受注担当の作業ではない）
- 「シミュ未実行」はメール起票の自動シミュ（#477）から漏れた、他の区分を直した後の中継ぎの状態で、受注担当にとっては承認依頼の一歩手前でしかない
- 工程の登録は製品ごとの作業なのに注文ごとに並んでいた
- 5区分に5色を当てていたが、色に意味が無かった
- 差し戻しが区分に影響せず、受注担当の最優先の関心事が埋もれていた

`getIntakeCategory(order)`（`lib/order-utils.ts`）が `status === "draft"` の注文を次の優先順で最初に当たった区分にだけ振る（下書き以外は `null`）。
ラベル・説明・カードの補足・待ちかどうかは `INTAKE_CATEGORY_META`（`Record<IntakeCategory, ...>`）で引く。カードの並び（`INTAKE_CATEGORIES`）は
差し戻し → 製品を選ぶ → 顧客を選ぶ → 納期を入力する → 承認依頼を送る → 工程の登録待ちで、判定の優先順とは違う（工程の登録待ちは顧客・納期より先に判定する）。
Issue #756 で「入力を直す」（`needs_input`）を操作ごとの3区分に分けた。

| 判定の優先 | 区分（`IntakeCategory`） | 担当 | 条件 | 行に出す操作 |
|---|---|---|---|---|
| 1 | 差し戻し（`rejected`） | 受注担当 | `rejection_reason` がある（空白だけは除く） | 「編集」・承認依頼（シミュ済み）・シミュ・修理等への変換・例外送品（社長）・削除 |
| 2 | 製品を選ぶ（`needs_product`） | 受注担当 | 製品または数量が無い（修理等は見ない） | 製品が無ければ「製品を選ぶ」「製品マスタに登録」、数量だけ無ければ「編集」・修理等への変換・例外送品（社長）・削除 |
| 3 | 工程の登録待ち（`waiting_routing`） | 社長（製品マスタ） | `has_no_routings`（修理等を除く） | 編集・修理等への変換・例外送品（社長）・削除。工程の登録は製品の見出し行で案内する |
| 4 | 顧客を選ぶ（`needs_customer`） | 受注担当 | 顧客が無い | 「編集」・修理等への変換・例外送品（社長）・削除 |
| 5 | 納期を入力する（`needs_deadline`） | 受注担当 | 希望納期が無い | 「編集」・修理等への変換・例外送品（社長）・削除 |
| 6 | 承認依頼を送る（`ready_to_request`） | 受注担当 | 上記以外（完成見込みの有無は問わない） | シミュ（メール起票は「確認」）・承認依頼（受注担当）・再シミュ・編集・削除・一括シミュ・一括承認依頼 |

- 差し戻しは他の問題があっても差し戻しに入れる（足りない項目・工程未入力は行の表示で分かる）。差し戻し理由は承認依頼の送信でクリアされる（`approval_workflow.py`）ので、依頼し直していない下書きだけが入る
- **1件の下書きは1区分にだけ出す**。欠けた項目が複数あれば優先順で最初の区分（製品 → 顧客 → 納期）。直すと次に当たる区分へ移る
- 製品の判定を工程の判定より先に置く。`has_no_routings` は `product_id` が NULL のときも true なので、製品の無い下書きは製品を選ぶに入る
- 工程が無い下書きは、顧客・納期が欠けていても工程の登録待ちにだけ出す（工程を登録するまで顧客・納期の区分には出ない。一覧からの編集はできる）
- 数量が無い下書きはシミュレーションできない（`auto_simulate_intake_order()` も飛ばす）ので、製品と同じ製品を選ぶに入れる（注文書から製品と一緒に読む項目のため）
- 「なる早」のような納期は注文データから検知できない（希望納期は日付型）ので、納期を入力するは受注担当の番（青）
- 製品マスタに無い製品の登録は受注担当の作業（製品マスタに登録した後、編集で選ぶ）。登録した製品に工程が無ければ、その下書きは工程の登録待ちへ移る
- 工程の登録待ちは `isNoRoutingOrder()`（`is_scheduled` を除外する）ではなく `has_no_routings` を直接見る。工程の指名・確定の流れは #656、完成見込みの自動計算は #655 で扱う
- 修理等（`isRepairOrder()`）は工程を持たないので工程の登録待ちに入れない。修理の `is_scheduled` は実施開始日と完了予定日がそろっているかで立つので、承認依頼を送るの中で「日付を入力」を出す
- シミュ納期の「確認済み」は持たない。承認依頼を出すと下書きでなくなり、この画面から外れる（Epic の決定事項）

### 画面の構成

```
frontend/src/
  app/orders/intake/page.tsx                    # 下記を組み合わせる
  hooks/use-orders-intake.ts                    # 下書きの区分け（区分内は希望納期の近い順）・選択中の区分（URL ハッシュ）
  hooks/use-location-hash.ts                    # URL ハッシュの読み書き（照合状況の useCoverageCard() と共有）
  components/orders/intake/
    intake-category-summary.tsx                 # 区分のカード。押すとその区分の一覧だけを下に出す
    intake-category-section.tsx                 # 選択中の区分の一覧。区分ごとの操作は INTAKE_CATEGORY_CONFIG
    failed-email-intake-notice.tsx              # 起票失敗メールへの導線
```

- **カードで区分を選び、選んだ区分の一覧だけを出す**（照合状況の画面 #639 と同じ作り）。選択は URL のハッシュ（`#needs_product` 等）に持ち、
  `toValidIntakeCategory()` で検証する。未指定・不正な値・0件で隠れた差し戻しを指しているときは、件数のある最初のカードを選ぶ
  （ハッシュで明示的に選んだ区分は0件になってもそのまま出す）
- 差し戻しのカードは0件のときは出さない
- 旧ハッシュ `#needs_input`（#756 で廃止）は未知の値として扱い、件数のある最初のカードを選ぶ
- 操作で区分が変わった下書きは、移った先の区分をトースト（「顧客を選ぶ に移りました」）で知らせる（`useOrdersIntake()` が前回の区分と比べる）。
  初回の読み込み・下書きでなくなった注文（承認依頼など）は知らせない。他の人の操作で変わった場合も、再取得で区分が変われば出る。ページは自動で切り替えない
- **色の意味は2つだけ**: 受注担当の番（差し戻し・製品を選ぶ・顧客を選ぶ・納期を入力する・承認依頼を送る）は青、他の人の作業待ち（工程の登録待ち）はグレー（`INTAKE_OWNER_STYLE`）。
  区分ごとの色は持たない。待ちのカードは区切り線の後ろに置き、「待ち」と添える。赤は「完成見込みが希望納期に間に合わない」件数（カードの補足）と行の納期にだけ使う
- カードの補足（`summarizeIntakeCategory()`）: 製品を選ぶ・顧客を選ぶ・納期を入力するは件数だけ（補足は次の操作の `hint`）、承認依頼を送るは希望納期に間に合わない件数・完成見込みが無い件数、工程の登録待ちは製品の数
- 工程の登録待ちは `groupOrdersByProduct()` で製品ごとにまとめ、表の中に製品の見出し行（`colSpan={ORDER_TABLE_COLUMN_COUNT}`）を挟む。
  見出し行には社長・プラットフォーム管理者だけ「製品マスタで工程を登録」（`/master/products?highlight=<product_id>`）を出し、それ以外のロールには「社長の工程登録待ち」と出す
- カードの説明では「シミュ納期」を「完成見込み」と呼ぶ。表の列見出し・ボタンなど他画面と共有する部品の用語は変えていない
- 行操作・一括操作・確認ダイアログは #554 の `useOrderActions()` / `useOrderBulkActions()` / `OrderActionDialogs` / `OrderBulkActionDialogs` をそのまま使う。#554 の部品には次を足した（どれも省略時は従来どおり）
  - `OrderTableRow`: `leadingActions`（操作カラムの先頭に出す画面固有の操作）・`selectable`（一括選択のチェックボックスを出すか）・`showRejectionReason`
  - `OrdersTable`: `totalCount` / `pageSize` を省略するとページングを出さない。ページは URL の `?page=` 1つで持つので、1画面に表を複数並べるときは省略する
  - `useOrderBulkActions()`: `getSelectAllState(orders)` / `handleToggleSelectAllOf(orders)`（表ごとの全選択）
- 列は全区分で共通（`OrderTableHeaderRow` に `statusFilter="draft"` を渡し、納期の2段目はシミュ納期）。一括選択は承認依頼を送るだけ（製品・工程・情報が欠けた下書き、差し戻しを一括操作に混ぜない）
- 「…」メニューの「納期超過の下書きを送品済みにする」（社長・プラットフォーム管理者、Issue #367）と「＋ 新規注文」を置く
- 起票失敗メール（`outcome === "failed"`）は**直近7日（`RECENT_FAILED_EMAIL_INTAKE_DAYS`）に受信したものだけを数える**（`countRecentFailedEmailIntakes()`）。失敗には「対応済み」の状態が無く、手動起票しても件数が減らないため。1件以上なら件数付きで強調し、0件でも「受信メール処理結果を見る」のリンクは常に置く

### サイドバー

- 「受注管理」をサブメニュー付きにした（`app-sidebar.tsx`）。親を押すとロールにかかわらず `/orders` を開き、開閉は右端のシェブロン（`SidebarMenuAction`）で行う。サブメニューは初めから展開する（`defaultOpen`）
- サブメニュー: 「起票の確認」・「受信メール処理結果」（トップレベルから移動）
- `SubMenuItem` に `allowedRoles` と `badge: { key, roles }` を足した。件数は `useSidebarBadgeCounts()`（`hooks/use-sidebar-badge-counts.ts`）が `SidebarBadgeKey` ごとに返す。バッジを出す項目が無いロールでは `useOrders({ enabled: false })` で注文を取得しない
- 「起票の確認」の件数バッジ（下書きの件数）は受注担当・ISO担当にだけ出す。#557（送品の消し込み）は `SidebarBadgeKey` に値を足して項目を追加する

## 承認（`/orders/approval`、Issue #556）

Epic #553 の2画面目。社長が承認待ちの注文を、希望納期とシミュ納期を見比べながら承認・一括承認・差し戻しする。Backend の変更は無く、`GET /orders` の全件から `status === "pending_approval"` を絞る（依頼者 `approval_requested_by_name`・依頼日時 `approval_requested_at` は Issue #402 で返している）。

### 一覧

- 並びは承認依頼の古い順（`compareApprovalRequests()`、`lib/order-utils.ts`）。`approval_requested_at` が未設定・解釈できない注文（Issue #402 以前の既存データ）は末尾に置き、同順位は注文 ID 順
- 列: 選択・注文番号（顧客注番）・顧客・製品・数量・希望納期・シミュ納期（希望納期との差）・依頼者（依頼日時）・操作。列が注文一覧と違うので `OrderTableRow` ではなく専用の `ApprovalOrderRow` を使う（行操作・一括選択の props は `useOrderActions().getRowProps()` / `useOrderBulkActions().getRowProps()` をそのまま展開する）
- シミュ納期の差は `getSimulatedDeadlineDiffDays()`（`lib/deadline-risk.ts`、ダッシュボードの承認待ちキューと共有）。超過は「N日超過」を赤字で出し、行の背景も赤くする。それ以外は「希望納期どおり」/「N日前」
- 依頼日時は JST の「M/D HH:mm」（当年以外は「YY/M/D HH:mm」、`formatDateTimeShort()`）
- 注文番号は受注詳細（`/orders/{id}`）へのリンク

### 操作

| ロール | 操作 |
|---|---|
| 社長（`president`） | 承認（確認モーダル、Issue #338）・差し戻し（理由入力）・一括承認（選択して確認モーダル） |
| 受注担当（`order_handler`） | 取り下げ |
| それ以外（`iso_officer` / `platform_admin`） | 閲覧のみ（選択欄も出さない） |

#### 一括操作の進捗表示と離脱時の警告

一括シミュレーション・一括承認依頼・一括承認は、いずれも注文を **1件ずつ** API（`/simulate`・`/request-approval`・`/confirm`）へ送るループで、
`useOrderBulkActions()` の `bulkProgress`（`{ label, done, total }`）を操作バー（`BulkActionBar`）に「n / m件」とプログレスバーで出す。
一括承認は以前の `POST /orders/approve-bulk`（全件処理後に1回で返す）をやめ、承認できた注文が1件ごとに一覧から消えるようにした
（`approve-bulk` API と `useApproveOrdersBulk()` は残している）。

ループはブラウザの JS で回るので、タブを閉じる・リロードすると残りは処理されない（処理済みの注文は1件ごとに確定済みで、半端な状態は残らない。
アプリ内の画面遷移ではループは止まらない）。`useBulkLeaveGuard()`（`hooks/use-bulk-leave-guard.ts`）が、実行中は `beforeunload` で確認ダイアログを出し、
離脱されたら `pagehide` で途中の件数を localStorage に残して、次に画面を開いたとき toast で知らせる。

#### 一括承認の確認モーダルのレイアウト（Issue #617）

`BulkApproveConfirmDialog`（`components/orders/bulk-approve-confirm-dialog.tsx`）は、15件程度でも1行1段で確認できるようにしている。

- 幅は `max-w-3xl`。注文番号・納期の列は `whitespace-nowrap`、品名だけ折り返す（`max-w-lg` では注文番号が1文字ずつ縦に折り返していた）。
- 高さは `max-h-[85dvh]` の flex 縦並びで、表の領域だけがスクロールする（ヘッダーとフッターのボタンは常に見える）。表の見出しは `sticky top-0`。
- シミュ納期が希望納期を超える注文は先頭に寄せ、行を薄い赤にし、説明文に「うち納期超過 N件」を出す（`partitionOverdueBySimulatedDeadline()`、判定は `isDeadlineOverdue()`）。0件なら出さない。

- 権限の判定は `canApproveOrder()` / `canRejectOrder()` / `canWithdrawApproval()`（`lib/order-utils.ts`）に切り出し、注文一覧の `OrderTableRow` と共有する。承認は `president` 限定で `platform_admin` を含めない（Issue #323）
- 取り下げは注文一覧・バックエンド（`withdraw-approval`）と同じく受注担当なら依頼者本人かを問わない
- 承認待ちだけを並べる画面なので、一括操作バーの「一括シミュレーション」は出さない（`OrderBulkActionDialogs` / `BulkActionBar` の `showBulkSimulate={false}`。省略時は従来どおり出す）
- 承認・差し戻し・取り下げた注文は承認待ちでなくなるので、注文の再取得でこの画面から外れる

### 画面の構成

```
frontend/src/
  app/orders/approval/page.tsx                  # 下記を組み合わせる
  hooks/use-orders-approval.ts                  # 承認待ちの絞り込みと並び
  components/orders/approval/
    approval-order-row.tsx                      # ApprovalOrderHeaderRow / ApprovalOrderRow
```

### 導線

- サイドバーの「受注管理」配下に「承認」を「起票の確認」の次に置く。件数バッジ（`SidebarBadgeKey` の `pending_approval`＝承認待ちの件数）は**社長にだけ**出す
- ダッシュボードの承認待ちキュー（`ApprovalQueueCard`）の見出しの遷移先を `/orders?status=pending_approval` からこの画面に変えた
- 注文一覧（`/orders`）の「対応が必要」タブ（社長）は #558 で廃止した。「承認待ち」タブは状態の絞り込みとして残る（承認の操作は出さない）

## 送品の消し込み（`/orders/shipping`、Issue #557）

Epic #553 の3画面目。確定済・生産中の注文のうち、送品済みになっていそうなものを候補として上に出す。**送品の記録は弥生が正**で、この画面は候補を示すだけで自動では送品済みにしない（担当者が弥生で確認してから1件ずつ押す）。Backend の変更は無く、`GET /orders` と `GET /daily-reports/order-progress`（Issue #490）で判定する。

### ハブの構成（Issue #692 / #693、Epic #690）

`/orders/shipping` は**順番と前提が見える作業キュー（ハブ）**で、各作業の一覧は専用のページ（`/orders/shipping/<page>`、#693）に置く。
ハブの件数と各ページの行は、どちらも `classifyShippingWorklist()`（#691、`lib/shipping-worklist-utils.ts`）の結果から出す
（`useOrdersShipping()` が返す `worklist` と `counts`。ハブ・ページで別に数えない）。ハブとページは同じクエリキーで取るので、行き来しても取り直さない。

```
/orders/shipping（ハブ）
[前提バナー] 先に片付けること（0件なら出さない）
   ├─ 得意先・商品の名寄せ → /orders/shipping/names?from=shipping#customers / #products
   └─ 送り先の受注を決められない明細 → /orders/shipping/ambiguous
[前回からの件数の変化]（変わった件数だけ。初めて開いたとき・変わっていないときは出さない）
[作業キュー]（各作業はページへのリンク）
   ① 送品済みにする（主）              → /orders/shipping/ship
   ② 出荷を確かめる                    → /orders/shipping/confirm
   あわせてやること: ③ 受注を起票する    → /orders/shipping/register
   参考: 日報が未入力の出荷済み注文      → /orders/shipping/daily-reports
[弥生のデータ]（社長・受注担当・プラットフォーム管理者だけ。#737）
   弥生の取り込み（最終取り込み日時）    → /orders/shipping/import
   弥生の名寄せ（全期間で開く）          → /orders/shipping/names
```

| 作業 | 件数（単位） | ページ | 列 | 操作 |
|---|---|---|---|---|
| 前提: 得意先を名寄せする | 得意先の数 | `names`（弥生の名寄せ `?from=shipping#customers`） | ― | ― |
| 前提: 商品を名寄せする | (得意先, 商品コード) の数（商品） | `names`（弥生の名寄せ `?from=shipping#products`） | ― | ― |
| 前提: 送り先の受注を確かめる | (得意先, 商品コード) の数（商品） | `ambiguous` | 得意先（弥生）・商品（弥生）・数量（明細数）・最後の売上日・弥生の備考・見比べる受注 | 受注詳細へ |
| ① 送品済みにする | 注文 | `ship` | 注文番号・顧客・品名・受注数量・弥生の送品（数量／最後の売上日）・納期 | 「送品済みにする」（社長・受注担当） |
| ② 出荷を確かめる | 注文 | `confirm` | 注文番号・顧客・品名・理由・弥生の送品・工程の進捗・納期 | **なし**（弥生でまだ確かめられていないので、ここでは送品済みにしない） |
| ③ 受注を起票する | (得意先, 商品コード) の数（商品） | `register` | 得意先（弥生）・顧客・品名・数量（明細数）・最後の売上日・備考の納期分 | 行ごとに「受注を起票する」（`/orders/new` を初期値・戻り先付きで開く。#694） |
| 参考: 日報が未入力の出荷済み注文 | 注文 | `daily-reports` | 原因ごと・製品の単位（下記） | 原因ごとの直す画面へ |

各ページ（#693）:

- 外枠は共通の `ShippingPageLayout`（`components/orders/shipping/shipping-page-layout.tsx`）。ハブへ戻るリンク（`ListPageLayout` の `back`）・件数付きの見出し・
  見出しの横のヘルプ（ハブと共有の `ShippingHelp`）・データの鮮度を置く。見出しの件数はハブと同じ `counts`（取得中は「－」、失敗は「取得できませんでした」）
- 1ページで扱う行動は1種類にし、列もその行動に要るものに絞る。①②は行を分けた（`ShipOrderRow` / `ConfirmOrderRow`。#692 の `ShippingOrderRow` の `variant` は廃止）。
  ③と送り先の受注は `UnmatchedShipmentEntries` の `variant: "register" | "ambiguous"` で列を作り分ける
- 「送り先の受注を確かめる」は専用のページにした（ハブに一覧を残すと、ハブだけ一覧を持つ形になるため）。前提バナーの「受注を確かめる」と、①②の行の「送り先未定 n明細」から開く
- ハブを #692 の暫定の一覧のハッシュ（`#ship` / `#confirm` / `#register` / `#ambiguous` / `#daily-reports`）・#682 の `#candidates`（→①）で開いたら、
  そのページへ `router.replace` で移る（`shippingPageFromLegacyHash()`）。#682 の `#review`・知らない値はハブを出す

- 作業キューは均等なメニューにしない。①を主の作業として強く見せ（青い番号・大きい件数）、③は「あわせてやること」、日報は「参考」に分ける。
  件数が0の作業は消さずに「済み」と出す。カードの説明は対象を短く書くだけ（①「弥生で出荷済み。確認して送品済みにする」②「弥生に未計上。出荷したか確かめる」）
- 件数は取得中は「－」、取得に失敗した作業は「取得できませんでした」（①②は弥生の送品、③・前提は弥生の明細、参考は日報の参考の取得）。途中の件数を出さない。
  弥生の明細が上限で切られたときは件数に「以上」を付ける（説明文は出さない）
- 前提バナーは名寄せが済んでいない得意先・商品と、送り先の受注を決められない明細があるときだけ、「何が起きているか（1文）＋ボタン」で出す
  （「弥生の得意先1件・商品2件がアプリに未登録です［名寄せする］」「送り先の受注を決められない明細があります（1商品）［受注を確かめる］」）。
  「名寄せする」は得意先が残っていれば `#customers`、無ければ `#products` を開く。片付けると件数がどう変わるかはヘルプに書く。前提の件数は①②③に含めない
- データの鮮度はタイトルの下に1行で「弥生 11/21売上分まで・日報 11/25 09:15」と出し、取得に失敗したときだけ赤くする（弥生の取り込みは不定期なので日数の警告は出さない）
- 作業キューを2列のグリッドにするかは画面の幅ではなく本文の幅（`@container` ＋ `@[40rem]:`）で決める
- 文言は [UI文言ガイドライン](../ui-writing-guidelines.md) に従う。副題・情報ボックス（「送品の記録は弥生が正」）・一覧の見出しの補足・抽出条件の説明は画面に出さず、
  判定条件・データの出どころ・状態の移り変わり・原因の説明（`ORDER_REVIEW_CAUSE_META.hint`）は見出しの横の「?」のヘルプ（`ShippingHelp`、共通部品 `PageHelp`）に書く。
  「②では送品済みにしない」は②にボタンを置かないことで表す。テスト（`app/orders/shipping/pages.test.tsx`）で、ハブと全ページの本文に内部語・否定形の説明
  （「当た」「照合」「候補」「しません」等、`FORBIDDEN_UI_TEXT`）が無いこと・「送品済みにする」が①にだけあることを確かめている
- 外枠は `ListPageLayout`。①②は `OrdersTable` の `fill`、③・送り先の受注・参考は `ScrollTable` で表の中だけをスクロールさせる

### 名寄せ・受注作成との行き帰り（Issue #694、Epic #690）

既存の弥生の名寄せ・受注作成の画面は作り替えず、初期値・期間・戻り先を受け取るための最小限の変更だけを入れた。

```
ハブの前提バナー「名寄せする」 → /orders/shipping/names?from=shipping#customers（または #products）
   名寄せの画面: 「‹ 送品の消し込み」→ /orders/shipping、期間は「直近60日」で開く
③の行「受注を起票する」 → /orders/new?customer_id=…&product_id=…&quantity=…&desired_deadline=…&return_to=/orders/shipping/register
   受注作成: 「‹ ③ 受注を起票する」の戻るリンク、作成したら return_to へ移る（作成した明細は③から消えている）
```

- **名寄せの画面**（`components/shipment-names/shipment-name-matching.tsx`）: `?from=shipping`（`isFromShipping()`。既知の値とだけ比べる）のときだけ
  期間の切り替え（「直近60日」「全期間」）を「直近60日」で開く。ほかから開いたときは「全期間」（従来どおり）。
  期間の始まりはハブと同じクエリ（`GET /shipments/unmatched-entries` の `since`）から取り、得意先・商品の最後の売上日が `since` 以降のものを出す
  （`isWithinShipmentPeriod()`。`since` が無ければ絞らない）。タブの未照合の件数も期間で絞った数。ハブの件数と期間をそろえるための切り替えで、
  ハブ側で全期間の件数を出す案は採らなかった（ハブ・各ページの件数と行数が `classifyShippingWorklist()` の直近60日で一致している形を崩さない）。
  ハブへ戻るリンクは、#694 では `?from=shipping` のときだけ出していたが、#737 でハブの配下へ移したのでどこから開いても出す
- **受注作成**（`app/orders/new/page.tsx`）: クエリを `parseNewOrderPrefill()`（`lib/order-prefill-utils.ts`）で検証してから初期値にする。ID・数量は1以上の整数
  （`"01"`・`"1.5"`・`"1e3"` は受け取らない）、希望納期は実在する `YYYY-MM-DD`、戻り先は `NEW_ORDER_RETURN_PATHS` のキーだけ（任意の URL・`//` 始まりは受け取らない）。
  形の合わない値は空欄のまま開く。初期値はマウント時のクエリだけを使い、生産のフォームにだけ入れる（修理等のフォームには渡さない）。作成の3経路
  （下書き保存・確定・メール起票）とも作成後は戻り先（無ければ `/orders`）へ移る。戻り先があるときだけ見出しの上に戻るリンクを出す
- **③の初期値**（`newOrderHrefForUnmatchedGroup()`、`lib/shipping-worklist-utils.ts`）: 1つに決まる値だけを入れる。顧客・製品は照合できたものが1つのとき
  （商流で複数の顧客にひも付く得意先は空欄にして選ばせる）、数量はまとまりの数量の合計（赤伝を差し引いて0以下なら空欄）、希望納期は備考の納期分が1つのとき
- **件数の更新**: 受注を変えるミューテーション（作成・メール起票・編集・顧客の紐づけ・承認依頼・差し戻し・取り下げ・承認・送品済みにする・修理等への変更・削除・分割。
  `hooks/use-orders.ts` の `invalidateOrdersAndShipments()`）と顧客・製品の統合で `["shipments"]` も無効化する。突合は受注の顧客・製品・納期・注文番号・
  ステータスから参照のたびに求めるので、無効化しないと staleTime（5分）の間は戻ったハブ・③が古い件数のまま出る。シミュレーションは突合に効かないので無効化しない
- **前回からの件数の変化**（`ShippingCountChanges`・`useShippingCountChanges()`・`lib/shipping-count-history.ts`）: ハブに「前回から ③ 受注を起票する 5商品 → 2商品」のように、
  前提（未登録の得意先・未登録の商品・送り先を決められない明細）と①②③のうち変わった件数だけを出す（日報の参考は振り分けの対象ではないので見ない）。
  前回の件数は**ハブを開いたときに1回だけ** sessionStorage から読み、開いている間は変えない。今の件数はどれも取得し終えたとき（取得中・失敗の件数があれば保存しない）に
  保存し、次にハブを開いたときの比較の元にする。保存は閲覧者ごとの補助なので sessionStorage（タブを閉じれば消える）で、読み書きは try/catch で包み、
  保存した値は外部入力として `parseShippingCountSnapshot()` で形を検証する（合わなければ出さない）。値の形を変えたら `SHIPPING_COUNT_STORAGE_KEY` の版を上げる。
  前回の値はサーバーの描画・最初の描画では件数が無い（取得中）ので描画に出ず、hydration の食い違いにはならない

### ③・送り先の受注を確かめる: 受注に結び付かない弥生の明細（Issue #682 / #692）

`GET /shipments/unmatched-entries`（`useShipmentUnmatchedEntries()`、キーは `["shipments"]` 配下なので名寄せの登録で取り直す）。
受注を起点に行を作る送品の候補には、弥生では送品済みなのに受注が無い明細（起票漏れ）が出ないので、明細を起点に別に出す。
行は得意先 × 商品コードでまとめる（`components/orders/shipping/unmatched-shipment-entries.tsx`）。#692 からは、`classifyShippingWorklist()` が振り分けたまとまり
（③は `no_order`、確かめるは `ambiguous`）だけを `items` で渡し、1つの一覧に1つの原因しか出ないので原因の見出し行は置かない。③では行ごとに「受注を起票する」を置く。
名寄せが済んでいない得意先・商品は一覧に出さず、前提バナーから弥生の名寄せへ移る。

| 原因（突合の状態） | 見出し | 行き先 | 行に出す手がかり |
|---|---|---|---|
| `unmatched_customer` | 得意先の名寄せが済んでいない（前提バナー） | 弥生の名寄せ（`/orders/shipping/names?from=shipping#customers`） | ― |
| `unmatched_product` | 商品の名寄せが済んでいない（前提バナー） | 弥生の名寄せ（`/orders/shipping/names?from=shipping#products`） | ― |
| `no_order` | ③ 受注を起票する | 行ごとの「受注を起票する」（`/orders/new?…&return_to=/orders/shipping/register`） | 顧客・製品、備考の「○/○納期分」 |
| `ambiguous` | 送り先の受注を確かめる（前提） | 行ごとの見比べる受注（`/orders/{id}`） | 受注の注文番号・希望納期・注番・ステータス |

- 行には弥生の表記（得意先名・品名。最新の明細の値）とコード、明細の件数、数量の合計、最新の売上日を出す
- 受注の新規作成へは、行の顧客・製品・数量・備考の納期分を初期値にし、作成したら③へ戻るクエリを付けてリンクする（#694。上記「名寄せ・受注作成との行き帰り」）
- 弥生の名寄せは `#products` / `#customers` のハッシュで開くとその種別のタブを出す（`toValidNameKind()`）。タブを切り替えた後はハッシュを見ない
- 明細の数は「2明細」のように単位を付ける。ここから送品済みにはしない（送品の記録は弥生が正）
- 送り先の受注を、明細から手で選んで決める操作はまだ無い（ガイドラインの例の「受注を選ぶ」。割り当てを保存する仕組みが要るので別 Issue）。
  今は「受注を確かめる」で見比べる受注へのリンクを出すだけ

### 参考: 日報が未入力の出荷済み注文（Issue #683 / #692）

`GET /shipments/order-reviews`（`useShipmentOrderReviews()`、キーは `["shipments"]` 配下）。弥生で送品済みなのに日報の進捗が追いついていない
注文（確定済・生産中で、弥生の送品数量が日報で追う最後の工程の良品数を超えている）を、原因ごとの見出しの下に**製品の単位**でまとめて出し、
注文の一覧は製品の行の「n件の注文」で展開する（`components/orders/shipping/shipment-order-reviews.tsx`）。原因の判定は Backend（下記）。

| 原因 | 見出し（担当） | 見出しのリンク | 行に出すもの |
|---|---|---|---|
| `no_routing` | 製品に工程が無い（社長） | なし | 製品マスタで工程を開く（`/master/products?highlight={id}`） |
| `process_mismatch` | 工程名が日報と合わない（社長） | 製品の工程を日報に合わせる（`/master/daily-reports/processes`、#707） | 製品マスタへのリンク・工程ルートに無い日報の工程名と数量 |
| `customer_or_stock` | 日報の顧客先が違う／作り置き（受注担当） | なし | 割り付けられずに残っている実績の数量。展開した注文の行に「受注詳細で作り置きを引き当てる」（#624） |
| `missing_report` | 日報の書き漏れ・取り込み漏れ（現場に確認） | 日報の実績を確かめる（`/master/daily-reports`、#707） | なし。名寄せが済んでいない明細もここに含まれる旨を見出しの説明に出す |

- #692 からはハブの「参考」に置き、一覧には `classifyShippingWorklist()` の `dailyReportOrders`（①②・対象外に振り分けた注文）の分だけを渡す（件数と行を揃える）
- 原因の説明（`hint`）は画面に書かず、ページのヘルプに出す（タブレットで読めるようツールチップにせず、ダイアログで開く）。見出しには原因・件数・担当・直す画面へのリンクだけを置く
- ①②の行の注文番号の下に `日報: 工程なし` のように原因を1つだけ出す（日報の参考のページへのリンク）。**「送品済みにする」は止めない**
- 進捗の行が無い注文を遅れにしない方針（#491）は変えない。要確認は遅れとは別の表示

### 理由の判定（①②への振り分けの元）

判定は純粋関数 `lib/shipping-candidate-utils.ts`（`buildShippingRows()`）。対象は `status` が `confirmed` / `in_progress` の注文で、次の理由を付ける。
弥生で受注数量に達した（`yayoi_shipped`）注文は①、それ以外で下の理由が1つでもあれば②、どれも無ければ対象外（`placeShippingOrder()`、#691）。

| 理由 | 条件 | バッジの色 |
|---|---|---|
| A 最終工程完了（`final_process_completed`） | 日報の進捗で `sequence_order` が最大の工程の `status` が `completed` | 緑（②の表示「最終工程が完了」） |
| B 納期超過（`overdue`） | 納期が今日（JST）より前 | 赤（納期の状態の超過と同じ。②の表示「納期を n日過ぎた」） |
| C 納期まで1週間（`due_soon`） | 納期まで残り7日未満（当日を含む） | amber（納期の状態の間近と同じ。②の表示「納期まで n日」「納期は今日」） |

- **納期の基準は希望納期（`desired_deadline`）**。送品は顧客の納期に合わせるため。希望納期が無い注文は完成見込み（`getEffectiveDeadline()`＝確定納期 → シミュ納期）に落とし、納期の列に「（完成見込み）」と添える。現場ダッシュボードは完成見込みを基準にしているので、両画面で超過・間近の注文が一致しないことがある
- B・C の閾値は現場ダッシュボードと同じ `getDeadlineStatus()` / `DEADLINE_DUE_SOON_THRESHOLD_DAYS`（`lib/floor-dashboard-utils.ts`）。「今日」は `jstTodayIso()`
- 進捗の行が無い注文（割り付けが未計算・対象外）は工程の進捗を「日報なし」と出し、A には当てない（B・C だけで判定する。Issue #491 の「進捗の行が無い工程は遅れにしない」と同じ考え方）。`sequence_order` が null の行は最終工程の判定に使わない
- 最終工程は後の工程が無いので、完了の根拠（`completed_by`）は実質 `quantity`（良品数が受注数量以上）になる
- 進捗の取得に失敗したときも B・C だけで判定し、その旨を出す

### ①②の一覧

- #682 までの「候補のみ／すべて」のタブは廃止した（対象外の注文は出さない）
- 並びは A かつ B を先頭に、次に納期の古い順（納期の無い注文は末尾、同順位は注文 ID 順。`compareShippingRows()`）
- ①の列: 注文番号・顧客・品名・受注数量・弥生の送品（数量／最後の売上日）・納期（「N日超過」/「今日」/「残りN日」）・操作（「送品済みにする」）。
  ①の理由（全行が「弥生で送品済み」）は一覧に入っている理由そのものなので出さない。行 `ShipOrderRow` に `useOrderActions().getRowProps()` を展開する
- ②の列: 注文番号・顧客・品名・理由・弥生の送品・工程の進捗（完了した工程数 / 工程数、無ければ「日報なし」）・納期。理由に日数を出すので、納期の列には日数を繰り返さない
- 例外だけを行に出す: 一部送品・送り先未定の明細（「送り先未定 1明細」、送り先の受注のページへ）・日報の漏れ（「日報: 工程なし」、日報の参考のページへ）。
  受注のステータス（確定済・生産中）は送品の判断に関わらないので出さない
- ②の弥生の送品は、弥生に1明細も無ければ「未計上」と出す。そのうち納期が取り込んだ明細の最新の売上日より後のものは、まだ弥生に載っていないのが当然なので
  「取り込み待ち」と出し、一覧の後ろへ回す（`isAwaitingYayoiImport()` / `orderConfirmRows()`。並べ替えるだけで行数は変えない。Epic #690 の未決事項
  「②は次の取り込みを待てば①に移るものが大半か」への対応）。送り先の受注を決められない明細が候補にある注文は「送り先未定」の印で区別する

### 操作

- 「送品済みにする」（`POST /orders/{id}/ship`）は①のページだけで、1件ずつ・社長・受注担当だけ（②の行 `ConfirmOrderRow` には操作の列が無い）。他のロールは閲覧のみ。権限の判定は `canShipOrder()`（`lib/order-utils.ts`）に切り出し、注文一覧の `OrderTableRow` と共有する
- 一括で送品済みにする操作は作らない（弥生で1件ずつ確認する運用のため）
- 送品済みにした注文は対象から外れるので、注文の再取得でこの画面から外れる

### 画面の構成

```
frontend/src/
  app/orders/shipping/page.tsx                  # ハブ（前提バナー・作業キュー）
  app/orders/shipping/{ship,confirm,register,ambiguous,daily-reports}/page.tsx  # 各作業のページ（Issue #693）
  app/orders/shipping/{import,names}/page.tsx   # 弥生の取り込み・名寄せ（Issue #662 / #667。#737 でハブの配下へ移した）
  app/orders/{shipment-import,shipment-names}/page.tsx  # 旧 URL。新しい URL へ移すだけ（Issue #737）
  hooks/use-orders-shipping.ts                  # useShippingRows（振り分けの結果。画面とサイドバーで共有）/ useOrdersShipping（件数 counts も）
  lib/shipping-candidate-utils.ts               # 理由の判定・並び（純粋関数）
  lib/shipping-worklist-utils.ts                # ①②③・前提・対象外への振り分け・件数の表示・②の取り込み待ち（純粋関数、Issue #691 / #693）
  lib/shipping-review-utils.ts                  # ページの URL・古いハッシュの移り先・原因の表示（Issue #682 / #692 / #693）
  test-utils/shipping.ts                        # ハブ・各ページのテストで共有するフィクスチャ
  components/orders/shipping/
    shipping-hub.tsx                            # 前提バナー・作業キュー（Issue #692）・弥生のデータ（Issue #737）
    shipment-data-help.tsx                      # 弥生の取り込み・名寄せのページのヘルプ（Issue #737）
    legacy-redirect.tsx                         # 旧 URL の取り込み・名寄せを新しい URL へ移す（Issue #737）
    shipping-page-layout.tsx                    # 各ページの外枠・データの鮮度（Issue #693）
    shipping-order-row.tsx                      # ShipOrderRow（①）/ ConfirmOrderRow（②）と見出しの行
    unmatched-shipment-entries.tsx              # ③・送り先の受注を確かめる（Issue #682）
    shipping-help.tsx                           # ページのヘルプ（画面に書かない説明の置き場所）
    shipment-order-reviews.tsx                  # 参考: 日報の実績が届いていない注文（Issue #683）
```

### 導線

- サイドバーの「受注管理」配下に「送品の消し込み」を「承認」の次に置く。弥生の取り込み・名寄せはこの1項目にまとめ、ハブから入る（#737。配下のページでも「送品の消し込み」を選択中にする）。件数バッジ（`SidebarBadgeKey` の `shipping_candidates`＝**①送品済みにするの件数**。#692 から②を数えない）は**社長・受注担当にだけ**出す
- バッジは画面と同じ `useShippingRows()` の `worklist.counts.ship` で数え、進捗・弥生の送品を同じクエリキー（対象の注文 ID の昇順）で取るので二重に取得しない。バッジを出さないロールでは取得せず、弥生の送品が届くまで・取得に失敗したときはバッジを出さない（①が抜けた件数を出さないため）

### 弥生の取り込み・名寄せをハブの配下へ（Issue #737）

サイドメニューの「送品の消し込み」「弥生の取り込み」「弥生の名寄せ」は、どれも送品の消し込みのための作業なので「送品の消し込み」1項目にまとめ、
取り込み・名寄せには送品の消し込みのハブから入る。日報の実績のハブ（#707）と同じく、作業キューと参考・管理のページを配下の URL に置く形。

| 旧 URL | 新しい URL |
|---|---|
| `/orders/shipment-import` | `/orders/shipping/import` |
| `/orders/shipment-names` | `/orders/shipping/names` |

- **ハブの「弥生のデータ」**（`ShippingDataLinks`、`shipping-hub.tsx`）: 作業キューの下に、片付けるものではない区画として日報の実績のハブの「参考」と同じ見た目で並べる。
  - 弥生の取り込み: 最終取り込み日時（`useShipmentFiles()` の `last_received_at`）を「最終 11/22 09:30」の形で添える。取得中は「－」、失敗は「取得できませんでした」、
    ファイルが無ければ「未取り込み」。日数による警告は出さない（#662）
  - 弥生の名寄せ: 件数は出さない（未照合の件数は前提バナーに出すので2か所に出さない）。`?from=shipping` を付けずに開くので全期間で開く
  - 取り込みは `SHIPMENT_FILE_UPLOAD_ROLES`、名寄せは `SHIPMENT_NAME_EDITOR_ROLES`（どちらも社長・受注担当・プラットフォーム管理者）にだけ出す。
    今までサイドメニューの項目を出していたロールと同じ範囲で、ロールが決まるまでは出さない。取り込みの入口を出さないロールでは `GET /shipment-files` を取得しない
    （`useShipmentFiles({ enabled })`）
- **取り込み・名寄せのページ**: ハブへ戻るリンク「‹ 送品の消し込み」を常に出す。取り込みのページは `ListPageLayout` ＋ `ScrollTable` に直した。
  両ページの青い説明枠（自動取り込み・解析のタイミング・置き換え・対応付けの効き方・商流・対象外の使い方）は見出しの横の「?」
  （`ShipmentImportHelp` / `ShipmentNamesHelp`、`shipment-data-help.tsx`）へ移し、画面どうしの相互リンクはハブの入口と戻るリンクに任せて消した
- **旧 URL**: `LegacyShipmentRedirect` がエフェクトの中で `window.location.search` / `hash` を読み、新しい URL に付けて `router.replace` する
  （ハッシュはサーバーに届かず、`useLocationHash()` はハイドレーション前に `""` を返すため。#707 の `legacy-redirect.tsx` と同じ）。
  移り先のパスは固定で、`?` / `#` から始まる値を付けるだけなので別のサイトへは移らない
- 取り込み・名寄せは作業キューの件数の対象ではないので、URL は作業のページ（`shippingPageHref()` / `ShippingPage`）と分けて `SHIPMENT_IMPORT_HREF` /
  `SHIPMENT_NAMES_HREF`（`lib/shipment-utils.ts`）に置き、`classifyShippingWorklist()` には入れない

## すべての注文（`/orders`、Issue #558）

Epic #553 の4画面目。作業の入口は「起票の確認」「承認」「送品の消し込み」に移したので、`/orders` は全件の検索と履歴だけを担う。
Backend の変更は無い。サイドバーの「受注管理」の親項目は、ロールにかかわらずこの画面を開く。

### 残したもの・外したもの

| 残したもの | 外したもの |
|---|---|
| ステータスのタブ（すべて・下書き・承認待ち・確定済・生産中・送品済み・完了・キャンセル） | 「対応が必要」「シミュ済」タブ |
| 顧客・製品の絞り込み（Issue #546）・並び替え・ページング | 通知カード（`order-notification-cards.tsx`、削除） |
| 「＋ 新規注文」 | 行の作業ボタン（シミュ・承認依頼・承認・差し戻し・取り下げ・送品・例外送品・編集・削除）とケバブメニュー |
| 行のバッジ（製品未確定・工程未入力・確度・差し戻し理由のアイコン等）と、工程未入力バッジから製品マスタへのリンク | 一括操作の選択チェックボックス・一括操作バー |
| 行のクリックで確認モーダル（全ステータス） | 右上の「…」メニュー（納期超過の下書きの一括送品は「起票の確認」へ移動済み） |

### 組み立て

- 行は `OrderTableRow` に `visibleActions={["view"]}` と `showActionColumns={false}` を渡す。`showActionColumns={false}` で
  選択・操作の列ごと出さない（見出しの `OrderTableHeaderRow` にも同じ値を渡す）。行操作は `useOrderActions()` の
  `getRowProps()` を展開し、確認モーダルは `OrderActionDialogs` が描画する
- 一括選択の props（`isSelected` / `isBulkOperationInProgress` / `onToggleSelect`）は `OrderTableRow` では任意にし、
  `useOrderBulkActions()` を使わない画面では渡さない（`onToggleSelect` が無ければチェックボックスを出さない）。
  `OrderRowBulkProps` は「承認」画面の行のため、これらを必須のまま保つ
- `use-orders-page.ts` は URL の状態・絞り込み・ページングだけを持ち、通知カードの件数・一括選択の解除キーは持たない

### 導線

- `/orders?status=...` へ遷移する箇所は Issue #556 でダッシュボードの承認待ちキューを「承認」画面へ付け替えた時点で無くなっている。
  残るのはサイドバーの「受注管理」とダッシュボードの「最新の注文」の「すべて表示」（いずれも `/orders`）

## バックエンド追加事項

### `confirmed_deadline` カラム追加

現在、注文確定時にスケジュール計算で算出された「生産完了予定日」が注文テーブルに保存されていない。

**マイグレーション**

```sql
-- supabase/migrations/YYYYMMDD000000_add_confirmed_deadline_to_orders.sql
ALTER TABLE orders ADD COLUMN confirmed_deadline date;
```

**confirm エンドポイントの更新**

`POST /orders/{order_id}/confirm` の処理に以下を追加：

```python
# schedules の最終終了日時から confirmed_deadline を算出
last_end = max(s["end_datetime"] for s in result)
confirmed_deadline = datetime.fromisoformat(last_end).date().isoformat()

order_repo.update(
    order_id,
    {
        "status": "confirmed",
        "is_scheduled": True,
        "confirmed_at": datetime.now(UTC).isoformat(),
        "confirmed_deadline": confirmed_deadline,  # 追加
    },
)
```

**Pydantic スキーマ**

`backend/app/models/transaction/order_schema.py` の `OrderResponse` に `confirmed_deadline: str | None = None` を追加。

### キャンセルエンドポイント（将来対応）

現在 `status='canceled'` への変更は `PATCH /orders/{order_id}` で `{"status": "canceled"}` を送れば可能だが、専用エンドポイント `POST /orders/{order_id}/cancel` を追加すると、キャンセル時の副作用（スケジュール削除等）を整理しやすい。現時点では PATCH で対応。

---

## 実装パターン

### URL クエリパラメータ

マスタ画面と統一した管理。

```tsx
const searchParams = useSearchParams()
const router = useRouter()

// ステータスフィルター変更
const params = new URLSearchParams(searchParams.toString())
params.set("status", newStatus)
router.push(`?${params.toString()}`)
```

| パラメータ | 用途 | 例 |
|---|---|---|
| `?status=` | ステータスフィルター（無ければ「すべて」） | `?status=draft` |
| `?page=` | ページ番号 | `?page=2` |
| `?sort=` | ソートキー | `?sort=created_at` |

### フィルター実装パターン

```tsx
const PAGE_SIZE = 20

// フィルター（サマリーカードのカウントにも使用）
const draftOrders = useMemo(() =>
  orders?.filter(o => o.status === 'draft') ?? [], [orders])

const incompleteOrders = useMemo(() =>
  orders?.filter(o => !o.customer_id || !o.desired_deadline) ?? [], [orders])

// 表示用フィルター（statusFilter は orders.status の値のみ）
const filteredOrders = useMemo(() => {
  if (!orders) return []
  return orders.filter(order => {
    if (statusFilter) return order.status === statusFilter
    return true
  })
}, [orders, statusFilter])

// ページスライス
const pagedOrders = useMemo(() => {
  const offset = (page - 1) * PAGE_SIZE
  return filteredOrders.slice(offset, offset + PAGE_SIZE)
}, [filteredOrders, page])
```

### `useUpdateOrder` フック追加

`frontend/src/hooks/use-orders.ts` に追加：

```tsx
export function useUpdateOrder() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: Partial<OrderCreate> }) =>
      apiClient.patch(`/orders/${id}`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["orders"] })
    },
  })
}
```

---

## フロントエンド コード構成

### orders/page.tsx リファクタリング後の構成 (#130)

`page.tsx` の肥大化（645行）を解消するため、責務ごとにファイルを分割。

```
frontend/src/
  app/orders/
    page.tsx                              # エントリーポイント（~160行）
  components/orders/
    edit-order-dialog.tsx                 # 注文編集ダイアログ
    order-view-dialog.tsx                 # 注文の確認ダイアログ（読み取り専用、#527）
    order-dialog-layout.tsx               # 編集・確認ダイアログ共通の外枠（#527）
    delete-order-dialog.tsx               # 削除確認 AlertDialog（注文番号/製品/顧客/数量/希望納期/確定納期のサマリー表示、#284）
    orders-filter-bar.tsx                 # ステータスタブ + ソートセレクト
    order-table-row.tsx                   # テーブル行
    simulation-side-sheet.tsx             # シミュレーション結果サイドシート
    bulk-simulate-summary-dialog.tsx      # 一括シミュレーション結果サマリーモーダル
  hooks/
    use-orders-page.ts                    # URL state・データ取得・ハンドラー一式（#554 で行操作・一括操作を分離）
  lib/
    order-utils.ts                        # filterOrder / compareOrders / 定数・型
```

### 行・操作の共通部品化 (#554)

Epic #553 で注文一覧を「起票の確認」「承認」「送品の消し込み」「すべての注文」に分けるため、
行の操作と確認ダイアログを、どの画面からも呼べる部品にした（挙動は変えていない）。

```
frontend/src/
  app/orders/page.tsx                     # 下記を組み合わせるだけ
  hooks/
    use-orders-page.ts                    # URL の状態・絞り込み・ページング
    use-order-actions.ts                  # 行操作の mutation・確認ダイアログの対象・トースト
    use-order-bulk-actions.ts             # 一括選択・一括シミュ／承認依頼／承認・納期超過の下書きの一括送品
  components/orders/
    order-action-dialogs.tsx              # 行操作の確認ダイアログ群（useOrderActions の戻り値を受け取る）
    order-bulk-action-dialogs.tsx         # 一括操作バーと確認ダイアログ群（useOrderBulkActions の戻り値を受け取る）
    orders-table.tsx                      # 表の外枠（読み込み中・空状態・ページング）と既定の列見出し
    order-table-row.tsx                   # visibleActions で出す操作を絞れる（省略時は従来どおり全部）
```

新しい画面での組み立て方:

```tsx
const actions = useOrderActions(orders)
const bulk = useOrderBulkActions({ orders, pageOrders, selectionResetKey })

<OrdersTable header={<OrderTableHeaderRow statusFilter={...} selectAll={...} />} ...>
  {pageOrders.map((order) => (
    <OrderTableRow
      key={order.id}
      order={order}
      visibleActions={["approve", "reject", "view"]}   // 画面で出す操作だけ
      {...actions.getRowProps(order)}
      {...bulk.getRowProps(order)}
      ...
    />
  ))}
</OrdersTable>
<OrderActionDialogs actions={actions} ... />
<OrderBulkActionDialogs bulk={bulk} ... />
```

- `visibleActions` は表示の絞り込みだけで、ステータス・ロールの条件は従来どおり行の中でかかる。
  `"simulate"` は下書きのシミュレーション実行・メール起票の「確認」・再シミュレーションをまとめて指す。
  メニューに出す操作が1つも無ければケバブメニュー自体を出さない。`"view"` を含めないと確定済みの行はクリックできない
- 一括選択は `selectionResetKey` が変わると解除される（一覧ページはページ・タブ・顧客・製品の絞り込みを連結した値を渡す）
- 行操作と一括操作は別々の mutation インスタンスを持つ。一括処理中の行のボタンは `isBulkOperationInProgress` で無効化する

### 送品の消し込みで送品しても表を読み込み中に戻さない (#649)

- 送品すると対象の注文が減り、進捗クエリ（`useOrderProgressList(targetOrderIds)`）のキー（ID 配列）が変わる。
  そのままだと新規クエリの `isLoading` が true になり、表全体がスケルトンに戻っていた。
  `useShippingRows()` は `keepPrevious: true`（`placeholderData: keepPreviousData`）を渡し、取得し直す間は直前の進捗を表示する。
  オプション指定なので、ガントなど他の呼び出し元の挙動は変えない
- 送品の成功トーストの注文番号は、一覧の表示に合わせて `order_no ?? id`（`order_no` が NULL のメール起票の注文でも空にならない）

---

## 設計上の決定事項

### フィルタータブは `orders.status` のみに限定する (#215)

**背景**

かつてフィルタータブには「情報不足」（`incomplete`）と「工程未確認」（`unconfirmed_routing`）が含まれていた。しかしこれらは `orders.status` とは本来異なる軸である。

| 軸 | 内容 | 管理場所 |
|---|---|---|
| ライフサイクル状態 | draft → confirmed → completed / canceled | `orders.status`（enum） |
| 入力完全性 | customer_id / desired_deadline の充足状況 | 派生チェック（アプリ側計算） |
| 工程確定状態 | process_routings の is_confirmed | 別テーブルとの JOIN が必要 |

この混在により「下書きタブと情報不足タブの違いが分からない」状態になっていた（下書きタブの行はほぼ全行が顧客未設定であり、両タブが実質同じ集合）。

**方針**

- フィルタータブは `orders.status` の値のみ（すべて / 下書き / 確定済み / 完了 / キャンセル）
- 「情報不足」「工程未確認」は STEP1〜3 バナー経由でのみ認知する
- バナーの件数カウント・導線はフィルタータブと独立して動作する

**将来の検討事項（今回スコープ外）**

- 情報不足・工程未確認のバッジ/インジケーター化（行ごとの表示追加）
  - うち「工程未入力・起票不可」（`has_no_routings`）は Issue #406 で対応済み。一覧行のバッジ＋通知カード＋シミュレーション実行ボタンの無効化で認知させ、専用フィルタタブは追加しない（本決定に準拠）。詳細は [process-routing-confirmation.md](process-routing-confirmation.md) の「注文一覧画面での『工程未入力・起票不可』表示（Issue #406）」
- チップ形式の複数選択フィルタへの置き換え

---

## 実装状況

| 機能 | 優先度 | 状況 |
|---|---|:---:|
| confirmed_deadline カラム追加 | 高 | ✅ 実装済 (#153) |
| confirm エンドポイントの confirmed_deadline 保存 | 高 | ✅ 実装済 (#153) |
| 一覧ページ: アテンションカード | 高 | ✅ 実装済 (#113) |
| 一覧ページ: ステータスフィルター（タブ形式） | 高 | ✅ 実装済 (#114) |
| 一覧ページ: ソート（登録日・希望納期） | 高 | ✅ 実装済 (#114) |
| 一覧ページ: ページネーション (PAGE_SIZE=20) | 低 | ✅ 実装済 (#114) |
| 一覧ページ: 入力不足の警告表示（Tooltip付き） | 高 | ✅ 実装済 (#115) |
| 一覧ページ: ステータスバッジのカラーコード化 | 高 | ✅ 実装済 (#115) |
| 一覧ページ: アクション体系の整備（is_scheduled連動） | 高 | ✅ 実装済 (#115) |
| 一覧ページ: シミュレーション結果の行内展開 | 高 | ✅ 実装済 (#115) |
| 一覧ページ: シミュレーション結果をサイドシート方式に変更 | 高 | ✅ 実装済 (#132) |
| 一覧ページ: AlertDialogによる削除確認 | 高 | ✅ 実装済 (#115) |
| 注文編集ダイアログ | 中 | ✅ 実装済 (#116) |
| 一覧ページ: 確定済み・生産中の行クリックで読み取り専用の確認ダイアログ | 中 | ✅ 実装済 (#527) |
| 一覧ページ: 顧客・製品での絞り込みフィルタ（`?customer=` / `?product=`） | 中 | ✅ 実装済 (#546) |
| 新規注文: 3ステップインジケーター | 中 | ✅ 実装済 (#117) |
| 新規注文: 入力促進ヒント | 中 | ✅ 実装済 (#117) |
| 新規注文: 確定前サマリー表示 | 中 | ✅ 実装済 (#117) |
| 一覧ページ: コード分割リファクタリング | - | ✅ 実装済 (#130) |
| 一覧ページ: 行・操作・確認ダイアログの共通部品化（Epic #553 の画面分割の準備） | - | ✅ 実装済 (#554) |
| 起票の確認画面（下書きの5区分・起票失敗メールへの導線・サイドバーのサブメニューと件数バッジ） | 高 | ✅ 実装済 (#555) |
| 起票の確認を「誰の番か」で4区分に組み直し、選んだ区分だけを出す | 高 | ✅ 実装済 (#654) |
| 承認画面（承認依頼の古い順・シミュ納期の超過日数・ロール別の承認／差し戻し／取り下げ・社長だけの件数バッジ） | 高 | ✅ 実装済 (#556) |
| 注文一覧を「すべての注文」に整理（「対応が必要」「シミュ済」タブ・通知カード・作業ボタン・一括操作を外し、全ステータスで確認モーダル） | 高 | ✅ 実装済 (#558) |
| 一覧ページ: シミュレーション行ごとローディング・エラーフィードバック | 中 | ✅ 実装済 (#133) |
| 一覧ページ: 一括操作（チェックボックス・一括シミュレーション・一括確定） | 中 | ✅ 実装済 (#135) |
| 一括シミュレーション: サマリーモーダル + NG行ハイライト | 中 | ✅ 実装済 (#140) |
| 一括シミュレーション: 再実行時に1ページ目・NGのみ表示オフへ戻す（結果が null の間は内容コンポーネントをアンマウントして state を初期化、現在ページは総ページ数でクランプ） | 低 | ✅ 実装済 (#551) |
| 注文番号の任意化・メール起票対応 (source_type / source_raw) | 高 | ✅ 実装済 (#155) |
| キャンセル専用エンドポイント | 低 | ❌ 未実装 |
| 工程未確定の確定ブロック（422 routing_unconfirmed） | 高 | ✅ 実装済 (#205) |
| 工程確定UIの追加とロール制限 (admin限定) | 高 | ✅ 実装済 (#199) |
| 工程未確定注文の専門家キューとダッシュボードKPI | 高 | ✅ 実装済 (#200) |
| 工程未確定注文の希望納期フォールバック表示 | 中 | ❌ 未実装 (#201) |
| シミュレーション結果での設備衝突警告 | 中 | ❌ 未実装 (#202) |
| フィルタータブを orders.status のみに限定（情報不足・工程未確認タブ削除） | 中 | ❌ 未実装 (#215) |
| 一覧ページ: 「工程未入力・起票不可」バッジ＋通知カード＋シミュレーション無効化 | 中 | ✅ 実装済 (#406) |
| 削除確認ダイアログの注文サマリー表示・削除トーストの簡略化 | 中 | ✅ 実装済 (#284) |
| 希望納期・確定納期の日付/時刻表示の統一（タイムゾーンズレ修正） | 高 | ✅ 実装済 (#293) |

# ダッシュボード UI 改善・ナビゲーション日本語化 計画

## 背景と目的

現在のダッシュボードおよびサイドバーナビゲーションは英語表記が残っており、
中小製造業の生産管理者（現場・事務所勤務）が直感的に操作できない状態にある。

本改善では以下の 2 点を同時に実施する。

1. **ナビゲーション全項目の日本語化** — 英語ラベルを現場用語に合わせた日本語へ統一
2. **ダッシュボードの大幅デザイン改善** — KPI の視認性・情報量・視覚的完成度を向上

---

## 対象ファイル

| ファイル | 変更内容 |
|---|---|
| `frontend/src/components/layout/app-sidebar.tsx` | メニュー項目を日本語化、グループラベル変更 |
| `frontend/src/components/layout/authenticated-layout.tsx` | ヘッダーの "Dashboard" をルートに応じた動的タイトルへ変更 |
| `frontend/src/app/page.tsx` | ダッシュボード全体のリデザイン |

---

## 1. ナビゲーション日本語化

### 変更マッピング

| 現在（英語） | 変更後（日本語） | 備考 |
|---|---|---|
| `Navigation`（グループラベル） | `メニュー` | SidebarGroupLabel |
| `Dashboard` | `ダッシュボード` | トップページ |
| `Orders` | `受注管理` | 製造業らしい用語 |
| `Schedule` | `生産スケジュール` | ガントチャート画面 |
| `Master Data` | `マスタデータ` | 親メニュー |
| `Products` | `製品マスタ` | サブメニュー |
| `Customers` | `顧客マスタ` | サブメニュー |
| `Equipments` | `設備マスタ` | サブメニュー |
| `Equipment Groups` | `設備グループ` | サブメニュー |
| `Work Calendar` | `稼働カレンダー` | サブメニュー |
| `Settings` | `設定` | 親メニュー |
| `Members` | `メンバー管理` | サブメニュー |

### Collapsible の defaultOpen 条件

`item.title` の比較を日本語変更後の値に合わせて更新する必要がある（現在は英語で条件分岐）。

```tsx
// 変更前
defaultOpen={
  (item.title === "Master Data" && pathname.startsWith("/master")) ||
  (item.title === "Settings" && pathname.startsWith("/settings"))
}

// 変更後
defaultOpen={
  (item.title === "マスタデータ" && pathname.startsWith("/master")) ||
  (item.title === "設定" && pathname.startsWith("/settings"))
}
```

### ヘッダーの動的タイトル

`authenticated-layout.tsx` の `<div className="font-semibold">Dashboard</div>` を、
現在のパスに対応する日本語タイトルを返すユーティリティに置き換える。

```tsx
// ページタイトルマッピング（authenticated-layout.tsx 内に定義）
const pageTitleMap: Record<string, string> = {
  "/": "ダッシュボード",
  "/orders": "受注管理",
  "/schedule": "生産スケジュール",
  "/master/products": "製品マスタ",
  "/master/customers": "顧客マスタ",
  "/master/equipments": "設備マスタ",
  "/master/equipment-groups": "設備グループ",
  "/master/calendar": "稼働カレンダー",
  "/settings/members": "メンバー管理",
}
```

---

## 2. ダッシュボード デザイン改善

### 2-1. ヘッダーセクション

**現状**: シンプルな h1 + サブテキスト

**改善後**:
- 今日の日付を右側に表示（例: `2026年6月8日（月）`）
- サブテキストを `今日の生産状況` など具体的な表現へ

```tsx
<div className="mb-8 flex items-start justify-between">
  <div>
    <h1 className="text-3xl font-bold tracking-tight">ダッシュボード</h1>
    <p className="text-muted-foreground mt-1">今日の生産状況をご確認ください</p>
  </div>
  <div className="text-right text-sm text-muted-foreground">
    <p>{format(new Date(), "yyyy年M月d日（E）", { locale: ja })}</p>
  </div>
</div>
```

### 2-2. KPI カード（上段）

**現状**: 2 枚（今日の納期、Draft 未確定）のみ

**改善後**: 4 枚に拡張し、アイコン・カラーを整理

| カード | データソース | アイコン | アクセントカラー |
|---|---|---|---|
| 今日の納期 | `confirmed_deadline` が今日の注文数 | `Clock` | `blue` |
| 未確定注文 | `status === "draft"` の件数 | `FileText` | `orange` |
| 確定済み注文 | `status === "confirmed"` の件数 | `CheckCircle` | `green` |
| 今週の受注 | 今週作成された注文の件数 | `TrendingUp` | `purple` |

各カードのデザイン仕様:
- ボーダーあり、`shadow-sm`
- 上部にカラーラインアクセント（`border-t-4 border-t-blue-500` など）
- アイコンを右上に配置（現在と同様）
- 件数下に補足テキスト（例: `前日比 +2件` ）は将来拡張用として `—` で仮置き

### 2-3. クイックアクション

**現状**: カード内に単一ボタン

**改善後**: 2 ボタン構成で頻度高い操作を並列配置

| ボタン | 遷移先 | スタイル |
|---|---|---|
| 新規注文を入力する | `/orders/new` | Primary (filled) |
| 生産スケジュールを確認する | `/schedule` | Outline |

### 2-4. 最新の注文リスト

**現状**: フラットなリスト、ステータスバッジが `bg-primary/10` 一色

**改善後**:
- ステータスバッジを色分け: `draft` → 黄 / `confirmed` → 緑 / `in_progress` → 青 / `completed` → グレー
- 注文番号に `→` リンクを追加して詳細画面へ遷移可能にする
- 空状態のデザインをアイコン付きで改善

ステータスバッジ色定義（`getStatusLabel` は既存の `@/lib/order-utils` を流用）:

```tsx
const statusBadgeClass: Record<string, string> = {
  draft: "bg-yellow-100 text-yellow-800",
  confirmed: "bg-green-100 text-green-800",
  in_progress: "bg-blue-100 text-blue-800",
  completed: "bg-gray-100 text-gray-700",
}
```

---

## 実装順序

1. `app-sidebar.tsx` のメニュータイトル・グループラベルを日本語化（Collapsible 条件も合わせて修正）
2. `authenticated-layout.tsx` のヘッダーを動的タイトルに変更
3. `page.tsx` を改善版ダッシュボードへ書き換え

---

## 検証方法

1. `cd frontend && npm run dev` でローカル起動
2. サイドバーの全メニュー項目が日本語表示されていることを確認
3. 各メニューをクリックし、ヘッダータイトルがページに合わせて切り替わることを確認
4. マスタデータ・設定の折りたたみが正常に動作することを確認
5. ダッシュボードの 4 枚の KPI カードが正しい件数を表示していることを確認（注文データが存在する状態で）
6. 注文リストのステータスバッジが色分けされていることを確認
7. クイックアクションの 2 ボタンがそれぞれ正しいページへ遷移することを確認

---

## 3. ロール別ダッシュボードへの分割（Issue #401）

Epic #399 の一環として、巨大化した `app/page.tsx` を `components/dashboard/` 配下の
ロール別コンポーネントに分割し、`president` だけ別レイアウトへ段階的に切り替えられる
フックポイントを用意した。**このリファクタでは表示・挙動を変えていない。**

### コンポーネント構成

| ファイル | 役割 |
|---|---|
| `app/page.tsx` | `<DashboardRouter />` を描画するだけ |
| `components/dashboard/DashboardRouter.tsx` | `useCurrentMember().role` で分岐。`"president"` → `PresidentDashboard`、それ以外・ロール未取得（ローディング）中は `DefaultDashboard` をフォールバック。`useOrders()` / `useProducts()` / `useDashboardMetrics()` はここで1回だけ呼び、結果を props で各ダッシュボードへ渡す（ロール判明時の再マウントで再フェッチさせないため） |
| `components/dashboard/DefaultDashboard.tsx` | 現行ダッシュボードそのまま（承認待ちバナーは非表示）。表示専用 |
| `components/dashboard/PresidentDashboard.tsx` | president 向けの器。承認待ちキューカード＋KPI＋クイックアクション＋最新の注文。表示専用 |
| `components/dashboard/DashboardHeader.tsx` | ページヘッダー（タイトル＋当日日付）。両ダッシュボード共通 |
| `components/dashboard/KpiCards.tsx` | KPI カード 4 枚のグリッド。`variant` prop で `buildKpiCards()`（default）／`buildPresidentKpiCards()`（president・Issue #404）を出し分け |
| `components/dashboard/ApprovalQueueCard.tsx` | 承認待ちキューカード（Issue #402）。旧 `PendingApprovalBanner`（件数のみ）を置換。`PresidentDashboard` のみで使用 |
| `components/dashboard/DeadlineRiskCard.tsx` | 納期リスク注文カード（Issue #403）。`PresidentDashboard` のみで使用。判定・整列は `lib/deadline-risk.ts` の純粋関数に委譲 |
| `components/dashboard/QuickActions.tsx` | クイックアクション 2 ボタン |
| `components/dashboard/RecentOrders.tsx` | 最新の注文リスト（最大 5 件） |
| `hooks/use-dashboard-metrics.ts` | `useDashboardMetrics(orders)` で集計値（`todayDueCount` / `draftOrdersCount` / `pendingApprovalCount` / `confirmedOrdersCount` / `weeklyOrdersCount` / `recentOrders` ＋ Issue #404 で追加した `thisWeekDueCount` / `inProductionCount` / `weeklyConfirmedCount`）を導出 |

### 後続 Issue との関係

- KPI の中身の差し替え → #404（実装済み。下記「6.」参照）
- 承認待ちのキュー化 → #402（実装済み。下記「4.」参照）
- リスクカード → #403（実装済み。下記「5.」参照）

いずれも `PresidentDashboard` および `components/dashboard/` 配下のパーツに差し込む。

### 検証方法（追加分）

1. `president` でログインし `PresidentDashboard`（承認待ちキューカードあり）が描画されること
2. `president` 以外でログイン、およびロール取得中は `DefaultDashboard` が描画されること
3. KPI・クイックアクション・最新の注文の表示・遷移が従来と変わらないこと
4. `npx tsc --noEmit` / `npm run lint` がエラーなく通ること

---

## 4. 承認待ちキューカード（Issue #402）

`PresidentDashboard` の「承認待ちバナー」（件数のみ表示）を、承認待ち注文の
**実リストを出すキューカード**へ置き換えた。社長がログイン直後に「誰から・いつ・
何の承認を頼まれているか」を把握し、そのまま承認へ進めるようにする。

### Frontend

| ファイル | 変更内容 |
|---|---|
| `components/dashboard/ApprovalQueueCard.tsx` | 新規。`orders` prop（`DashboardRouter` が 1 回だけ取得した全ステータスの注文一覧）を `status === "pending_approval"` で絞り込んで描画。0 件・ロード中は何も描画しない（旧バナー踏襲） |
| `components/dashboard/PresidentDashboard.tsx` | `PendingApprovalBanner` を `ApprovalQueueCard` へ差し替え。`orders` prop を追加 |
| `components/dashboard/DashboardRouter.tsx` | `PresidentDashboard` へ `orders` を渡す |
| `components/dashboard/PendingApprovalBanner.tsx` | 削除（唯一の利用箇所だった `PresidentDashboard` から外れたため） |
| `types/order.ts` | `Order` に `approval_requested_at` / `approval_requested_by` / `approval_requested_by_name` を追加 |

各行の表示: 注文番号 / 製品名 × 数量 / 希望納期（`desired_deadline`）/ シミュ納期
（`simulated_deadline`、Issue #394）/ 依頼者 / 依頼からの経過時間
（`formatDistanceToNow`）。`simulated_deadline > desired_deadline` の行は
`isDeadlineOverdue()`（`lib/order-utils.ts`、#394-B と同じ判定）で「納期遅延」を
強調する。`simulated_deadline` 未算出の行は「シミュ納期なし」表示・遅延判定なし。
依頼者・依頼日時が NULL（既存の pending_approval 注文）の行は「依頼者不明」/
「依頼時刻不明」でフォールバックする。

導線: 行クリック → `/orders/{id}`、見出し／フッターボタン →
`/orders?status=pending_approval`（既存の一括承認画面）。フッターボタンは
Issue #456 でヘッダー行クリックと導線が重複するため削除済み（下記「レイアウト改善」参照）。
見出しの遷移先は Issue #556 で「承認」画面（`/orders/approval`）に変えた（下記「承認画面への導線」参照）。

### レイアウト改善（Issue #456）

`DeadlineRiskCard`（Issue #454）のレイアウト改善に合わせて、以下のとおり改善した。

- ヘッダーのサブタイトル「クリックして一括承認画面へ」を削除。ヘッダー行は引き続き
  クリック可能（`/orders?status=pending_approval`）で、右端の `ArrowRight` アイコンで
  導線を示す
- リスト最下部の「一括承認画面へ→」ボタンを削除（ヘッダー行クリックと導線が重複していたため）
- 依頼者名・依頼からの経過時間の列を削除（`approval_requested_by_name` /
  `approval_requested_at` はプロパティとしては残すが、カードには表示しない）
- 各行を `DeadlineRiskCard` と同様の1行グリッドレイアウトに変更。顧客名（新規表示。
  `getCustomerDisplayName(order.customer_id, customers)`）・製品名を `text-foreground`
  で表示し、数量を `Badge`（`variant="outline"`）で表示。行全体を `grid`
  （`grid-cols-[minmax(0,1fr)_auto_auto_auto]`）にして数量バッジ・希望/シミュ納期・
  超過日数ラベルを固定列で右揃えし、行ごとの文字数・桁数差によるガタつきを防ぐ
- 「納期遅延」ピルバッジを廃止し、`DeadlineRiskCard` と同じ「N日超過」表現の赤文字
  ラベル（`AlertTriangle` アイコン付き）に統一。超過日数は
  `diffDaysIso(desired, simulated)`（`lib/deadline-risk.ts` から export。
  `simulated_deadline - desired_deadline` の日数）で算出する。超過判定自体は従来と
  同じ単純な `simulated_deadline > desired_deadline`

| ファイル | 変更内容 |
|---|---|
| `components/dashboard/ApprovalQueueCard.tsx` | サブタイトル・下部ボタン・依頼者情報を削除し、1行グリッドレイアウトへ変更。`customers` prop を追加 |
| `components/dashboard/PresidentDashboard.tsx` | `ApprovalQueueCard` にも `customers`（Issue #454 で追加済み）を渡す |
| `lib/deadline-risk.ts` | `diffDaysIso` を export し、`ApprovalQueueCard` の超過日数計算でも再利用 |

### 承認画面への導線（Issue #556）

- 見出し行の遷移先を `/orders?status=pending_approval` から「承認」画面 `/orders/approval` に変えた。
  承認・一括承認・差し戻しはこの画面で行う（詳細は [order-management-ui-design.md](order-management-ui-design.md#承認ordersapprovalissue-556)）
- 超過日数の計算を `getSimulatedDeadlineDiffDays(order)`（`lib/deadline-risk.ts`）に切り出し、
  承認画面の「シミュ納期（希望納期との差）」列と共有する。未設定・不正な日付は `null`（カードでは超過なし扱い）

### Backend

| ファイル | 変更内容 |
|---|---|
| `supabase/migrations/20260909000000_add_approval_requested_to_orders.sql` | `orders.approval_requested_at timestamptz` / `orders.approval_requested_by uuid REFERENCES auth.users(id)` を追加。既存の `pending_approval` 注文は `order_approval_log` の最新 `request_approval` 行からバックフィル |
| `routers/transaction/orders/approval_workflow.py` `request_order_approval` | `orders` の上記 2 カラムを `request-approval` 実行時に更新（監査ログ `order_approval_log` とは別に非正規化） |
| `routers/transaction/orders/approval_workflow.py` `reject_order` / `withdraw_order_approval` | `draft` へ戻す際に 2 カラムを NULL クリア |
| `routers/transaction/orders/crud.py` `get_orders` | `_attach_approval_requester_names()` で `approval_requested_by`（auth.users.id）から `profiles` を 1 クエリで引き、`full_name` → なければ `email` を `approval_requested_by_name` として付与。依頼者のいない注文は `null` |

依頼者名は `order_approval_log` 経由でも取得できるが、ダッシュボード表示のたびに
ログテーブルを join するのを避けるため `orders` へ非正規化する方針。

### 検証方法（追加分）

1. `order_handler` で下書き注文の承認依頼を送信 → `orders.approval_requested_at` /
   `approval_requested_by` が更新されること
2. `president` のダッシュボードに承認待ちキューカードが表示され、各行に顧客名・
   製品名・数量バッジ・希望/シミュ納期が出ること。`simulated_deadline > desired_deadline`
   の行には「N日超過」ラベル（赤文字）が出ること
3. 行クリックで注文詳細、ヘッダー行クリックで「承認」画面（`/orders/approval`、Issue #556）へ遷移できること
   （サブタイトル・下部ボタンは表示されない）
4. 承認待ち 0 件のときカードが非表示になること
5. `president` が差し戻し（reject）／`order_handler` が取り下げ（withdraw）すると
   2 カラムが NULL に戻ること

---

## 5. 納期リスク注文カード（Issue #403）

`PresidentDashboard` の承認待ちキューカード直下に、**生産中の注文のうち納期リスクの
高いもの**を一覧するカードを追加した。実績進捗データが無い現状でも、「計画上すでに
顧客希望納期を割っている／目前」の注文を社長が即座に把握できるようにする。

### 対象・リスク判定

- 対象ステータス: `confirmed` / `in_progress`（`in_progress` は Issue #400 で新設）
- 前提: `confirmed_deadline`（確定納期）と `desired_deadline`（顧客希望納期。DB では
  `deadline_date`）がともに有効な日付。いずれか NULL・不正日付の注文は対象外
- リスク条件（**OR**）:
  - `confirmed_deadline > desired_deadline`（計画納期が顧客希望納期を超過）
  - `desired_deadline - today <= RISK_DEADLINE_BUFFER_DAYS`（顧客希望納期までの残日数が閾値以内）
- `RISK_DEADLINE_BUFFER_DAYS`（`lib/deadline-risk.ts`、**仮値 0**）を 1 箇所で定義。
  `0` は「顧客希望納期が今日または過去」を意味する。値を変えると閾値が変わる
- ソート: 超過日数（`confirmed_deadline - desired_deadline`）の降順 → 顧客希望納期の昇順
- 「超過日数」セルは、残日数条件だけで入った行（超過日数 0 以下）では負値を出さず
  「あと N 日」「本日が希望納期」「希望納期が N 日前」に切り替える（`describeDeadlineRisk`）
- 導線: 行クリック → `/orders/{id}`
- リスク 0 件・ロード中はカードごと非表示

### レイアウト（Issue #454 で改善）

初期実装（2行・注文番号＋ステータスバッジ表示）は、件数が多いと画面を圧迫し、
1行あたりの情報も間延びして見づらかったため、以下のとおり改善した。

- 5件を超える分はカードの高さを一定に保つため内部スクロール（`max-h-[220px]` +
  `overflow-y-auto`）で表示する。ページネーション（前後ボタン）も検討したが、
  「一覧してすぐ気づく」用途のため、追加の状態管理を要さないスクロール方式を採用
- 1行表示（旧: 2行）。左に「顧客名 / 製品名 + 数量バッジ」、右に「希望・確定納期 +
  超過日数ラベル」を配置
- 注文番号（`#1000087` 形式）とステータスバッジは削除。確定日付が表示されていれば
  確定済みと判別できるため
- 顧客名（新規表示。`getCustomerDisplayName(order.customer_id, customers)`）・製品名を
  `text-foreground` で表示（旧: 製品名のみ `text-muted-foreground`）
- 数量はテキストではなく `Badge`（`variant="outline"`, `floor-dashboard/PlanValueBadges.tsx`
  の `QuantityBadge` と同スタイル）で表示
- 行ごとに顧客名・製品名の文字数や日付・超過日数の桁数が異なりバッジ／日付／
  超過日数ラベルの横位置がガタつく問題があったため、行全体を `grid`
  （`grid-cols-[minmax(0,1fr)_auto_auto_auto]`）にして数量バッジ・日付・超過日数ラベルを
  それぞれ独立した列にした。`auto` 列は全行中の最大幅に揃うため、各列が縦に整列する

### Frontend

| ファイル | 変更内容 |
|---|---|
| `lib/deadline-risk.ts` | 新規。`RISK_DEADLINE_BUFFER_DAYS` 定数、`getDeadlineRiskOrders(orders, todayIso?, bufferDays?)`（フィルタ＋ソート済みの純粋関数）、`describeDeadlineRisk(row)`（表示文言）。日付差は UTC 深夜基準で端末 TZ 非依存に計算 |
| `lib/deadline-risk.test.ts` | 新規。リスク判定・ソート・文言の純粋関数ユニットテスト（Vitest、Issue #340 基盤） |
| `components/dashboard/DeadlineRiskCard.tsx` | `orders` / `products` prop（`DashboardRouter` が 1 回だけ取得）を `getDeadlineRiskOrders()` で絞り込んで描画。表示専用。Issue #454 で `customers` prop・1行グリッドレイアウトを追加 |
| `components/dashboard/PresidentDashboard.tsx` | `ApprovalQueueCard` の直下に `DeadlineRiskCard` を追加（`orders` / `products` / `customers` / `ordersLoading` を渡す。新規フェッチはしない） |
| `hooks/use-customers.ts`（既存） | Issue #454 で `DashboardRouter` から呼び出すよう追加（`president` 向けのみ `PresidentDashboard` に渡す。`DefaultDashboard` には渡さない） |

バックエンド変更なし（`GET /orders` の全件取得をクライアント側でフィルタ）。件数が
増えて重くなったら `GET /orders?risk=true` 相当をバックエンドに追加する（別 Issue）。

### 検証方法（追加分）

1. `president` のダッシュボードで、承認待ちキューカードの下に納期リスク注文カードが
   表示されること（`confirmed` / `in_progress` で `confirmed_deadline > desired_deadline`
   または `desired_deadline <= today` の注文がある状態）
2. 各行が1行で表示され、顧客名 / 製品名 + 数量バッジ / 希望納期・確定納期 / 超過日数
   ラベルが出ること（注文番号・ステータスバッジは出ないこと）
3. 超過日数降順 → 希望納期昇順でソートされること
4. リスク対象が6件以上のとき、カードの高さが一定に保たれ内部スクロールできること
5. 行クリックで注文詳細へ遷移できること
6. リスク対象が 0 件のときカードが非表示になること
7. `cd frontend && npm run test` で `deadline-risk.test.ts` がパスすること

---

## 6. president 向け KPI カードの差し替え（Issue #404）

`PresidentDashboard` の KPI カード 4 枚を、テナント全体の汎用集計から社長が気にする
粒度に寄せた指標へ差し替えた。承認待ち・納期リスクは専用のキューカード
（`ApprovalQueueCard` / `DeadlineRiskCard`）で表示するため、KPI 側は
「キューに出ない全体感」を担う。**この 4 指標は暫定で、現場フィードバック後に
別 Issue で見直す前提。**

### president 向け KPI（`buildPresidentKpiCards()`）

| # | ラベル | 集計 | メトリクス |
|---|---|---|---|
| 1 | 今日納期の注文 | `confirmed_deadline` が今日 | `todayDueCount`（既存） |
| 2 | 今週納期の注文 | `confirmed_deadline` が今週（`startOfWeek` 〜 +7 日、上限は排他） | `thisWeekDueCount`（新規） |
| 3 | 生産中の注文 | `status` が `confirmed` / `in_progress` | `inProductionCount`（新規） |
| 4 | 今週確定した注文 | `confirmed_at` が今週（`startOfWeek` 〜 +7 日、上限は排他） | `weeklyConfirmedCount`（新規） |

`DefaultDashboard`（president 以外・ロール取得中のフォールバック）の KPI 4 枚は
現行のまま（`buildKpiCards()`）。

### 変更ファイル

| ファイル | 変更内容 |
|---|---|
| `hooks/use-dashboard-metrics.ts` | `DashboardMetrics` に `thisWeekDueCount` / `inProductionCount` / `weeklyConfirmedCount` を追加。`confirmed_deadline`（日付のみ）は `parseISO` でローカル日付として解釈、`confirmed_at`（timestamptz）は `new Date()` で可 |
| `hooks/use-dashboard-metrics.test.ts` | 新規。追加集計のユニットテスト（Vitest、Issue #340 基盤）。システム時刻を固定し端末 TZ 非依存に検証 |
| `components/dashboard/KpiCards.tsx` | `buildPresidentKpiCards()` を追加。`KpiCards` に `variant?: "default" \| "president"` prop を追加し指標セットを出し分け |
| `components/dashboard/PresidentDashboard.tsx` | `<KpiCards … variant="president" />` を指定 |
| `types/order.ts` | `Order` に `confirmed_at?: string \| null` を追加（`GET /orders` は `select("*")` で既に返しており、Backend 側の変更は不要） |

バックエンド変更なし（`orders` テーブルの `confirmed_at` 列は既存。`GET /orders`
は Pydantic レスポンスモデルを持たず `select("*")` の結果をそのまま返すため、
フロントの型定義追加のみで整合する）。

### 検証方法（追加分）

1. `president` のダッシュボードで KPI が「今日納期の注文 / 今週納期の注文 / 生産中の注文 / 今週確定した注文」に差し替わっていること
2. `president` 以外の KPI は現行（今日の納期 / 未確定注文 / 確定済み注文 / 今週の受注）のままであること
3. 「生産中の注文」が `confirmed` + `in_progress` の合計になっていること
4. `cd frontend && npm run test` で `use-dashboard-metrics.test.ts` がパスすること
5. `npx tsc --noEmit` / `npm run lint` がエラーなく通ること

---

## 7. 社長ダッシュボードの再構成（Issue #803）

§4 承認待ちキューカード・§5 納期リスク注文カード・§6 president 向け KPI カードは、このセクションの構成に置き換えた
（`ApprovalQueueCard` / `DeadlineRiskCard` と KPI の president 版は削除）。社長が「今日、判断すべきもの」を上から順に見られるようにする。

### 構成（`components/dashboard/PresidentDashboard.tsx`、部品は `components/dashboard/president/`）

1. **上段の3タイル**（`SummaryTiles`）: 承認依頼（「5件 (納期に間に合わない 3件)」。0 件なら併記しない）／納期に間に合わない注文（未対応のみ）／送品の未消し込み。
   補足文は置かず、定義は見出しの横の「?」（`PageHelp`。`HelpDialog.tsx` の `PresidentHelp`）に書く。承認依頼・送品のタイルは該当画面へのリンク
2. **納期に間に合わない注文**（`RiskList`）: 区分のタブ（すべて／承認待ち／承認済み／進捗遅れ）。1行に顧客・製品・納期・超過日数・補足を出し、
   右に**固定幅2列**のボタンを置く。同じ意味のボタンは同じ列（行ごとにずれない）で、背景が黒いのは「承認する」だけ

   | 区分 | 左の列 | 右の列 |
   |---|---|---|
   | 承認待ち | 顧客と調整中 | 承認する（既存の承認確認ダイアログ→`POST /orders/{id}/confirm`） |
   | 承認済み | 顧客と調整中 | （なし） |
   | 進捗遅れ | 確認済み | （なし） |

   「顧客と調整中」「確認済み」を押すと `orders.deadline_risk_response` に保存され、その行は「対応中・対応済み」へ移って件数から外れる。「戻す」で未対応に戻る
3. **送品の消し込み**（`ShippingCard`）: ①送品済みにするの注文を納期の早い順に5件。超える分は「その他 N件」（タイルの件数と一致）

クイックアクション・最新の注文は社長の関心事ではないので、このダッシュボードには置かない（`DefaultDashboard` には残る）。

### 判定（`lib/president-dashboard-utils.ts`）

「納期までに完了見込みがない工程がある」を、いまあるデータで次のように置き換えた。**工場のフィードバックで見直す前提**。

- 承認待ち: シミュ納期 > 希望納期（`getSimulatedDeadlineDiffDays`）
- 承認済み（`confirmed` / `in_progress`）: 確定納期 > 希望納期
- 進捗遅れ: 上に当たらない生産中の注文で、計画の終了日時を過ぎても完了していない工程がある（日報の進捗 `isProgressDelayed`。複数あれば最も古く遅れている工程）

旧 `DeadlineRiskCard` にあった「希望納期が目前（残日数 ≤ 0）」の条件は、「間に合わない見込み」ではないので外した。

### 対応状況（`orders.deadline_risk_response`）

- 値は `customer_negotiating`（顧客と調整中）／`acknowledged`（確認済み）／NULL（未対応）。`orders.status` とは別の軸なので別カラム（`deadline_risk_responded_at` も持つ）。
  マイグレーション `20261221000000_add_orders_deadline_risk_response.sql`
- 書き込みは `PUT /orders/{id}/deadline-risk-response`（`{"response": ... | null}`）、**president 限定**。ステータス遷移・承認ログは伴わない
- 「確認済み」は暫定。担当者を選んで進捗を確認する流れが決まったら置き換える

### 送り出した範囲と別 Issue

- 「納期を変更する」は含めない（別 Issue #804）。`PATCH /orders/{id}` で希望納期を変えると `simulated_deadline` と `is_scheduled` が無効化されるため、
  確定済みの注文に使うには専用の API と変更履歴が要る

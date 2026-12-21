---
paths:
  - "frontend/src/app/page.tsx"
  - "frontend/src/components/dashboard/**"
  - "frontend/src/hooks/use-dashboard-metrics.ts"
---

# ダッシュボード（トップページ）

- **ダッシュボード**: `app/page.tsx` は `components/dashboard/DashboardRouter` を描画するだけ。`DashboardRouter` が
  `useCurrentMember().role` で `PresidentDashboard`（`president`）／`DefaultDashboard`（それ以外・ロール未取得中の
  フォールバック）を出し分ける。`useOrders()` / `useProducts()` / `useDashboardMetrics()` は **`DashboardRouter` で
  1回だけ**呼び、各ダッシュボードには props で渡す（ロール判明時の再マウントで再フェッチさせないため）。
  各ダッシュボード・配下のパーツ（`KpiCards` 等）は表示専用。集計は `hooks/use-dashboard-metrics.ts`。
  Epic #399（Issue #401 が基盤、KPI 差し替え #ISSUE_D／承認待ちキュー #ISSUE_B／リスクカード #ISSUE_C）。
  詳細は [docs/features/dashboard-ui-improvement.md](../../docs/features/dashboard-ui-improvement.md)
- **社長ダッシュボード（Issue #803）**: `PresidentDashboard` は上段3タイル・「納期に間に合わない注文」・送品の消し込みの構成（クイックアクション・最新の注文は置かない）で、
  判定・件数・並びは `lib/president-dashboard-utils.ts` の純粋関数に集約し、画面（`components/dashboard/president/`）は表示専用にする
  （件数と行を別々に数えない）。旧 `ApprovalQueueCard` / `DeadlineRiskCard` と KPI の president 版は削除済みなので作り直さない。
  - 「間に合わない」の判定は暫定（承認待ち＝シミュ納期超過、承認済み＝確定納期超過、進捗遅れ＝日報で計画の終了を過ぎて未完了の工程）で、
    工場のフィードバックで見直す。判定を変えるときは `HelpDialog` の文言も揃える
  - 1タップの対応状況は `orders.deadline_risk_response`（`orders.status` と直交する別カラム）。`status` に「調整中」を足さない。
    書き込みは `PUT /orders/{id}/deadline-risk-response`（president 限定）。行のボタンは固定幅の2列で、同じ意味のボタンを同じ列に置き、
    背景が黒いのは「承認する」だけ。「承認する」は確認なしの承認にせず、既存の `ApproveConfirmDialog` を開く
  - 送品の件数は `useShippingRows()` の①（サイドバーのバッジと同じ）。進捗（`useOrderProgressList`）は送品の消し込みと同じ対象・同じ指定で取りクエリキーを共有する
  - 注文の希望納期を変える操作は `PATCH /orders/{id}` を使わない（シミュ結果と `is_scheduled` を無効化するため、確定済みの注文では壊れる）
  - ヘルプは見出しの横の「?」（共通部品 `PageHelp`。`DashboardHeader` の `help`）に置く。「見方」のような文字ボタンにしない。
    見た目の確認は `frontend/e2e/president-dashboard.spec.ts`（backend 不要・API を固定応答にしてスクリーンショットを撮る。撮り方は `frontend/e2e/CLAUDE.md`）

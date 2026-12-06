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

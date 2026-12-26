/* frontend/src/components/layout/authenticated-layout.tsx */
"use client"

import * as React from "react"
import { usePathname } from "next/navigation"
import { Separator } from "@/components/ui/separator"
import { SidebarProvider, SidebarTrigger, SidebarInset } from "@/components/ui/sidebar"
import { AppSidebar } from "./app-sidebar"

const pageTitleMap: Record<string, string> = {
  "/": "ダッシュボード",
  "/orders": "受注管理",
  "/orders/new": "新規注文",
  "/schedule": "生産スケジュール",
  "/master/products": "製品マスタ",
  "/master/customers": "顧客マスタ",
  "/master/equipments": "設備マスタ",
  "/master/equipment-groups": "設備グループ",
  "/master/calendar": "稼働カレンダー",
  "/settings/members": "メンバー管理",
  "/settings/internal-senders": "社内転送者",
  "/admin": "利用状況",
}

interface AuthenticatedLayoutProps {
  children: React.ReactNode
  user: {
    email?: string
    id: string
  } | null
}

// サイドバー・ヘッダー無しのフルスクリーン専用レイアウトにするルートのプレフィックス
// （大型ディスプレイ常時表示を想定。Issue #440）
const FULLSCREEN_ROUTE_PREFIXES = ["/floor-dashboard"]

/**
 * アプリケーションの認証済みレイアウトコンポーネント
 * SidebarProviderで全体をラップして状態を共有可能にする
 */
export function AuthenticatedLayout({ children, user }: AuthenticatedLayoutProps) {
  const pathname = usePathname()
  const pageTitle = pageTitleMap[pathname] ?? "Product Planner"

  if (
    FULLSCREEN_ROUTE_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    )
  ) {
    return <>{children}</>
  }

  return (
    <SidebarProvider style={{ overflowX: 'hidden'}}>
      {/* サイドバー本体 */}
      <AppSidebar user={user} />
      {/* メインエリア。flex の子は中身の最小幅まで広がるので、min-w-0 で画面の幅に収める
          （外枠が overflowX: hidden のため、広がると右側が切れてスクロールもできない。Issue #833） */}
      <SidebarInset className="relative min-w-0">
        <header className="flex h-15 shrink-0 items-center gap-2 border-b px-4">
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-2 data-[orientation=vertical]:h-4" />
          <div className="font-semibold">{pageTitle}</div>
        </header>

        <div className="flex flex-1 flex-col px-4 py-6 space-y-6">
          {children}
        </div>
      </SidebarInset>
    </SidebarProvider>
  )
}

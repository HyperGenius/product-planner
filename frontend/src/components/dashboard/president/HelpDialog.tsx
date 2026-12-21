"use client"

import { PageHelp, PageHelpSection } from "@/components/page-help"

/** 社長ダッシュボードのヘルプ（見出しの横の「?」）。カードに書かない定義・判定条件をここにまとめる（Issue #803） */
export function PresidentHelp() {
  return (
    <PageHelp title="ダッシュボード">
      <PageHelpSection title="承認依頼">
        <p>
          シミュレーション済みで、承認を待つ注文です。「納期に間に合わない」の件数は、そのうちシミュ納期が顧客の希望納期を超えるものです。
        </p>
      </PageHelpSection>
      <PageHelpSection title="納期に間に合わない注文">
        <p>
          工程が納期までに終わらない見込みの注文です。承認待ちはシミュ納期、承認済みは確定納期が希望納期を超えるもの、進捗遅れは日報の実績で計画の終了日時を過ぎても終わっていない工程があるものです。
        </p>
        <p>「顧客と調整中」「確認済み」にした注文は件数から外れ、「対応中・対応済み」に移ります。</p>
      </PageHelpSection>
      <PageHelpSection title="送品の未消し込み">
        <p>送品済みにする注文の件数です。サイドバーの件数と同じです。右の一覧には納期の早い順に5件を出します。</p>
      </PageHelpSection>
    </PageHelp>
  )
}

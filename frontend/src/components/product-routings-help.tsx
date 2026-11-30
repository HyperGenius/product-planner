"use client"

import { PageHelp, PageHelpSection } from "@/components/page-help"

/**
 * 工程管理ダイアログのヘルプ（見出しの横の「?」）。
 * 保存のタイミング・目安の前提・日報で追わない工程の効き方など、ダイアログに書かない説明の置き場所（Issue #717）
 */
export function ProductRoutingsHelp() {
  return (
    <PageHelp title="工程管理">
      <PageHelpSection title="変更の保存">
        <p>
          工程の追加・編集・削除・並べ替えは、「変更を保存」を押したときにまとめて反映します。
          保存しないまま閉じようとすると、変更を破棄するか確かめます。
        </p>
        <p>確定の切り替えは、押した時点で反映します。確定できるのは保存済みの工程だけです。</p>
      </PageHelpSection>
      <PageHelpSection title="個数からの目安">
        <p>
          この製品だけを作った場合の日数です。実際の納期は、ほかの受注で設備が混んでいると長くなります。
        </p>
        <p>保存前の工程の変更は、目安に反映されません。</p>
      </PageHelpSection>
      <PageHelpSection title="日報で追う">
        <p>
          検査など日報に書かない工程はチェックを外します。ガント・受注詳細・送品の消し込みで、
          その工程が遅れや未完了に見えなくなります。
        </p>
        <p>
          工程名の単位の設定で、同じ工程名の工程を持つすべての製品に効きます。進捗には次の定期集計の後に反映されます。
        </p>
      </PageHelpSection>
    </PageHelp>
  )
}

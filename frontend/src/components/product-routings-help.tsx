"use client"

import { PageHelp, PageHelpSection } from "@/components/page-help"

/**
 * 工程管理ダイアログのヘルプ（見出しの横の「?」）。
 * 行での編集・保存のタイミング・時間の単位・目安の前提など、ダイアログに書かない説明の置き場所（Issue #717）
 */
export function ProductRoutingsHelp() {
  return (
    <PageHelp title="工程管理">
      <PageHelpSection title="工程の編集・削除">
        <p>行を押すと、表の下のフォームでその工程を編集・削除できます。並べ替えは行の矢印で行います。</p>
      </PageHelpSection>
      <PageHelpSection title="変更の保存">
        <p>
          工程の追加・編集・削除・並べ替えは、「変更を保存」を押したときにまとめて反映します。
          保存しないまま閉じようとすると、変更を破棄するか確かめます。
        </p>
        <p>確定の切り替えは、押した時点で反映します。確定できるのは保存済みの工程だけです。</p>
      </PageHelpSection>
      <PageHelpSection title="時間">
        <p>
          段取りと1個あたりの時間は秒で入力します。表では分・時間に直して表示します。
        </p>
      </PageHelpSection>
      <PageHelpSection title="個数からの目安">
        <p>
          この製品だけを作った場合の日数です。実際の納期は、ほかの受注で設備が混んでいると長くなります。
        </p>
        <p>保存前の工程の変更は、目安に反映されません。</p>
      </PageHelpSection>
      <PageHelpSection title="日報で追う工程">
        <p>
          検査など日報に書かない工程の設定は、日報の実績の「製品の工程を日報に合わせる」で行います。
        </p>
      </PageHelpSection>
    </PageHelp>
  )
}

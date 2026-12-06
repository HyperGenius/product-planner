"use client"

import { PageHelp, PageHelpSection } from "@/components/page-help"
import { SHIPMENT_UNMATCHED_DAYS } from "@/hooks/use-shipments"

/**
 * 弥生の取り込みのヘルプ（Issue #737）。取り込みの経路・解析のタイミング・置き換えは画面に書かず、ここにまとめる
 * （docs/ui-writing-guidelines.md の7章）
 */
export function ShipmentImportHelp() {
  return (
    <PageHelp title="弥生の取り込み">
      <PageHelpSection title="取り込みの経路">
        <p>
          弥生販売から「得意先別売上明細表」を共有フォルダに保存すると、自動で取り込まれます。
          共有フォルダを使えないときは「ファイルをアップロード」から直接取り込めます（社長・受注担当）。
        </p>
      </PageHelpSection>
      <PageHelpSection title="解析と反映">
        <p>
          取り込んだファイルは十数分ごとに解析され、送品の消し込みに弥生の送品数量として出ます。
          アップロードした直後は「解析待ち」です。
        </p>
        <p>同じ期間を書き出し直したときは、新しいファイルの内容に置き換わります。</p>
      </PageHelpSection>
      <PageHelpSection title="得意先・商品が当たらないとき">
        <p>弥生の得意先・商品がアプリの顧客・製品に当たらないときは、弥生の名寄せで対応付けます。</p>
      </PageHelpSection>
    </PageHelp>
  )
}

/** 弥生の名寄せのヘルプ（Issue #737）。対応付けの効き方・商流・対象外の使い方・期間をここにまとめる */
export function ShipmentNamesHelp() {
  return (
    <PageHelp title="弥生の名寄せ">
      <PageHelpSection title="対応付けると">
        <p>
          次からの取り込みにも使われ、送品の消し込みに弥生の送品数量が出ます。
          候補（商流・似た製品）は示すだけで、選ぶまでは対応付けません。
        </p>
      </PageHelpSection>
      <PageHelpSection title="得意先と注文書の会社が違うとき">
        <p>
          弥生の得意先（請求先）と注文書の会社が違う場合は、得意先に注文書の会社を追加してください。
          1つの得意先に複数の顧客を追加できます。受注の顧客は変わりません。
        </p>
      </PageHelpSection>
      <PageHelpSection title="商品ではない行">
        <p>送料など商品ではない行は「対象外にする」を押してください。</p>
      </PageHelpSection>
      <PageHelpSection title="期間">
        <p>
          送品の消し込みの「名寄せする」から開くと、送品の消し込みと同じ直近{SHIPMENT_UNMATCHED_DAYS}
          日の売上明細の得意先・商品を出します。それ以外から開くと全期間を出します。
        </p>
      </PageHelpSection>
    </PageHelp>
  )
}

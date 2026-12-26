import { PageHelp, PageHelpSection } from "@/components/page-help"
import { LEAD_TIME_MARKS } from "@/components/products/lead-time-cell"
import {
  LeadTimeStockHelpSection,
  LeadTimeValuesHelpSection,
} from "@/components/products/lead-time-help"

/** 製品マスタの一覧の説明（日数の列・アイコン・作り置きの切り替え） */
export function ProductListHelp() {
  return (
    <PageHelp title="製品マスタ">
      <PageHelpSection title="完了までの日数">
        <p>
          受注から完了までの日数を「真ん中の値 / 8割が収まる日数」の順に出しています。日数を押すと、元になった注文や月ごとの推移が開きます。
        </p>
      </PageHelpSection>
      <LeadTimeValuesHelpSection />
      <PageHelpSection title="日数の横のアイコン">
        <ul className="space-y-1.5">
          {Object.values(LEAD_TIME_MARKS).map(({ icon: Icon, label, description }) => (
            <li key={label} className="flex items-start gap-2">
              <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>
                <span className="font-medium text-foreground">{label}</span>: {description}
              </span>
            </li>
          ))}
        </ul>
      </PageHelpSection>
      <LeadTimeStockHelpSection />
      <PageHelpSection title="日数での並べ替え">
        <p>
          並び順で「日数が短い順」「日数が長い順」を選ぶと、日数が出ている製品だけが並びます。日報から推定した値と計算値も入ります。
        </p>
      </PageHelpSection>
      <PageHelpSection title="図番の「－」">
        <p>図番が未設定の製品です。</p>
      </PageHelpSection>
    </PageHelp>
  )
}

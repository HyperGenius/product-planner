import { PageHelp, PageHelpSection } from "@/components/page-help"

/** 製品マスタの一覧のヘルプと共有する */
export function LeadTimeValuesHelpSection() {
  return (
    <PageHelpSection title="真ん中の値と、8割が収まる日数">
      <p>
        真ん中の値は、日数の短い順に並べたときの中央の値で、普通にかかる日数です。8割が収まる日数は、10件のうち8件がその日数までに終わっている日数で、余裕を見るときに使います。
      </p>
      <p>8割が収まる日数と標準偏差は、5件以上の製品に出ます。</p>
    </PageHelpSection>
  )
}

/** 製品マスタの一覧のヘルプと共有する */
export function LeadTimeStockHelpSection() {
  return (
    <PageHelpSection title="作り置き">
      <p>
        受注の翌日までに内職の次の工程へ入った注文は、受注の前に作ってあった可能性があります。日数が短く出るため、集計から除いています。「作り置きを含める」で、含めた値に切り替わります。
      </p>
    </PageHelpSection>
  )
}

/** 完了までの日数の説明（Issue #824） */
export function LeadTimeHelp() {
  return (
    <PageHelp title="完了までの日数">
      <PageHelpSection title="日数の数え方">
        <p>受注日から完了日までの暦日です。完了日は、次の順で使えるものを1つ使います。</p>
        <ol className="list-decimal pl-5">
          <li>手で直した日</li>
          <li>弥生の売上日（分けて送品したときは、受注数量がそろった日）</li>
          <li>製造完了日（日報の外観検査からの推定）</li>
        </ol>
      </PageHelpSection>
      <LeadTimeValuesHelpSection />
      <PageHelpSection title="日報から推定・計算値">
        <p>
          完了した注文が無い製品は、「受注 → 内職の次の工程」と「カシメ →
          外観検査」の真ん中の値を足したものを「日報から推定」として出します。それも無い製品は、工程の標準時間の合計を「計算値」として出します。
        </p>
      </PageHelpSection>
      <LeadTimeStockHelpSection />
      <PageHelpSection title="工程の積み上げ">
        <p>
          工程マスタの段取り時間と1個あたりの時間を、注文の数量の真ん中の値で合計し、1日7時間・週5日の作業として暦日に直した値です。
        </p>
      </PageHelpSection>
      <PageHelpSection title="区間ごとの日数">
        <p>
          内職の次の工程は、工程名に「内職」か「外注」が入った工程の後で、日報に最初に出てくる工程です。「カシメ →
          外観検査」は、検査を同じ製品の直近のカシメと組み合わせて数えています。
        </p>
      </PageHelpSection>
      <PageHelpSection title="注文を直したとき">
        <p>
          集計から外した注文と直した完了日は、次に日報を集計したときに日数へ入ります。それまでは「反映待ち」と出ます。直した内容は、その後もそのまま残ります。
        </p>
      </PageHelpSection>
    </PageHelp>
  )
}

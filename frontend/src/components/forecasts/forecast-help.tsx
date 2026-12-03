import { PageHelp, PageHelpSection } from "@/components/page-help"

/** 内示の画面のヘルプ（Issue #728）。仕組み・判定条件は画面に書かずここに置く */
export function ForecastHelp() {
  return (
    <PageHelp title="内示">
      <PageHelpSection title="内示の作られ方">
        <p>
          注文書の内示・内々示の明細から、顧客・製品・期間（月）ごとに1件の内示を作ります。複数の月をまとめた内示（1月〜3月など）は、月に分けず1件にします。
        </p>
        <p>
          顧客が決まらなかった注文書・期間を読めなかった明細の内示は、注文書の明細ごとに1件になります。数量0（内示なし）の明細は、既にある内示の数量を0にするときだけ使います。
        </p>
      </PageHelpSection>
      <PageHelpSection title="新しい注文書が届いたとき">
        <p>同じ顧客・製品・期間の内示は、新しい注文書の数量・希望納期・確度に更新されます。</p>
        <p>
          手で直した内示と取り消した内示は、今の値のまま残ります。手で直した後に届いた注文書の値が違えば、一覧と詳細に並べて表示します。取り消しを解除すると、次の注文書から更新されます。
        </p>
      </PageHelpSection>
      <PageHelpSection title="受注にする">
        <p>
          内示の顧客・製品・数量・希望納期を入れた状態で受注の作成を開きます。作成すると内示の一覧へ戻ります。
        </p>
      </PageHelpSection>
      <PageHelpSection title="表示の切り替え">
        <p>
          「今月以降」は期間の最後の月が今月以降の内示、「過去」はそれより前の内示です。期間を読めなかった内示は「今月以降」に出ます。
        </p>
      </PageHelpSection>
    </PageHelp>
  )
}

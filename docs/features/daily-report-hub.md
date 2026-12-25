# 日報の実績のハブ（Issue #707、Epic #701）

旧「日報の名寄せ」（`/master/daily-report-names`、#489 / #643）と「日報の照合状況」（`/master/daily-report-coverage`、#542 / #639）を、
利用者が**次に何をするか**の順に並べた1つのハブにまとめた。「名寄せ」は仮称で、ページ名はハブの名前（仮称「日報の実績」）にする。
構成の前例は送品の消し込みのハブ（#692 / #693、[shipment-file-import.md](shipment-file-import.md)）。

ハブは既存の API（`GET /daily-reports/unmatched-names`・`GET /daily-reports/coverage`・`GET /daily-reports/stock-estimates`）と、
②の製品の一覧（`GET /daily-reports/product-processes`、#708）の結果をフロントで振り分ける。どれも1回ずつしか呼ばないので、件数だけの API は足していない。

## ページと URL

| URL | 中身 | 件数の単位 |
|---|---|---|
| `/master/daily-reports` | ハブ（前提バナー・作業のキュー①②③・参考） | － |
| `/master/daily-reports/customers` | 前提: アプリに未登録の日報の顧客先ごとのまとまり（その顧客先の製品を含む）・顧客先が空欄・対象外の日報の製品（#703） | まとまりは「顧客先」、空欄・対象外の製品は「品名」 |
| `/master/daily-reports/products` | ① 日報の製品をつなぐ | 品名（(顧客先, 商品名) の組） |
| `/master/daily-reports/processes` | ② 製品の工程を日報に合わせる（工程ルートと日報の工程が合わない製品、#708） | 製品 |
| `/master/daily-reports/processes/[productId]` | ② 製品1つの工程ルート（左）と日報の工程（右）の比較（#708）。`?months=` は一覧の期間を持ち越す | － |
| `/master/daily-reports/unordered` | ③ 日報の実績を受注に引き当てる | 製品（(製品, 日報の顧客先, 行き先) のまとまり。参考の行き先・「受注を起票する」は数えない。#741 / #794） |
| `/master/daily-reports/stock` | ④ 受注を起票するか作り置きにするか決める（＋作り置き（推定）） | 製品（「受注を起票する」の行の (製品, 日報の顧客先) のまとまり。#794） |
| `/master/daily-reports/stock` | 参考: 作り置き（推定） | 製品（推定は (製品, 工程) ごとに出るので製品の数） |
| `/master/daily-reports/inspections` | 検査の数が合わないロット（自動検査機と外観検査。あるときだけハブに出す。#820） | ロット |
| `/master/daily-reports/aliases` | 参考: 登録済みの対応付け・対象外・日報の設備（管理のためのページ） | － |

- ページの外枠は `DailyReportPageLayout`（`components/daily-reports/daily-report-page-layout.tsx`。ハブへ戻るリンク・件数付きの見出し・
  ヘルプ `DailyReportHelp`・データの鮮度「日報 11/25 09:15」）。一覧は `ListPageLayout` の残りの高さでスクロールする
- マスタのタブ（`app/master/constants.ts`）・サイドバーは「日報の実績」1つ。マスタのタブはハブ配下のページでも選択中にする
  （`app/master/layout.tsx` は `pathname.startsWith(href + "/")` も選択中にする）
- ②③のページには加工日の期間（既定は直近3か月）がある。ハブの②③の件数は既定の期間で数える

### 旧 URL

`components/daily-reports/legacy-redirect.tsx` が `router.replace` で移す。ハッシュはハイドレーションの後でないと読めないので、
`useLocationHash()` ではなくエフェクトの中で `window.location.hash` を読む（`useLocationHash()` は最初にサーバーの値 `""` を返し、
先にハブへ移ってしまう）。

| 旧 URL | 移り先 |
|---|---|
| `/master/daily-report-names` | ハブ |
| `/master/daily-report-coverage#unallocated` | ③ |
| `/master/daily-report-coverage#routing` | ② |
| `/master/daily-report-coverage#stock` | 作り置き |
| `/master/daily-report-coverage#unmatched`・ハッシュなし・知らない値 | ハブ |

他の画面からのリンク（送品の消し込みの「日報が未入力の出荷済み注文」の原因の見出し、`lib/shipping-review-utils.ts`）も新しい URL に直した。

## 実績が受注の進捗に紐づかないとき（Issue #788）

「日報に実績があるのに受注の進捗に出ない」ときの入口。作り置きの引き当てが要るのは、紐づかない実績の**一部**だけ。

### 紐づく条件（`daily_report_allocator._allocate_one()`）

次の**すべて**を満たした実績だけが、受注×工程の進捗に載る（規則の詳細は [daily-report-agent.md](daily-report-agent.md#割り付けの規則servicesdaily_report_allocatorpy)）。

1. 日報の製品が名寄せ済み（未照合の明細は割り付けの入力にならない）
2. 日報の工程名が、その製品の工程ルートにあり、日報で追わない工程でもない
3. その製品の**確定済み・生産中**の受注がある（下書き・承認待ち・出荷済みには充当しない）
4. 日報の顧客先が照合できているなら、同じ顧客の受注である
5. 加工日があり、受注日以後である
6. その受注の工程の数量に余りがある（受注数まで。あふれた分は次の受注へ）

### 理由ごとの画面とやること

| 紐づかない理由 | 画面 | やること |
|---|---|---|
| 製品・顧客の名寄せ未照合（未割当に入らない） | ① | 日報の表記をマスタの製品・顧客に結び付ける |
| `no_routing_process` | ② | 製品の工程ルートに日報の工程を合わせる |
| `untracked_process` | ② | 日報を取り込み始めたなら「日報で追わない」の設定を外す |
| `no_work_date` | ③ `fix_report` | 日報の加工日を直してもらう |
| `no_candidate_order` | ③ `ref_shipped` / `approve` / `register` | 出荷済みなら参考。承認前の受注があれば承認する。どれでもなければ受注を起票する。顧客先の誤記なら下の引き当て |
| `before_order_date` | 参考 `ref_stock`（推定が無ければ ③ の `allocate_*` / `register`） | **作り置き。受注詳細の引き当て（#624）で手当てする** |
| `exceeds_order_qty` | 参考 `ref_spare` / ③ `register` | 受注数の `SPARE_RATIO` 以内なら予備。超えるなら起票するか、確かめた結果を記録する |

- 作り置きの手動の引き当て（#624）は、顧客・受注日・理由を問わず、未割当に残った実績から充当する。そのため `before_order_date` のほか、
  日報の顧客先の誤記（明細の `customer_raw` は直さない）でも使う
- 実績が先で受注が後から入った場合は、③の `allocate_later` / `allocate_other` から引き当てる（#742）
- 行き先の判定順は [③の行き先](#の行き先issue-740epic-739) を参照

### 反映のタイミング

名寄せ・工程ルート・引き当ての変更は、API が同期的に再計算しない（割り付けの書き込みは service role のみ）。cron `compute-daily-report-progress`
（`parse-daily-reports` の直後に毎回）の次の実行で進捗に反映される。引き当ては受注詳細で「反映待ち」と出て、③は反映待ちの分を先に引いて行き先を決める（#742）。

## 分類ルール

振り分けは純粋関数 `classifyDailyReportWorklist()`（`lib/daily-report-worklist-utils.ts`）。日報の表記・未割当のまとめは、
前提・①②③・参考・対象外の**どれか1か所にだけ**置く（テストの `expectEachPlacedOnce()`）。ハブの件数と各ページの行は必ずこの結果から出す。
行き先・見出し・単位の定数も同じファイルに置く。

### 日報の表記（`GET /daily-reports/unmatched-names`）

| 表記 | 行き先 | 理由 |
|---|---|---|
| 顧客先 | 前提 | 顧客先が決まらないと製品を結び付けられない（製品の別名は顧客単位） |
| 製品（顧客先が決まっている） | ① | |
| 製品（顧客先が未登録・空欄・対象外） | 前提 | ①②③には数えない。未登録の顧客先の製品はその顧客先のまとまりに入れて別に数えず、空欄・対象外の顧客先の製品だけを「品名」で数える（#703） |
| 工程 | ② | 製品の比較の右の「工程名に結び付かない表記」に出す（別の行・件数にしない。#708）。その表記を使う明細の製品が結び付いていなければ①が先 |
| 設備 | 対象外 | 割り付けに使わない。#709 で設備マスタ側へ移すまで、登録済みの対応付けのページの「日報の設備」タブに置く |

### 未割当のまとめ（`GET /daily-reports/coverage` の `groups`）

| 分類 | 行き先 |
|---|---|
| `no_routing_process`（工程ルートに無い工程・工程ルートが無い製品） | ②（製品の比較の右だけの工程に出る。#708） |
| `untracked_process`（日報で追わない工程に実績がある） | ②（製品の比較の「日報で追わない」工程の行に出る） |
| それ以外（`other_customer_order` / `unapproved_order` / `closed_order_only` / `no_order` / `before_order_date` / `stocked` / `exceeds_order_qty` / `no_work_date`） | 振り分けに使わない（③は下の行き先から出す。#741） |

### ③の行き先（`GET /daily-reports/unordered` の `items`、Issue #741）

| 行き先 | 置き場所 |
|---|---|
| `allocate_later` / `allocate_other` / `register` / `approve` / `fix_report` | ③（`worklist.unordered`。件数に数える） |
| `ref_shipped` / `ref_stock` / `ref_spare` | 参考（`worklist.reference.unordered`。③の一覧の下に畳んで置き、件数に数えない） |

- 行き先のラベル・置き場所は `UNORDERED_DESTINATION_META`、絞り込みの順は `UNORDERED_WORK_DESTINATIONS`、参考の順は `UNORDERED_REFERENCE_DESTINATIONS`
  （`lib/daily-report-worklist-utils.ts`）。行き先を足すときはどちらか1つに入れる（テストがすべての行き先がどちらか1つにあることを見る）
- 照合状況の③の分類のまとめは振り分けに使わない（同じ実績を行き先と重ねて数えないため）
- 照合状況の割り付け済み・未割当・未照合の割合は、ハブの参考「受注に結び付いた実績」に3色のバーで出す（振り分けの対象ではない）

### 前提のページの顧客先のまとまり（Issue #703）

前提の表記は `groupProductsByCustomerRaw()`（`lib/daily-report-name-utils.ts`）で顧客先の表記ごとにまとめ、
`classifyDailyReportWorklist()` の `prerequisite.groups` に入れる。ページ（`components/daily-report-names/customer-raw-groups.tsx`）は
このまとまりだけを描く。

| まとまり | 中身 | 操作 | 件数 |
|---|---|---|---|
| `unregistered`（未登録の顧客先） | 顧客先の表記＋その顧客先の製品（製品が無い顧客先も出す） | 顧客先に [顧客を選択]・対象外。製品は対象外だけ | バナー・見出しの「n顧客先」＝まとまりの数 |
| `ignored`（対象外にした顧客先） | 未登録の顧客先の一覧に無い顧客先の製品 | 製品は対象外だけ | 「顧客先が空欄・対象外の日報の製品」の「n品名」 |
| `blank`（顧客先が空欄） | `customer_raw` が null の製品 | 製品は対象外だけ | 同上 |

- 顧客先は割り付けで受注の顧客と比べるので、製品の行が無い顧客先もまとまりとして出して数える
- 製品の顧客先が未登録の一覧に無い（`customer_id` が null）のは、バックエンドの `list_unmatched_names()` が対象外にした顧客先を返さないため
- 顧客を選ぶと、確認ダイアログ（#645）を経て `POST /daily-reports/name-aliases/customer` で顧客の別名を登録する。`["daily-report-names"]` の
  無効化で一覧を取り直すと、その顧客先の製品は `customer_id` が付いて①へ移る。トーストは「顧客先「…」を顧客Aに結び付けました」＋
  「n品名を製品に結び付けられるようになりました」（品名の数は登録前のまとまりから数える。0品名なら出さない）と、①のページへ移るアクション
- まとまりの中の製品の行には顧客先（見出しに出している）も、結び付けられない理由の文章も出さない
- 行の部品は `UnmatchedNameRow` を使い回す（`showCustomerRaw={false}`・見出しの品名の数 `summary`・トーストを差し替える `onMapped`）

## 件数の表示

- `useDailyReportWorklist(months)`（`hooks/use-daily-report-worklist.ts`）をハブと各ページで共有する。件数は `WorkCount`（`lib/work-count.ts`。
  送品の消し込みと共通）で、取得中は「－」、失敗は「取得できませんでした」にし、途中の件数を出さない
- 作業が0件のキューは消さずに小さく「済み」と出す（名寄せは一巡すると開く頻度が下がるので、一巡したことが分かるように）
- ②は製品の数だけ（#707 の「日報の工程名 n工程名」は、工程の表記を製品の比較に移したので外した。#708）

## 文言

UI文言ガイドライン（[docs/ui-writing-guidelines.md](../ui-writing-guidelines.md)）に従い、仕組み・判定条件・期間・反映のタイミングはヘルプ
（`components/daily-reports/daily-report-help.tsx`）に書く。行ごとに繰り返していた「顧客先「…」を先に「顧客」で対応付けてください」は出さず、
前提のページで顧客先ごとにまとめ、顧客先は見出しに1回だけ出す（#703）。

### 行・ダイアログの文言（Issue #702）

#707 で各ページに移した部品（表記の行・確認ダイアログ・受注の表・登録済みの対応付け・対象外・③・作り置きの指摘）の文言を
ガイドラインに合わせた。

| 箇所 | 修正前 | 修正後 |
|---|---|---|
| 表記の行の件数 | 7 件 | 7明細（日報の明細の数） |
| 行を開いたときの明細の表 | 新しい順に 10 件を表示しています（全 30 件） | 全30明細のうち新しい10明細 |
| 確認ダイアログ（対応付け） | 過去・今後の日報にも自動で反映されます（集計は10〜15分ごと）。 | （削除。ヘルプへ） |
| 確認ダイアログ（対象外） | 未照合の一覧に出なくなります。元に戻すには「対象外」タブから解除します。 | （削除。対象外にしたときのトーストに「元に戻す」を付ける） |
| 製品の受注の警告 | この顧客に、この製品の確定済み・生産中の受注がありません。割り付け先がないため、実績は未割当に残ります。 | この顧客にこの製品の受注がありません／この顧客のこの製品の受注は承認前です |
| 確認ダイアログの受注の見出し | 割り付け先の受注（n 件） | この製品の受注（n注文） |
| 受注の表のバッジ | 割り付け対象外 | （削除。状態の列に「下書き」「承認待ち」と出ているので重ねない） |
| 展開部の受注の見出し | この顧客の未出荷の受注（n 件） | この顧客の未出荷の受注（n注文） |
| 似ている製品のボタン | 受注あり n件、`title` に類似度 | 受注あり n注文、`title` は直近の希望納期だけ |
| 類似度 n%（ダイアログ・ピッカー） | 類似度 82% | （削除。ピッカーの似ている製品にも品番を添える） |
| 登録済みの対応付け（製品） | 製品の別名はメール起票と共通です（顧客ごと）。変更・削除はメール起票の照合にも反映されます。 | （削除。ヘルプへ） |
| 対応付けの削除の確認 | …照合できなくなった表記は未照合キューに戻ります。 | 「…」の対応付けを削除します。（行き先はヘルプへ） |
| 重複のエラー | この表記は既に登録されています（「登録済みの対応付け」で変更できます） | この表記は既に対応付けてあります（「登録済みの対応付け」で変更できます） |
| ③の空表示 | 割り付けできなかった実績はありません | 確かめる製造はありません |
| 作り置きの指摘 | 次の集計（10〜15分ごと）で推定に反映されます。／いつの時点の数か／数を入れると、その日の作業を終えた時点の数として… | （説明を削除してヘルプへ。トーストの「次の集計で反映されます」は残す）／数えた日（作業の後） |

- 種別のカード（`KindTabsList`）の件数は、#707 で作業の件数をハブに移してから使われていなかったので props ごと外した
  （登録済みの対応付けの種別の切り替えにだけ使う）
- 対象外の取り消しは、トーストのアクションから `DELETE /daily-reports/ignored-names/{id}`（登録のレスポンスの `id`）を呼ぶ。
  対象外にした行は一覧から消えて unmount するので、`mutate` のコールバックではなく `mutateAsync()` の結果でトーストを出す
- ヘルプ（`DailyReportHelp`）には、製品は顧客ごとに結び付けること・メール起票と共通なこと・承認前の受注の扱い・並び順（明細の多い順）・
  対象外の戻し方・対応付けの削除後の行き先・作り置きの実際の数の扱いを足した

## ①の行の候補（Issue #704）

①の製品の行は「この日報の製品は、受注済みの製品のどれか」を最初に選べるよう、その顧客の受注のうち**日報の実績がまだ1つも結び付いていない
受注の製品**を行内に並べる。操作の並びは「受注の製品（行内）→ 製品を登録する（#705）→ 他の製品から選択 → 対象外」。

- 取得は `GET /daily-reports/customer-ordered-products?customer_id=`（`useCustomerOrderedProducts()`）。**顧客単位で1リクエスト**にして
  同じ顧客の行で共有し、クエリキー `["daily-report-ordered-products", customerId]` は `["daily-report-names"]` の外に置く（別名の登録で取り直さない。PR #498）
- 対象は割り付けの候補（`confirmed` / `in_progress`）の受注のうち、`order_process_progress` の行がすべて `not_started`・良品数0のもの
  （純粋関数 `daily_report_open_order_service.group_unstarted_ordered_products()`）
  - **承認前（下書き・承認待ち）の受注の製品は含めない**: 結び付けても実績は未割当「承認前の受注のみ」に残るので、行内に並べると誤った結び付けを誘う。
    承認前の受注しかない製品は「似ている製品」「すべての製品」から選べ、確認ダイアログで承認前であることを伝える（#646）
  - 「実績が結び付いていない」は**実績が1つも無い受注だけ**（受注数量に届いていない受注は含めない）。本番の行で足りるかを見て広げる
  - 進捗の行が無い受注（工程がすべて日報で追わない工程の製品＝#681、まだ再計算されていない受注）は実績が付くことが無い／分からないので含めない
  - 割り付けの再計算は10〜15分ごとなので、結び付けた直後はその製品が他の行に残る。同じ製品に別の書き方を結び付けるのは正常なので妨げない
- 並べ替えは画面側の純粋関数 `rankOrderedProducts()`（`lib/ordered-product-utils.ts`）。pg_trgm と同じ考え方の3文字の組の重なりで、
  品名・品番の近いほうを使う。**近さで自動確定はしない**（#488）。全製品の類似検索の閾値で切ると近さの低い受注の製品が落ちるので、
  顧客の受注の製品の集合の中で並べる。同じ近さなら API の並び（希望納期の近い順）
- 行内は上位3件（`INLINE_CANDIDATE_COUNT`）。ボタンに受注の情報を添える（1注文なら注文番号・数量・希望納期、複数なら注文の数と直近の希望納期。
  `orderedProductSummary()`）。4件目からは「他の製品から選択」の先頭のグループ「受注の製品」
- 全製品の似ている製品（`GET /daily-reports/product-candidates`）と受注の有無（「受注あり n注文」「受注なし」）は**ピッカーの「似ている製品」にだけ**出し、
  ピッカーを開いたときに取得する（行内は受注の製品だけなので、全行に同じバッジが付く形にしない）
- 行の展開部の「この顧客の未出荷の受注」の表は行内の候補と重なるので外した（明細の表は残す）
- 対象が0件の顧客の行には候補を出さない（「他の製品から選択」「対象外」は残る）

## ①を1行ずつ進める画面（Issue #792）

製造部門が「この日報の製品はどれか」だけを考えられるよう、編集できるロールの①は `ProductLinkWorkflow`
（`components/daily-report-names/product-link-workflow.tsx`）で描く（編集できないロールは従来の `UnmatchedNameList`）。

- 今の1行だけ開き、他は1行表示。開いた行は受注の製品の上位3件を **1製品1行**（製品名・型番（`products.code`）・受注の数量・希望納期）で並べ、行全体が「つなぐ」。
  「他の製品を探す」は検索ボックス（製品名・型番・受注番号。入力前は日報の品名に近い製品）。プルダウン（`ProductPicker`）はこの画面では使わない
- つなぐ・受注待ち・対象外は**確認ダイアログを出さず**、完了行（「元に戻す」付き）に変わって次の行が開く（#645 の確認ダイアログの例外。元に戻すで取り消せるため）。
  元に戻すは、つなぎは別名の削除（`useUnlinkProductName`。登録の応答に別名の ID が無いので一覧から (顧客, 表記) で探す）、受注待ち・対象外は `DELETE /ignored-names/{id}`。
  完了行は画面側の state で持つ（取り直しで一覧から消えるため）。
- 「どれでもない場合」は3択: **受注待ち**（`POST /ignored-names` の `reason=awaiting_order`。①の作業から外れ、一覧の下の「受注待ち」から戻す）／
  **受注以外の生産**（`CreateProductDialog` で製品を登録してつなぐ。#705）／**対象外**。候補が無い行は最初から3択を出す。
- 受注待ちは `daily_report_ignored_names.reason`（`ignored` / `awaiting_order`、製品のみ）。照合結果・未照合の一覧からの除外は対象外と同じで、
  `GET /ignored-names` は既定で対象外だけを返し、`?reason=awaiting_order` で受注待ちを返す（対象外の一覧に混ざらない）。Slack 通知・サイドバーのバッジ・
  受注の起票後の自動の再表示は無い（戻すのは手動）。
- 開いた行の見出しは「日報の製品名「…」を選択してください」（品名は neutral-100 地のチップ）。受注の製品が0件の行は「日報の製品名「…」が見つかりませんでした」。
  ①の見出しに件数は出さない（進み具合の「n / m 品名 完了」とハブの件数で足りるため）。
- 開いた行の枠は neutral-950 の1px＋薄い影、「つなぐ」は neutral-700。青など彩度のある色は状態（完了＝緑・要注意＝橙）を示すときだけ（`docs/ui-writing-guidelines.md` 4.4）。
  1行表示のバッジは製品が0件なら「類似製品なし」（橙）、2件以上なら「類似製品が複数」（中立色。1件のときは出さない）。「候補」は禁止語なので使わない。
  行の並びは API の順（明細の多い順）のまま（候補なしを最後にまとめる並べ替えはしていない）。

## ①の行から製品を登録する（Issue #705）

受注にも製品マスタにも無い新しい製品を、①のページの中で片付けられるようにした。操作の並びは
「受注の製品（行内）→ [製品を登録する] → 他の製品から選択 → 対象外」（Epic #701 の流れの順）。

- 作成ダイアログは製品マスタ画面と共通の `CreateProductDialog`（`components/products/create-product-dialog.tsx`）。
  図番・品名の入力・必須チェック・類似製品の警告（#516）・作成の API 呼び出し（`useCreateProduct()`）を持ち、`initialValues`・
  `onCreated(product)`（Promise を返すと終わるまで「登録中」のまま待ってから閉じる）・`onSelectSimilar` を受け取る。
  製品マスタ画面では説明文「新しい製品を作成します。…」を消した（ほかの見た目・動きは同じ）
- 初期値: 品名は日報の品名。図番は `guessProductCode()`（`lib/product-code-utils.ts`）で、品名に図番らしき番号（数字5桁以上、
  送品の照合 `shipment_matcher._DRAWING_NO` と同じ）が**1つだけ**あるときだけ入れる。2つ以上なら決めずに空（図番は必須なので利用者が入れる）。
  Backend の `parse_product_spec()` は図番を返さないので、読み取りはフロントだけで行う
- 作成と別名の登録は**1つの RPC にまとめず**、既存の `POST /products` → `POST /daily-reports/name-aliases/product` を順に呼ぶ
  （`useLinkNameToNewProduct()`）。どちらも既存の API で、別名だけ失敗しても製品は使える状態で残り、行から結び付け直せるため
  - 両方成功: トースト「製品「…」を登録し、日報の品名を結び付けました」1回。行は一覧から消える（unmount するので `mutateAsync()` の結果で知らせる）
  - 別名だけ失敗: 製品は残し、ダイアログは閉じる（もう一度押すと同じ製品を作ろうとするため）。トースト「製品「…」を登録しました。日報の品名は結び付けられませんでした」
    ＋「「他の製品から選択」で結び付けられます」。行は一覧に残る
  - 作成に失敗: 結び付けず、ダイアログを開いたままトースト「製品の作成に失敗しました」
- 似た製品があれば警告の製品ごとに「この製品に結び付ける」を出す（`SimilarProductsWarning` の `onSelect`。製品マスタ画面では出さない）。
  選ぶと作成ダイアログを閉じ、他の製品を選んだときと同じ確認ダイアログ（#645。その製品の受注状況つき）を経て結び付ける
- ダイアログは行の保留 state（`PendingOperation` の `create-product`）で開き、確認ダイアログと同じく行ごとに1つだけ。作成ダイアログは
  **開いている行の分だけ描画する**（中の類似製品の警告が品名の初期値で問い合わせるので、閉じた行まで描画すると行数分問い合わせる）
- 作成後は `["products"]`（`useCreateProduct()`）、結び付けの成功で `["daily-report-names"]`・`["products"]`、成否によらず似ている製品の
  候補 `["daily-report-product-candidates"]` を無効化する（結び付けに失敗した行のピッカーに作った製品を出すため）
- ロール: 製品の作成は RLS（`is_tenant_member()`）だけでロールの制限が無く、別名を登録できるロール（`DAILY_REPORT_NAME_EDITOR_ROLES`）は
  その部分集合なので、ボタンは既存の `canEdit` の行にだけ出す。顧客先が決まっていない製品（前提のページ）には出さない
- 作った製品には受注も工程ルートも無い。工程ルートは次の集計の後に②（工程ルートが無い製品）で合わせ、受注が無い実績は③に出る（#706 と同じ扱い）。
  トーストから工程の登録へはつながない（②が受け持つ）

## ② 製品の工程を日報に合わせる（Issue #708）

工程の名寄せを**製品単位の入口**にした。②のページは工程ルートと日報の工程が合わない製品の一覧で、製品を選ぶと
`/master/daily-reports/processes/[productId]` で左に工程マスタの工程（工程ルートの順）、右に日報に出てくるその製品の工程を並べる。
旧名寄せの「工程」タブ（工程マスタに無い日報の工程名の一覧）と照合状況の「工程マスタ未登録」の役割を引き継ぎ、ハブの②から
工程名の件数（旧画面への入口）を外した。工程の別名（表記→工程名）の単位はテナント共通のまま。

### API

| エンドポイント | 中身 |
|---|---|
| `GET /daily-reports/product-processes?months=` | 合わない製品（`product_id`・品名・`has_routings`・`mismatch_count`＝合わない工程の数・`entry_count`＝合わない工程の明細の数）。合わない工程の明細の多い順 |
| `GET /daily-reports/product-processes/{product_id}?months=` | 比較。`routings`（工程ルートの行＋結び付く表記）・`off_routing`（工程名に結び付くが工程ルートに無い工程）・`unmatched`（工程名に結び付かない表記＋同じ表記を使う他の製品の数 `other_product_count`）。製品がテナントに無ければ 404 |

- ルーターは `routers/daily_reports/product_processes.py`、DB 入出力は `services/daily_report_product_process_service.py`、
  突き合わせは純粋関数 `services/daily_report_product_processes.py`
- 明細を全件読まず、RPC `daily_report_product_process_stats(p_tenant_id, p_since)` で (顧客先, 商品名, 工程の表記) ごとに集計してから
  `DailyReportNameMatcher` で照合する（`daily_report_name_stats` と同じ考え方。製品の別名は顧客単位なので顧客先も組に含める）。
  照合は表記の単位で決まるので、同じ組の照合はキャッシュして1回にする
- 照合結果は保存せず参照のたびに求める（#488）。工程の別名・工程ルート・日報で追わない工程の変更は次の参照で反映され、割り付けの再計算を待たない
- 期間は照合状況と同じく加工日が直近 `months` か月（今月を含む、JST）。加工日の無い明細は常に含める
- 書き込みは既存の API（工程の別名・対象外・`PUT /process-routings`・`POST /untracked-process-names`）をそのまま使い、新しい書き込み API は無い

### 合わない（`mismatch_count`）

| 右の表記・左の工程 | 合わない工程に数えるか | 操作 | ロール |
|---|---|---|---|
| 工程名に結び付かない表記（「対象外」にした表記は除く） | 表記ごとに1 | [工程を選ぶ]（`ProcessPicker` に**この製品の工程ルートの工程だけ**を渡す。#716）・[対象外] | `DAILY_REPORT_NAME_EDITOR_ROLES` |
| 工程名に結び付くが、この製品の工程ルートに無い工程（工程ルートが無い製品は日報の工程がすべてこれ） | 工程名ごとに1 | [この製品の工程に足す]（工程名を入れた `ProductRoutingsDialog`） | 制限なし（工程ルートの編集と同じ） |
| 日報で追わない工程なのに日報に実績がある工程ルートの工程 | 工程ごとに1 | 「日報で追う」のチェックを入れる | `UNTRACKED_PROCESS_EDITOR_ROLES` |
| 工程ルートだけにあって日報に出てこない工程 | **数えない**（検査など日報に書かない工程がある。#681。本番のデータを見て決め直す） | 「日報で追う」のチェックを外す | `UNTRACKED_PROCESS_EDITOR_ROLES` |
| 工程ルートが無い | （日報の工程がすべて右だけになる） | [工程を登録する] | 制限なし |

- 照合の単位は割り付け（`daily_report_allocator`）と揃える: 工程名は前後の空白を除いて比べ、同じ製品に同じ工程名の行が複数あれば
  `sequence_order` の最も小さい行に結び付ける。1つの表記が複数の工程名を指す（「カシメ、仕上げ加工」）ときは、それぞれの行に並べる
- 明細の数は表記ごとに1回だけ数える（2つの工程を指す表記を2回足さない）
- 日報の商品名が製品に結び付いていない明細は①に置くので、ここには出さない

### 画面

- 表は2つ（#716）。上の「工程」は「工程マスタ ｜ 日報の工程名 ｜ 最終報告日 ｜ 日報で追う」、下の「工程マスタに無い日報の工程」は
  「日報の工程名 ｜ 最終報告日 ｜ 結び付ける工程」。下の表に「工程マスタ」列（常に「－」）を置かない
- 列に並べるかは本文の幅で決める（`@container` ＋ `@[44rem]:`）。狭いときは各セルに小見出しを付けて縦に並べる。1つの工程に日報の書き方が
  複数並ぶので、日報の工程名と最終報告日は `grid-cols-subgrid` で表の列に揃え、書き方ごとに1行にする
- 明細の数は出さない（判断に使わない。今も使われている書き方かは最終報告日＝最後の加工日で分かる）。一覧（`/master/daily-reports/processes`）の
  製品ごとの明細の数は並び順の根拠なので残す
- **結び付け先はこの製品の工程ルートの工程だけ**（`routingProcessOptions()`、工程の順・同じ工程名は1つ）。工程マスタを正とし、日報（手入力の Excel）に
  合わせた工程名へは結び付けさせない。他の工程名が要るときは先に工程ルートに足す。`ProcessPicker` は `options` を渡すとマスタ全体の工程名
  （`GET /daily-reports/process-names`）を取得しない。工程ルートが無い製品ではピッカーを出さない
- 日報で追う／追わないは全行の右端のチェックボックス（行ごとのボタン・「日報の対象外」の印は置かない。追わない工程は工程名をグレーにする）。
  テナント共通の設定なので確認ダイアログは残す。チェックは操作の結果を待って変わる（制御された値で、設定の一覧を取り直してから反映）。
  できないロールには操作できない状態で見せる。トーストの「揃いました」は、切り替えで合わない行が無くなるとき（実績の無い工程を追わない・
  実績のある工程を追うに戻す）だけ
- 合わない行（下の表の行・日報で追わないのに実績がある行）は左の線で示し、`data-mismatch` を付ける。日報に出てこない工程は数えないので印を付けない
- 工程の別名の確認ダイアログ（`ConfirmMappingDialog` の `otherProductCount`）に「この表記は他にn製品の日報でも使われています」を出す。
  製品ごとに別の工程を指す実態が見つかったら別名の単位を見直す（別 Issue）
- 登録後のトースト: 結び付けた工程名がこの製品の工程ルートにすべてあるとき・工程ルートに足したとき・日報で追わない工程の設定を変えたときは
  説明に「工程マスタと日報の行が揃いました」を付ける（`allInRouting()`、`lib/product-process-utils.ts`）
- `ProductRoutingsDialog` に `initialProcessName`（追加のフォームに入れておく工程名）と `onSaved`（渡すと保存のトーストは呼び出し側が出す）を足した
- クエリキーは `["daily-report-names", "product-processes", ...]`（一覧・比較とも1リクエストなので配下に置き、工程の別名・対象外の登録でまとめて取り直す）。
  工程ルート・日報で追わない工程の変更後は `useInvalidateProductProcesses()`（突き合わせとマスタの工程名を取り直す）を呼ぶ。工程ルートのダイアログを閉じたときも呼ぶ
  （ダイアログの中の「日報で追わない」の切り替えを反映する）
- 比較のページの URL の製品 ID・期間は外部入力として `parseProductIdParam()`・`parsePeriodParam()` で検証する

## ③・作り置きに並べる内示（Issue #732、Epic #721）

内示に向けて先に作った実績・作り置きが、どの内示の分かを見て分かるように、その製品の**まだ受注になっていない内示**を印として並べる。
割り付けの規則・分類・ハブの件数・③の絞り込み・作り置きの推定の数は変えない。

| 並べる場所 | 対象 | 並び |
|---|---|---|
| ③ 受注の無い製造 | 行き先が「受注を起票する」（`register`）の行（#741 で `GET /daily-reports/unordered` の `items[].forecasts` に移した。照合状況の `groups[].forecasts` も残っている） | 日報の顧客先と同じ顧客の内示が先（`marks_for_customers()`）、その中は期間の早い順 |
| 参考: 作り置き | 推定の (製品, 工程) の行ごと（同じ製品の工程の行には同じ内示が並ぶ） | 期間の早い順（期間の分からない内示は後ろ） |

- 並べる内示: 取り消していない・製品が決まっている・過去でない（`is_past_forecast()`。期間の分からない内示は含める）・受注済みの状態が未受注か一部受注
  （`ordered_summary()`）。判定は内示の画面と同じ関数（`forecast_service.product_forecast_marks()`）
- 顧客は問わない。日報の顧客先の書き間違い（#625）・商流（請求先≠注文元）で、日報の顧客先と内示の顧客が違うことがあるため
- 印の表示は「顧客A・2026年12月・300個（受注済み 100個）」（`forecastMarkLabel()`、`lib/forecast-utils.ts`）で、内示の詳細 `/orders/forecasts/[id]` へのリンク。
  部品は `ProductForecastMarks`（`components/daily-report-coverage/product-forecast-marks.tsx`）を③・作り置きで共有する。並べる条件はヘルプ（`DailyReportHelp`）に置く
- API は足さず、`GET /daily-reports/coverage` の `groups[].forecasts`（対象外の理由は空）と `GET /daily-reports/stock-estimates` の `items[].forecasts` に載せる
  （応答の型は `ProductForecastMark`）。DB の読み出しは `services/forecast_mark_service.load_product_forecast_marks()`（内示・外していない結び付けと受注・顧客の通称）で、
  照合状況は対象のまとまりがあるときだけ、作り置きは推定があるときだけ読む。印は保存しない
- 内示を変えるミューテーション（`use-forecasts.ts`）と受注を変えるミューテーション（`invalidateOrdersAndShipments()`）は、照合状況・作り置きのクエリ
  （`["daily-report-coverage"]` / `["daily-report-stock"]`）も無効化する（受注済みかどうかが変わるため）

## ③の行き先（Issue #740、Epic #739）

③を「割り付かなかった理由」ではなく「次にやること（行き先）」で分けるための API（Backend のみ。画面は #741）。
未割当の実績（`daily_report_unallocated_actuals`）の**行ごとに行き先を1つ**決め、**(製品, 日報の顧客先, 行き先)** でまとめる。
行き先は保存せず参照のたびに求める。**割り付けの規則（#490）は変えない**。

### API

`GET /daily-reports/unordered?months=`（`routers/daily_reports/progress.py`）→ `{computed_at, since, items}`。`items` は数量の多い順。

| 項目 | 内容 |
|---|---|
| `product_id` / `product_name` / `product_code` | 製品 |
| `customer_id` / `customer_name` | 日報の顧客先（照合できた顧客。通称、無ければ名称）。照合できていない実績は `null` で1つにまとめる |
| `destination` | 行き先（下の表） |
| `row_count` / `first_work_date` / `last_work_date` | 実績の行数・加工日の範囲 |
| `qty` | 行の数量。同じ品物が工程を流れるので、**工程の合計ではなく最大の工程の数** |
| `processes` | 工程ごとの行数・数量（工程ルートの順。工程ルートに無い工程は後ろ） |
| `product_raws` / `customer_raws` | 日報の表記（品名・顧客先。前後の空白を除き重複を除く） |
| `candidate_orders` | `allocate_later` / `allocate_other` のとき、引き当てられる受注（希望納期の早い順、無い受注は後ろ）。受注 ID・注文番号・製品名（図番）・顧客名（通称）・受注日（JST 暦日）・希望納期・受注数と、工程ごとの良品数・残り（`order_process_progress` に行がある工程だけ。再計算の前に確定した受注は日報で追う工程を良品数0とみなす。#743） |
| `forecasts` | `register` のとき、その製品のまだ受注になっていない内示（#732。日報の顧客先と同じ顧客の内示が先） |

- 期間（`months`）の絞り込みは照合状況と同じ（加工日の無い実績は常に含める）。**行き先はすべての期間の実績で決めてから期間で絞る**
  （予備の範囲の「超えた分」に期間外の実績も数え、期間を変えても行き先が変わらないようにする）
- 工程に関する未割当（`no_routing_process` / `untracked_process`）は②のものなので扱わない

### 行き先の決め方（実績の行ごとに、上から順に最初に当てはまったもの）

| 条件 | 行き先 |
|---|---|
| 加工日が空欄（理由を問わない） | `fix_report`（日報を直してもらう） |
| `no_candidate_order` で、その製品の出荷済み・完了の受注があり、加工日 ≦ その最後の出荷日 | `ref_shipped`（参考・出荷した受注の分） |
| `before_order_date` で、その製品に作り置きの推定がある | `ref_stock`（参考・作り置き） |
| 同じ顧客の確定済み・生産中の受注のうち、受注日が加工日より後で、その工程の残りがあるものがある | `allocate_later`（後の受注に引き当てる） |
| 別の顧客の確定済み・生産中の受注に、その工程の残りがある | `allocate_other`（別の顧客の受注に引き当てる） |
| その製品の承認前（下書き・承認待ち）の受注がある | `approve`（承認する） |
| `exceeds_order_qty` で、超えた分が同じ顧客のその製品の確定済み・生産中の受注数の合計の `SPARE_RATIO`（5%）以内 | `ref_spare`（参考・予備の範囲） |
| それ以外 | `register`（受注を起票する） |

- 受注の工程の残り ＝ 受注数 − その (受注, 工程) に割り付いた良品数（`order_process_progress`。作り置きの引き当て #624 の分を含む）。
  進捗の行が無い工程（日報で追わない工程・計算前の受注）は残りが分からないので候補にしない。同じ工程名の行は割り付けと同じく `sequence_order` の最小の行
- 「同じ顧客」は割り付けと同じく、顧客先を照合できていない実績ではどの顧客の受注も同じ顧客とみなす（そのため `allocate_other` にならない）
- 商流（#744）を登録した製品では、商流の顧客の受注も `allocate_later`・`ref_spare`・`open_order_count` で同じ顧客とみなす。`allocate_other` では別の顧客のままにする
  （登録してから次の再計算までの間に、受注があるのに `register` になって二重に起票されないように）
- 出荷日は `shipped_at` の JST 暦日。送品日時の列（#591）を足す前に出荷した受注は記録が無いので、作り置きの推定と同じく希望納期 → 確定納期で代用する
- 予備の範囲の「超えた分」は、上の6つに当てはまらなかった `exceeds_order_qty` の実績の (製品, 顧客先, 工程) ごとの合計（後の受注に引き当てる分などは含めない）
- 参考（`ref_*`、`REFERENCE_DESTINATIONS`）はハブ・③の件数に数えない（下の「③の画面」）
- 判定は純粋関数 `services/daily_report_unordered.py`（`decide_destinations()` / `group_unordered()`）、DB の読み出しは
  `services/daily_report_unordered_service.py`（ユーザー JWT。全件読みは `fetch_all_rows()`、受注の希望納期の列は `orders.deadline_date`）

- 行の説明のため、まとまりごとに `open_order_count` / `open_order_quantity`（日報の顧客先と同じ顧客のその製品の確定済み・生産中の受注の件数・受注数の合計。
  顧客先を照合できていなければすべての顧客）と `last_shipped_on`（その製品の出荷済み・完了の受注の最後の出荷日）も返す（#741）

## ③の画面（Issue #741、Epic #739）

`/master/daily-reports/unordered` は `GET /daily-reports/unordered` の行き先で並べる。照合状況のまとめ（(製品, 工程名, 理由)）の一覧と
「要確認」の絞り込みはやめた。

- データは `useDailyReportUnordered(months)`（`hooks/use-daily-report-unordered.ts`）。キーは照合状況の配下（`["daily-report-coverage", "unordered", months]`）に置き、
  照合状況を無効化するミューテーション（作り置きの引き当て・内示・受注の変更）で一緒に取り直す。`useDailyReportWorklist()` が取り、
  `classifyDailyReportWorklist()` の `unordered` / `reference.unordered` と `counts.unordered` をハブとページで共有する
- 見出し・ハブの③の件数 ＝ 区分（やること）の件数の合計。単位は「製品」（まとまりの数）。0件の区分は出さない
- 区分ごとに見出し＋件数の節（`DestinationSection`）を立て、行ごとの区分タグは廃止した（#797）。上のジャンプリンク（件数つき）は節へのページ内アンカー
- 行（`AllocateRow`、`components/daily-report-unordered/unordered-group-list.tsx`）: 品名・右に行の数量（最大の工程）と行数。左に日報（顧客・工程ごとの数量・加工日の範囲・今の状態の1文）、
  右に引き当て先の受注（顧客・受注番号・［引き当てる］）。日報と受注の顧客が違うときだけ両方の顧客を橙にする（`isDifferentCustomer()`。「別の顧客」の行は文でも書かない）。
  1文は `lib/daily-report-unordered-utils.ts`
- 進捗は「N / M 件 引き当て済み」（N＝引き当てた実績の件数、M＝N＋この画面で引き当てられる行）。「日報を直してもらう」「承認する」はこの画面で終わらないので
  分母に入れず、「修正待ち」「承認待ち」として別に出す

| 行き先 | 今の状態（例） | リンク |
|---|---|---|
| 後の受注に引き当てる | 受注の前から、12/2受注の #2047 の分を作っています／11/20受注の4件の分 | 引き当てられる受注の詳細（5件まで、残りは「ほか n件」） |
| 別の顧客の受注に引き当てる | 日報はB社、受注はA社です | 同上 |
| 受注を起票する | 受注2件（20,000個）を作り終えた後も作っています／11/13に出荷した後も作っています／この製品の受注がありません | まだ受注になっていない内示（#732） |
| 承認する | 承認前の受注があります | 承認・起票の確認 |
| 日報を直してもらう | 日報の加工日が空欄です | － |

- 一覧の下に「確かめなくてよい実績 n製品」を畳んで置き、開くと「出荷した受注の分」「作り置き（作り置きのページへのリンク）」「予備の範囲」に分けて並べる
- 引き当ての操作は #742、起票の操作は #743、予備として残す・見込みで作ったの操作は #745（下記）で行に足す。旧一覧の「行を開いて元の日報の行を見る」は、行き先のまとまりが理由・工程をまたぐので外した
  （「日報を直してもらう」の行だけ #745 で［日報の行を見る］を戻した）
- 文言: 「充てる」は使わず「引き当てる」（`DAILY_REPORT_FORBIDDEN_UI_TEXT` に「充て」を足した）。行き先の決め方・予備の範囲（受注数の5%、
  Frontend `UNORDERED_SPARE_PERCENT` と Backend `SPARE_RATIO` を揃える）・反映のタイミングはヘルプ（`DailyReportHelp`）に置き、行に書かない

## ③の行から受注に引き当てる（Issue #742、Epic #739）

「後の受注に引き当てる」「別の顧客の受注に引き当てる」の行から、日報の実績を受注に引き当てる。引き当ては受注詳細の作り置きの引き当て
（#624 `daily_report_stock_assignments`。(受注, 工程) ごとの数）と**同じ記録**で、次の割り付けの再計算で未割当の実績から充当される
（割り付けの規則は変えない）。

### 記録と RPC

- 受注詳細の登録（`PUT /daily-reports/orders/{id}/stock-assignments`）は (受注, 工程) の数を**上書き**するが、③からは**加算**し、取り消しは
  足した分だけ**減らす**（他に変更が無ければ足す前の数に戻る）。RPC `add_daily_report_unordered_assignment`（`INSERT ... ON CONFLICT DO UPDATE` の行ロックで
  直列化し、足す前の数 `previous_qty` を返す）・`cancel_daily_report_unordered_assignment`（0 以下になった工程は行を消す）。どちらも `SECURITY INVOKER`
- ③からの1回の引き当て（1受注・複数工程）は `daily_report_unordered_assignments` に残す（`processes` に工程ごとの足した数と足す前の数、
  引き当てたときの③の行の日報の表記・加工日の範囲・行数の控え）。取り消しても行は消さず `canceled_at` を残す。引き当て先の変更は
  `p_replaces` で取り消しと引き当てを1回の RPC で行い、元の行に `replaced_by` を残す
- 受注は ON DELETE CASCADE、日報の顧客先（`customer_id`）は ON DELETE SET NULL（控えの表記は残る）。顧客・製品の統合 RPC の付け替え対象には入れていない

### API

| メソッド・パス | 内容 |
|---|---|
| `POST /daily-reports/unordered/assignments` | ③の行（`product_id`・`customer_id`・`destination`）から `order_id` に引き当てる。201 |
| `POST /daily-reports/unordered/assignments/{id}/retarget` | 引き当て先を `order_id` に変える |
| `DELETE /daily-reports/unordered/assignments/{id}` | 取り消す（元に戻す）。取り消し済みは 409、無ければ 404 |
| `GET /daily-reports/unordered` | `assignments` に③からの引き当て（反映待ち・直近7日）を足した |

- **引き当てる数は画面から受け取らない**。サービス（`daily_report_unordered_service.add_assignment()`）が③の行き先を求め直し、行が無い・受注が
  その行の候補に無い・引き当てる数が0なら 409（画面が古い）。工程ごとの数は `assignable_quantities()`＝min(③の行のその工程の数, 受注のその工程の残り)
  で、画面の前後の数（`lib/unordered-assignment-utils.ts` の `planAssignment()`）と同じ求め方。片方を変えたらもう片方も合わせる
- 付け替えの候補（`retarget_orders`）は同じ製品の確定済み・生産中の、今の受注でない受注のうち、引き当てた工程に残りがあるもの。日報の顧客先と
  受注の顧客が違えば `allocate_other`、同じなら `allocate_later` で記録し直す
- 登録できるロールは作り置きの引き当てと同じ `_ALIAS_EDITOR_ROLES`（Frontend `DAILY_REPORT_NAME_EDITOR_ROLES`）

### 反映待ちの引き当て

割り付けの再計算（10〜15分ごと）までは、引き当てた実績が未割当に残る。`GET /daily-reports/unordered` は行き先を決める前に
`apply_pending_assignments()`（純粋関数）で反映待ちの分を未割当の実績から引き、受注の良品数に足す。同じ実績を二重に引き当てさせないため。

- 反映待ち ＝ 引き当ての `updated_at` が割り付けの最終計算日時より後（`isAssignmentPending()` と同じ）。受注詳細・③のどちらから登録したものも含む
- 増えた数 ＝ 引き当ての数 − 前回の割り付けで充当した数（`daily_report_stock_assignment_sources` の合計）。減らした（取り消した）分は次の集計まで③に戻らない
- 引く順は割り付けの作り置きの引き当て（`_apply_stock_assignments()`）と同じ: 確定済み・生産中の受注の、進捗の行がある工程だけに、受注数を超えない分を、
  同じ製品・同じ工程の実績から**加工日・明細の新しい順**（日報の顧客先は問わない）。割り付けの引き当ての順を変えたらここも合わせる
- 0 になった実績は返さないので、すべて引き当てた行は③から消える

### 「引き当てた・確かめた実績」の状態（`assignment_status()`）

| 状態 | 条件 | 操作 |
|---|---|---|
| 反映待ち（`pending`） | 取り消していない・引き当てた日時が最終計算より後 | 取り消す・引き当て先を変える |
| 反映済み（`applied`） | 取り消していない・最終計算より前（直近7日） | 同上 |
| 取り消し・反映待ち（`cancel_pending`） | 反映済みのものを、最終計算の後に取り消した（実績は次の集計で③に戻る） | なし |

反映前に取り消した（元に戻した）もの・付け替えた元のもの・受注詳細で (受注, 工程) ごと取り消したもの（引き当ての行がどの工程にも無い）は並べない。

### 画面

- 行の操作（#797 で作り直し）: 引き当て先の受注ごとに［引き当てる］（`aria-label` は「#ID に引き当てる」、注文番号があれば注文番号）を並べ、選ぶことと確定することを1タップにする。
  足りない工程があるときだけ、その受注1件の確認ダイアログを開く。引き当てられるロールにだけ出す。「後の受注」の節だけ、受注が1件で足りない工程が無い行（2件以上のとき）を
  順に引き当てる［まとめて引き当てる］を出す（「別の顧客」には出さない）。引き当てた行は下の「引き当てた実績」に緑の行で並び、［元に戻す］で取り消せる
- ダイアログ（`components/daily-report-unordered/unordered-assign-dialog.tsx`）は足りない工程の確認・付け替え・作った受注の確認で共通。引き当て元（日報の表記）と引き当て先（受注）を
  製品・顧客・日付・番号の行にそろえ（本文の幅が `@lg` 未満なら行の中で上下に）、別の顧客なら顧客の行を色とアイコンで目立たせる（文で注意しない）。
  受注の選択肢は固定高（#633）。工程ごとの前 → 後の表は、受注を選び直しても動かないよう受注のうち一番多い工程の数で高さを決める（上限あり。#799）。
  足りない工程の警告欄は置かず（#799）、表の受注の進捗の「後」を橙にして示す。足りないときは確定ボタンを「足りないまま引き当てる」にし、既定のフォーカスを［やめる］にする（`onOpenAutoFocus`）
- ダイアログと結果の知らせは一覧（`UnorderedGroupList`）が持つ（引き当てた行は unmount する）。確定は `mutateAsync()` の完了を待って閉じ、
  失敗したら開いたままトーストを出す。成功のトーストの［元に戻す］は取り消しの API
- ミューテーションは `hooks/use-unordered-assignments.ts`。`["daily-report-coverage"]`（③）と `["daily-report-stock"]`（受注詳細の引き当て）を無効化する。
  受注詳細の引き当ての登録・取り消しも③の反映待ちに効くので `["daily-report-coverage"]` を無効化する

## ③の行から受注を起票する（Issue #743、Epic #739）

「受注を起票する」の行から、製品・顧客・数量を入れた状態で受注の作成を開き、作って戻ったら作った受注への引き当てを確かめる。

### 行の操作（`RegisterActions`）

- 「受注を起票する」→ `/orders/new?product_id=&customer_id=&quantity=&return_to=/master/daily-reports/unordered`（`newOrderHrefForUnorderedGroup()`、
  `lib/daily-report-unordered-utils.ts`）。顧客は日報の顧客先が照合できたときだけ、数量は行の数量（最大の工程の数＝受注の無い分の数）
- その製品にまだ受注になっていない内示（#732 の印）があれば「内示を受注にする」で内示の詳細（`/orders/forecasts/{id}`）を開く。
  内示が複数なら1件目（日報の顧客先と同じ顧客の内示が先）。内示から受注にするのは内示の画面の「受注にする」（#728）
- 受注の作成にロールの制限は無いので、操作はどのロールにも出す（戻った後の引き当ての確認だけ引き当てられるロールに出す）

### 作った受注を③へ渡す

- 戻り先 `NEW_ORDER_RETURN_PATHS`（`lib/order-prefill-utils.ts`）に③を足した。作った受注を受け取る戻り先（今は③だけ）へは、
  `/orders/new` が作成後に `newOrderReturnHref(returnTo, createdOrderId)` で `?created_order=<ID>` を付けて戻る（下書き保存・確定の両方。
  受注が1件に決まらないメール起票は付けない）
- ③のページは `parseCreatedOrderId()` で検証した ID を state に持ち、クエリは `router.replace()` で外す（再読み込みで開き直さない）。
  受注の作成で③のクエリ（`["daily-report-coverage"]` 配下）は `invalidateOrdersAndShipments()` で無効化済みなので、戻ると取り直す。
  **取り直しが終わるまで（`isFetching` の間）は一覧に渡さない**（古い結果では行が「受注を起票する」のままで見つからない）
- 一覧（`UnorderedGroupList`）は `findCreatedOrderGroup()`（`lib/unordered-assignment-utils.ts`）で作った受注が引き当てられる受注に入っている行を探し、
  あれば引き当てる受注をその受注だけに絞って #742 のダイアログ（「#ID に引き当てますか？」）を開く。複数の行に入るときは
  後の受注の行・作った受注と同じ顧客先の行・数量の多い行の順。ロールを読み終えてから1回だけ判定し、`onCreatedOrderSeen` でページの state を消す
  （期間を変えて一覧を作り直しても開き直さない）
- 作った受注が承認前（下書き・承認待ち）なら引き当てられる受注に入らないので開かない（行は「承認する」に移る）

### 再計算の前に確定した受注（Backend）

作った受注は受注日が今日なので、それより前の加工は「後の受注に引き当てる」に移るはずだが、受注×工程の進捗の行（`order_process_progress`）は
割り付けの再計算（cron）が作るので、再計算の前に確定した受注には1つも無く、引き当ての候補にならない（候補は進捗の行がある工程だけ）。
そこで `load_state()` は `fill_uncomputed_progress()`（純粋関数）で、**進捗の行が1つも無い確定済み・生産中の受注**に、製品の工程ルートのうち
日報で追う工程（`untracked_process_names` に無い工程。同じ工程名は `sequence_order` の最小の行）の行を良品数0で足してから、反映待ちの引き当てを引く。
次の再計算で割り付けが作る行と同じなので、行き先・引き当てる数・付け替えの候補が再計算の前後で変わらない。引き当ての記録（`daily_report_stock_assignments`）は
(受注, 工程名) で持つので、進捗の行が無い受注にも登録でき、次の再計算で充当される。

## ③で確かめた結果を記録して行を閉じる（Issue #745、Epic #739）

「受注を起票する」の行で、受注を起票しないと確かめた結果（予備として残す・見込みで作った）を記録し、③の件数から外す。

### 記録（`daily_report_unordered_reviews`）

- (テナント, 製品, 日報の顧客先) で1件（`UNIQUE NULLS NOT DISTINCT`。日報の顧客先が照合できていない行は `customer_id` NULL で1件）。
  種類 `kind`（`spare` 予備として残す / `speculative` 見込みで作った）・記録したときの行の数量 `qty`・記録した人 `recorded_by`・日時 `recorded_at`
- 記録は RPC `record_daily_report_unordered_review`（同じ行の記録があれば書き換える）、取り消しは行の DELETE（ユーザー JWT。RLS は `is_tenant_member()`）
- 製品・顧客の FK は `ON DELETE CASCADE` で、製品・顧客の統合 RPC の付け替え対象に入れていない（統合元の記録は消え、統合先の行はまた確かめる）

### 判定（保存しない）

- **記録する数量は画面から受け取らない**。`add_review()` が③の行き先を求め直し、**すべての期間の実績**での「受注を起票する」の行の数量（工程のうち一番多い数）を記録する。
  その行が無ければ 409（画面が古い）
- `GET /daily-reports/unordered` は、すべての期間の実績のまとまりで `review_states()`（純粋関数）を求め、今の数量 ≦ 記録した数量の行を `items` から外して
  `reviewed` に並べる（`review` に記録を付ける）。比べる数量をすべての期間にするのは、期間の絞り込みで閉じたり開いたりしないため（表示の数量は期間で絞った数）
- 数量が増えた行は `items` の「受注を起票する」に戻り、前の記録を `review` に付ける（行に「12/6 に 800個 を予備として残しました」と出す）
- 行き先の判定（#740）は変えない。引き当て・起票で行き先が変わった行の記録は効かなくなる（行が「受注を起票する」に戻れば、また効く）
- 予備の範囲（受注数の5%以内）は記録しなくても参考に回る

### API

| メソッド | パス | 内容 |
| --- | --- | --- |
| POST | `/daily-reports/unordered/reviews` | `{product_id, customer_id, kind}` を記録（201、`UnorderedReviewRecord`）。409 は画面が古い |
| DELETE | `/daily-reports/unordered/reviews/{id}` | 取り消す（204）。無ければ 404 |

書き込めるロールは引き当てと同じ（`_ALIAS_EDITOR_ROLES` / Frontend `DAILY_REPORT_NAME_EDITOR_ROLES`）。

### 画面

- 起票の行に、同じ顧客の確定済み・生産中の受注がある行（受注を作り終えた後に作った行）は「予備として残す」、無い行は「見込みで作った」を置く（`reviewKindForGroup()`、
  ラベルは `UNORDERED_REVIEW_KIND_META`）。押すとすぐ記録し、トーストの［元に戻す］で取り消す（行は unmount するので `mutateAsync()` で結果を出す）
- 記録した行は「引き当てた・確かめた実績」に、③からの引き当てと記録した日時の新しい順に並べ、［取り消す］を置く（件数はこの欄の行の数）
- 「日報を直してもらう」の行に［日報の行を見る］を置き、開いたときだけ `GET /daily-reports/unallocated-actuals?product_id=&reason=no_work_date&customer_id=`
  （`customer_id` はこの Issue で足した絞り込み。照合できていない行は画面で除く）で元の日報のシート・行を出す（`useUnorderedReportRows()`）

### 作り置きのページ（#591）との関係

見込みで作った分を作り置きのページに出すかは調べた結果、**変えない**。作り置きの推定は工程ごとの仕掛かりから確定済み・生産中の受注に割り付いた分を引いた数を
日報の全件から求めるので、受注の無い製品の実績はもともと推定に入っている（次の工程・送品で使われるか、`STOCK_EXPIRY_MONTHS` 動きが無くなるまで）。
記録は推定に影響させない。推定の仕組みを変えるなら別 Issue にする。

## テスト

- 振り分け: `lib/daily-report-worklist-utils.test.ts`（③の件数と絞り込みの件数の合計の一致・参考を数えないことを含む）
- 画面に出さない語: `DAILY_REPORT_FORBIDDEN_UI_TEXT`（`test-utils/daily-report.ts`。送品の消し込みの `FORBIDDEN_UI_TEXT` に
  「割り付け・未割当・類似度・キュー・充て」を足したもの）を、ハブ・各ページ（`pages.test.tsx`）・表記の行・対象外・登録済みの対応付けのテストで検査する
- ハブ・各ページ・旧 URL: `app/master/daily-reports/pages.test.tsx`（③の起票の操作・作った受注の確認を含む。#743）
- ③の行から受注を起票する（#743）: `lib/order-prefill-utils.test.ts`（戻り先へ渡す ID）・`lib/unordered-assignment-utils.test.ts`（`findCreatedOrderGroup()`）・
  `components/daily-report-unordered/unordered-group-list.test.tsx`・`app/orders/new/page.test.tsx`、
  Backend `test_daily_report_unordered.py` の `TestFillUncomputedProgress`・`test_daily_report_unordered_service.py`
- ①の行の候補（#704）: `lib/ordered-product-utils.test.ts`（並べ替え・受注の情報）・`components/daily-report-names/unmatched-name-list.test.tsx`、
  Backend `__tests__/unit/services/test_daily_report_open_order_service.py`（`group_unstarted_ordered_products()`）
- 前提のページのまとまり: `lib/daily-report-name-utils.test.ts`（`groupProductsByCustomerRaw()`）・
  `components/daily-report-names/customer-raw-groups.test.tsx`（顧客を選ぶと①へ移り、トーストで知らせる）
- ①の行から製品を登録する（#705）: `components/products/create-product-dialog.test.tsx`・`components/similar-products-warning.test.tsx`・
  `components/daily-report-names/unmatched-name-list.test.tsx`・`lib/product-code-utils.test.ts`
- ② 製品の工程（#708）: Backend `__tests__/unit/services/test_daily_report_product_processes.py`（突き合わせ）・
  `test_daily_report_product_process_service.py`（DB 入出力）・`__tests__/api/routers/daily_reports/test_daily_report_product_process_router.py`・
  integration `test_daily_report_name_matching.py` の `TestDailyReportProductProcessStats`（RPC）。Frontend `lib/product-process-utils.test.ts`・
  `app/master/daily-reports/processes/[productId]/page.test.tsx`（左右の並び・ロールごとの操作・確認と揃ったトースト）
- ③・作り置きの内示（#732）: Backend `__tests__/unit/services/test_forecast_service.py`（`product_forecast_marks()` / `marks_for_customers()`）・
  `test_daily_report_coverage_service.py`・`__tests__/api/routers/daily_reports/test_daily_report_stock_router.py`、integration `test_order_forecasts.py` の
  `TestProductForecastMarks`（ユーザー JWT での読み出し・結び付けた受注で状態が変わる）。Frontend `lib/forecast-utils.test.ts`・`pages.test.tsx`・
  `components/daily-report-coverage/stock-estimates.test.tsx`
- ③の行き先（#740）: Backend `__tests__/unit/services/test_daily_report_unordered.py`（行き先・まとまり）・
  `test_daily_report_unordered_service.py`（DB 入出力）・`__tests__/api/routers/daily_reports/test_daily_report_progress_router.py`、
  integration `test_daily_report_allocation.py` の `TestUnorderedApi`（受注日・希望納期・進捗・出荷日の列と JST の暦日）
- ③の画面（#741）: `lib/daily-report-unordered-utils.test.ts`（行の1文）・`pages.test.tsx`（絞り込みの件数・工程を1行に・参考を畳む・リンク・禁止語）。
  MSW の既定ハンドラに `GET /daily-reports/unordered`（空）がある
- ③の行から引き当てる（#742）: Backend `__tests__/unit/services/test_daily_report_unordered.py`（`apply_pending_assignments()` / `assignable_quantities()`）・
  `test_daily_report_unordered_service.py`（反映待ちの差し引き・状態・引き当てる数の求め直し・付け替え）・
  `__tests__/api/routers/daily_reports/test_daily_report_unordered_assignment_router.py`、integration `test_daily_report_unordered_assignments.py`
  （ユーザー JWT での加算・取り消し・付け替えと③の参照のクエリ）。Frontend `lib/unordered-assignment-utils.test.ts`・
  `components/daily-report-unordered/unordered-group-list.test.tsx`（確認・選択・警告・元に戻す・取り消す・付け替え・ロール）
- ③で確かめた結果（#745）: Backend `__tests__/unit/services/test_daily_report_unordered.py` の `TestReviewStates`・
  `test_daily_report_unordered_service.py`（`items` から外す・数量が増えたら戻す・すべての期間の数量を記録する）・
  `__tests__/api/routers/daily_reports/test_daily_report_unordered_review_router.py`、integration `test_daily_report_unordered_reviews.py`
  （書き換え・NULL の顧客先・取り消し）。Frontend `components/daily-report-unordered/unordered-group-list.test.tsx`（記録・元に戻す・取り消す・
  増えた行の補足・ロール・日報の行）。MSW の既定ハンドラに `GET /daily-reports/unallocated-actuals`（空）がある
- 検査の数が合わないロット（#820）: Backend `__tests__/unit/services/test_daily_report_inspection_lots.py`（ロットの見分け方・1%）・
  `__tests__/api/routers/daily_reports/test_daily_report_inspection_lot_router.py`、integration `test_daily_report_entries.py` の `TestAutoInspections`。
  Frontend `components/daily-reports/inspection-lot-list.test.tsx`・`pages.test.tsx`。判定は
  [daily-report-agent.md](daily-report-agent.md#自動検査機と外観検査の数の突き合わせissue-820)
- 見た目: `e2e/daily-report-hub.spec.ts`（API は `page.route()` の固定応答。スクリーンショットは `frontend/test-results/daily-report-hub/`）


## ③を引き当てに絞り、④で受注の起票か作り置きかを決める（Issue #794）

①の「受注以外の生産」と③の「見込みで作った」が同じ内容を2回聞いていたので、③を「日報と受注が自動で結び付かなかった実績を、手で受注に引き当てる作業」に絞り、
「受注を起票するか作り置きにするか」は作り置きのページ（④）に移した。

- ③の行き先は引き当て（`allocate_later` / `allocate_other`）・承認（`approve`）・日報を直してもらう（`fix_report`）。ラベルは「日報の実績を受注に引き当てる」。
  一覧の下の欄は「引き当てた実績」で、確かめた結果は並べない。起票・作り置きの操作は③に無い
- ④（`/master/daily-reports/stock`）は、行き先が `register` の行を `classifyDailyReportWorklist()` の `stockOrders`（`UNORDERED_DESTINATION_META.register.placement = "stock"`）に置き、
  `counts.stockOrders` を見出し・ハブの作業のキュー（④）の件数にする。行は「受注を起票する」（受注の作成を開く。作ったら③へ戻って引き当てを確かめる。#743）と
  「作り置きとして扱う」（`STOCK_LABEL`）で、後者は #745 の確かめた結果の記録（`daily_report_unordered_reviews`）をそのまま使う。
  `spare` / `speculative` の種類は行の状態（受注を作り終えた後か）で自動で決め、画面には出さない。
  数量が増えた行は前の記録を添えて一覧に戻る。扱った行は一覧の下の「作り置きとして扱った実績」に移り、取り消すと戻る。その下に作り置き（推定）がある
- ①の「受注以外の生産」で製品を登録すると、製品に印（`daily_report_non_order_products`、(テナント, 製品) で1件、RLS あり）を付ける
  （`POST /daily-reports/unordered/non-order-products`。失敗しても登録・つなぐは続ける）。印のある製品の `register` の行は行き先が `ref_non_order`（参考）になり、
  ④の決める一覧に出ず、畳んだ「受注以外の生産」欄に並ぶ（`worklist.reference.nonOrder`）。取り消す（`DELETE …/non-order-products/{id}`。`GET /daily-reports/unordered` の `non_order_marks` から ID を引く）と一覧に戻る。
  ①の「元に戻す」は別名と印の両方を外す。引き当て・承認など `register` より前の行き先は印があっても変わらない。印を行き先に反映するのは `daily_report_unordered.py` の `_spare_or_register()`
- 戻り先: `/orders/new` の戻り先は③のまま（作った受注への引き当ては③で確かめるため）
- ハブの作業のキューは ① → ② → ③ → ④。④の件数は `GET /daily-reports/unordered` から出す（③と同じクエリ）

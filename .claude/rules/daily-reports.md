---
paths:
  - "backend/app/**/*daily_report*"
  - "backend/app/routers/daily_reports/**"
  - "frontend/src/**/*inspection-lot*"
  - "backend/app/routers/agent/**"
  - "backend/app/routers/cron/*daily_report*"
  - "backend/app/routers/master/untracked_process_names.py"
  - "backend/app/routers/transaction/orders/progress.py"
  - "backend/__tests__/**/*daily_report*"
  - "frontend/src/**/*daily-report*"
  - "frontend/src/**/daily-report*/**"
  - "frontend/src/app/master/daily-reports/**"
  - "frontend/src/app/master/layout.tsx"
  - "frontend/src/**/*unordered*"
  - "frontend/src/**/*untracked*"
  - "frontend/src/**/*ordered-product*"
  - "frontend/src/**/*product-process*"
  - "frontend/src/**/*work-count*"
  - "frontend/src/components/orders/order-process-progress.tsx"
  - "frontend/src/components/orders/order-stock-assignments.tsx"
  - "frontend/e2e/daily-report-*"
  - "supabase/migrations/*daily_report*"
---

# 日報の実績（取り込み・名寄せ・ハブ・①②③・割り付け・進捗・作り置き）

- **日報Excelのパースと明細（`daily_report_entries`、Issue #487）**: 同じブックが保存のたびに別ファイルとして届くので、
  明細は**足し込まず (テナント, シート名) 単位で最新版に丸ごと置き換える**（RPC `replace_daily_report_sheet_entries`。
  版の新旧は RPC が `daily_report_files` から引いた `file_modified_at`→`received_at` で判定）。明細を読む後続処理（名寄せ・割り付け）は
  ファイル単位ではなくこのテーブルを入力にする。パーサー（`services/daily_report_parser.py`）は Storage・DB から切り離した純粋関数に保つ。
  `openpyxl` の `read_only=True` はファイルに記録された使用範囲しか読まないので `reset_dimensions()` してから読む。数式セル
  （`不適合合計数`）は `data_only=True` でキャッシュ値を読み、openpyxl 等 Excel 以外で保存されたファイルではキャッシュが無い（None）
  前提で代替値を持つ。テナントのメンバーが参照できる列（`parse_error` 等）に例外文言を入れない。
  詳細は [docs/features/daily-report-agent.md](../../docs/features/daily-report-agent.md)
- **検査部門の日報（Issue #817）**: 不良率管理のシートも同じ `daily_report_entries` に入れ、検査の明細かどうかは列を足さず
  `is_inspection_sheet(sheet_name)` で見分ける（明細を読んで `ActualEntry` を作る処理では `is_inspection` を渡す）。工程名は `外観検査` に固定。
  検査はロットごとに進むので、**検査の実績は受注数量に達するまで前の工程を完了にしない**（完了にすると設備の予定まで空きになる）。
  1製品だけのシートの商品名は**シート名の品番**にする（見出しの品名だと、品番の無い重複製品に結び付き製造の実績と分かれる）。
  自動検査機の結果は同じロットをこの後で外観検査しているので、進捗の明細に足さない（二重計上になる）。
  別のテーブル `daily_report_auto_inspections` に置き、外観検査との数の突き合わせ（Issue #820、`daily_report_inspection_lots`）にだけ使う。
  **ロット番号は抜き絞りの期間が変わると使い回される**ので、ロットを扱う処理は内職者・期間も合わせて見分け、決まらないロットは要確認に出さない
- **日報の名寄せ（Issue #488）**: 明細の設備・工程・顧客・製品の照合結果は `daily_report_entries` に**保存せず**、
  `daily_report_name_matching_service.load_matcher(db, tenant_id).match_entry(entry)` で都度解決する（辞書・マスタの変更を
  再照合なしで過去の明細へ反映するため）。照合は表記単位で決まるので、表記の一覧は RPC `daily_report_name_stats` で集計して
  から照合する。どの種別も**別名辞書が最優先**、候補が複数なら照合しない、**pg_trgm の類似候補で自動確定しない**
  （`match_products()` は未照合キューの候補表示専用）。日報の商品名の別名は既存の `product_name_aliases`（顧客単位）に
  `source='daily_report'` で登録する（確認済みの由来として `auto_match_unreviewed` に格下げされない）。
  マスタ・辞書を全件読むときは PostgREST の `max_rows`（1000）で切られないよう `fetch_all_rows()`（`.range()` でページング）を使う
  - **未照合キュー（Issue #489）**: 画面は #707 のハブの各ページ（下記）で、行は `components/daily-report-names/` の `UnmatchedNameList`。「対象外」は別名辞書に
    列を足さず `daily_report_ignored_names`（4種別共通、製品は (顧客先, 商品名) の組。顧客先 NULL も `UNIQUE NULLS NOT DISTINCT`）に持つ
    （製品の別名辞書 `product_name_aliases` は `product_id` NOT NULL でメール起票と共有のため）。対象外は照合結果に影響させず、
    `list_unmatched_names()` で除外するだけにする。書き込めるロールは Backend `_ALIAS_EDITOR_ROLES` と Frontend
    `DAILY_REPORT_NAME_EDITOR_ROLES` を揃える
  - **名寄せ画面のレイアウト（Issue #643）**: 外側のモードは下線タブ、内側の種別は `KindTabsList`（色付きカード）で、同じ見た目の `Tabs` を
    入れ子にしない。種別の色は `KIND_COLORS` 1か所で、選択中の色は CSS 変数 `--kind-color` で一覧の上辺へ渡す。ページ全体はスクロールさせず
    `h-[calc(100dvh-6.75rem)]` の縦 flex にし、`TabsContent` と親 `Tabs` に `min-h-0 flex-1` を付けて一覧（`KIND_PANEL_CLASS`）だけを
    スクロールさせる（`min-h-0` が無いと flex の子が内容の高さまで伸びてページが動く）。ページ側の `py-4` は外す（高さの計算に含まれる）
  - **未照合キューの確認ダイアログ（Issue #645）**: 対応付け・対象外は選んだ時点では登録せず、`UnmatchedNameRow` が「保留中の操作」を state で1つ持って
    共通の `ConfirmMappingDialog` を開く（行ごとに `AlertDialog` を持たせない）。確定ボタンは `AlertDialogAction` ではなく通常の `Button`で、成功時に保留を消して閉じ、
    失敗時は開いたままトーストを出す。ピッカー（`target-pickers.tsx`）の `onSelect` は `(id, label)` を返す（ダイアログに登録先の表示名を出すため）。
    新しい登録経路を足すときも `register` を直接呼ばず保留 state を経由させる
  - **製品の受注状況の表示（Issue #646）**: 候補のバッジ・確認ダイアログの受注表・展開部の一覧は**表示専用**（類似度や受注の有無で自動確定・並べ替えしない）。
    数える受注は割り付けの候補と同じ `CANDIDATE_ORDER_STATUSES`、一覧は未出荷（下書き・承認待ちも）で `allocatable` を併記する。
    希望納期の DB 列は `orders.deadline_date`（integration テスト `TestProductOrderStatus` で確認）。顧客の受注は `useCustomerOpenOrders()` で
    顧客単位に1リクエストにしてダイアログと展開部で共有し、キーは `["daily-report-names"]` の外に置く。`/product-candidates` は
    `response_model_exclude_none=True` で、`customer_id` 省略時は新しいフィールドを返さない。名寄せ画面の MSW 既定ハンドラに
    `GET /daily-reports/customer-open-orders` がある（無いと確認ダイアログ・展開部のテストが `onUnhandledRequest: "error"` になる）
  - **日報の実績のハブ（Issue #707、Epic #701）**: 旧「日報の名寄せ」「日報の照合状況」は `/master/daily-reports`（ハブ）と
    `/master/daily-reports/{customers,products,processes,unordered,stock,aliases}` に置き換えた（旧 URL・照合状況のカードのハッシュは
    `legacy-redirect.tsx` が移す。ハッシュは `useLocationHash()` だとハイドレーション前の `""` で先にハブへ移るので、エフェクトで
    `window.location.hash` を読む）。表記・未割当のまとめは前提・①②③・対象外の**どれか1か所にだけ**置き、振り分けは純粋関数
    `classifyDailyReportWorklist()`（`lib/daily-report-worklist-utils.ts`。行き先・見出し・単位の定数も同ファイル）。ハブの件数と各ページの行は
    `useDailyReportWorklist()` の結果から出す（別々に数えない）。表記の種別や未割当の分類を足すときは行き先を1つ決め、`expectEachPlacedOnce()` を通す。
    設備は割り付けに使わないのでハブに数えない（#709 まで登録済みの対応付けのページのタブ）。件数の型・表示は送品の消し込みと共通の
    `lib/work-count.ts`。ページの外枠は `DailyReportPageLayout`、説明は `DailyReportHelp`。マスタのタブはハブ配下のページでも選択中にする
    （`app/master/layout.tsx`）。詳細は [docs/features/daily-report-hub.md](../../docs/features/daily-report-hub.md)
  - **前提のページの顧客先のまとまり（Issue #703）**: 顧客先が決まっていない製品は `groupProductsByCustomerRaw()`（`lib/daily-report-name-utils.ts`）で
    未登録の顧客先ごと・空欄・対象外にした顧客先にまとめ、`classifyDailyReportWorklist()` の `prerequisite.groups` から描く。前提の件数は
    「未登録の顧客先の数（＝まとまりの数、製品の無い顧客先も数える）」と「空欄・対象外の顧客先の製品の数」で、未登録の顧客先の製品は別に数えない。
    行は `UnmatchedNameRow` を使い回し、まとまりでトーストを変えるときは `register` を直接呼ばず `onMapped` で差し替える（確認ダイアログは経由したまま）
  - **日報の実績の文言（Issue #702）**: 画面に出さない語は `DAILY_REPORT_FORBIDDEN_UI_TEXT`（`test-utils/daily-report.ts`。送品の
    `FORBIDDEN_UI_TEXT` ＋「割り付け・未割当・類似度・キュー」）で、ページ・部品のテストで本文を検査する。反映のタイミング・結び付けの単位・
    並び順・対象外の戻し方は `DailyReportHelp` に置き、行・ダイアログに戻さない。件数の単位は表記の行が「明細」、受注が「注文」。
    対象外の取り消しはトーストの「元に戻す」で、対象外にした行は一覧から消えて unmount するので、`mutate` に渡したコールバックは呼ばれない
    （`mutateAsync()` の Promise で結果を出す）。`lib/daily-report-name-utils.ts` から `daily-report-worklist-utils` を import しない
    （`stock-utils` 経由で循環 import になる）
  - **①の行の候補＝受注の製品（Issue #704）**: 行内に並べるのは顧客の確定済み・生産中の受注のうち `order_process_progress` がすべて未着手（良品数0）の受注の製品
    （`GET /daily-reports/customer-ordered-products`、純粋関数 `group_unstarted_ordered_products()`）で、承認前の受注・進捗の行が無い受注は含めない。
    取得は**顧客単位で1リクエスト**（`useCustomerOrderedProducts()`、キーは `["daily-report-names"]` の外）にし、日報の品名に近い順の並べ替えは画面側の
    `rankOrderedProducts()`（`lib/ordered-product-utils.ts`）で行う（行ごとの問い合わせにしない）。全製品の似ている製品（pg_trgm）は `ProductPicker` を
    **開いたときだけ**取得し、受注の有無もピッカーの中だけに出す。名寄せの行を描画するテストは MSW の既定ハンドラ
    `GET /daily-reports/customer-ordered-products`・`GET /daily-reports/product-candidates` に依存する
  - **①の行から製品を登録する（Issue #705）**: 作成ダイアログは製品マスタ画面と共通の `CreateProductDialog`（`components/products/`。作成の API まで持ち、
    `onCreated(product)` が Promise を返すと終わるまで待って閉じる）で、製品を作る入口を足すときもこれを使う。作成と別名の登録は1つの RPC にせず順に呼び、
    別名だけ失敗したら製品は残してダイアログを閉じる（再度押すと同じ製品を作ろうとする）。類似製品の警告の「この製品に結び付ける」（`SimilarProductsWarning` の
    `onSelect`）は登録せず確認ダイアログ（#645）へ移す。作成ダイアログは**開いている行の分だけ描画する**（中の類似製品の警告が初期値の品名で行ごとに問い合わせる）。
    図番の初期値 `guessProductCode()` は送品の照合と同じ「数字5桁以上が1つだけ」。製品の作成はロールの制限が無く、別名のロールの部分集合なので `canEdit` だけで出す
  - **①を1行ずつ進める画面（Issue #792）**: 編集できるロールの①は `ProductLinkWorkflow`（今の1行だけ開く・候補は1製品1行で型番付き・完了行に「元に戻す」）。
    **確認ダイアログ（#645）を経由せず**つなぐ・受注待ち・対象外を実行し、取り消しで戻す（別名は `useUnlinkProductName`、対象外・受注待ちは `useUnignoreName`）。
    「受注待ち」は `daily_report_ignored_names.reason='awaiting_order'`（製品のみ）で、`GET /ignored-names` は既定で対象外だけ返す（`?reason=awaiting_order` で受注待ち）。
    ①の画面に「候補」は書けない（「類似製品なし」「類似製品が複数」）。見出しに件数は出さない。色は状態（完了・要注意）以外は無彩色。詳細は [docs/features/daily-report-hub.md](../../docs/features/daily-report-hub.md)
  - **③を引き当てに絞り、④で起票か作り置きかを決める（Issue #794）**: ③は引き当て・承認・日報を直してもらうだけで、行き先 `register` の行は作り置きのページ（④、`worklist.stockOrders`、
    ハブの作業のキューの4つ目）に置く。④の操作は「受注を起票する」と「作り置きとして扱う」（#745 の確かめた結果の記録を使い、種類は行から自動）。
    ①の「受注以外の生産」で登録した製品は `daily_report_non_order_products` の印で `register` が `ref_non_order`（参考）になり、④に出ない（取り消せる）。
    行き先を足すときは `UNORDERED_DESTINATION_META` の `placement`（`unordered` / `reference` / `stock` / `stockReference`）を1つ決める。
    `GET /daily-reports/unordered` のレスポンスを組むテストのフィクスチャには `non_order_marks: []` が要る
  - **②の製品単位の工程の突き合わせ（Issue #708）**: `GET /daily-reports/product-processes`（一覧）・`/{product_id}`（左右の比較）。明細は RPC
    `daily_report_product_process_stats`（(顧客先, 商品名, 工程の表記) ごとの集計、`p_since` で期間）で読み、純粋関数 `daily_report_product_processes` で
    照合・突き合わせる（保存しない）。照合の単位は割り付けと揃える（工程名は前後の空白を除く・同じ工程名の行は `sequence_order` の最小の行）ので、
    割り付けの規則を変えたらここも合わせる。**工程ルートだけにある工程は「合わない」に数えない**（#681。画面でも印を付けず操作だけ置く）。ハブの②の件数は
    この一覧の製品の数で、工程の表記・工程に関する未割当は `classifyDailyReportWorklist()` で②に置くが別の行・件数にしない。クエリキーは
    `["daily-report-names"]` 配下（1リクエストなので可）で、工程ルート・日報で追わない工程を変えたら `useInvalidateProductProcesses()` を呼ぶ
    （工程ルートのフックは製品の画面と共有なので②側で呼ぶ）。日報の表記の結び付け先は**この製品の工程ルートの工程だけ**（工程マスタが正。
    `ProcessPicker` の `options` に `routingProcessOptions()` を渡す。#716）。表は Tailwind の `grid-cols-subgrid` で1工程に複数の書き方を列に揃えている。`ProductRoutingsDialog` は `initialProcessName`・`onSaved` を受け取る。比較のページの
    テストは `next/navigation` のモックに `useParams` が要る。詳細は [docs/features/daily-report-hub.md](../../docs/features/daily-report-hub.md#-製品の工程を日報に合わせるissue-708)
  - **③の行き先（Issue #740、Epic #739）**: `GET /daily-reports/unordered` は未割当の実績の**行ごとに**行き先（次にやること）を1つ決め、
    (製品, 日報の顧客先, 行き先) でまとめる（純粋関数 `daily_report_unordered.py`、DB は `daily_report_unordered_service.py`。保存しない・割り付けの規則は変えない）。
    同じ製品×顧客先でも工程ごとに受注の残りが違えば行き先が分かれる。行の数量は工程の**最大**（合計にしない）。行き先は**すべての期間の実績で決めてから期間で絞る**
    （予備の範囲の「超えた分」が期間で変わらないように）。「同じ顧客」は割り付けと同じく顧客先が NULL の実績ではどの受注も同じ顧客とみなす。
    受注の工程の残りは `order_process_progress` の行がある工程だけ（同じ工程名は `sequence_order` の最小の行）。行き先の表は
    [docs/features/daily-report-hub.md](../../docs/features/daily-report-hub.md#の行き先issue-740epic-739)
  - **③の画面（Issue #741）**: 行・件数は `classifyDailyReportWorklist()` の `unordered`（作業）／`reference.unordered`（確かめなくてよい実績。畳んで置き件数に数えない）で、
    照合状況の③の分類のまとめは振り分けに使わない（同じ実績を重ねて数えない）。行き先のラベル・置き場所・順は `UNORDERED_DESTINATION_META` 等（`daily-report-worklist-utils.ts`）の1か所で、
    行き先を足すときは作業か参考のどちらか1つに入れる。取得は `useDailyReportUnordered()`（キーは `["daily-report-coverage"]` の配下なので照合状況の無効化で一緒に取り直す）。
    予備の範囲の割合は Frontend `UNORDERED_SPARE_PERCENT` と Backend `SPARE_RATIO` を揃える。画面に「充て」を出さない（「引き当てる」。禁止語に入れた）。
    ③を描画するテストは MSW の既定ハンドラ `GET /daily-reports/unordered` に依存する
  - **③の画面の構成（Issue #797）**: 区分（行き先）ごとの見出しの節＋行の左右比較（左＝日報、右＝引き当て先の受注）で、行ごとの区分タグ・「引き当てる受注を選ぶ」は無い。
    引き当ては受注ごとの［引き当てる］1タップ（足りない工程があるときだけ確認のダイアログ）、一括は「後の受注」だけ、完了は緑の行＋［元に戻す］。色は
    橙＝日報と受注の顧客の差、緑＝完了、黒の塗りボタン＝一括だけ（1つの色を枠・ボタン・文字で兼ねない）。進捗の分母に「日報を直してもらう」「承認する」を入れない
  - **③の行から受注に引き当てる（Issue #742）**: 引き当ては受注詳細の作り置きの引き当て（#624）と同じ `daily_report_stock_assignments` に、RPC
    `add_daily_report_unordered_assignment` で**加算**し、取り消しは `cancel_daily_report_unordered_assignment` で足した分だけ減らす（受注詳細の PUT は上書きのまま）。
    ③からの1回の引き当ては `daily_report_unordered_assignments` に残し、取り消しても行は消さない。**引き当てる数は画面から受け取らず**サービスが③の行き先を
    求め直して決める（Backend `assignable_quantities()` と Frontend `planAssignment()` は同じ min(実績, 受注の残り)。片方を変えたら揃える）。
    `GET /daily-reports/unordered` は行き先を決める前に**反映待ちの引き当て**（`updated_at` > 最終計算、増えた数＝引き当て − 引き当て元の合計）を
    `apply_pending_assignments()` で未割当の実績から引くので、割り付けの作り置きの引き当ての充当順（加工日・明細の新しい順）を変えたらここも合わせる。
    受注詳細の引き当ての登録・取り消しも `["daily-report-coverage"]` を無効化する。詳細は
    [docs/features/daily-report-hub.md](../../docs/features/daily-report-hub.md#の行から受注に引き当てるissue-742epic-739)
  - **③の行から受注を起票する（Issue #743）**: `/orders/new` は作った受注を受け取る戻り先（`order-prefill-utils.ts` の `RETURN_PATHS_WITH_CREATED_ORDER`、今は③だけ）へ
    `newOrderReturnHref()` で `?created_order=<ID>` を付けて戻り、③は `parseCreatedOrderId()` で検証してクエリを `router.replace()` で外す。③は**取り直しが終わるまで（`isFetching`）
    一覧に渡さない**（古い結果では起票の行のままで見つからない）。**進捗の行（`order_process_progress`）は cron の再計算が作るので、再計算の前に確定した受注は
    そのままでは引き当ての候補にならない**。`load_state()` の `fill_uncomputed_progress()` が進捗の行が1つも無い確定済み・生産中の受注に日報で追う工程を良品数0で足す
    （反映待ちの引き当てを引く前に足す）。割り付けが進捗の行を作る工程（日報で追わない工程の扱い・同じ工程名の行）を変えたらここも合わせる
  - **③で確かめた結果（Issue #745）**: 「受注を起票する」の行の予備として残す・見込みで作ったは `daily_report_unordered_reviews`（(製品, 日報の顧客先) で1件、
    `NULLS NOT DISTINCT`）に**記録したときの行の数量**とともに残し、今の数量がそれ以下なら `GET /daily-reports/unordered` が `items` から外して `reviewed` に回す
    （`review_states()`）。**比べる数量・記録する数量はすべての期間の実績**で求める（期間の絞り込みで閉じたり開いたりしないように。記録する数量は画面から受け取らない）。
    増えたら `items` に戻して前の記録を `review` に付ける。行き先の判定は変えない。③のレスポンスを組むテストのフィクスチャには `reviewed: []`・行の `review: null` が要る
  - 行ごとに発火するクエリ（製品の類似候補）は、ミューテーション後にまとめて無効化するクエリキー（`["daily-report-names"]`）の
    **配下に置かない**。配下に置くと登録1回ごとに行数分の pg_trgm 検索が再実行される（PR #498 Copilotレビュー）
- **日報の実績の割り付けと進捗（Issue #490）**: 計算は純粋関数 `daily_report_allocator.allocate_actuals()`、DB 入出力は
  `daily_report_allocation_service`。結果（`order_process_progress` / `daily_report_unallocated_actuals`）は**差分更新せず
  テナント単位で全量を再計算し**、RPC `replace_daily_report_allocation` で丸ごと置き換える（`p_computed_at` より新しい結果が
  あれば `'stale'`、現存する受注・工程・明細に JOIN して INSERT するので計算後に消えた行で失敗しない）。書き込みは service role
  のみなので、**別名辞書の変更 API（ユーザー JWT）から同期的に再計算しない**（cron `compute-daily-report-progress` が
  `parse-daily-reports` の直後に毎回回り、次の実行で反映される）。割り付けの候補は `confirmed` / `in_progress` / `manufactured` の受注で、
  加工日が受注日（`order_date` の JST 暦日）より前の実績は充当しない（出荷済みで候補から外れた受注の実績が後の受注を完了に
  見せないため。未割当 `before_order_date` に残る）。詳細は [docs/features/daily-report-agent.md](../../docs/features/daily-report-agent.md)
  - **検査は直近のカシメの注文に付ける（Issue #823）**: 検査の実績だけは納期順ではなく、検査日以前の直近のカシメが付いた注文に先に充当する
    （`_allocate_inspection()`）。検査は製造の実績と手での引き当てを**すべて付けた後**に処理する（順を変えるとカシメの付き先が決まらない）。製造完了の注文は候補
    （`CANDIDATE_ORDER_STATUSES`）に残す。外すと次の再計算で検査が別の注文へ移り、ステータスが行き来する。候補のステータスを変えるときは
    続けて再計算しても結果が変わらないことを `test_order_manufactured.py`（integration）で見る
  - **商流（Issue #744）**: 日報の顧客先と受注の顧客が毎回違う製品は `customer_trade_flows`（製品の指定が必須）に登録し、割り付けで同じ顧客の受注の**後に**
    商流の顧客の受注へ充当する。「同じ顧客か」を見る処理を足すときは `is_trade_flow()` も見る（③は `_Context.can_allocate()`）。ただし③の `allocate_other` は
    商流でも別の顧客のまま（登録から再計算までの間に「受注を起票する」になるため）。受注に付かない実績を手元で試算するときは、
    手での引き当て（`daily_report_stock_assignments`）も渡す（渡さないと引き当て済みの受注が未着手に見える）
  - **日報で追わない工程（Issue #681）**: 検査など日報に書かない工程は工程名の単位（テナント共通）の `untracked_process_names` で設定し、
    割り付けで**進捗の行を作らない**（ガントは「計画のみ」、受注の最終工程の判定は日報で追う最後の工程になる）。
    設定する画面は日報の実績の製品の工程の比較（#716）だけで、製品の工程管理ダイアログには置かない（全製品に効く設定で、判断の材料の日報がそこにあるため。#717）。日報の名寄せの「対象外」で
    表さない（名寄せの途中の工程と区別できない）。実績が来たら未割当 `untracked_process`（工程ルートの有無より先に判定）。未割当の理由を足すときは
    Backend の `UnallocatedReason`（allocator・models）/`UnallocatedCategory`（coverage・models）、Frontend の型と `UNALLOCATED_CATEGORY_PLACEMENT`（③の理由なら Backend `UNORDERED_REASONS` と行き先の判定も）、
    `daily_report_unallocated_actuals_reason_check` の張り直しを揃える。受注詳細の「工程の進捗」は製品の工程ルートも読むので、描画するテストは
    MSW の既定ハンドラ `GET /process-routings`・`GET /untracked-process-names` に依存する
  - **ガント・受注詳細への進捗表示（Issue #491）**: ガントは表示中の受注 ID をまとめて `GET /daily-reports/order-progress` で
    1リクエスト取得し (`order_id`, `process_routing_id`) で結合する（スケジュール API には混ぜない）。遅れの基準の計画終了日時は
    **バックエンドの `planned_end_datetime`（その工程の全セグメントの `end_datetime` の最大）を使う**。ガントは表示範囲の
    セグメントしか取得しないので、フロントの手元のセグメントで求めると範囲外へ続く工程を誤って遅れにする。進捗の行が無い工程
    （割り付け対象外の受注・未計算のテナント）は遅れにしない。表示規則は `lib/daily-report-progress-utils.ts` に集約し、
    `src/gantt` には汎用の `GanttTask.progress` / `isDelayed` だけを足す（ドメイン知識を入れない）
  - **照合状況の画面（Issue #542）**: 割り付け済み・未割当・未照合の内訳は、割り付けの再計算で加工月ごとに集計して
    `daily_report_allocation_runs.coverage` に**未割当と同じ RPC で保存**し、参照時に明細を照合し直さない（辞書の変更が先に反映されて
    未割当と数字が合わなくなる）。未割当の reason は工程ルートに無い工程（`no_routing_process`）を受注の有無より先に判定する。
    `no_candidate_order` の「承認前の受注のみ／出荷済みの受注のみ／受注なし」は保存せず読み出し時に `orders` から分類する。
    加工日の無い明細は期間の絞り込みにかかわらず含める
  - **照合状況の画面構成（Issue #639。#707 でハブに再編し、カードは廃止）**: 画面はタブではなく**関心事のカード**（未割当・未照合・工程マスタ未登録＝赤・作り置き＝参考）で、
    選んだカードの詳細パネルだけを出す（他のカードの情報は出さない）。選択は URL のハッシュで持ち（`useCoverageCard()` /
    `toValidCoverageCard()`）、カードの並び・色は3色バーに合わせる。長いリストは**リストだけ**を `COVERAGE_LIST_SCROLL_CLASS` で
    スクロールさせ、見出し・フィルタ・「さらに表示」は領域の外に置く（ページ全体を縦に伸ばさない）。同じ文言を行ごとに繰り返さず、
    グループ化して見出しに1回だけ出す（作り置きは `groupStockByConsumer()`）。工程が1件も無い製品の実績は「未割当」と「工程マスタ未登録」の
    両方に数えられる（意図した重複。統合要否は本番の見え方で判断）。frontend には prettier の設定が無いので、整形が要るときは
    `npx prettier --no-semi --print-width 100 --trailing-comma all` を**変更した行のあるファイルだけ**に当てる（既定で当てると
    セミコロン等で差分が全体に広がる。既存のテストファイルは整形済みではないので当てない）
  - **作り置き（先行着手）の推定（Issue #591）**: 現場はよく出る製品を作り置きして受注に出している。受注への引き当ては
    「次の工程が始まってから」とみなし、**割り付けの規則は変えず**、純粋関数 `daily_report_stock_estimator.estimate_stock()` で
    (製品, 工程) ごとの数を推定する（正確さは求めず、現場の「違う」の指摘 `daily_report_stock_feedback` で補正する）。推定は
    割り付けの再計算で求め、**同じ RPC `replace_daily_report_allocation`（`p_stock`）で置き換える**。仕掛かりから確定済み・生産中の
    受注に割り付いた分（`AllocationResult.allocations`）を引かないと、通常の仕掛かりまで作り置きに見える。明細は良品数0（すべて不良）
    でも次の工程の消費に数えるため `processed_qty > 0` で読むので、割り付け・照合状況の集計では良品数0の明細を飛ばすこと。
    画面の呼び名は現場の呼び名に合わせる前提で `STOCK_LABEL`（`lib/daily-report-stock-utils.ts`）1か所に置く
  - **作り置きの手動の引き当て（Issue #624）**: 受注詳細で登録した `daily_report_stock_assignments` は、割り付けで**通常の充当の後に
    未割当に残った実績から**充当する（顧客・受注日・未割当の理由は問わない）。通常の割り付けより先に明細から充当すると、他の受注に
    割り付くはずの新しい明細を取ってしまい作り置きが減らない。充当は `allocations` に入れるので推定から自動で引かれる。
    日報の顧客先の誤記もこれで手当てする（明細の `customer_raw` を直す経路は作らない。シートを保存し直すと明細が丸ごと置き換わる）。
    受注詳細を描画するテストは MSW の既定ハンドラ（`GET /daily-reports/orders/:orderId/stock-assignments`）に依存する
  - **引き当て元の表示**: 引き当ては製品・工程・数しか持たないので、充当した明細（日報の表記）は再計算で
    `daily_report_stock_assignment_sources` に残す（`replace_daily_report_allocation` の `p_stock_sources`。この RPC の最新の定義は
    `20261106000000_add_daily_report_stock_assignment_sources.sql`）。登録前の候補は未割当テーブル＋明細から読み出し時に引く。
    表示は日報の表記（`product_raw` 等）で、マスタ名と並べて From/To を見比べさせる
  - **引き当てのダイアログ（Issue #673）**: 工程は工程×数量の表で選び、引き当て元（日報の表記）と引き当て先（マスタ・受注）を横に並べる。
    名称の一致は自動で判定しない。未割当の合計は明細（30件で打ち切り）を足し上げず API の `candidate_totals` を使う。ダイアログが
    工程の進捗（`GET /orders/:orderId/progress`）も読むので、描画するテストは MSW の既定ハンドラに依存する。カードの引き当ての
    「反映待ち」は `updated_at > computed_at`（`isAssignmentPending()`）で、反映待ちの間は前回の内訳を出さない。仕組みの説明は
    タブレットで開けるよう見出し横の？アイコン（クリックで開く `Popover`）に置き、ツールチップにしない。引き当てがすべて反映済みのときは
    「作り置きから引き当てる」を出さない。工程の進捗カードの案内（`StockAssignmentHint`）は #790 で廃止した（直下のカードで分かるため）

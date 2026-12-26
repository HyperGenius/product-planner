---
paths:
  - "backend/app/routers/transaction/orders/**"
  - "backend/app/services/order_*"
  - "backend/app/services/repair_order_service.py"
  - "backend/app/services/scheduling_start_service.py"
  - "backend/app/services/simulation_service.py"
  - "backend/app/repositories/**/*order*"
  - "backend/app/repositories/**/schedule_repo.py"
  - "backend/app/scheduler_logic.py"
  - "backend/__tests__/**/*order*"
  - "frontend/src/app/orders/**"
  - "frontend/src/components/orders/**"
  - "frontend/src/hooks/use-order*"
  - "frontend/src/hooks/use-sidebar-badge-counts.ts"
  - "frontend/src/components/layout/app-sidebar.tsx"
  - "frontend/src/lib/order-utils.ts"
  - "frontend/src/lib/repair-order.ts"
  - "frontend/src/types/order.ts"
  - "supabase/migrations/*order*"
---

# 受注（ステータス・修理等・確度・納期・重複・注文の画面と行操作）

- **受注ステータス (`orders.status`)**: 取り得る値は `draft` / `pending_approval` / `confirmed` /
  `in_progress`（生産中）/ `manufactured`（製造完了）/ `shipped` / `completed` / `canceled`。遷移バリデーションは
  `services/order_status_service.py` の `ORDER_STATUS_TRANSITIONS`。`in_progress` は着手日
  （`scheduling_start_date` → 無ければ最早工程の `production_schedules.start_datetime`）の到来で
  cron が `confirmed ⇄ in_progress` を自動遷移させる（`GET /api/cron/advance-order-status`、
  Issue #400）。フロントの取り得る値は `frontend/src/types/order.ts` の `Order["status"]` と
  `order-utils.ts`（ラベル／バッジ／タブ）を同時に更新する。`draft → shipped` は遷移表に無く、
  専用エンドポイントだけが例外的に行う（納期超過の一括 `ship-overdue-drafts`、Issue #367 ／ 社長が個別に行う
  工程未入力の下書き `POST /orders/{id}/ship-without-routing`＝暫定の例外処理で承認ログ
  `ship_without_routing` を残す、Issue #547）。`order_approval_log.action` を足すときは CHECK 制約の張り直しに加え、
  Backend の `OrderApprovalLogResponse.action`・CSV ラベル（`approval_logs.py`）と Frontend の
  `OrderApprovalLog["action"]`・承認ログ画面のラベルも更新する。詳細は
  [docs/features/order-status-workflow.md](../../docs/features/order-status-workflow.md)
- **製造完了（`manufactured`、Issue #823）**: 日報の割り付けの再計算が RPC `apply_manufactured_orders` で `in_progress` ⇄ `manufactured` を動かす**推定**。
  日付は `manufactured_on`（外観検査の最後の実績日。送品日ではない）。ステータスの集合を書くときは「作業が残っている」（`IN_PRODUCTION_STATUSES`、
  納期の遅れ・残作業・設備の予定）と「未送品」（`UNSHIPPED_STATUSES`、送品の消し込み・突合・注文書の再送からの保護）を分け、製造完了は後者にだけ入れる。
  人の修正は `order_manufactured_corrections` に残して再計算で毎回読む（ステータスだけを直しても次の再計算で戻る）。ステータスを変える処理を足すときは
  この記録も合わせて書く。手動の製造完了・検査の後に梱包がある製品の扱いは未決
- **修理注文（`orders.order_type='repair'`、Issue #493）**: 製品・工程・設備を持たない受注で、`product_id` /
  `quantity` / `extracted_product_name` は NULL（CHECK `orders_repair_without_product`）。実施開始日＝`scheduling_start_date`、
  承認前の完了予定日＝`simulated_deadline` を受注担当者が手入力し、承認で `confirmed_deadline` へコピーする
  （`schedule_order()` を呼ばず `production_schedules` も作らない）。受注を扱う処理で「`product_id` が NULL ＝製品未照合」と
  判定している箇所は、修理を先に `repair_order_service.is_repair_order()` で分岐させる（承認依頼・承認・シミュ・
  `has_no_routings`・分割で対応済み）。修理の `is_scheduled` は「実施開始日と完了予定日が両方入っている」に合わせて
  起票・PATCH のたびに書き直す（一覧の「シミュ済」タブ・承認依頼ボタンが draft の `is_scheduled` で判定するため）。
  `order_type` は作成後に変えないので `OrderUpdate` に入れない（例外は生産の draft → 修理等の専用操作
  `POST /orders/{id}/convert-to-repair`だけ。`status`/`order_type` を条件にした UPDATE で書き、承認ログ `convert_to_repair` を残す。Issue #568）。PDF 取り込みは `upsert_order_by_dedupe_key` を通さず
  直接 INSERT し、部分 UNIQUE `orders_repair_customer_order_no_key` の 23505 で再受信をスキップする。
  詳細は [docs/features/repair-orders.md](../../docs/features/repair-orders.md)
- **修理等の注文の画面（Issue #494）**: 修理のほかメンテナンス・洗浄など製品を持たない作業依頼も `order_type='repair'` にまとめ、
  画面では「修理等」と呼ぶ（`ORDER_TYPE_LABELS`）。受注の品名を出す箇所は `getProductName(order.product_id, ...)` ではなく
  `getOrderProductName(order, products)` / `getOrderProductDisplayParts()` を使う（修理等は `work_description` の先頭行を件名に出す。
  直接渡すと「不明」になる）。一覧の種別は `?type=`（`toValidOrderTypeFilter()` で生産にクランプ、`STATUS_TABS` には足さない）、
  詳細は別コンポーネント `RepairOrderDetail`、編集は `RepairOrderEditDialog`。修理等にシミュレーション系の操作を出さない
  （一括シミュレーションはスキップ）。詳細は [docs/features/repair-orders.md](../../docs/features/repair-orders.md)
- **顧客側の確度 (`orders.customer_certainty`)**: `confirmed` / `forecast` / `forecast_tentative` / NULL。
  確度を判定できない取り込み（PDFテキスト抽出失敗・抽出値が許容値外等）は `forecast_tentative`（内々示）へ
  フォールバックせず **NULL（確度不明）** で保存する（内々示と誤認させるため。Issue #474）。NULL は
  `upsert_order_by_dedupe_key` で「新規 NULL は既存 draft を上書きしない（`skipped_downgrade`）／既存 NULL は
  確度判明時に上書きされる」、`_mark_superseded_orders` では supersede 対象外。表示は受注詳細で「－」、
  一覧ではバッジ無し
- **送品日時 `orders.shipped_at`** は `status` が `shipped` / `completed` になったときにトリガー `trg_set_order_shipped_at` が書く。
  送品の経路を足してもアプリから書かない
- **受注の納期フィールド**: `orders` には完成見込み日が2本ある。`confirmed_deadline`（承認確定時＝`dry_run=False` に書き込み）と `simulated_deadline`（`POST /orders/{id}/simulate` ＝ `dry_run=True` に書き込み、承認前の「シミュ納期」表示用。Issue #394）。両者は `deadline_from_schedules()`（`services/order_simulation_service.py`）で同一ロジック（最終工程終了日時 → date）で算出する。`PATCH /orders/{id}` で `product_id` / `quantity` / `deadline_date` / `scheduling_start_date` が変わると `simulated_deadline` と `is_scheduled` はクリアされる（`reject` / `withdraw` は据え置き）。詳細は [docs/features/simulation-engine.md](../../docs/features/simulation-engine.md)
  - 既存受注のシミュ実行＋永続化は `simulate_and_persist()`（同サービス）に集約し、手動シミュ `POST /orders/{id}/simulate` と cron 自動起票（`auto_simulate_intake_order()`）で共有する（Issue #477）。`schedule_order` をテストで差し替えるときは**このサービスモジュール**を `monkeypatch` する（ルーター側には名前が無い）
  - シミュの工程スケジュールは dry_run なので `production_schedules` に残らない。受注詳細で再表示するため、`simulate_and_persist()` が整形済みレスポンスを `order_simulation_results`（1受注1行）に保存し、`GET /orders/{id}/simulation` が**受注が `is_scheduled` かつ `simulated_deadline` ありのときだけ**返す（シミュ納期の無効化で行を消さずに寿命をそろえる）。`orders` の列にしないのは一覧が `select("*")` のため。テストでは工程名・設備名の参照も同じモッククライアントの `select().eq()` を通るので、受注の SELECT の検証は `call_args_list[0]` で見る
  - 作業開始日（`scheduling_start_date`）が未設定ならシミュ時に **JST の翌日**（`default_scheduling_start_date()`）を補完・保存し、`scheduling_start_date_auto=true` を立てる。手動設定（`PATCH` で `scheduling_start_date` を送る）で false に戻る。承認（`_confirm_single_order()`）は **auto=true かつ過去日のときだけ**承認日 JST の翌日へ繰り上げる（手動の過去日＝Issue #372 の救済は据え置く）。作業開始日を書き込む新しい経路を足すときは、このフラグを自動／手動のどちらにするか必ず決める
- **受注の重複（UNIQUE 衝突）ハンドリング**: `orders` には UNIQUE が2本ある。`orders_dedupe_key`（`(tenant_id, customer_id, product_id, deadline_date)`）と `orders_tenant_id_order_number_idx`（`(tenant_id, order_number)` の部分 UNIQUE。`order_number IS NOT NULL` のみ）。加えて `product_id IS NULL` 用の部分 UNIQUE `orders_dedupe_key_unmatched_product`（`(tenant_id, customer_id, deadline_date, extracted_product_name)`）。編集ダイアログはどの列も変更できるため、重複時はどの制約に当たったかを判別する必要がある。`BaseRepository.update()` は Postgres の unique_violation（`23505`）を `DuplicateRecordError`（`.constraint` に生の例外文言＝制約名を保持）へ変換する（`create()` は歴史的経緯で `ValueError` を投げるが、`update()` はルーターで 409 に正規化しやすいよう専用例外）。ルーター（`update_order` 等）は `DuplicateRecordError.constraint` に `order_number` が含まれるかで振り分け、**409 Conflict** ＋ 構造化 detail（`{"error": "duplicate_order" | "duplicate_order_number", "message": <固定文言>, "conflicting_order"?: {...}}`）を返す。**レスポンスに生の DB 制約名・例外文言を載せない**（cron エラー規約と同方針）。4 経路（`PATCH /orders/{id}` / `POST /orders` / `POST /orders/email-intake` / `POST /orders/{id}/split`）共通で `_duplicate_order_conflict_exception()`（`routers/transaction/orders/_shared.py`）が 409 化・衝突先レコード（`conflicting_order`）の付与を行う（`email-intake` のみ明細単位のため `line_item_index` も付与）。Issue #415 は PR1（`update` 経路の 409 化）→ PR2（4経路共通の 409 構造化・`conflicting_order` 付与）→ PR3（フロントの通知モーダル）で完了。
  - フロント: `ApiError`（`api-client.ts`）は `errorCode`（`detail.error`）に加え `conflictingOrder` / `lineItemIndex` の getter を持つ。**バックエンドが返す `detail` の中身は「別サービス（API）からの外部入力」として扱い、`as` で無検証キャストしない**（Copilot レビュー指摘。PR #432）。`conflictingOrder` は `id: number` / `status: string` を、`lineItemIndex` は整数の `number` であることを確認してから返し、不正な形なら `undefined`（呼び出し側は固定文言のみ表示にフォールバック）。`duplicate_order`（衝突先あり）は共通コンポーネント `DuplicateOrderDialog`（`components/orders/duplicate-order-dialog.tsx`）へ、`duplicate_order_number`（衝突先なし）は従来通りトーストへ振り分ける。4 呼び出し元（`EditOrderDialog` / `SplitOrderDialog` / `orders/new/page.tsx` の起票・確定・メール起票）はこの振り分けパターンを踏襲すること
  - 詳細は [docs/features/order-management-ui-design.md](../../docs/features/order-management-ui-design.md)
- **注文の行操作・一括操作（Issue #554）**: 注文を並べる画面は、行操作を `useOrderActions()` ＋ `OrderActionDialogs`、
  一括操作を `useOrderBulkActions()` ＋ `OrderBulkActionDialogs`、表の外枠を `OrdersTable` で組み、行には
  `getRowProps(order)` を展開して渡す。画面ごとに出す操作は `OrderTableRow` の `visibleActions` で絞り、ページ側のフックに
  mutation・確認ダイアログの state を書き足さない（`use-orders-page.ts` は URL の状態・絞り込み・ページングだけ）。
  操作を足すときは `OrderRowAction` に値を足し、行の表示条件・`getRowProps()`・`OrderActionDialogs` を揃えて更新する
  - 画面固有の操作（リンク等）は `OrderRowAction` に足さず `OrderTableRow` の `leadingActions` に渡す。1画面に表を複数並べるときは
    `OrdersTable` の `totalCount` / `pageSize` を省略する（ページは URL の `?page=` 1つなので、表ごとにページングすると連動する）。
    全選択は表ごとに `useOrderBulkActions()` の `getSelectAllState()` / `handleToggleSelectAllOf()` を使う（起票の確認、Issue #555）
  - 列が注文一覧と違う画面は専用の行コンポーネントを作り、props の型に `OrderRowActionProps` / `OrderRowBulkProps` を使って
    `getRowProps()` をそのまま展開する（前例は「承認」画面の `ApprovalOrderRow`、Issue #556）。承認・差し戻し・取り下げの可否は
    行で条件を書かず `canApproveOrder()` / `canRejectOrder()` / `canWithdrawApproval()`（`order-utils.ts`）を使い、注文一覧と揃える
  - サイドバーの件数バッジは `SubMenuItem.badge`（`{ key: SidebarBadgeKey, roles }`）で、件数は `useSidebarBadgeCounts()` に集約する。
    バッジを出さないロールで注文を取得しないよう、取得は `useOrders({ enabled })` で必要なときだけにする（Epic #553）。
    注文以外のデータ（日報の進捗等）が要るバッジは、画面と同じフックで取ってクエリキーを揃え（「送品の消し込み」は
    `useShippingRows()`）、取得が終わるまでは件数を返さない（途中の件数が一瞬出る。Issue #557）
  - **一括操作は1件ずつ API を呼ぶ（Issue #653）**: 一括シミュ・承認依頼・承認は、全件を1リクエストで処理して最後に返す API（旧 `approve-bulk`）にしない。
    全件終わるまで画面が変わらず、承認者が動作しているか分からない。`useOrderBulkActions()` が注文ごとに単体 API（`/simulate`・`/request-approval`・`/confirm`）を
    `for` で呼び、`bulkProgress`（`{label, done, total}`）を更新して `BulkActionBar` に「n / m件」で出す。新しい一括操作もこの形にそろえ、
    ループの開始で `setBulkProgress`、1件ごとに `advanceProgress()`、終了で `null` に戻す。ループはブラウザの JS で回るので、
    タブを閉じる・リロードすると残りは処理されない（1件ごとに確定済みなので半端な状態は残らない。アプリ内の画面遷移では止まらない）。
    これは `useBulkLeaveGuard(bulkProgress)` が `beforeunload` の確認と、`pagehide` で残す印による次回表示時の toast で知らせる
    （離脱の瞬間にはページが消えるので toast は出せない）。印は localStorage の外部入力として形を検証してから使う。
    `approve-bulk` API・`useApproveOrdersBulk()` は残っているが画面からは呼ばない
  - 「送品の消し込み」（Issue #557）の納期の基準は**希望納期 → 無ければ完成見込み**（`getShippingDeadline()`）で、
    完成見込みを基準にする現場ダッシュボードとは意図的に違う。送品は弥生が正なので、候補を示すだけで自動では送品済みにせず、
    一括の送品も作らない。送品の権限は `canShipOrder()`（`order-utils.ts`）で注文一覧と共有する
  - 送品などで対象の集合が変わる一覧は、集合（ID 配列）をキーに持つ補助クエリが新規クエリ扱いになって `isLoading` が true に戻り、
    表全体がスケルトンになる（Issue #649）。画面全体の `isLoading` に含めるクエリは `placeholderData: keepPreviousData`
    （`useOrderProgressList(ids, { keepPrevious: true })`）で直前の結果を残す。行操作のトーストに出す注文番号は
    `order.order_no ?? order.id`（一覧の表示と同じ。`?? ""` だと `order_no` が NULL の注文で「」が空になる）
- **すべての注文（`/orders`）のフィルタ／バッジ（Issue #558）**: `/orders` は全件の検索・履歴だけを担い、作業の入口は
  「起票の確認」「承認」「送品の消し込み」に置く。**作業ボタン・一括操作・通知カード・ロール依存のタブをここへ戻さない**
  （行は `visibleActions={["view"]}` ＋ `showActionColumns={false}` で、行クリックの確認モーダルだけを全ステータスで開く）。
  `frontend/src/lib/order-utils.ts` の `STATUS_TABS` は **`orders.status` の値だけ**（`StatusFilter = "" | Order["status"]`、#215）で、
  既定は「すべて」。シミュ済みの下書きは「下書き」タブに含める。「情報不足」「工程未入力」など `orders.status` と直交する概念は
  タブを増やさず、一覧行のバッジ（`order-table-row.tsx`）と「起票の確認」の区分（`getIntakeCategory()`）で認知させる。
  廃止した `?status=` の値（`simulated` → 下書き、`action_required` / `incomplete` → すべて）は `toValidStatusFilter()` で寄せる。
  「工程未入力・起票不可」（`has_no_routings`）判定は `isNoRoutingOrder()` に集約し、受注詳細（`orders/[id]/page.tsx` の
  `hasNoRouting`）と条件を揃える。詳細は [docs/features/order-management-ui-design.md](../../docs/features/order-management-ui-design.md) /
  [docs/features/process-routing-confirmation.md](../../docs/features/process-routing-confirmation.md)
- **起票の確認の区分（Issue #654）**: 区分は注文データの欠けた項目ではなく**「誰の番で、次に何をするか」**（差し戻し・製品を選ぶ・顧客を選ぶ・納期を入力する・
  承認依頼を送る・工程の登録待ち）で分ける。シミュの有無のようなシステムの内部手順を区分にしない。色の意味は「受注担当の番」と
  「他の人の作業待ち」（`INTAKE_CATEGORY_META.waiting`、グレー）の2つだけで、区分ごとの色を足さない。待ちの区分には受注担当向けの
  操作を出さず、作業の単位（工程なら製品）でまとめる。カードで選んだ区分の一覧だけを出し、選択は URL ハッシュ（`useLocationHash()`、
  照合状況と共有）で持つ。注文の表の行の間に見出し行を挟むときは `colSpan={ORDER_TABLE_COLUMN_COUNT}`（`orders-table.tsx`。列を増減したら合わせる）
  欠けた入力は操作ごとの区分（製品を選ぶ → 顧客を選ぶ → 納期を入力する、Issue #756）に分け、1件は最初に当たった区分にだけ出す。判定は
  差し戻し → 製品（数量含む。`has_no_routings` は製品未選択でも true なので工程より先）→ 工程の登録待ち → 顧客 → 納期で、工程が無い下書きは顧客・納期が
  欠けていても工程の登録待ちにだけ出す。区分を足し引きするときは `getIntakeCategory()` の判定順・`INTAKE_CATEGORIES`（カード順）・
  `INTAKE_CATEGORY_CONFIG`（行の操作）をそろえて直す
- **シミュレーション結果の見返し・納期超過の工程（Issue #801）**: 一括シミュレーションのサマリーは納期不可の行に超過日数と最初の工程を出し、行の中で工程を展開する（シートを重ねない）。行の［結果を見る］（`OrderRowAction` の `view_simulation`）は保存済みの結果から `SimulationSideSheet` を開く。超過の判定は `simulationOverrun()`（工程の終了日と希望納期の暦日の比較）の1か所。詳細は [docs/features/approval-workflow.md](../../docs/features/approval-workflow.md)
- **設備の空きを見るとき（Issue #811）**: `production_schedules` の行は送品後・工程の完了後もガントの比較用に残るので、行がある＝設備が使用中ではない。
  設備の空き・重なりを求める取得を足すときは、`schedule_repo.py` の `NON_OCCUPYING_ORDER_STATUSES` と `fetch_completed_processes()` で除く
  （予定の行は削除しない）。詳細は [docs/features/simulation-engine.md](../../docs/features/simulation-engine.md)

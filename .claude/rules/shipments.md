---
paths:
  - "backend/app/**/*shipment*"
  - "backend/app/routers/agent/**"
  - "backend/__tests__/**/*shipment*"
  - "frontend/src/**/*shipment*"
  - "frontend/src/**/*shipping*"
  - "frontend/src/app/orders/shipping/**"
  - "frontend/src/app/orders/shipment-*/**"
  - "frontend/src/components/orders/shipping/**"
  - "frontend/src/components/shipment-names/**"
  - "frontend/src/lib/order-prefill-utils.ts"
  - "frontend/src/app/orders/new/**"
  - "frontend/e2e/shipping-*"
  - "supabase/functions/agent-gateway/**"
  - "supabase/migrations/*shipment*"
  - "tools/daily-report-agent/**"
---

# 送品の消し込み（弥生の取り込み・名寄せ・突合・ハブ）

- **弥生販売の売上伝票 CSV の取り込み（Issue #662）**: 送品の正典は弥生販売（インストール型。API は無く連携は伝票の CSV エクスポート）。
  事務PC（経理データあり）には**何も入れず**、共有フォルダへ書き出された CSV を既存のエージェント端末が回収する
  （`DailyReportAgent.ps1` の `targets` に `kind: shipment_files`。`kind` で送り先が決まり、任意のエンドポイントは指定させない。
  `targets` が無い従来の `target_folders` は日報1つとして動く）。エージェントは**形式を知らず生ファイルを送るだけ**で、解析は
  サーバー側（形式が分かってから足す）。予備として事務PCのブラウザからアップロードする経路（`POST /shipment-files`）があり、こちらは
  **ユーザー JWT で書く**（service role は使わない。Storage・テーブルのポリシーは `is_tenant_member()`）。raw body の検証は日報と共通の
  `routers/agent/_upload.py`。**エージェント向けの API パスを足したら `agent-gateway` の `ALLOWED_PATHS` にも足し、マージ後に
  `supabase functions deploy agent-gateway --no-verify-jwt` で再デプロイする**（漏れると本番のエージェントだけ 404）。
  送品は不定期なので「N日更新が無い」警告は出さず最終取り込み日時を見せる。送品は**自動で送品済みにしない**（#557）。
  jsdom の `File` は `arrayBuffer()` が無く、`fetch` の body に渡すと `[object File]` に文字列化されるので、フックでは
  `await file.arrayBuffer()` を送り、テストではそのファイルだけ `File.prototype.arrayBuffer` を補う。詳細は
  [docs/features/shipment-file-import.md](../../docs/features/shipment-file-import.md)
  - **解析・名寄せ・突合（Issue #667）**: 実物は帳票「得意先別売上明細表」の `.xlsx`。伝票番号も行番号も冪等キーにならないので、明細
    （`shipment_entries`）は**ファイルの期間の日ごとに最新のファイルの中身へ置き換える**（RPC `replace_shipment_entries`、日ごとの載っている
    ファイルは `shipment_coverage`）。照合・突合は保存せず参照のたびに求める（純粋関数 `shipment_matcher.py`、DB は `shipment_matching_service.py`）。
    **弥生の商品コードは `products.code`（図番）と一致しない**ので、製品は (得意先, 商品コード) の辞書 → 品名の図番 → `parse_product_spec()` の順で、
    自動は**得意先の顧客の受注にある製品に絞って一意のときだけ**。得意先 → 顧客は**1対多**（商流で請求先≠注文元）で、**受注の顧客は書き換えない**。
    突合は送品の候補（`yayoi_shipped`）を出すだけで**送品済みにしない**。突合の候補には**送品済みにした受注も残す**（未送品だけにすると「送品済みにする」を押した時点で明細が `no_order` に変わる。手がかりの無い明細は送品日の7日後までの売上だけ。#680）ので、候補の受注を絞る条件を変えるときは送品済みにする前後で結果が変わらないかをテストで見る。辞書の FK は CASCADE で、顧客・製品の統合 RPC の付け替え対象に入れていない。
    書き込めるロールは Backend / Frontend の `SHIPMENT_NAME_EDITOR_ROLES` を揃える。送品の消し込みを描画するテストは MSW の既定ハンドラ
    `GET /shipments/order-matches` に依存する。`daily_report_name_matcher` を単独のテストファイルで import すると既存の循環 import で落ちる
    （`unit/` をまとめて流せば通る。CI と同じ）
  - **送品の消し込みの「要確認」（Issue #682）**: 受注に当たらない明細は `GET /shipments/unmatched-entries`（純粋関数 `group_unmatched_entries()`）で、
    突合は**全件の明細で行い、まとめるときだけ期間で絞る**（期間で先に絞ると他の受注と候補が重なるかの判定が変わる）。期間の基準は今日ではなく
    取り込んだ明細の最新の売上日。`limit` は原因ごと。画面の構成は #692 のハブ（下記）。原因の見出しに直す画面へのリンクを1回だけ置き、行に繰り返さない。弥生の名寄せは
    `#products` / `#customers` で開くとその種別のタブを出す（行き帰りは #694、下記）。送品の消し込みを描画するテストは
    MSW の既定ハンドラ `GET /shipments/unmatched-entries` に依存する
  - **製造完了の注文（Issue #823）**: `manufactured` は未送品なので、突合の候補（`OPEN_ORDER_STATUSES`）・送品の消し込み（`isShippingTarget()`）に含める。
    日報の参考（`REVIEW_ORDER_STATUSES`）には含めない（検査が受注数量に達しており日報の漏れではない）。逆向きに、突合で受注数量の送品が確かめられた注文の
    送品日を割り付けが読む（`fetch_fully_shipped_dates()`。送品日より後の検査を付けない）ので、突合の規則を変えると製造完了の推定も変わる
  - **日報の進捗が追いついていない受注（Issue #683）**: `GET /shipments/order-reviews`（純粋関数 `shipment_review.review_orders()`）。原因は保存せず
    参照のたびに求める。比べるのは**日報で追う最後の工程**（#681 の日報で追わない工程を除く）の良品数で、工程がすべて追わない工程の製品は対象外。
    未割当を見る期間は受注日以降だが、`before_order_date`（作り置き）だけは受注日より前にしか無いので `STOCK_EXPIRY_MONTHS` 遡る（受注日で切ると
    作り置きの原因が出なくなる）。`order_process_progress` には `id` 列が無い（主キーは (order_id, process_routing_id)）ので `fetch_all_rows()` の
    `.order()` は主キーで並べる。画面ではハブの「参考」（#692）。送品の消し込みを
    描画するテストは MSW の既定ハンドラ `GET /shipments/order-reviews` に依存する
  - **送品の消し込みの分類（Issue #691、Epic #690）**: 注文・弥生の明細は ①送品済みにする・②出荷を確かめる・③受注を起票する・前提・対象外の
    **どれか1か所にだけ**置く。振り分けは純粋関数 `classifyShippingWorklist()`（`lib/shipping-worklist-utils.ts`）で、ハブの件数と各ページの行は
    必ずこの結果から出す（別々に数えない）。行き先・見出し・単位は同ファイルの定数1か所。判定や突合の状態を足すときは行き先を1つに決め、
    テストの `expectEachPlacedOnce()` が通ることを確かめる。`ambiguous` は前提（直さないと①に進めない）、日報の参考は振り分けず行の印として重ね、
    サイドバーのバッジは①の件数だけにする。分類ルール表は [docs/features/shipment-file-import.md](../../docs/features/shipment-file-import.md#送品の消し込みの分類issue-691epic-690)
  - **送品の消し込みのハブ（Issue #692）**: `/orders/shipping` は前提バナー＋作業キュー（①②、付随の③、参考の日報）で、件数も一覧の行も
    `useShippingRows()` が返す `classifyShippingWorklist()` の結果から出す（バッジは同じフックに弥生の明細・日報の参考を渡さずに呼ぶので、①の件数は画面と一致する。②③・前提・日報はバッジに数えない。Epic #679）。
    各作業の一覧は専用のページ `/orders/shipping/{ship,confirm,register,ambiguous,daily-reports}`（#693）で、外枠は `ShippingPageLayout`（戻り先・件数付きの見出し・
    `ShippingHelp`・データの鮮度）。件数は `useOrdersShipping().counts` をハブとページで共有し、ページの行数と一致させる。#692 の暫定のハッシュ（`#ship` 等）・
    #682 の `#candidates` でハブを開いたらそのページへ `router.replace` する（`shippingPageFromLegacyHash()`）。**②では「送品済みにする」を出さない**（弥生を正とする。
    ①②は行を分け、②の `ConfirmOrderRow` には操作の列が無い）。②で弥生に未計上かつ納期が最新の売上日より後の注文は「取り込み待ち」として後ろへ回す
    （`orderConfirmRows()`。並べ替えだけで行数は変えない）。テストのフィクスチャは `test-utils/shipping.ts`、画面に出さない語は `FORBIDDEN_UI_TEXT`。取得中は件数を「－」、失敗は「取得できませんでした」にし、途中の件数を出さない。画面の文言は UI文言ガイドライン（ルートの `CLAUDE.md`「UI文言」）の見本で、
    判定条件・原因の説明・状態の移り変わりは見出しの横の「?」（`ShippingHelp`、共通部品 `PageHelp` を `ListPageLayout` の `help` に渡す）に置く
    （ページのテストが全一覧の本文に内部語・否定形の説明が無いことを検査している）。2列にするかは画面の幅ではなく本文の幅で決める
    （`@container` ＋ `@[80rem]:`。`lg:` だとサイドバーを開いたタブレットで表が画面の外へはみ出す）
  - **名寄せ・受注作成との行き帰り（Issue #694）**: ハブの前提バナーは `shipmentNamesHref(kind, { fromShipping: true })`（`?from=shipping#customers`）で名寄せを開き、
    名寄せの画面は `isFromShipping()` のときだけ期間を「直近60日」（ハブと同じ `GET /shipments/unmatched-entries` の `since`）で開く。
    `/orders/new` は `parseNewOrderPrefill()`（`lib/order-prefill-utils.ts`）で検証したクエリだけを初期値にし（1以上の整数・実在する `YYYY-MM-DD`）、作成後の戻り先は
    `NEW_ORDER_RETURN_PATHS` のキーだけを受け取る（任意の URL へ移らない。戻り先を足すときはここに足す）。③の初期値は `newOrderHrefForUnmatchedGroup()` で1つに決まる値だけ。
    **受注を変えるミューテーションを足すときは `invalidateOrdersAndShipments()`（`hooks/use-orders.ts`）で `["shipments"]` も無効化する**（突合は受注から都度求めるので、
    無効化しないと戻ったハブ・③が staleTime の間古い件数のまま）。ハブの前回からの件数の変化は sessionStorage（`useShippingCountChanges()`）で、前回の値は
    開いたときに1回だけ読む。`/orders/new`・名寄せの画面を描画するテストは `next/navigation` のモックに `useSearchParams` が要る。sessionStorage が使えないときの
    テストは `vi.spyOn(window, "sessionStorage", "get")` で投げさせる（`Storage.prototype` を差し替えると localStorage まで壊れて画面が描画されない）
  - **弥生の取り込み・名寄せはハブの配下（Issue #737）**: `/orders/shipping/import`・`/orders/shipping/names` に置き、サイドメニューには出さない（「送品の消し込み」1項目。
    配下のページでも選択中になる）。入口はハブの「弥生のデータ」（`ShippingDataLinks`）で、今までメニューを出していたロール（`SHIPMENT_FILE_UPLOAD_ROLES` /
    `SHIPMENT_NAME_EDITOR_ROLES`）にだけ出す。両ページはハブへ戻るリンクを常に出し、仕組みの説明は `shipment-data-help.tsx` のヘルプに置く。URL は作業のページ
    （`shippingPageHref()`）と分けて `SHIPMENT_IMPORT_HREF` / `SHIPMENT_NAMES_HREF`（`lib/shipment-utils.ts`）で持ち、`classifyShippingWorklist()` に入れない。
    旧 URL は `LegacyShipmentRedirect` がクエリ・ハッシュを保って移す（ハッシュはエフェクトの中で `window.location` から読む）

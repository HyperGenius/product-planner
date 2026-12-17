# 内示（Epic #721）

注文書の内示・内々示を、受注（`orders`）とは別の「内示」（`forecasts`）として起票し、画面で確かめて直せるようにする。

- 起票・注文書からの反映（Issue #726）: [pdf-order-parsing.md の「内示（`forecasts`）への反映」](pdf-order-parsing.md#内示forecastsへの反映issue-726epic-721)
- 画面（Issue #728）: このページ
- 受注との結び付け・受注済み数量（Issue #730）: このページの「[受注との結び付け](#受注との結び付けissue-730)」
- 日報の実績への表示: Epic #721 の後続の Issue

## 画面（Issue #728）

受注管理のサブメニュー「内示」。見るのはテナントの全員、直せるのは受注担当・社長・プラットフォーム管理者
（弥生の名寄せ・送品の消し込みと同じ事務担当者。Backend `FORECAST_EDITOR_ROLES`・RPC `require_forecast_editor()`・
Frontend `FORECAST_EDITOR_ROLES` を揃える）。

### 一覧 `/orders/forecasts`

- 列: 期間・顧客・製品（未照合なら注文書の品名と「製品が未登録」）・確度・数量・受注済み（#730。結び付いた受注があるときだけ数量と「一部受注」／「受注済み」）・希望納期。並びは期間の早い順 → 顧客 → 製品（API で並べる）
- 表示の切り替え（`filterForecasts()`）: 今月以降（既定。期間の分からない内示も含む）・過去（期間の最後の月が今月より前、JST）・取り消し
- 手で直した内示に、直した後に届いた注文書の値（`pending_document`）があれば、数量の下に「注文書 n」を並べる
- 外枠は `ListPageLayout` / `ScrollTable`、仕組みの説明は `ForecastHelp`（見出しの横の「?」）

### 詳細 `/orders/forecasts/[id]`

- 内示の値、反映した注文書（受信日時・ファイル名・その注文書での数量。PDF は署名付き URL）、履歴（新しい順）
- 操作（直せるロールだけに出す）
  - **受注にする**: `buildNewOrderHref()` で顧客・製品・数量・希望納期・内示の ID（`forecast_id`）を初期値にして `/orders/new` を開く。戻り先 `/orders/forecasts` は
    `NEW_ORDER_RETURN_PATHS` に登録済み。作った受注は作成直後に `POST /forecasts/{id}/links`（`method: created_from_forecast`）でこの内示に結び付ける（#730）
  - **数量・希望納期を直す**: 両方の値を送る（空欄は null）。直した内示は以後の注文書で更新されない
  - **注文書の値で直す**: 直した後に届いた注文書の値を初期値にして同じダイアログを開く（保存するまで変わらない）
  - **取り消す・取り消しを解除する**: 確認ダイアログで完了を待って閉じる。取り消した内示は受注にする・直すを出さない

## 受注との結び付け（Issue #730）

正式な注文（受注）を内示に結び付け、受注済み数量・状態を出す。結び付けは `forecast_order_links` に行として残し、受注済み数量・状態は
保存せず参照のたびに求める（`forecast_service.ordered_summary()`）。

### 自動の結び付け（`20261115000000_add_forecast_order_links.sql`）

- 判定は受注・内示のトリガー（SQL 関数 `forecast_auto_link_order()` / `forecast_auto_link_forecast()`）で行う。受注を作る・変える経路が多く、
  取り込み（`upsert_order_by_dedupe_key`）・統合（`merge_products` / `merge_customers`）・顧客不明の紐づけ（`link_customer_to_unknown_orders`）は
  RPC の中で受注を書くので、Python のサービスを各経路から呼ぶと漏れるため
  - `orders` の AFTER INSERT（生産・製品あり）と AFTER UPDATE OF 顧客・製品・希望納期・種別・確度・状態（取り消しの出入りだけ。cron の
    `confirmed ⇄ in_progress` では動かない）。内示の無いテナントでは何もしない
  - `forecasts` の AFTER INSERT（注文書から作った）と取り消しの解除。結び付いていない受注のうち、この内示が唯一の候補のものを結び付ける
- 条件（`forecast_order_key_matches()` / `forecast_order_is_linkable()`）: 生産の受注で、顧客・製品・希望納期があり、取り消しておらず、確度が
  内示・内々示でない（#676 より前に内示を受注として起票した残り）。内示は取り消しておらず、顧客・製品（`product_id`）が同じで、期間があり、
  受注の希望納期の月が期間（開始月〜終了月）に入る。当てはまる内示が**1件だけ**のとき結び付ける（規則 `customer_product_period`）
- 受注1件は内示1件まで（`forecast_order_links_active_order_key`、外した行を除く部分 UNIQUE）。1件の内示には複数の受注が結び付く
- 自動で結び付いた受注が条件に合わなくなったら外して判定し直す（`unlink_reason = 'order_changed'`）。手で結び付けた受注はそのまま。
  結び付いた受注を取り消しても外さない（受注済み数量に数えないだけ）
- 手で外した組み合わせ（`unlink_reason = 'manual'`）は以後の自動の判定で結び付け直さない
- 製品・顧客の統合で受注の顧客・製品が変わると、統合元の内示（製品・顧客が SET NULL になる）とは条件が合わなくなり自動の結び付けは外れる
- 既存の受注はマイグレーションで同じ条件で結び付けた

### 手での結び付け・外し

- RPC `link_forecast_order(p_tenant_id, p_forecast_id, p_order_id, p_method)`: `p_method` は `manual` / `created_from_forecast`。
  別の内示に結び付いている受注は P0001（API は 409 `order_linked_to_another_forecast`）。ただし `created_from_forecast` で、既存の結び付けが
  自動なら外して（`replaced`）結び付け直す。修理等の受注は 22023（422）
- RPC `unlink_forecast_order(p_tenant_id, p_forecast_id, p_order_id)`
- どちらも SECURITY DEFINER で `require_forecast_editor()` を呼ぶ。`forecast_order_links` に INSERT・UPDATE のポリシーは作らない（#728 と同じ）
- 結び付け・外しは `forecast_events` に `linked`（after: 受注 ID・方法・規則）・`unlinked`（before: 受注 ID・方法、after: 理由）を残す

### 画面

- 一覧に「受注済み」列、詳細の「受注」カードに結び付いた受注（注文番号・状態・数量・希望納期・結び付けの方法、外す）と結び付いていない受注
  （同じ顧客・製品で取り消していない生産の受注。製品が未登録の内示は希望納期が期間に入る同じ顧客の受注。期間に入る受注を先に、30件まで。
  `rank_candidate_orders()`）。取り消した内示には結び付いていない受注を出さない
- 受注を変えるミューテーションは `invalidateOrdersAndShipments()` で `["forecasts"]` も無効化する（受注済み数量が受注から決まるため）

## 日報の実績に並べる（Issue #732）

日報の実績のハブの「④ 受注を起票するか作り置きにするか決める」と「作り置き（推定）」（同じ作り置きのページ）に、その製品のまだ受注になっていない内示（未受注・一部受注）を印として並べ、
内示の詳細へ移れるようにした。判定はこの画面と同じ `forecast_service` の関数（`ordered_summary()` / `is_past_forecast()`）で行う。
詳細は [daily-report-hub.md](daily-report-hub.md) の「③・作り置きに並べる内示」。

## API

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/forecasts` | 一覧（顧客名・製品名・`pending_document`・`is_past`） |
| GET | `/forecasts/{id}` | 詳細（`documents`・`events`） |
| PATCH | `/forecasts/{id}` | 数量・希望納期（`{quantity, desired_deadline}`、どちらも必須・null 可） |
| POST | `/forecasts/{id}/cancel` / `/reopen` | 取り消し・解除 |
| POST | `/forecasts/{id}/links` | 受注を結び付ける（`{order_id, method}`、method は `manual`（既定）/ `created_from_forecast`）（#730） |
| DELETE | `/forecasts/{id}/links/{order_id}` | 結び付けを外す（#730） |

- 一覧・詳細は `ordered_quantity`・`order_state`（`none` / `partial` / `ordered`）を返す。詳細は `links`・`candidate_orders`、履歴の結び付け・外しに `order_no` を付ける

- 書き込みは API でロールを確かめた後、ユーザー JWT で RPC を呼ぶ。RPC の `P0002` は 404、`42501` は 403
- `pending_document` は保存せず、`document_not_applied` の履歴のうち `manually_edited_at` より後の最新のものから求める
  （`forecast_service.pending_document_value()`。取り消した内示には出さない）
- 注文書の明細は注文書ごとにまとめる（`summarize_documents()`。数量は合計、1行でも不明なら不明）。PDF の署名付き URL は
  ユーザー JWT で作る（`order-attachments` は所属で読めるポリシー。#602）

## DB（`20261114000000_add_forecast_manual_edits.sql`）

- RPC `update_forecast_values(p_tenant_id, p_forecast_id, p_quantity, p_desired_deadline)`: 値が変われば `manually_edited_at` / `_by` を立て、
  `manually_updated` の履歴に前後を残す
- RPC `set_forecast_status(p_tenant_id, p_forecast_id, p_status)`: `canceled` / `reopened` の履歴を残す。`manually_edited_at` は変えない
  （解除すれば次の注文書から反映される。手で直した値は引き続き守られる）
- どちらも **SECURITY DEFINER** で、`require_forecast_editor()` がロールを確かめ（42501）、`p_tenant_id` の内示だけを行ロックして書く（無ければ P0002）
- `forecasts` / `forecast_events` に UPDATE・INSERT のポリシーは作らない。直接書けると、履歴を残さずに値を変えたり、`manually_edited_at` を
  立てずに直して次の注文書で値が戻ったりするため

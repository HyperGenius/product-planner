# 内示（Epic #721）

注文書の内示・内々示を、受注（`orders`）とは別の「内示」（`forecasts`）として起票し、画面で確かめて直せるようにする。

- 起票・注文書からの反映（Issue #726）: [pdf-order-parsing.md の「内示（`forecasts`）への反映」](pdf-order-parsing.md#内示forecastsへの反映issue-726epic-721)
- 画面（Issue #728）: このページ
- 受注との結び付け・日報の実績への表示: Epic #721 の後続の Issue

## 画面（Issue #728）

受注管理のサブメニュー「内示」。見るのはテナントの全員、直せるのは受注担当・社長・プラットフォーム管理者
（弥生の名寄せ・送品の消し込みと同じ事務担当者。Backend `FORECAST_EDITOR_ROLES`・RPC `require_forecast_editor()`・
Frontend `FORECAST_EDITOR_ROLES` を揃える）。

### 一覧 `/orders/forecasts`

- 列: 期間・顧客・製品（未照合なら注文書の品名と「製品が未登録」）・確度・数量・希望納期。並びは期間の早い順 → 顧客 → 製品（API で並べる）
- 表示の切り替え（`filterForecasts()`）: 今月以降（既定。期間の分からない内示も含む）・過去（期間の最後の月が今月より前、JST）・取り消し
- 手で直した内示に、直した後に届いた注文書の値（`pending_document`）があれば、数量の下に「注文書 n」を並べる
- 外枠は `ListPageLayout` / `ScrollTable`、仕組みの説明は `ForecastHelp`（見出しの横の「?」）

### 詳細 `/orders/forecasts/[id]`

- 内示の値、反映した注文書（受信日時・ファイル名・その注文書での数量。PDF は署名付き URL）、履歴（新しい順）
- 操作（直せるロールだけに出す）
  - **受注にする**: `buildNewOrderHref()` で顧客・製品・数量・希望納期を初期値にして `/orders/new` を開く。戻り先 `/orders/forecasts` は
    `NEW_ORDER_RETURN_PATHS` に登録済み。作った受注と内示の結び付けは後続の Issue
  - **数量・希望納期を直す**: 両方の値を送る（空欄は null）。直した内示は以後の注文書で更新されない
  - **注文書の値で直す**: 直した後に届いた注文書の値を初期値にして同じダイアログを開く（保存するまで変わらない）
  - **取り消す・取り消しを解除する**: 確認ダイアログで完了を待って閉じる。取り消した内示は受注にする・直すを出さない

## API

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/forecasts` | 一覧（顧客名・製品名・`pending_document`・`is_past`） |
| GET | `/forecasts/{id}` | 詳細（`documents`・`events`） |
| PATCH | `/forecasts/{id}` | 数量・希望納期（`{quantity, desired_deadline}`、どちらも必須・null 可） |
| POST | `/forecasts/{id}/cancel` / `/reopen` | 取り消し・解除 |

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

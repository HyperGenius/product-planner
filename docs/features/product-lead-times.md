# 受注から完了までの実績の日数（Issue #824）

工程の標準時間の積み上げでは、内職や工程の間の待ちが入らず、実際にかかる日数と合わない。
受注から完了までの実績の日数とばらつきを製品ごとに計算し、製品マスタに出す。`process_routings` の標準時間は書き換えない。

## 注文ごとの実績

日数は暦日。修理等の注文は対象外。完了日は次の順で1つ採用する。

| 順 | `source` | 完了日 | 画面 |
|---|---|---|---|
| 1 | `corrected` | 人が直した日 | 手で直した日 |
| 2 | `shipped` | 弥生の売上日。分納は受注数量がそろった日（`fetch_full_shipments()` の `reached_on`） | 送品の実績 |
| 3 | `manufactured` | `orders.manufactured_on`（#823） | 製造完了（推定） |

- `orders.shipped_at` は送品済みの操作をした日時なので使わない
- 起点は「受注日」と「日報で最初の工程が記録された日」の2つを持つ。承認日は使わない。納期を出すときは同じ起点の日数を足す
- 完了日が起点より前になる値は集計に使わない
- 受注の翌日までに内職の次の工程へ入った注文は、作り置きの可能性がある注文（`is_stock`）として残し、最初の表示では集計から除く

## 製品ごとの集計

作り置きを除いた値と含めた値（`includes_stock`）の両方を持つ。

| `basis` | 値 | 画面 |
|---|---|---|
| `actual` | 注文の実績の中央値 | 出どころごとの件数 |
| `report` | 「受注 → 内職の次の工程」と「カシメ → 外観検査」の中央値の和 | 日報から推定 |
| `routing` | 工程の標準時間の合計 | 計算値 |
| `stock_only` | なし（完了した注文が作り置きらしいものだけ） | 作り置きのみ |

- 8割が収まる日数は nearest-rank（実際にあった日数）。5件未満は8割・標準偏差（標本）を NULL にする。`report` / `routing` には付けない
- `routing` は受注の数量の中央値で段取りと加工の時間を合計し、1日7時間・週5日として暦日に直す
- 区間ごと・完了した月ごとの値を `product_lead_time_stats` に残す（`month` が NULL の行が全期間）
- 内職の次の工程は、工程名に「内職」「外注」を含む最初の工程より後で、日報の記録がいちばん早い工程。内職の無い製品には「日報から推定」が出ない
- 「カシメ → 外観検査」は注文を介さず、製品ごとに検査を直近のカシメと結ぶ。同じカシメの検査が複数日に分かれたら最後の日まで

## 計算のタイミング

日報の割り付けの再計算（cron `compute-daily-report-progress`）の最後に、RPC `replace_product_lead_times` でテナント単位に全量を置き換える。
割り付けの結果が `stale` のときは置き換えない。送品済みの注文は進捗の行が消えるため、日報の日付は前回の `order_lead_times` から引き継ぐ。

## 人の修正

社長・受注担当・プラットフォーム管理者が、注文を集計から外す・完了日を直すことができる。`order_lead_time_overrides` に残し、
再計算では読むだけで上書きしない。次の再計算で集計に入るまで「反映待ち」（`is_pending`）と出す。
両方を既定の値に戻すと行を消し、計算の値に戻る。

注文ごとの表と人の修正は製品の ID を持たず `orders` から引くので、製品を統合しても失われない。製品ごとの集計は次の再計算で作り直す。

## API

| エンドポイント | 内容 |
|---|---|
| `GET /products/lead-times?include_stock=false` | 全製品の代表の日数（製品マスタの一覧） |
| `GET /products/{product_id}/lead-time` | 代表の日数・区間・月ごとの値・元になった注文 |
| `PUT /products/{product_id}/lead-time/orders/{order_id}` | `{excluded, completed_on}`。完了日は受注日から今日まで（範囲外は 422） |

## 関連ファイル

| ファイル | 役割 |
|---|---|
| `supabase/migrations/20261226200000_add_product_lead_times.sql` | 4テーブル・RLS・RPC |
| `backend/app/services/product_lead_times.py` | 計算（純粋関数） |
| `backend/app/services/product_lead_time_service.py` | DB の読み書き |
| `backend/app/routers/master/product_lead_times.py` | API |
| `frontend/src/app/master/products/[id]/lead-time/page.tsx` | 完了までの日数の画面 |
| `frontend/src/components/products/lead-time-*.tsx` | 数値・表・注文の一覧・ヘルプ |

## 未決

- 集計期間: 今は全期間。推移は月ごとの値で見る
- 分納の最初の送品日は残していない

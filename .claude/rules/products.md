---
paths:
  - "backend/app/**/*product*"
  - "backend/__tests__/**/*product*"
  - "frontend/src/**/*product*"
  - "frontend/src/app/master/products/**"
  - "frontend/src/components/product-merge/**"
  - "frontend/src/components/products/**"
  - "supabase/migrations/*product*"
  - "backend/scripts/import_*.py"
---

# 製品マスタ（重複製品の統合・類似製品の警告）

- **重複製品の統合（Issue #515）**: 事前チェック（受注の重複キーの衝突・工程の `sequence_order` の対応・接頭辞）は純粋関数
  `product_merge_service.plan_merge()` で行い、プレビュー API と実行 API の再検証で共有する。実行は RPC `merge_products`
  （`SECURITY INVOKER`）で、プレビュー後の変化は計画を信用せず **DB の制約違反（23505 / 23503）で全体を失敗させる**設計
  （スケジュールを付け替えられないと工程の削除が FK で落ちる）。**製品・工程を参照する FK を新しく足すときは、RPC の付け替え対象に
  入れるか CASCADE にするかを決める**（`ON DELETE` 無しだと統合が 409 になる）。品名の読み取り `product_spec_parser.parse_product_spec()`
  は #516（類似製品の警告）でも使う。`product_name_alias_history` は追記のみだが、統合のため `product_id` 列だけ列単位の
  `GRANT UPDATE (product_id)` ＋ president / platform_admin のポリシーで更新を許可している（他の列の UPDATE は 42501）。
  詳細は [docs/features/product-master.md](../../docs/features/product-master.md#重複製品の統合issue-515)
  - Frontend で `["products"]` と日報のクエリキーを両方無効化するフックは `use-products.ts` に置かない
    （`use-daily-report-names.ts` が `use-products.ts` を import しているので循環 import になる）。前例は `hooks/use-product-merge.ts`
  - 重い集計など「ボタンを押したときだけ」取得するクエリは `enabled: false` にして `refetch()` で取る（`useProductMergeGroups()`）。
    `invalidateQueries` は無効（disabled）なクエリを再取得しないので、配下のキーをまとめて無効化しても勝手に走らない
- **類似製品の警告（Issue #516）**: 製品の作成・編集ダイアログの警告は `GET /products/similar`（`product_similarity_service`、
  `parse_product_spec()` を #515 と共有）で、警告は登録・保存を妨げない。入力に応じて呼ぶクエリは、**問い合わせの可否・クエリキーを
  デバウンス後の値で決める**（入力中の値で `enabled` を決めると、デバウンス待ちの間に前の値で問い合わせる。`SimilarProductsWarning`）。
  `/{product_id}` と衝突する静的パスは先に登録する
- **受注から完了までの実績の日数（Issue #824）**: 日報の割り付けの再計算の最後に `product_lead_time_service.replace_lead_times()` が全量を置き換える。
  注文ごとの実績 `order_lead_times` と人の修正 `order_lead_time_overrides` は **`product_id` を持たせず `orders` から引く**
  （製品を統合しても付け替えが要らない。列を足すと `merge_products` の付け替え対象になる）。人の修正は別テーブルのまま、再計算では読むだけにする。
  送品済みの注文は割り付けの候補から外れて進捗の行が消えるので、日報の日付は**前回の `order_lead_times` から引き継ぐ**（全削除してから計算すると戻せない）。
  5件未満の「8割」・標準偏差は計算の側で NULL にする（画面で隠さない）。完了日に `orders.shipped_at` は使わない（操作した日時なので）。
  詳細は [docs/features/product-lead-times.md](../../docs/features/product-lead-times.md)
- **製品マスタの一覧の `?highlight=`**: 強調した行のページへ移動する effect は URL に `highlight` がある間ずっと効くので、一覧の表示範囲を変える操作
  （ページ送りは `MasterPagination`、検索・絞り込み・並び順は `resetList()`）では必ず `highlight` を URL から外す（外さないと元のページへ戻される）。
  effect で絞り込みの変化を見て外すと、無効な製品を見せるための「すべて」への切り替えでも外れるので、利用者の操作のハンドラで行う
- **工程の時間をまとめて直すとき（Issue #813）**: 工程の行を削除して入れ直さない。日報の進捗 `order_process_progress` が
  `ON DELETE CASCADE` で工程の行に紐づくので、進捗が消える。`UPDATE` だけで行い、前後で行の ID と進捗の件数を比べる
  （前例は `backend/scripts/import_standard_times.py`）。スクリプトから `supabase db query` の結果を読むときは
  `--agent no --output json` を付ける（付けないと、エージェントから実行したときだけ結果が `rows` に包まれて形が変わる）。
  詳細は [docs/features/standard-time-import.md](../../docs/features/standard-time-import.md)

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
- **工程の時間をまとめて直すとき（Issue #813）**: 工程の行を削除して入れ直さない。日報の進捗 `order_process_progress` が
  `ON DELETE CASCADE` で工程の行に紐づくので、進捗が消える。`UPDATE` だけで行い、前後で行の ID と進捗の件数を比べる
  （前例は `backend/scripts/import_standard_times.py`）。スクリプトから `supabase db query` の結果を読むときは
  `--agent no --output json` を付ける（付けないと、エージェントから実行したときだけ結果が `rows` に包まれて形が変わる）。
  詳細は [docs/features/standard-time-import.md](../../docs/features/standard-time-import.md)

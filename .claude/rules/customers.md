---
paths:
  - "backend/app/**/*customer*"
  - "backend/__tests__/**/*customer*"
  - "frontend/src/**/*customer*"
  - "frontend/src/app/master/customers/**"
  - "frontend/src/components/customer-*/**"
  - "supabase/migrations/*customer*"
---

# 顧客（担当者・顧客不明の紐づけ・重複顧客の統合）

- **顧客の担当者（`customer_contacts`、Issue #608）**: Gmail 取り込みの顧客突合は `customers.email` ではなく
  `customer_contacts.email`（小文字・前後空白なし、`(tenant_id, email)` UNIQUE）で行う。突合・登録するアドレスは必ず
  `normalize_contact_email()` を通す。候補が複数の担当者に当たっても同じ顧客なら1件と数える（顧客 ID で重複排除）。
  `customers.email` は互換のため残し、顧客 API で `email` を送ったときだけ `sync_primary_contact()` で担当者へ反映する。
  別の顧客に登録済みのアドレスは付け替えない（取り込みの結果が黙って変わる）。新しく顧客を作る経路で email を入れるときは
  `add_contact()` も呼ぶ。`resolve_or_create_customer()` のテストは `mock_db.table()` の連鎖が共通なので、
  顧客の INSERT の次に担当者の INSERT も呼ばれる点に注意（`_first_insert_row()`）。詳細は
  [docs/features/customer-contacts.md](../../docs/features/customer-contacts.md)
- **顧客の担当者と顧客不明の紐づけ（Issue #608 / #609）**: Gmail 取り込みの顧客突合は `customer_contacts`（`(tenant_id, email)` UNIQUE、
  小文字・前後空白なし）で行う。`customers.email` は互換のため残すだけで、突合には使わない。**未登録のアドレスは下書き顧客を作らず
  `customer_id` NULL（顧客不明）で起票する**（`resolve_customer()` は `int | None`。`customer_draft_created` 通知も出さない）ので、
  取り込み側の処理は `customer_id` が None になる前提で書く。差出人は `order_attachments.sender_email`（ステージング行）に
  保存し、顧客不明の注文を編集ダイアログで紐づけるときだけ `POST /orders/{id}/link-customer`（RPC `link_customer_to_unknown_orders`）で
  担当者へ登録する。**`PATCH /orders/{id}` の `customer_id` で顧客不明を紐づけない**（担当者が登録されず、次回も顧客不明のままになる）。
  別の顧客に登録済みのアドレスは上書きせず 409。同じドメインの顧客は候補表示だけで自動確定しない。RPC のエラーに `P0001` を使うときは
  `23505`（注文の重複）と区別できるよう、担当者の衝突を `P0001`、`orders` の UNIQUE を `23505` に固定している。詳細は
  [docs/features/customer-contacts.md](../../docs/features/customer-contacts.md)
- **顧客の担当者の管理画面（Issue #611）**: 画面は顧客マスタの行の「担当者」ダイアログ、API は `/customers/{id}/contacts`
  （`routers/master/customer_contacts.py`）。書き込めるロールは Backend `_CONTACT_EDITOR_ROLES` と Frontend
  `CUSTOMER_CONTACT_EDITOR_ROLES` を揃える。重複アドレスは 409 `duplicate_contact_email`（登録先の顧客名を `message` に含む）。
  `customers.email` と同じ担当者を消すときは `customers.email` も空にする（残すと顧客の保存で `sync_primary_contact()` が復活させる）。
  このルーターは `/customers/{customer_id}` と同じ prefix だが、セグメント数が違うので登録順の衝突はない

- **重複顧客の統合（Issue #610）**: 事前チェックは純粋関数 `customer_merge_service.plan_merge()` で行いプレビュー API と実行 API で共有、
  実行は RPC `merge_customers`（`SECURITY INVOKER`）。**顧客を参照する FK を新しく足すときは、RPC の付け替え対象に入れるか CASCADE にするかを決める**
  （入れ忘れると CASCADE で消えるか統合が 409 になる）。受注の UNIQUE 衝突は製品の統合と違い出荷済みでも削除せず統合を止める。
  製品の別名 `(顧客, 表記)` の衝突は統合先を優先。`merge_customers` の最新の定義は `20261225000000_add_customer_trade_flows.sql`（作り直すときのベース）。UPDATE ポリシーの無い追記のみ・参照専用のテーブルを付け替えるときは、`customer_id` 列だけの
  `GRANT UPDATE` ＋ president / platform_admin のポリシーを足す（ポリシーが無いと RLS で0件更新のまま黙って成功する）。統合は `customer_merge_log` に残る。
  `/customers/merge-log` のような静的パスは `/{customer_id}` より先に登録する。詳細は [docs/features/customer-contacts.md](../../docs/features/customer-contacts.md#重複顧客の統合issue-610)

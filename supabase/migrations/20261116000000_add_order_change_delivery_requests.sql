-- Issue #734: 承認依頼以降の受注と製品・希望納期が同じで、数量（または注文番号）の違う明細が
-- 注文書で届いたら、督促・分納の依頼（order_delivery_requests、Issue #619）と同じ一覧に残す。
--
-- upsert_order_by_dedupe_key は (顧客, 製品, 希望納期) が一致した承認依頼以降の受注を自動処理から
-- 守る（skipped_downgrade）ので、こうした明細は起票も更新もされない。数量の変更なのか同じ納期の
-- 追加の注文なのかは顧客に確かめるしかないので、受注は書き換えずに確認の作業として残す。
--
-- customer_order_no: 依頼元の注文書の注文番号（受注の注文番号と並べて見比べる）。
ALTER TABLE order_delivery_requests
  DROP CONSTRAINT order_delivery_requests_kind_chk;

ALTER TABLE order_delivery_requests
  ADD CONSTRAINT order_delivery_requests_kind_chk
  CHECK (kind IN ('delivery_chase', 'split_delivery', 'order_change'));

ALTER TABLE order_delivery_requests
  ADD COLUMN customer_order_no text;

COMMENT ON COLUMN order_delivery_requests.customer_order_no IS
  '依頼元の注文書の注文番号。kind=order_change で受注の注文番号と見比べるために残す（Issue #734）';

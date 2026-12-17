-- ①の「受注以外の生産」で登録した製品の印 (Issue #794)
--
-- ①で日報の製品を「受注以外の生産」として製品マスタに登録したとき、その製品の日報の実績は受注が無いのが前提なので、
-- 作り置きのページの「受注を起票するか作り置きにするか」に出さない。製品ごとに1件の印を持ち、
-- `GET /daily-reports/unordered` が「受注を起票する」の行き先を `ref_non_order` に変える（保存するのは印だけで、行き先は都度求める）。
-- 取り消すときは行を消す。製品を消したら一緒に消す（製品の統合 RPC の付け替え対象には入れない）。

CREATE TABLE daily_report_non_order_products (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  product_id  bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  created_by  uuid NOT NULL REFERENCES auth.users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT daily_report_non_order_products_key UNIQUE (tenant_id, product_id)
);

ALTER TABLE daily_report_non_order_products ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view daily_report_non_order_products"
  ON daily_report_non_order_products FOR SELECT
  USING (is_tenant_member(tenant_id));

CREATE POLICY "tenant members can insert daily_report_non_order_products"
  ON daily_report_non_order_products FOR INSERT
  WITH CHECK (is_tenant_member(tenant_id) AND created_by = auth.uid());

CREATE POLICY "tenant members can delete daily_report_non_order_products"
  ON daily_report_non_order_products FOR DELETE
  USING (is_tenant_member(tenant_id));

-- 受注から完了までの実績の日数とばらつきを製品ごとに計算して残す (Issue #824)
--
-- 計算は services/product_lead_times.py。日報の割り付けの再計算（cron）の最後に毎回すべて求め直して置き換える。
--
-- 1. order_lead_times: 注文ごとの実績の日数（計算の結果）
-- 2. order_lead_time_overrides: 人が集計から外した・完了日を直した記録。計算はこれを読み、書き換えない
-- 3. product_lead_times: 製品ごとの代表の日数と、計算の種類
-- 4. product_lead_time_stats: 製品・区間ごとの分布（全期間と月ごと）
-- 5. replace_product_lead_times: 1・3・4 を置き換える（cron の service role のみ）
--
-- 1・2 は製品 ID を持たず orders から引く。製品を統合すると orders.product_id が付け替わるので、
-- merge_products に付け替えを足さなくても実績と人の修正が残す製品へ移る。3・4 は次の計算で作り直す。

-- ---------------------------------------------------------------------------
-- 1. order_lead_times
-- ---------------------------------------------------------------------------
CREATE TABLE order_lead_times (
  order_id                bigint PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  tenant_id               uuid NOT NULL REFERENCES tenants(id),
  -- 完了日の出どころ。shipped: 弥生で数量がそろった売上日 / manufactured: 製造完了日（推定） / corrected: 人が直した日
  source                  text CHECK (source IN ('shipped', 'manufactured', 'corrected')),
  completed_on            date,
  first_process_on        date,
  next_process_on         date,
  next_process_name       text,
  lead_days               integer,
  process_days            integer,
  next_process_days       integer,
  is_stock                boolean NOT NULL DEFAULT false,
  -- この計算に使った人の修正。今の修正と違えば、まだ集計に反映されていない
  excluded                boolean NOT NULL DEFAULT false,
  corrected_completed_on  date,
  computed_at             timestamptz NOT NULL
);

COMMENT ON TABLE order_lead_times IS
  '注文ごとの実績の日数（暦日）。日報の割り付けの再計算のたびに置き換える（Issue #824）';
COMMENT ON COLUMN order_lead_times.first_process_on IS
  '日報で最初の工程が記録された日。送品済みにすると進捗の行が消えるので、その後は前回の値を引き継ぐ';
COMMENT ON COLUMN order_lead_times.next_process_on IS
  '内職・外注の次の工程が日報に最初に記録された日。送品済みにした後は前回の値を引き継ぐ';
COMMENT ON COLUMN order_lead_times.is_stock IS
  '作り置きらしい注文（受注の翌日までに内職の次の工程へ入った）';

CREATE INDEX idx_order_lead_times_tenant ON order_lead_times (tenant_id);

ALTER TABLE order_lead_times ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view order_lead_times"
  ON order_lead_times FOR SELECT
  USING (is_tenant_member(tenant_id));

-- ---------------------------------------------------------------------------
-- 2. order_lead_time_overrides
-- ---------------------------------------------------------------------------
CREATE TABLE order_lead_time_overrides (
  order_id      bigint PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  excluded      boolean NOT NULL DEFAULT false,
  completed_on  date,
  updated_by    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_lead_time_overrides_not_empty CHECK (excluded OR completed_on IS NOT NULL)
);

CREATE INDEX idx_order_lead_time_overrides_tenant ON order_lead_time_overrides (tenant_id);

ALTER TABLE order_lead_time_overrides ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view order_lead_time_overrides"
  ON order_lead_time_overrides FOR SELECT
  USING (is_tenant_member(tenant_id));

-- 書き込めるロールは Backend の LEAD_TIME_EDITOR_ROLES と揃える
CREATE POLICY "order handlers can insert order_lead_time_overrides"
  ON order_lead_time_overrides FOR INSERT
  WITH CHECK (
    updated_by = auth.uid()
    AND EXISTS (
      SELECT 1 FROM organization_members m
       WHERE m.tenant_id = order_lead_time_overrides.tenant_id
         AND m.user_id = auth.uid()
         AND m.role IN ('president', 'order_handler', 'platform_admin')
    )
    AND EXISTS (
      SELECT 1 FROM orders o
       WHERE o.id = order_lead_time_overrides.order_id
         AND o.tenant_id = order_lead_time_overrides.tenant_id
    )
  );

CREATE POLICY "order handlers can update order_lead_time_overrides"
  ON order_lead_time_overrides FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM organization_members m
       WHERE m.tenant_id = order_lead_time_overrides.tenant_id
         AND m.user_id = auth.uid()
         AND m.role IN ('president', 'order_handler', 'platform_admin')
    )
  )
  WITH CHECK (
    updated_by = auth.uid()
    AND EXISTS (
      SELECT 1 FROM organization_members m
       WHERE m.tenant_id = order_lead_time_overrides.tenant_id
         AND m.user_id = auth.uid()
         AND m.role IN ('president', 'order_handler', 'platform_admin')
    )
    AND EXISTS (
      SELECT 1 FROM orders o
       WHERE o.id = order_lead_time_overrides.order_id
         AND o.tenant_id = order_lead_time_overrides.tenant_id
    )
  );

CREATE POLICY "order handlers can delete order_lead_time_overrides"
  ON order_lead_time_overrides FOR DELETE
  USING (
    EXISTS (
      SELECT 1 FROM organization_members m
       WHERE m.tenant_id = order_lead_time_overrides.tenant_id
         AND m.user_id = auth.uid()
         AND m.role IN ('president', 'order_handler', 'platform_admin')
    )
  );

-- ---------------------------------------------------------------------------
-- 3. product_lead_times
-- ---------------------------------------------------------------------------
-- 作り置きらしい注文を除いた値（includes_stock = false）と含めた値の2行を持つ
CREATE TABLE product_lead_times (
  product_id          bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  includes_stock      boolean NOT NULL,
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  -- actual: 注文の実績 / report: 日報から推定（区間の足し算） / routing: 工程の標準時間の積み上げ
  -- stock_only: 作り置きらしい注文しか無い
  basis               text NOT NULL CHECK (basis IN ('actual', 'report', 'routing', 'stock_only')),
  days                numeric,
  p80_days            integer,
  order_count         integer NOT NULL DEFAULT 0,
  shipped_count       integer NOT NULL DEFAULT 0,
  manufactured_count  integer NOT NULL DEFAULT 0,
  corrected_count     integer NOT NULL DEFAULT 0,
  stock_order_count   integer NOT NULL DEFAULT 0,
  routing_days        integer,
  routing_quantity    integer,
  computed_at         timestamptz NOT NULL,
  PRIMARY KEY (product_id, includes_stock)
);

CREATE INDEX idx_product_lead_times_tenant ON product_lead_times (tenant_id);

ALTER TABLE product_lead_times ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view product_lead_times"
  ON product_lead_times FOR SELECT
  USING (is_tenant_member(tenant_id));

-- ---------------------------------------------------------------------------
-- 4. product_lead_time_stats
-- ---------------------------------------------------------------------------
-- month が NULL の行は全期間。5件未満は p80_days / stddev_days を NULL にする
CREATE TABLE product_lead_time_stats (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  product_id      bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  includes_stock  boolean NOT NULL,
  segment         text NOT NULL CHECK (segment IN (
    'order_to_completion', 'process_to_completion', 'order_to_next_process', 'assembly_to_inspection'
  )),
  month           date,
  sample_count    integer NOT NULL,
  median_days     numeric NOT NULL,
  p80_days        integer,
  min_days        integer NOT NULL,
  max_days        integer NOT NULL,
  stddev_days     numeric,
  computed_at     timestamptz NOT NULL,
  CONSTRAINT product_lead_time_stats_key
    UNIQUE NULLS NOT DISTINCT (product_id, includes_stock, segment, month)
);

CREATE INDEX idx_product_lead_time_stats_tenant ON product_lead_time_stats (tenant_id);

ALTER TABLE product_lead_time_stats ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view product_lead_time_stats"
  ON product_lead_time_stats FOR SELECT
  USING (is_tenant_member(tenant_id));

-- ---------------------------------------------------------------------------
-- 5. replace_product_lead_times
-- ---------------------------------------------------------------------------
-- replace_daily_report_allocation が 'replaced' を返した後に、同じ p_computed_at で呼ぶ。
-- 計算の間に消えた注文・製品で失敗しないよう、今ある行に結合して入れる。
CREATE OR REPLACE FUNCTION replace_product_lead_times(
  p_tenant_id    uuid,
  p_computed_at  timestamptz,
  p_orders       jsonb,
  p_products     jsonb,
  p_stats        jsonb
)
RETURNS text
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtextextended('daily_report_allocation:' || p_tenant_id::text, 0)
  );

  IF NOT EXISTS (
    SELECT 1 FROM daily_report_allocation_runs r
     WHERE r.tenant_id = p_tenant_id AND r.computed_at = p_computed_at
  ) THEN
    RETURN 'stale';
  END IF;

  DELETE FROM order_lead_times WHERE tenant_id = p_tenant_id;
  INSERT INTO order_lead_times (
    order_id, tenant_id, source, completed_on, first_process_on, next_process_on, next_process_name,
    lead_days, process_days, next_process_days, is_stock, excluded, corrected_completed_on, computed_at
  )
  SELECT x.order_id, p_tenant_id, x.source, x.completed_on, x.first_process_on, x.next_process_on,
         x.next_process_name, x.lead_days, x.process_days, x.next_process_days, x.is_stock, x.excluded,
         x.corrected_completed_on, p_computed_at
    FROM jsonb_to_recordset(COALESCE(p_orders, '[]'::jsonb)) AS x(
      order_id bigint, source text, completed_on date, first_process_on date, next_process_on date,
      next_process_name text, lead_days integer, process_days integer, next_process_days integer,
      is_stock boolean, excluded boolean, corrected_completed_on date
    )
    JOIN orders o ON o.id = x.order_id AND o.tenant_id = p_tenant_id;

  DELETE FROM product_lead_times WHERE tenant_id = p_tenant_id;
  INSERT INTO product_lead_times (
    product_id, includes_stock, tenant_id, basis, days, p80_days, order_count, shipped_count,
    manufactured_count, corrected_count, stock_order_count, routing_days, routing_quantity, computed_at
  )
  SELECT x.product_id, x.includes_stock, p_tenant_id, x.basis, x.days, x.p80_days, x.order_count,
         x.shipped_count, x.manufactured_count, x.corrected_count, x.stock_order_count,
         x.routing_days, x.routing_quantity, p_computed_at
    FROM jsonb_to_recordset(COALESCE(p_products, '[]'::jsonb)) AS x(
      product_id bigint, includes_stock boolean, basis text, days numeric, p80_days integer,
      order_count integer, shipped_count integer, manufactured_count integer, corrected_count integer,
      stock_order_count integer, routing_days integer, routing_quantity integer
    )
    JOIN products p ON p.id = x.product_id AND p.tenant_id = p_tenant_id;

  DELETE FROM product_lead_time_stats WHERE tenant_id = p_tenant_id;
  INSERT INTO product_lead_time_stats (
    tenant_id, product_id, includes_stock, segment, month, sample_count, median_days, p80_days,
    min_days, max_days, stddev_days, computed_at
  )
  SELECT p_tenant_id, x.product_id, x.includes_stock, x.segment, x.month, x.sample_count, x.median_days,
         x.p80_days, x.min_days, x.max_days, x.stddev_days, p_computed_at
    FROM jsonb_to_recordset(COALESCE(p_stats, '[]'::jsonb)) AS x(
      product_id bigint, includes_stock boolean, segment text, month date, sample_count integer,
      median_days numeric, p80_days integer, min_days integer, max_days integer, stddev_days numeric
    )
    JOIN products p ON p.id = x.product_id AND p.tenant_id = p_tenant_id;

  RETURN 'replaced';
END;
$$;

REVOKE EXECUTE ON FUNCTION replace_product_lead_times(uuid, timestamptz, jsonb, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION replace_product_lead_times(uuid, timestamptz, jsonb, jsonb, jsonb) TO service_role;

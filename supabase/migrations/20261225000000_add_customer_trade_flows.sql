-- 商流: 日報の顧客先と受注の顧客が違う組み合わせ (Issue #744, Epic #739)
--
-- 商社を通す取引では、日報の顧客先と受注の顧客（注文書の会社）がいつも違う製品がある。日報の実績は同じ顧客の受注にしか
-- 割り付けないので、その製品の実績は受注の進捗に入らない。製品を指定して「日報の顧客先 → 受注の顧客」を登録し、
-- 割り付け（daily_report_allocator）の受注の候補に加える。受注の顧客は書き換えない。
--
-- 顧客・製品の統合では付け替える（CASCADE で消えると、実績が黙って受注に付かなくなるため）。

CREATE TABLE customer_trade_flows (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  product_id         bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  report_customer_id bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  order_customer_id  bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  created_by         uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_trade_flows_key
    UNIQUE (tenant_id, product_id, report_customer_id, order_customer_id),
  CONSTRAINT customer_trade_flows_different_customers
    CHECK (report_customer_id <> order_customer_id)
);

COMMENT ON TABLE customer_trade_flows IS
  '商流。product_id の製品で、日報の顧客先が report_customer_id の実績を order_customer_id の受注にも割り付ける。';

ALTER TABLE customer_trade_flows ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view customer_trade_flows"
  ON customer_trade_flows FOR SELECT
  USING (is_tenant_member(tenant_id));

-- 登録・削除は受注の進捗を変えるので、顧客の担当者（customer_contacts）を編集できるロールと同じにする
CREATE POLICY "customer editors can insert customer_trade_flows"
  ON customer_trade_flows FOR INSERT
  WITH CHECK (
    created_by = auth.uid()
    AND EXISTS (
      SELECT 1
        FROM organization_members m
       WHERE m.tenant_id = customer_trade_flows.tenant_id
         AND m.user_id = auth.uid()
         AND m.role IN ('order_handler', 'president', 'platform_admin')
    )
  );

CREATE POLICY "customer editors can delete customer_trade_flows"
  ON customer_trade_flows FOR DELETE
  USING (
    EXISTS (
      SELECT 1
        FROM organization_members m
       WHERE m.tenant_id = customer_trade_flows.tenant_id
         AND m.user_id = auth.uid()
         AND m.role IN ('order_handler', 'president', 'platform_admin')
    )
  );

-- 更新は統合の付け替えだけ
REVOKE UPDATE ON customer_trade_flows FROM anon, authenticated;
GRANT UPDATE (product_id, report_customer_id, order_customer_id)
  ON customer_trade_flows TO authenticated;

CREATE POLICY "presidents can repoint customer_trade_flows"
  ON customer_trade_flows FOR UPDATE
  USING (
    EXISTS (
      SELECT 1
        FROM organization_members m
       WHERE m.tenant_id = customer_trade_flows.tenant_id
         AND m.user_id = auth.uid()
         AND m.role IN ('president', 'platform_admin')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
        FROM organization_members m
       WHERE m.tenant_id = customer_trade_flows.tenant_id
         AND m.user_id = auth.uid()
         AND m.role IN ('president', 'platform_admin')
    )
  );

-- ---------------------------------------------------------------------------
-- merge_customers: 商流を付け替える
-- ---------------------------------------------------------------------------
-- 本文は 20261102000000_add_merge_customers.sql と同じ（3. の後に商流の付け替えだけ追加）。シグネチャは同じ。
CREATE OR REPLACE FUNCTION merge_customers(
  p_tenant_id          uuid,
  p_keep_customer_id   bigint,
  p_merge_customer_ids bigint[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_merge_ids                   bigint[];
  v_customer_count              integer;
  v_keep_name                   text;
  v_merged_snapshot             jsonb;
  v_aliases_dropped             integer;
  v_orders_reassigned           integer;
  v_attachments_reassigned      integer;
  v_aliases_reassigned          integer;
  v_alias_history_reassigned    integer;
  v_customer_aliases_reassigned integer;
  v_unallocated_reassigned      integer;
  v_prompt_history_reassigned   integer;
  v_contacts_reassigned         integer;
  v_contacts_added              integer;
  v_customers_deleted           integer;
  v_counts                      jsonb;
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM organization_members m
     WHERE m.tenant_id = p_tenant_id
       AND m.user_id = auth.uid()
       AND m.role IN ('president', 'platform_admin')
  ) THEN
    RAISE EXCEPTION 'merge_customers: permission denied' USING ERRCODE = '42501';
  END IF;

  v_merge_ids := ARRAY(SELECT DISTINCT unnest(COALESCE(p_merge_customer_ids, '{}')));
  IF cardinality(v_merge_ids) = 0 OR p_keep_customer_id = ANY(v_merge_ids) THEN
    RAISE EXCEPTION 'merge_customers: invalid customer ids' USING ERRCODE = '22023';
  END IF;

  -- 日報の割り付けの置き換え（replace_daily_report_allocation）と重ならないようにする（merge_products と同じ）
  PERFORM pg_advisory_xact_lock(
    hashtextextended('daily_report_allocation:' || p_tenant_id::text, 0)
  );

  SELECT count(*) INTO v_customer_count
    FROM (
      SELECT c.id
        FROM customers c
       WHERE c.tenant_id = p_tenant_id
         AND c.id = ANY(v_merge_ids || p_keep_customer_id)
         FOR UPDATE
    ) locked;
  IF v_customer_count <> cardinality(v_merge_ids) + 1 THEN
    RAISE EXCEPTION 'merge_customers: customer not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT c.name INTO v_keep_name
    FROM customers c
   WHERE c.tenant_id = p_tenant_id AND c.id = p_keep_customer_id;

  -- 履歴に残す統合される側の顧客の統合時点の内容（削除してからでは追えない）
  SELECT COALESCE(jsonb_agg(
           jsonb_build_object('id', c.id, 'name', c.name, 'alias', c.alias, 'email', c.email)
           ORDER BY c.id), '[]'::jsonb)
    INTO v_merged_snapshot
    FROM customers c
   WHERE c.tenant_id = p_tenant_id AND c.id = ANY(v_merge_ids);

  -- 1. 製品の別名: (顧客, 表記) の UNIQUE が衝突する分は統合先を優先して統合される側を捨てる。
  --    統合される顧客どうしで表記が重なる分は、ID の若い顧客（同じ顧客内なら先に登録した別名）を残す
  WITH ranked AS (
    SELECT a.id,
           EXISTS (
             SELECT 1 FROM product_name_aliases k
              WHERE k.tenant_id = p_tenant_id
                AND k.customer_id = p_keep_customer_id
                AND k.raw_text = a.raw_text
           ) AS keep_has,
           row_number() OVER (
             PARTITION BY a.raw_text
             ORDER BY a.customer_id, a.created_at, a.id
           ) AS rn
      FROM product_name_aliases a
     WHERE a.tenant_id = p_tenant_id
       AND a.customer_id = ANY(v_merge_ids)
  )
  DELETE FROM product_name_aliases a
   USING ranked r
   WHERE a.id = r.id
     AND (r.keep_has OR r.rn > 1);
  GET DIAGNOSTICS v_aliases_dropped = ROW_COUNT;

  UPDATE product_name_aliases a
     SET customer_id = p_keep_customer_id,
         updated_at = now()
   WHERE a.tenant_id = p_tenant_id
     AND a.customer_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_aliases_reassigned = ROW_COUNT;

  -- 2. 注文・添付（ステージング行を含む）。受注の重複キーの衝突は 23505 で全体が失敗する
  UPDATE orders o
     SET customer_id = p_keep_customer_id
   WHERE o.tenant_id = p_tenant_id
     AND o.customer_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_orders_reassigned = ROW_COUNT;

  -- 注文の添付はトリガー trg_sync_order_attachments_customer_id が追従する。残り（注文になる前の
  -- ステージング行）をここで付け替える
  UPDATE order_attachments oa
     SET customer_id = p_keep_customer_id
   WHERE oa.tenant_id = p_tenant_id
     AND oa.customer_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_attachments_reassigned = ROW_COUNT;

  -- 3. 辞書・履歴・日報の結果
  UPDATE product_name_alias_history h
     SET customer_id = p_keep_customer_id
   WHERE h.tenant_id = p_tenant_id
     AND h.customer_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_alias_history_reassigned = ROW_COUNT;

  UPDATE customer_name_aliases a
     SET customer_id = p_keep_customer_id,
         updated_at = now()
   WHERE a.tenant_id = p_tenant_id
     AND a.customer_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_customer_aliases_reassigned = ROW_COUNT;

  UPDATE daily_report_unallocated_actuals u
     SET customer_id = p_keep_customer_id
   WHERE u.tenant_id = p_tenant_id
     AND u.customer_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_unallocated_reassigned = ROW_COUNT;

  UPDATE customer_extraction_prompt_history h
     SET customer_id = p_keep_customer_id
   WHERE h.tenant_id = p_tenant_id
     AND h.customer_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_prompt_history_reassigned = ROW_COUNT;

  -- 商流（#744）。付け替えると日報の顧客先と受注の顧客が同じになる行・同じ組み合わせになる行を先に消す
  WITH mapped AS (
    SELECT f.id,
           f.product_id,
           CASE WHEN f.report_customer_id = ANY(v_merge_ids)
                THEN p_keep_customer_id ELSE f.report_customer_id END AS report_id,
           CASE WHEN f.order_customer_id = ANY(v_merge_ids)
                THEN p_keep_customer_id ELSE f.order_customer_id END AS order_id,
           (f.report_customer_id = ANY(v_merge_ids)
             OR f.order_customer_id = ANY(v_merge_ids)) AS moves,
           f.created_at
      FROM customer_trade_flows f
     WHERE f.tenant_id = p_tenant_id
  ), ranked AS (
    SELECT m.id, m.report_id, m.order_id, m.moves,
           row_number() OVER (
             PARTITION BY m.product_id, m.report_id, m.order_id
             ORDER BY m.moves, m.created_at, m.id
           ) AS rn
      FROM mapped m
  )
  DELETE FROM customer_trade_flows f
   USING ranked r
   WHERE f.id = r.id
     AND r.moves
     AND (r.report_id = r.order_id OR r.rn > 1);

  UPDATE customer_trade_flows f
     SET report_customer_id = CASE WHEN f.report_customer_id = ANY(v_merge_ids)
                                   THEN p_keep_customer_id ELSE f.report_customer_id END,
         order_customer_id  = CASE WHEN f.order_customer_id = ANY(v_merge_ids)
                                   THEN p_keep_customer_id ELSE f.order_customer_id END
   WHERE f.tenant_id = p_tenant_id
     AND (f.report_customer_id = ANY(v_merge_ids) OR f.order_customer_id = ANY(v_merge_ids));

  -- 4. 担当者。(tenant_id, email) は UNIQUE で同じアドレスが複数の顧客に属すことは無いので衝突しない。
  --    customers.email は互換のため残している列なので、担当者に無いアドレスがあれば移す
  UPDATE customer_contacts cc
     SET customer_id = p_keep_customer_id
   WHERE cc.tenant_id = p_tenant_id
     AND cc.customer_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_contacts_reassigned = ROW_COUNT;

  INSERT INTO customer_contacts (tenant_id, customer_id, email)
  SELECT DISTINCT ON (lower(btrim(c.email)))
         p_tenant_id, p_keep_customer_id, lower(btrim(c.email))
    FROM customers c
   WHERE c.tenant_id = p_tenant_id
     AND c.id = ANY(v_merge_ids)
     AND c.email IS NOT NULL
     AND btrim(c.email) <> ''
   ORDER BY lower(btrim(c.email)), c.id
  ON CONFLICT (tenant_id, email) DO NOTHING;
  GET DIAGNOSTICS v_contacts_added = ROW_COUNT;

  -- 5. 統合される側の顧客を削除する
  DELETE FROM customers c
   WHERE c.tenant_id = p_tenant_id
     AND c.id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_customers_deleted = ROW_COUNT;
  IF v_customers_deleted <> cardinality(v_merge_ids) THEN
    RAISE EXCEPTION 'merge_customers: stale customer plan' USING ERRCODE = 'P0001';
  END IF;

  v_counts := jsonb_build_object(
    'orders_reassigned', v_orders_reassigned,
    'attachments_reassigned', v_attachments_reassigned,
    'aliases_reassigned', v_aliases_reassigned,
    'aliases_dropped', v_aliases_dropped,
    'alias_history_reassigned', v_alias_history_reassigned,
    'customer_aliases_reassigned', v_customer_aliases_reassigned,
    'unallocated_actuals_reassigned', v_unallocated_reassigned,
    'prompt_history_reassigned', v_prompt_history_reassigned,
    'contacts_reassigned', v_contacts_reassigned + v_contacts_added,
    'customers_deleted', v_customers_deleted
  );

  INSERT INTO customer_merge_log (
    tenant_id, keep_customer_id, keep_customer_name, merged_customers, counts, merged_by
  ) VALUES (
    p_tenant_id, p_keep_customer_id, v_keep_name, v_merged_snapshot, v_counts, auth.uid()
  );

  RETURN v_counts;
END;
$$;

-- ---------------------------------------------------------------------------
-- merge_products: 商流を付け替える
-- ---------------------------------------------------------------------------
-- 本文は 20261029000000_add_daily_report_stock_estimates.sql と同じ（3. の後に商流の付け替えだけ追加）。シグネチャは同じ。
CREATE OR REPLACE FUNCTION merge_products(
  p_tenant_id          uuid,
  p_keep_product_id    bigint,
  p_merge_product_ids  bigint[],
  p_delete_order_ids   bigint[] DEFAULT '{}'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_merge_ids                 bigint[];
  v_delete_ids                bigint[];
  v_product_count             integer;
  v_orders_deleted            integer;
  v_schedules_reassigned      integer;
  v_orders_reassigned         integer;
  v_aliases_reassigned        integer;
  v_alias_history_reassigned  integer;
  v_routings_deleted          integer;
  v_products_deleted          integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM organization_members m
     WHERE m.tenant_id = p_tenant_id
       AND m.user_id = auth.uid()
       AND m.role IN ('president', 'platform_admin')
  ) THEN
    RAISE EXCEPTION 'merge_products: permission denied' USING ERRCODE = '42501';
  END IF;

  v_merge_ids := ARRAY(SELECT DISTINCT unnest(COALESCE(p_merge_product_ids, '{}')));
  v_delete_ids := ARRAY(SELECT DISTINCT unnest(COALESCE(p_delete_order_ids, '{}')));
  IF cardinality(v_merge_ids) = 0 OR p_keep_product_id = ANY(v_merge_ids) THEN
    RAISE EXCEPTION 'merge_products: invalid product ids' USING ERRCODE = '22023';
  END IF;

  -- 日報の割り付けの置き換え（replace_daily_report_allocation）と重ならないようにする。
  -- 計算後に消えた工程へ INSERT して失敗するのを避けるため、同じ advisory lock を取る
  PERFORM pg_advisory_xact_lock(
    hashtextextended('daily_report_allocation:' || p_tenant_id::text, 0)
  );

  SELECT count(*) INTO v_product_count
    FROM (
      SELECT p.id
        FROM products p
       WHERE p.tenant_id = p_tenant_id
         AND p.id = ANY(v_merge_ids || p_keep_product_id)
         FOR UPDATE
    ) locked;
  IF v_product_count <> cardinality(v_merge_ids) + 1 THEN
    RAISE EXCEPTION 'merge_products: product not found' USING ERRCODE = 'P0002';
  END IF;

  -- 1. 重複キーが衝突する出荷済みの受注を削除する（スケジュール等は CASCADE）
  DELETE FROM orders o
   WHERE o.tenant_id = p_tenant_id
     AND o.id = ANY(v_delete_ids)
     AND o.product_id = ANY(v_merge_ids)
     AND o.status = 'shipped';
  GET DIAGNOSTICS v_orders_deleted = ROW_COUNT;
  IF v_orders_deleted <> cardinality(v_delete_ids) THEN
    RAISE EXCEPTION 'merge_products: stale order plan' USING ERRCODE = 'P0001';
  END IF;

  -- 2. スケジュールを残す製品の同じ sequence_order の工程へ付け替える（時刻・設備は変えない）。
  --    対応する工程が無いセグメントは残り、4. の工程の削除が FK で失敗する
  UPDATE production_schedules ps
     SET process_routing_id = kr.id
    FROM process_routings mr
    JOIN process_routings kr
      ON kr.tenant_id = p_tenant_id
     AND kr.product_id = p_keep_product_id
     AND kr.sequence_order = mr.sequence_order
   WHERE ps.tenant_id = p_tenant_id
     AND ps.process_routing_id = mr.id
     AND mr.tenant_id = p_tenant_id
     AND mr.product_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_schedules_reassigned = ROW_COUNT;

  -- 3. 受注・別名・別名履歴を残す製品へ付け替える（受注の重複キーの衝突は 23505 で失敗する）
  UPDATE orders o
     SET product_id = p_keep_product_id
   WHERE o.tenant_id = p_tenant_id
     AND o.product_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_orders_reassigned = ROW_COUNT;

  UPDATE product_name_aliases a
     SET product_id = p_keep_product_id,
         updated_at = now()
   WHERE a.tenant_id = p_tenant_id
     AND a.product_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_aliases_reassigned = ROW_COUNT;

  UPDATE product_name_alias_history h
     SET product_id = p_keep_product_id
   WHERE h.tenant_id = p_tenant_id
     AND h.product_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_alias_history_reassigned = ROW_COUNT;

  -- 日報の作り置きの指摘（#591）。updated_by・updated_at は指摘した人・日時のまま残す
  UPDATE daily_report_stock_feedback f
     SET product_id = p_keep_product_id
   WHERE f.id = (
           SELECT m.id
             FROM daily_report_stock_feedback m
            WHERE m.tenant_id = p_tenant_id
              AND m.product_id = ANY(v_merge_ids)
            ORDER BY m.updated_at DESC, m.id
            LIMIT 1
         )
     AND NOT EXISTS (
           SELECT 1
             FROM daily_report_stock_feedback k
            WHERE k.tenant_id = p_tenant_id
              AND k.product_id = p_keep_product_id
         );

  -- 商流（#744）。残す製品・統合される製品どうしで同じ組み合わせになる行を先に消す
  WITH ranked AS (
    SELECT f.id,
           row_number() OVER (
             PARTITION BY f.report_customer_id, f.order_customer_id
             ORDER BY (f.product_id <> p_keep_product_id), f.created_at, f.id
           ) AS rn
      FROM customer_trade_flows f
     WHERE f.tenant_id = p_tenant_id
       AND (f.product_id = p_keep_product_id OR f.product_id = ANY(v_merge_ids))
  )
  DELETE FROM customer_trade_flows f
   USING ranked r
   WHERE f.id = r.id
     AND r.rn > 1;

  UPDATE customer_trade_flows f
     SET product_id = p_keep_product_id
   WHERE f.tenant_id = p_tenant_id
     AND f.product_id = ANY(v_merge_ids);

  -- 4. 統合される側の工程・製品を削除する
  DELETE FROM process_routings r
   WHERE r.tenant_id = p_tenant_id
     AND r.product_id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_routings_deleted = ROW_COUNT;

  DELETE FROM products p
   WHERE p.tenant_id = p_tenant_id
     AND p.id = ANY(v_merge_ids);
  GET DIAGNOSTICS v_products_deleted = ROW_COUNT;

  RETURN jsonb_build_object(
    'orders_reassigned', v_orders_reassigned,
    'schedules_reassigned', v_schedules_reassigned,
    'aliases_reassigned', v_aliases_reassigned,
    'alias_history_reassigned', v_alias_history_reassigned,
    'orders_deleted', v_orders_deleted,
    'routings_deleted', v_routings_deleted,
    'products_deleted', v_products_deleted
  );
END;
$$;

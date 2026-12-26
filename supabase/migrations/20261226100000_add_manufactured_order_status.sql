-- 受注のステータスに manufactured（製造完了）を足し、外観検査の完了で自動で付ける (Issue #823)
--
-- 検査の日報で外観検査が終わった注文も「生産中」に残り、作業が残っている注文と区別できなかった。
-- 判定は日報の割り付け（services/daily_report_allocator.py）で求める推定で、割り付けの再計算のたびに求め直す。
-- 送品済み（shipped）は今までどおり弥生と送品の消し込みで付け、自動では付けない（#557）。
--
-- 1. orders.status に manufactured を追加、orders.manufactured_on（製造完了日＝外観検査の最後の実績日）
-- 2. order_manufactured_estimates: 推定の根拠（カシメの日・検査の日・数量）。再計算のたびに置き換える
-- 3. order_manufactured_corrections: 人が「違う」と直した記録。再計算はこれを読み、上書きしない
-- 4. apply_manufactured_orders: 再計算の結果をステータスに反映する（cron の service role のみ）
-- 5. reject_manufactured_order / cancel_manufactured_correction: 画面から直す・元に戻す
-- 6. upsert_order_by_dedupe_key: 注文書の再送で製造完了の注文を上書きしない

-- ---------------------------------------------------------------------------
-- 1. orders
-- ---------------------------------------------------------------------------
ALTER TABLE orders DROP CONSTRAINT orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check
  CHECK (status IN (
    'draft', 'pending_approval', 'confirmed', 'in_progress', 'manufactured', 'shipped', 'completed', 'canceled'
  ));

ALTER TABLE orders ADD COLUMN manufactured_on date;

COMMENT ON COLUMN orders.manufactured_on IS
  '製造完了日（推定）。ステータスを変えた日ではなく外観検査の最後の実績日。送品済みにした後も残す（Issue #823）';

COMMENT ON COLUMN orders.status IS
  'ProductPlannerのワークフローステータス: draft(下書き), '
  'pending_approval(受注担当者の修正完了・社長承認待ち), '
  'confirmed(確定/スケジュール済), in_progress(生産中/着手日到来), '
  'manufactured(製造完了/外観検査が完了。日報からの推定), '
  'shipped(送品済み), completed(完了), canceled(キャンセル)。'
  '遷移の表は backend/app/services/order_status_service.py。confirmed <-> in_progress は着手日の到来/巻き戻しで '
  'cron (GET /api/cron/advance-order-status) が、confirmed / in_progress -> manufactured と '
  'manufactured -> in_progress は日報の割り付けの再計算 (apply_manufactured_orders) が自動で行う。'
  '顧客側の確度は customer_certainty を参照。';

-- ---------------------------------------------------------------------------
-- 2. order_manufactured_estimates
-- ---------------------------------------------------------------------------
-- assembly_* は検査と結び付けた直近のカシメ（外観検査の前の、日報に出てくる最後の工程）。無ければ NULL
CREATE TABLE order_manufactured_estimates (
  order_id                 bigint PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  tenant_id                uuid NOT NULL REFERENCES tenants(id),
  inspection_process_name  text,
  inspection_first_on      date,
  inspection_last_on       date,
  inspection_qty           integer NOT NULL DEFAULT 0,
  assembly_process_name    text,
  assembly_on              date,
  assembly_qty             integer NOT NULL DEFAULT 0,
  computed_at              timestamptz NOT NULL
);

CREATE INDEX idx_order_manufactured_estimates_tenant ON order_manufactured_estimates (tenant_id);

ALTER TABLE order_manufactured_estimates ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view order_manufactured_estimates"
  ON order_manufactured_estimates FOR SELECT
  USING (is_tenant_member(tenant_id));

-- ---------------------------------------------------------------------------
-- 3. order_manufactured_corrections
-- ---------------------------------------------------------------------------
-- 1行が「order_id の製造完了は違う」。reassigned_order_id があれば、その検査は付け替え先の注文の分。
-- inspection_from / inspection_to は、直した時点でその注文に付いていた検査の期間。
-- 書き込みは下の RPC（SECURITY DEFINER）だけ。INSERT・UPDATE のポリシーは作らない
CREATE TABLE order_manufactured_corrections (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  order_id             bigint NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  reassigned_order_id  bigint REFERENCES orders(id) ON DELETE SET NULL,
  manufactured_on      date NOT NULL,
  inspection_from      date NOT NULL,
  inspection_to        date NOT NULL,
  created_by           uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  canceled_by          uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  canceled_at          timestamptz,
  CONSTRAINT order_manufactured_corrections_distinct_orders CHECK (order_id <> reassigned_order_id)
);

CREATE INDEX idx_order_manufactured_corrections_tenant ON order_manufactured_corrections (tenant_id);
CREATE INDEX idx_order_manufactured_corrections_order ON order_manufactured_corrections (order_id);
CREATE INDEX idx_order_manufactured_corrections_reassigned
  ON order_manufactured_corrections (reassigned_order_id);

ALTER TABLE order_manufactured_corrections ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view order_manufactured_corrections"
  ON order_manufactured_corrections FOR SELECT
  USING (is_tenant_member(tenant_id));

-- ---------------------------------------------------------------------------
-- 4. apply_manufactured_orders
-- ---------------------------------------------------------------------------
-- replace_daily_report_allocation が 'replaced' を返した後に、同じ p_computed_at で呼ぶ。
-- 計算の間に人が直した・元に戻した注文は、古い判定で上書きしないよう飛ばす（次の再計算で反映される）。
CREATE OR REPLACE FUNCTION apply_manufactured_orders(
  p_tenant_id    uuid,
  p_computed_at  timestamptz,
  p_estimates    jsonb
)
RETURNS text
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_touched  bigint[];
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

  SELECT COALESCE(array_agg(x.order_id), '{}') INTO v_touched
    FROM order_manufactured_corrections c
   CROSS JOIN LATERAL (VALUES (c.order_id), (c.reassigned_order_id)) AS x(order_id)
   WHERE c.tenant_id = p_tenant_id
     AND x.order_id IS NOT NULL
     AND GREATEST(c.created_at, c.canceled_at) >= p_computed_at;

  -- 送品済みにした注文の根拠は残す
  DELETE FROM order_manufactured_estimates e
   USING orders o
   WHERE o.id = e.order_id
     AND e.tenant_id = p_tenant_id
     AND o.status NOT IN ('shipped', 'completed')
     AND NOT o.id = ANY(v_touched);

  UPDATE orders o
     SET status = 'manufactured', manufactured_on = m.manufactured_on
    FROM jsonb_to_recordset(COALESCE(p_estimates, '[]'::jsonb)) AS m(
      order_id bigint, manufactured_on date
    )
   WHERE o.id = m.order_id
     AND o.tenant_id = p_tenant_id
     AND o.order_type = 'production'
     AND o.status IN ('confirmed', 'in_progress', 'manufactured')
     AND (o.status <> 'manufactured' OR o.manufactured_on IS DISTINCT FROM m.manufactured_on)
     AND NOT o.id = ANY(v_touched);

  UPDATE orders o
     SET status = 'in_progress', manufactured_on = NULL
   WHERE o.tenant_id = p_tenant_id
     AND o.status = 'manufactured'
     AND NOT o.id = ANY(v_touched)
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_to_recordset(COALESCE(p_estimates, '[]'::jsonb)) AS m(order_id bigint)
        WHERE m.order_id = o.id
     );

  INSERT INTO order_manufactured_estimates (
    order_id, tenant_id, inspection_process_name, inspection_first_on, inspection_last_on,
    inspection_qty, assembly_process_name, assembly_on, assembly_qty, computed_at
  )
  SELECT
    m.order_id, p_tenant_id, m.inspection_process_name, m.inspection_first_on, m.inspection_last_on,
    COALESCE(m.inspection_qty, 0), m.assembly_process_name, m.assembly_on,
    COALESCE(m.assembly_qty, 0), p_computed_at
  FROM jsonb_to_recordset(COALESCE(p_estimates, '[]'::jsonb)) AS m(
    order_id                 bigint,
    inspection_process_name  text,
    inspection_first_on      date,
    inspection_last_on       date,
    inspection_qty           integer,
    assembly_process_name    text,
    assembly_on              date,
    assembly_qty             integer
  )
  JOIN orders o
    ON o.id = m.order_id
   AND o.tenant_id = p_tenant_id
   AND o.status = 'manufactured'
   AND NOT o.id = ANY(v_touched);

  RETURN 'applied';
END;
$$;

REVOKE EXECUTE ON FUNCTION apply_manufactured_orders(uuid, timestamptz, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION apply_manufactured_orders(uuid, timestamptz, jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- 5. 画面から直す・元に戻す
-- ---------------------------------------------------------------------------
-- 操作できるロールは送品済みにする操作と同じ（社長・受注担当）。
-- エラー: 42501 権限なし / P0002 注文・記録が無い / 55000 今のステータスでは直せない /
--         22023 付け替え先にできない注文 / P0001 後から別の修正が入っている
CREATE OR REPLACE FUNCTION require_manufactured_editor(p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM organization_members m
     WHERE m.tenant_id = p_tenant_id
       AND m.user_id = auth.uid()
       AND m.role IN ('president', 'order_handler')
  ) THEN
    RAISE EXCEPTION 'manufactured correction: permission denied' USING ERRCODE = '42501';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION require_manufactured_editor(uuid) FROM PUBLIC, anon, authenticated;

-- 製造完了を取り消して生産中に戻す。p_reassign_to を渡すと、その注文を製造完了にする
CREATE OR REPLACE FUNCTION reject_manufactured_order(
  p_tenant_id    uuid,
  p_order_id     bigint,
  p_reassign_to  bigint DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order   orders%ROWTYPE;
  v_target  orders%ROWTYPE;
  v_first   date;
  v_last    date;
  v_id      bigint;
BEGIN
  PERFORM require_manufactured_editor(p_tenant_id);

  -- 2つの注文を互いに付け替える操作が同時に来ても止まらないよう、ID の順にロックする
  PERFORM 1 FROM orders
    WHERE tenant_id = p_tenant_id AND id IN (p_order_id, p_reassign_to)
    ORDER BY id FOR UPDATE;

  SELECT * INTO v_order FROM orders WHERE tenant_id = p_tenant_id AND id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'manufactured correction: order not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_order.status <> 'manufactured' OR v_order.manufactured_on IS NULL THEN
    RAISE EXCEPTION 'manufactured correction: order is not manufactured' USING ERRCODE = '55000';
  END IF;

  IF p_reassign_to IS NOT NULL THEN
    SELECT * INTO v_target FROM orders WHERE tenant_id = p_tenant_id AND id = p_reassign_to;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'manufactured correction: target not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_target.id = v_order.id
       OR v_target.order_type <> 'production'
       OR v_target.product_id IS DISTINCT FROM v_order.product_id
       OR v_target.status NOT IN ('confirmed', 'in_progress') THEN
      RAISE EXCEPTION 'manufactured correction: invalid target' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT e.inspection_first_on, e.inspection_last_on INTO v_first, v_last
    FROM order_manufactured_estimates e
   WHERE e.order_id = v_order.id;

  INSERT INTO order_manufactured_corrections (
    tenant_id, order_id, reassigned_order_id, manufactured_on, inspection_from, inspection_to, created_by
  ) VALUES (
    p_tenant_id, v_order.id, p_reassign_to, v_order.manufactured_on,
    COALESCE(v_first, v_order.manufactured_on), COALESCE(v_last, v_order.manufactured_on), auth.uid()
  )
  RETURNING id INTO v_id;

  UPDATE orders SET status = 'in_progress', manufactured_on = NULL WHERE id = v_order.id;

  IF p_reassign_to IS NULL THEN
    DELETE FROM order_manufactured_estimates WHERE order_id = v_order.id;
  ELSE
    UPDATE orders SET status = 'manufactured', manufactured_on = v_order.manufactured_on
     WHERE id = p_reassign_to;
    DELETE FROM order_manufactured_estimates WHERE order_id = p_reassign_to;
    UPDATE order_manufactured_estimates SET order_id = p_reassign_to WHERE order_id = v_order.id;
  END IF;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION reject_manufactured_order(uuid, bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION reject_manufactured_order(uuid, bigint, bigint) TO authenticated;

-- 直した記録を取り消し、直す前のステータスに戻す
CREATE OR REPLACE FUNCTION cancel_manufactured_correction(
  p_tenant_id      uuid,
  p_order_id       bigint,
  p_correction_id  bigint
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c         order_manufactured_corrections%ROWTYPE;
  v_status  text;
BEGIN
  PERFORM require_manufactured_editor(p_tenant_id);

  SELECT * INTO c
    FROM order_manufactured_corrections
   WHERE tenant_id = p_tenant_id
     AND id = p_correction_id
     AND p_order_id IN (order_id, reassigned_order_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'manufactured correction: not found' USING ERRCODE = 'P0002';
  END IF;

  PERFORM 1 FROM orders
    WHERE tenant_id = p_tenant_id AND id IN (c.order_id, c.reassigned_order_id)
    ORDER BY id FOR UPDATE;

  -- 注文をロックした後に読み直す（同時に取り消された・別の修正が入ったときに二重に戻さない）
  IF EXISTS (
    SELECT 1 FROM order_manufactured_corrections x
     WHERE x.tenant_id = p_tenant_id
       AND (
         (x.id = c.id AND x.canceled_at IS NOT NULL)
         OR (
           x.id > c.id AND x.canceled_at IS NULL
           AND (x.order_id IN (c.order_id, c.reassigned_order_id)
                OR x.reassigned_order_id IN (c.order_id, c.reassigned_order_id))
         )
       )
  ) THEN
    RAISE EXCEPTION 'manufactured correction: changed by another correction' USING ERRCODE = 'P0001';
  END IF;

  SELECT status INTO v_status FROM orders WHERE id = c.order_id;
  IF v_status NOT IN ('confirmed', 'in_progress') THEN
    RAISE EXCEPTION 'manufactured correction: order is not restorable' USING ERRCODE = '55000';
  END IF;
  IF c.reassigned_order_id IS NOT NULL THEN
    SELECT status INTO v_status FROM orders WHERE id = c.reassigned_order_id;
    IF v_status <> 'manufactured' THEN
      RAISE EXCEPTION 'manufactured correction: target is not restorable' USING ERRCODE = '55000';
    END IF;
    UPDATE orders SET status = 'in_progress', manufactured_on = NULL WHERE id = c.reassigned_order_id;
    DELETE FROM order_manufactured_estimates WHERE order_id = c.order_id;
    UPDATE order_manufactured_estimates SET order_id = c.order_id WHERE order_id = c.reassigned_order_id;
  END IF;

  UPDATE orders SET status = 'manufactured', manufactured_on = c.manufactured_on WHERE id = c.order_id;
  UPDATE order_manufactured_corrections
     SET canceled_at = now(), canceled_by = auth.uid()
   WHERE id = c.id;
END;
$$;

REVOKE ALL ON FUNCTION cancel_manufactured_correction(uuid, bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION cancel_manufactured_correction(uuid, bigint, bigint) TO authenticated;

-- ---------------------------------------------------------------------------
-- 6. upsert_order_by_dedupe_key: manufactured も自動処理からの保護対象に追加
-- ---------------------------------------------------------------------------
-- 20260908000000_add_in_progress_order_status.sql の11引数版をベースに、保護対象の status だけを足す
CREATE OR REPLACE FUNCTION upsert_order_by_dedupe_key(
  p_tenant_id              uuid,
  p_customer_id            bigint,
  p_product_id             bigint,
  p_quantity               int,
  p_deadline_date          date,
  p_customer_certainty     text,
  p_source_type            text,
  p_source_raw             text,
  p_extracted_product_name text,
  p_source_attachment_id   uuid DEFAULT NULL,
  p_customer_order_no      text DEFAULT NULL
)
RETURNS TABLE (order_id bigint, action text)
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_existing          orders%ROWTYPE;
  v_new_id            bigint;
  v_existing_priority int;
  v_new_priority      int;
  v_extracted_name    text := NULLIF(TRIM(p_extracted_product_name), '');
  v_customer_order_no text := NULLIF(TRIM(p_customer_order_no), '');
BEGIN
  IF p_product_id IS NULL THEN
    IF v_extracted_name IS NULL OR p_deadline_date IS NULL THEN
      -- 重複判定に使える情報（品名・納期）が不足しているため、常に新規行として
      -- 挿入する（取りこぼしを許容する。Issue #296 未解決の問題として明記済み）。
      INSERT INTO orders (
        tenant_id, customer_id, product_id, quantity, deadline_date,
        status, customer_certainty, source_type, source_raw, extracted_product_name,
        source_attachment_id, customer_order_no
      )
      VALUES (
        p_tenant_id, p_customer_id, NULL, p_quantity, p_deadline_date,
        'draft', p_customer_certainty, p_source_type, p_source_raw, v_extracted_name,
        p_source_attachment_id, v_customer_order_no
      )
      RETURNING orders.id INTO v_new_id;

      RETURN QUERY SELECT v_new_id, 'inserted'::text;
      RETURN;
    END IF;

    INSERT INTO orders (
      tenant_id, customer_id, product_id, quantity, deadline_date,
      status, customer_certainty, source_type, source_raw, extracted_product_name,
      source_attachment_id, customer_order_no
    )
    VALUES (
      p_tenant_id, p_customer_id, NULL, p_quantity, p_deadline_date,
      'draft', p_customer_certainty, p_source_type, p_source_raw, v_extracted_name,
      p_source_attachment_id, v_customer_order_no
    )
    ON CONFLICT (tenant_id, customer_id, deadline_date, extracted_product_name)
      WHERE product_id IS NULL
        AND deadline_date IS NOT NULL
        AND extracted_product_name IS NOT NULL
      DO NOTHING
    RETURNING orders.id INTO v_new_id;

    IF v_new_id IS NOT NULL THEN
      RETURN QUERY SELECT v_new_id, 'inserted'::text;
      RETURN;
    END IF;

    SELECT * INTO v_existing
    FROM orders
    WHERE tenant_id = p_tenant_id
      AND customer_id = p_customer_id
      AND product_id IS NULL
      AND deadline_date = p_deadline_date
      AND extracted_product_name = v_extracted_name
    FOR UPDATE;
  ELSE
    -- 先にINSERTを試み、UNIQUE制約(orders_dedupe_key)の競合でしか
    -- 「既存あり」を判定しない。SELECTしてから未存在ならINSERTする順序だと、
    -- 同一dedupeキーへの並行呼び出しが両方SELECTでNOT FOUNDと判定してしまい、
    -- 片方が23505で例外終了する競合が起こり得るため。
    INSERT INTO orders (
      tenant_id, customer_id, product_id, quantity, deadline_date,
      status, customer_certainty, source_type, source_raw, extracted_product_name,
      source_attachment_id, customer_order_no
    )
    VALUES (
      p_tenant_id, p_customer_id, p_product_id, p_quantity, p_deadline_date,
      'draft', p_customer_certainty, p_source_type, p_source_raw, v_extracted_name,
      p_source_attachment_id, v_customer_order_no
    )
    ON CONFLICT ON CONSTRAINT orders_dedupe_key DO NOTHING
    RETURNING orders.id INTO v_new_id;

    IF v_new_id IS NOT NULL THEN
      RETURN QUERY SELECT v_new_id, 'inserted'::text;
      RETURN;
    END IF;

    SELECT * INTO v_existing
    FROM orders
    WHERE tenant_id = p_tenant_id
      AND customer_id = p_customer_id
      AND product_id = p_product_id
      AND deadline_date = p_deadline_date
    FOR UPDATE;
  END IF;

  -- pending_approval/confirmed/in_progress/manufactured/shipped/completed/canceled
  -- (受注担当者が承認申請した、ユーザーが確定した、生産に着手した、作り終えた、送品・完了させた、
  -- もしくはキャンセルした注文) はPDF自動処理から完全に保護し、
  -- 常にコンフリクトとしてログのみ記録する。
  IF v_existing.status IN ('pending_approval', 'confirmed', 'in_progress', 'manufactured', 'shipped', 'completed', 'canceled') THEN
    RETURN QUERY SELECT v_existing.id, 'skipped_downgrade'::text;
    RETURN;
  END IF;

  -- status='draft' かつ source_type='manual' (手動下書き) は自動更新の対象外。
  -- 常にコンフリクトとしてログのみ記録する。
  IF v_existing.status = 'draft' AND v_existing.source_type = 'manual' THEN
    RETURN QUERY SELECT v_existing.id, 'skipped_draft_conflict'::text;
    RETURN;
  END IF;

  -- ここから先は既存行が draft かつ source_type != 'manual'
  -- (メール/PDF起票の確認待ちdraft) のケース。
  -- customer_certainty の優先順位（数値が大きいほど確度が高い）で判定する。
  v_existing_priority := CASE v_existing.customer_certainty
    WHEN 'forecast_tentative' THEN 0
    WHEN 'forecast'           THEN 1
    WHEN 'confirmed'          THEN 2
    ELSE -1
  END;
  v_new_priority := CASE p_customer_certainty
    WHEN 'forecast_tentative' THEN 0
    WHEN 'forecast'           THEN 1
    WHEN 'confirmed'          THEN 2
    ELSE NULL
  END;

  IF v_new_priority IS NULL
     OR v_new_priority < v_existing_priority THEN
    RETURN QUERY SELECT v_existing.id, 'skipped_downgrade'::text;
    RETURN;
  END IF;

  IF v_new_priority = v_existing_priority AND v_existing.quantity = p_quantity THEN
    RETURN QUERY SELECT v_existing.id, 'skipped_no_change'::text;
    RETURN;
  END IF;

  UPDATE orders
  SET customer_certainty     = p_customer_certainty,
      quantity                = p_quantity,
      source_type             = p_source_type,
      source_raw              = p_source_raw,
      extracted_product_name  = v_extracted_name,
      customer_order_no       = COALESCE(v_customer_order_no, customer_order_no)
  WHERE id = v_existing.id;

  RETURN QUERY SELECT v_existing.id, 'updated'::text;
END;
$$;

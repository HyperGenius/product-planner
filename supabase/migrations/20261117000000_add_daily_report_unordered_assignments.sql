-- ③「受注の無い製造を確かめる」の行から受注に引き当てる (Issue #742, Epic #739)
--
-- ③の「後の受注に引き当てる」「別の顧客の受注に引き当てる」の行から、日報の実績を受注に引き当てる。
-- 引き当ての中身は受注詳細の作り置きの引き当て（#624 `daily_report_stock_assignments`。(受注, 工程) ごとの数）と同じ記録で、
-- 割り付けの再計算（cron）が未割当に残った実績から充当する。
--
-- 受注詳細の登録（PUT）は (受注, 工程) の数を上書きするが、③からは既存の引き当てに**加算**し、元に戻す・取り消すときは
-- 足した分だけ**減らす**（足す前の数に戻る）。加算・減算は行ロックを取ってこの RPC の中でまとめて行う。
--
-- daily_report_unordered_assignments は③からの引き当て1回（1受注・複数工程）の記録で、③の「引き当てた・確かめた実績」に
-- 並べ、取り消し・引き当て先の変更の単位にする。取り消しても行は消さず canceled_at を残す。
--
--   processes      [{"process_name": 工程名, "qty": 足した数, "previous_qty": 足す前の数}]（工程ルートの順）
--   customer_id    ③の行の日報の顧客先（照合できた顧客）。照合できていない実績は NULL
--   product_raws / customer_raws / first_work_date / last_work_date / row_count
--                  引き当てたときの③の行の日報の表記・加工日の範囲・行数（画面で見比べるための控え）
--   replaced_by    引き当て先を変えたときの新しい記録
--
-- 書き込めるロールの制限は API 側（作り置きの引き当て・別名辞書と同じ）。引き当てる数も API が割り付けの結果から求める。
-- 受注を消したら一緒に消す。顧客は統合・削除で NULL にする（控えの表記は残る）。

CREATE TABLE daily_report_unordered_assignments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  order_id         bigint NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  customer_id      bigint REFERENCES customers(id) ON DELETE SET NULL,
  destination      text NOT NULL CHECK (destination IN ('allocate_later', 'allocate_other')),
  processes        jsonb NOT NULL CHECK (jsonb_typeof(processes) = 'array' AND jsonb_array_length(processes) > 0),
  product_raws     text[] NOT NULL DEFAULT '{}',
  customer_raws    text[] NOT NULL DEFAULT '{}',
  first_work_date  date,
  last_work_date   date,
  row_count        integer NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  created_by       uuid NOT NULL REFERENCES auth.users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  canceled_by      uuid REFERENCES auth.users(id),
  canceled_at      timestamptz,
  replaced_by      uuid REFERENCES daily_report_unordered_assignments(id) ON DELETE SET NULL
);

CREATE INDEX idx_daily_report_unordered_assignments_tenant_created
  ON daily_report_unordered_assignments (tenant_id, created_at DESC);

CREATE INDEX idx_daily_report_unordered_assignments_order
  ON daily_report_unordered_assignments (order_id);

ALTER TABLE daily_report_unordered_assignments ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view daily_report_unordered_assignments"
  ON daily_report_unordered_assignments FOR SELECT
  USING (is_tenant_member(tenant_id));

CREATE POLICY "tenant members can insert daily_report_unordered_assignments"
  ON daily_report_unordered_assignments FOR INSERT
  WITH CHECK (is_tenant_member(tenant_id) AND created_by = auth.uid());

CREATE POLICY "tenant members can update daily_report_unordered_assignments"
  ON daily_report_unordered_assignments FOR UPDATE
  USING (is_tenant_member(tenant_id))
  WITH CHECK (is_tenant_member(tenant_id));


-- ---------------------------------------------------------------------------
-- 引き当てを取り消す（内部用）: 足した分を (受注, 工程) の引き当てから減らし、0 以下になったら消す
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION _cancel_daily_report_unordered_assignment(
  p_tenant_id  uuid,
  p_id         uuid
)
RETURNS daily_report_unordered_assignments
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_row      daily_report_unordered_assignments;
  v_process  jsonb;
  v_current  integer;
BEGIN
  SELECT * INTO v_row
    FROM daily_report_unordered_assignments
   WHERE tenant_id = p_tenant_id AND id = p_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unordered assignment not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.canceled_at IS NOT NULL THEN
    RAISE EXCEPTION 'unordered assignment already canceled' USING ERRCODE = 'P0001';
  END IF;

  FOR v_process IN SELECT * FROM jsonb_array_elements(v_row.processes) LOOP
    SELECT qty INTO v_current
      FROM daily_report_stock_assignments
     WHERE tenant_id = p_tenant_id
       AND order_id = v_row.order_id
       AND process_name = v_process ->> 'process_name'
     FOR UPDATE;
    -- 受注詳細で取り消し済みなら減らすものが無い
    CONTINUE WHEN NOT FOUND;
    IF v_current - (v_process ->> 'qty')::integer <= 0 THEN
      DELETE FROM daily_report_stock_assignments
       WHERE tenant_id = p_tenant_id
         AND order_id = v_row.order_id
         AND process_name = v_process ->> 'process_name';
    ELSE
      UPDATE daily_report_stock_assignments
         SET qty = v_current - (v_process ->> 'qty')::integer,
             updated_by = auth.uid(),
             updated_at = now()
       WHERE tenant_id = p_tenant_id
         AND order_id = v_row.order_id
         AND process_name = v_process ->> 'process_name';
    END IF;
  END LOOP;

  UPDATE daily_report_unordered_assignments
     SET canceled_at = now(), canceled_by = auth.uid()
   WHERE id = p_id
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;

-- SECURITY INVOKER の RPC から呼ぶので、呼び出すユーザー（authenticated）に実行権限が要る
REVOKE ALL ON FUNCTION _cancel_daily_report_unordered_assignment(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION _cancel_daily_report_unordered_assignment(uuid, uuid) TO authenticated;


-- ---------------------------------------------------------------------------
-- ③の行から受注に引き当てる（加算）。p_replaces を渡すと、その引き当てを取り消してから引き当てる（引き当て先を変える）
-- ---------------------------------------------------------------------------
--   p_processes  [{"process_name": 工程名, "qty": 足す数(>0)}]
-- 戻り値は作った記録（processes に足す前の数 previous_qty が入る）。
CREATE OR REPLACE FUNCTION add_daily_report_unordered_assignment(
  p_tenant_id        uuid,
  p_order_id         bigint,
  p_customer_id      bigint,
  p_destination      text,
  p_processes        jsonb,
  p_product_raws     text[] DEFAULT '{}',
  p_customer_raws    text[] DEFAULT '{}',
  p_first_work_date  date DEFAULT NULL,
  p_last_work_date   date DEFAULT NULL,
  p_row_count        integer DEFAULT 0,
  p_replaces         uuid DEFAULT NULL
)
RETURNS daily_report_unordered_assignments
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_process   jsonb;
  v_name      text;
  v_qty       integer;
  v_new_qty   integer;
  v_recorded  jsonb := '[]'::jsonb;
  v_row       daily_report_unordered_assignments;
  v_today     date := (now() AT TIME ZONE 'Asia/Tokyo')::date;
BEGIN
  IF p_replaces IS NOT NULL THEN
    PERFORM _cancel_daily_report_unordered_assignment(p_tenant_id, p_replaces);
  END IF;

  FOR v_process IN SELECT * FROM jsonb_array_elements(p_processes) LOOP
    v_name := btrim(v_process ->> 'process_name');
    v_qty := (v_process ->> 'qty')::integer;
    IF v_name IS NULL OR v_name = '' OR v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'invalid process quantity' USING ERRCODE = '22023';
    END IF;

    v_new_qty := NULL;
    -- 同じ (受注, 工程) への並行した加算は ON CONFLICT の行ロックで直列になる。足す前の数は足した後の数から求める
    INSERT INTO daily_report_stock_assignments AS a
      (tenant_id, order_id, process_name, qty, assigned_on, updated_by, updated_at)
    VALUES
      (p_tenant_id, p_order_id, v_name, v_qty, v_today, auth.uid(), now())
    ON CONFLICT (order_id, process_name) DO UPDATE
      SET qty = a.qty + EXCLUDED.qty,
          -- 引き当てた日以前の日報だけを充てるので、足したら日付も更新する（受注詳細の登録と同じ）
          assigned_on = EXCLUDED.assigned_on,
          updated_by = EXCLUDED.updated_by,
          updated_at = EXCLUDED.updated_at
      WHERE a.tenant_id = p_tenant_id
    RETURNING a.qty INTO v_new_qty;
    IF v_new_qty IS NULL THEN
      -- 別のテナントの受注の行と衝突した（受注 ID の取り違え）
      RAISE EXCEPTION 'order not found' USING ERRCODE = 'P0002';
    END IF;

    v_recorded := v_recorded || jsonb_build_array(jsonb_build_object(
      'process_name', v_name,
      'qty', v_qty,
      'previous_qty', v_new_qty - v_qty
    ));
  END LOOP;

  IF jsonb_array_length(v_recorded) = 0 THEN
    RAISE EXCEPTION 'no process to assign' USING ERRCODE = '22023';
  END IF;

  INSERT INTO daily_report_unordered_assignments
    (tenant_id, order_id, customer_id, destination, processes, product_raws, customer_raws,
     first_work_date, last_work_date, row_count, created_by)
  VALUES
    (p_tenant_id, p_order_id, p_customer_id, p_destination, v_recorded,
     COALESCE(p_product_raws, '{}'), COALESCE(p_customer_raws, '{}'),
     p_first_work_date, p_last_work_date, COALESCE(p_row_count, 0), auth.uid())
  RETURNING * INTO v_row;

  IF p_replaces IS NOT NULL THEN
    UPDATE daily_report_unordered_assignments
       SET replaced_by = v_row.id
     WHERE tenant_id = p_tenant_id AND id = p_replaces;
  END IF;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION add_daily_report_unordered_assignment(
  uuid, bigint, bigint, text, jsonb, text[], text[], date, date, integer, uuid
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION add_daily_report_unordered_assignment(
  uuid, bigint, bigint, text, jsonb, text[], text[], date, date, integer, uuid
) TO authenticated;


-- ---------------------------------------------------------------------------
-- ③から引き当てたものを取り消す（元に戻す）。足した分だけ減らすので、他に変更が無ければ足す前の数に戻る
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cancel_daily_report_unordered_assignment(
  p_tenant_id  uuid,
  p_id         uuid
)
RETURNS daily_report_unordered_assignments
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RETURN _cancel_daily_report_unordered_assignment(p_tenant_id, p_id);
END;
$$;

REVOKE ALL ON FUNCTION cancel_daily_report_unordered_assignment(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION cancel_daily_report_unordered_assignment(uuid, uuid) TO authenticated;

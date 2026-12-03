-- 内示を画面から直す・取り消す (Issue #728, Epic #721)
--
-- #726 で起票した内示（forecasts）を、内示の画面から数量・希望納期を直し、取り消し・取り消しの解除をできるようにする。
-- 値の変更と履歴（forecast_events）を1トランザクションで書く RPC だけが書き込む（SECURITY DEFINER）。
-- forecasts / forecast_events に UPDATE・INSERT のポリシーは作らない: 直接書けると履歴を残さずに値を変えたり、
-- manually_edited_at を立てずに直して次の注文書で戻ったりできてしまうため。
--
-- - 操作できるのは受注担当・社長・プラットフォーム管理者（Backend / Frontend の FORECAST_EDITOR_ROLES と揃える）。
--   足りなければ 42501
-- - 内示が無い（別テナントを含む）ときは P0002
-- - 行ロック（FOR UPDATE）の後に前の値を読むので、取り込みの反映（reflect_order_forecasts）と競合しても履歴の前後が合う
--
-- 1. update_forecast_values: 数量・希望納期を直す（manually_edited_at を立て、以後の注文書で上書きしない）
-- 2. set_forecast_status: 取り消す・取り消しを解除する（manually_edited_at は変えない）

CREATE OR REPLACE FUNCTION require_forecast_editor(p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM organization_members m
     WHERE m.tenant_id = p_tenant_id
       AND m.user_id = auth.uid()
       AND m.role IN ('order_handler', 'president', 'platform_admin')
  ) THEN
    RAISE EXCEPTION 'forecast editor role required' USING ERRCODE = '42501';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION require_forecast_editor(uuid) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. update_forecast_values
-- ---------------------------------------------------------------------------
-- 数量・希望納期の両方を受け取り、そのまま書く（空欄で消すときは NULL）。値が変わらなければ何も書かない。
CREATE OR REPLACE FUNCTION update_forecast_values(
  p_tenant_id         uuid,
  p_forecast_id       bigint,
  p_quantity          integer,
  p_desired_deadline  date
)
RETURNS SETOF forecasts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  f        forecasts%ROWTYPE;
  v_before jsonb;
  v_after  jsonb;
BEGIN
  PERFORM require_forecast_editor(p_tenant_id);

  SELECT * INTO f
    FROM forecasts
   WHERE tenant_id = p_tenant_id
     AND id = p_forecast_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'forecast not found' USING ERRCODE = 'P0002';
  END IF;

  v_before := jsonb_build_object('quantity', f.quantity, 'desired_deadline', f.desired_deadline);
  v_after := jsonb_build_object('quantity', p_quantity, 'desired_deadline', p_desired_deadline);

  IF v_before IS DISTINCT FROM v_after THEN
    UPDATE forecasts
       SET quantity = p_quantity,
           desired_deadline = p_desired_deadline,
           manually_edited_at = now(),
           manually_edited_by = auth.uid()
     WHERE id = f.id;

    INSERT INTO forecast_events (tenant_id, forecast_id, kind, before, after, actor_id)
    VALUES (f.tenant_id, f.id, 'manually_updated', v_before, v_after, auth.uid());
  END IF;

  RETURN QUERY SELECT * FROM forecasts WHERE id = f.id;
END;
$$;

REVOKE ALL ON FUNCTION update_forecast_values(uuid, bigint, integer, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION update_forecast_values(uuid, bigint, integer, date) TO authenticated;

-- ---------------------------------------------------------------------------
-- 2. set_forecast_status
-- ---------------------------------------------------------------------------
-- 取り消し（canceled）・取り消しの解除（open）。同じ状態なら何も書かない。
-- 取り消した内示は注文書で更新しない（reflect_order_forecasts が status を見る）。解除すると次の注文書から反映する
-- （手で直した値は manually_edited_at で引き続き守る）。
CREATE OR REPLACE FUNCTION set_forecast_status(
  p_tenant_id   uuid,
  p_forecast_id bigint,
  p_status      text
)
RETURNS SETOF forecasts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  f forecasts%ROWTYPE;
BEGIN
  PERFORM require_forecast_editor(p_tenant_id);

  IF p_status IS NULL OR p_status NOT IN ('open', 'canceled') THEN
    RAISE EXCEPTION 'invalid forecast status' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO f
    FROM forecasts
   WHERE tenant_id = p_tenant_id
     AND id = p_forecast_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'forecast not found' USING ERRCODE = 'P0002';
  END IF;

  IF f.status <> p_status THEN
    UPDATE forecasts SET status = p_status WHERE id = f.id;

    INSERT INTO forecast_events (tenant_id, forecast_id, kind, before, after, actor_id)
    VALUES (
      f.tenant_id, f.id,
      CASE p_status WHEN 'canceled' THEN 'canceled' ELSE 'reopened' END,
      jsonb_build_object('status', f.status),
      jsonb_build_object('status', p_status),
      auth.uid()
    );
  END IF;

  RETURN QUERY SELECT * FROM forecasts WHERE id = f.id;
END;
$$;

REVOKE ALL ON FUNCTION set_forecast_status(uuid, bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION set_forecast_status(uuid, bigint, text) TO authenticated;

-- 正式な注文（受注）を内示に結び付け、受注済み数量を出せるようにする (Issue #730, Epic #721)
--
-- 内示（forecasts、#726）に正式な注文が来たかを内示の画面で分かるよう、受注と内示の結び付けを行として残す。
-- 受注済み数量・状態は保存せず、結び付けた受注（取り消していないもの）の数量から参照のたびに求める（API）。
--
-- 1. forecast_order_links: 内示 ↔ 受注。受注1件は内示1件まで（外した行を除く部分 UNIQUE）
-- 2. 自動の結び付けの判定（forecast_order_key_matches / forecast_auto_link_order）
-- 3. orders のトリガー: 受注が作られた・顧客・製品・希望納期などが変わったときに判定する
-- 4. forecasts のトリガー: 内示が作られた・取り消しを解除したときに、結び付いていない受注を判定する
-- 5. 画面から結び付ける・外す RPC（link_forecast_order / unlink_forecast_order）
-- 6. 既存の受注を結び付ける
--
-- 判定を Python のサービスではなくトリガー（SQL 関数）に置くのは、受注を作る・変える経路が多く、取り込み
-- （upsert_order_by_dedupe_key）・製品／顧客の統合（merge_products / merge_customers）・顧客不明の紐づけ
-- （link_customer_to_unknown_orders）は RPC の中で受注を書くため。各経路からサービスを呼ぶと漏れる。
--
-- 書き込みは SECURITY DEFINER の関数だけ。forecast_order_links に INSERT・UPDATE のポリシーは作らない（#728 と同じ。
-- 直接書けると履歴 forecast_events が残らない）。
--
-- 製品・顧客の統合 RPC の付け替え対象には入れない（内示・受注の ID だけを持ち、製品・顧客の列を持たない）。
-- 統合で受注の顧客・製品が変わると、統合元の製品・顧客の内示とは条件が合わなくなるので自動の結び付けは外れる
-- （統合元の内示は製品・顧客が SET NULL になり、以後どの受注とも自動では結び付かない）。

-- ---------------------------------------------------------------------------
-- 1. forecast_order_links
-- ---------------------------------------------------------------------------
CREATE TABLE forecast_order_links (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  forecast_id           bigint NOT NULL REFERENCES forecasts(id) ON DELETE CASCADE,
  order_id              bigint NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  -- auto: 自動の判定 / manual: 内示の画面で手で / created_from_forecast: 内示の「受注にする」で作った受注
  method                text NOT NULL CHECK (method IN ('auto', 'manual', 'created_from_forecast')),
  -- 自動の判定に使った規則（手のときは NULL）
  rule                  text,
  -- きっかけの注文書（受注の source_attachment_id）
  source_attachment_id  uuid REFERENCES order_attachments(id) ON DELETE SET NULL,
  linked_by             uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  linked_at             timestamptz NOT NULL DEFAULT now(),
  -- 外した結び付けは行を消さずに残す（証跡・手で外した組み合わせを自動で結び付け直さないため）
  unlinked_at           timestamptz,
  unlinked_by           uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  -- manual: 手で外した / order_changed: 受注の顧客・製品・希望納期が変わって条件に合わなくなった /
  -- replaced: 内示の「受注にする」で別の内示に結び付け直した
  unlink_reason         text CHECK (unlink_reason IN ('manual', 'order_changed', 'replaced')),
  CONSTRAINT forecast_order_links_unlinked_reason
    CHECK ((unlinked_at IS NULL) = (unlink_reason IS NULL))
);

-- 受注1件は内示1件まで（外した行は数えない）
CREATE UNIQUE INDEX forecast_order_links_active_order_key
  ON forecast_order_links (order_id)
  WHERE unlinked_at IS NULL;

CREATE INDEX idx_forecast_order_links_forecast ON forecast_order_links (forecast_id);
CREATE INDEX idx_forecast_order_links_tenant ON forecast_order_links (tenant_id);

ALTER TABLE forecast_order_links ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view forecast order links" ON forecast_order_links
  FOR SELECT
  USING (is_tenant_member(tenant_id));

-- 自動の判定で同じ顧客・製品の内示を探す
CREATE INDEX idx_forecasts_tenant_customer_product
  ON forecasts (tenant_id, customer_id, product_id)
  WHERE status = 'open';

-- ---------------------------------------------------------------------------
-- 2. 自動の結び付けの判定
-- ---------------------------------------------------------------------------

-- 内示と受注の単位が合うか: 生産の受注で、顧客・製品が同じで、受注の希望納期の月が内示の期間に入る。
-- 取り消し・確度は見ない（結び付いた受注を取り消しても結び付けは残すため。候補の判定は forecast_auto_link_order で足す）。
CREATE OR REPLACE FUNCTION forecast_order_key_matches(f forecasts, o orders)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT f.tenant_id = o.tenant_id
     AND o.order_type = 'production'
     AND o.customer_id IS NOT NULL
     AND o.product_id IS NOT NULL
     AND o.deadline_date IS NOT NULL
     AND f.customer_id = o.customer_id
     AND f.product_id = o.product_id
     AND f.period_start IS NOT NULL
     AND date_trunc('month', o.deadline_date)::date BETWEEN f.period_start AND f.period_end
$$;

-- 受注を自動で結び付ける候補にできるか: 取り消していない・確度が内示・内々示でない
-- （#676 より前に内示を受注として起票した残り。実際の注文ではない）
CREATE OR REPLACE FUNCTION forecast_order_is_linkable(o orders)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT o.status <> 'canceled'
     AND (o.customer_certainty IS NULL OR o.customer_certainty = 'confirmed')
$$;

-- 結び付けと履歴を書く。同じ受注に結び付いた行が既にあれば（並行した判定）何もしない
CREATE OR REPLACE FUNCTION forecast_insert_link(
  p_forecast_id bigint,
  p_order       orders,
  p_method      text,
  p_rule        text,
  p_actor_id    uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_link_id bigint;
BEGIN
  INSERT INTO forecast_order_links (
    tenant_id, forecast_id, order_id, method, rule, source_attachment_id, linked_by
  )
  VALUES (
    p_order.tenant_id, p_forecast_id, p_order.id, p_method, p_rule,
    p_order.source_attachment_id, p_actor_id
  )
  ON CONFLICT (order_id) WHERE unlinked_at IS NULL DO NOTHING
  RETURNING id INTO v_link_id;

  IF v_link_id IS NULL THEN
    RETURN false;
  END IF;

  INSERT INTO forecast_events (tenant_id, forecast_id, kind, source_attachment_id, after, actor_id)
  VALUES (
    p_order.tenant_id, p_forecast_id, 'linked', p_order.source_attachment_id,
    jsonb_build_object('order_id', p_order.id, 'method', p_method, 'rule', p_rule),
    p_actor_id
  );
  RETURN true;
END;
$$;

-- 結び付けを外して履歴を書く
CREATE OR REPLACE FUNCTION forecast_remove_link(
  p_link      forecast_order_links,
  p_reason    text,
  p_actor_id  uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE forecast_order_links
     SET unlinked_at = now(),
         unlinked_by = p_actor_id,
         unlink_reason = p_reason
   WHERE id = p_link.id
     AND unlinked_at IS NULL;

  INSERT INTO forecast_events (tenant_id, forecast_id, kind, before, after, actor_id)
  VALUES (
    p_link.tenant_id, p_link.forecast_id, 'unlinked',
    jsonb_build_object('order_id', p_link.order_id, 'method', p_link.method),
    jsonb_build_object('reason', p_reason),
    p_actor_id
  );
END;
$$;

-- forecast_auto_link_order: 受注1件を自動で内示に結び付ける
--
-- - 自動で結び付いた受注が条件（forecast_order_key_matches）に合わなくなっていれば外して判定し直す
-- - 手で結び付けた受注・条件に合う受注はそのまま
-- - 結び付いていない受注は、条件に合う取り消していない内示が1つだけなら結び付ける（手で外した組み合わせは除く）。
--   p_only_forecast_id を渡すと、その内示が唯一の候補のときだけ結び付ける（内示を作ったときの判定）
--
-- 結び付けたら true。
CREATE OR REPLACE FUNCTION forecast_auto_link_order(
  p_order_id         bigint,
  p_only_forecast_id bigint DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  o          orders%ROWTYPE;
  l          forecast_order_links%ROWTYPE;
  f          forecasts%ROWTYPE;
  v_ids      bigint[];
BEGIN
  SELECT * INTO o FROM orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT * INTO l
    FROM forecast_order_links
   WHERE order_id = o.id
     AND unlinked_at IS NULL;

  IF FOUND THEN
    IF l.method <> 'auto' THEN
      RETURN false;
    END IF;
    SELECT * INTO f FROM forecasts WHERE id = l.forecast_id;
    IF forecast_order_key_matches(f, o) THEN
      RETURN false;
    END IF;
    PERFORM forecast_remove_link(l, 'order_changed', NULL);
  END IF;

  IF NOT forecast_order_is_linkable(o)
     OR o.order_type <> 'production'
     OR o.customer_id IS NULL
     OR o.product_id IS NULL
     OR o.deadline_date IS NULL THEN
    RETURN false;
  END IF;

  SELECT array_agg(c.id ORDER BY c.id) INTO v_ids
    FROM forecasts c
   WHERE c.tenant_id = o.tenant_id
     AND c.customer_id = o.customer_id
     AND c.product_id = o.product_id
     AND c.status = 'open'
     AND forecast_order_key_matches(c, o)
     AND NOT EXISTS (
       SELECT 1 FROM forecast_order_links x
        WHERE x.forecast_id = c.id
          AND x.order_id = o.id
          AND x.unlink_reason = 'manual'
     );

  IF v_ids IS NULL OR cardinality(v_ids) <> 1 THEN
    RETURN false;
  END IF;
  IF p_only_forecast_id IS NOT NULL AND v_ids[1] <> p_only_forecast_id THEN
    RETURN false;
  END IF;

  RETURN forecast_insert_link(v_ids[1], o, 'auto', 'customer_product_period', NULL);
END;
$$;

-- forecast_auto_link_forecast: 内示1件に、結び付いていない受注を自動で結び付ける（内示を作った・取り消しを解除したとき）。
-- 受注ごとの判定は forecast_auto_link_order と同じで、この内示が唯一の候補の受注だけを結び付ける。
CREATE OR REPLACE FUNCTION forecast_auto_link_forecast(p_forecast_id bigint)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  f        forecasts%ROWTYPE;
  v_order  bigint;
  v_linked integer := 0;
BEGIN
  SELECT * INTO f FROM forecasts WHERE id = p_forecast_id;
  IF NOT FOUND OR f.status <> 'open' OR f.customer_id IS NULL OR f.product_id IS NULL
     OR f.period_start IS NULL THEN
    RETURN 0;
  END IF;

  FOR v_order IN
    SELECT o.id
      FROM orders o
     WHERE o.tenant_id = f.tenant_id
       AND o.customer_id = f.customer_id
       AND o.product_id = f.product_id
       AND forecast_order_key_matches(f, o)
       AND NOT EXISTS (
         SELECT 1 FROM forecast_order_links x
          WHERE x.order_id = o.id
            AND x.unlinked_at IS NULL
       )
     ORDER BY o.id
  LOOP
    IF forecast_auto_link_order(v_order, f.id) THEN
      v_linked := v_linked + 1;
    END IF;
  END LOOP;

  RETURN v_linked;
END;
$$;

REVOKE ALL ON FUNCTION forecast_insert_link(bigint, orders, text, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION forecast_remove_link(forecast_order_links, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION forecast_auto_link_order(bigint, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION forecast_auto_link_forecast(bigint) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. orders のトリガー
-- ---------------------------------------------------------------------------
-- 受注の更新は cron（confirmed ⇄ in_progress）・シミュレーションなどで頻繁にあるので、判定に効く列が変わったときだけ動かす。
CREATE OR REPLACE FUNCTION trg_forecast_link_order()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- 内示の無いテナントでは何もしない
  IF EXISTS (SELECT 1 FROM forecasts WHERE tenant_id = NEW.tenant_id) THEN
    PERFORM forecast_auto_link_order(NEW.id);
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION trg_forecast_link_order() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_forecast_link_order_insert
  AFTER INSERT ON orders
  FOR EACH ROW
  WHEN (NEW.order_type = 'production' AND NEW.product_id IS NOT NULL)
  EXECUTE FUNCTION trg_forecast_link_order();

CREATE TRIGGER trg_forecast_link_order_update
  AFTER UPDATE OF customer_id, product_id, deadline_date, order_type, customer_certainty, status
  ON orders
  FOR EACH ROW
  WHEN (
    OLD.customer_id IS DISTINCT FROM NEW.customer_id
    OR OLD.product_id IS DISTINCT FROM NEW.product_id
    OR OLD.deadline_date IS DISTINCT FROM NEW.deadline_date
    OR OLD.order_type IS DISTINCT FROM NEW.order_type
    OR OLD.customer_certainty IS DISTINCT FROM NEW.customer_certainty
    OR (OLD.status = 'canceled') <> (NEW.status = 'canceled')
  )
  EXECUTE FUNCTION trg_forecast_link_order();

-- ---------------------------------------------------------------------------
-- 4. forecasts のトリガー
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_forecast_link_forecast()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM forecast_auto_link_forecast(NEW.id);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION trg_forecast_link_forecast() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_forecast_link_forecast_insert
  AFTER INSERT ON forecasts
  FOR EACH ROW
  WHEN (NEW.status = 'open' AND NEW.product_id IS NOT NULL)
  EXECUTE FUNCTION trg_forecast_link_forecast();

CREATE TRIGGER trg_forecast_link_forecast_reopen
  AFTER UPDATE OF status ON forecasts
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'open')
  EXECUTE FUNCTION trg_forecast_link_forecast();

-- ---------------------------------------------------------------------------
-- 5. 画面から結び付ける・外す
-- ---------------------------------------------------------------------------
-- 操作できるのは内示を直せるロール（require_forecast_editor、42501）。内示・受注が無い（別テナントを含む）ときは P0002。
--
-- link_forecast_order: 受注を内示に結び付ける。
-- - 同じ内示に結び付いていれば何もしない
-- - 別の内示に結び付いているとき、p_method = 'created_from_forecast'（「受注にする」で作った受注）で、その結び付けが自動なら
--   外して結び付け直す。それ以外は P0001（API で 409）
-- - 修理等の受注は結び付けない（22023）
CREATE OR REPLACE FUNCTION link_forecast_order(
  p_tenant_id   uuid,
  p_forecast_id bigint,
  p_order_id    bigint,
  p_method      text
)
RETURNS SETOF forecast_order_links
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  f forecasts%ROWTYPE;
  o orders%ROWTYPE;
  l forecast_order_links%ROWTYPE;
BEGIN
  PERFORM require_forecast_editor(p_tenant_id);

  IF p_method IS NULL OR p_method NOT IN ('manual', 'created_from_forecast') THEN
    RAISE EXCEPTION 'invalid link method' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO f
    FROM forecasts
   WHERE tenant_id = p_tenant_id
     AND id = p_forecast_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'forecast not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO o
    FROM orders
   WHERE tenant_id = p_tenant_id
     AND id = p_order_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'P0002';
  END IF;
  IF o.order_type <> 'production' THEN
    RAISE EXCEPTION 'only production orders can be linked' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO l
    FROM forecast_order_links
   WHERE order_id = o.id
     AND unlinked_at IS NULL;

  IF FOUND THEN
    IF l.forecast_id = f.id THEN
      RETURN QUERY SELECT * FROM forecast_order_links WHERE id = l.id;
      RETURN;
    END IF;
    IF p_method = 'created_from_forecast' AND l.method = 'auto' THEN
      PERFORM forecast_remove_link(l, 'replaced', auth.uid());
    ELSE
      RAISE EXCEPTION 'order is linked to another forecast' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  PERFORM forecast_insert_link(f.id, o, p_method, NULL, auth.uid());

  RETURN QUERY
    SELECT * FROM forecast_order_links
     WHERE order_id = o.id
       AND unlinked_at IS NULL;
END;
$$;

REVOKE ALL ON FUNCTION link_forecast_order(uuid, bigint, bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION link_forecast_order(uuid, bigint, bigint, text) TO authenticated;

-- unlink_forecast_order: 結び付けを外す。手で外した組み合わせは以後の自動の判定で結び付け直さない。
CREATE OR REPLACE FUNCTION unlink_forecast_order(
  p_tenant_id   uuid,
  p_forecast_id bigint,
  p_order_id    bigint
)
RETURNS SETOF forecast_order_links
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  l forecast_order_links%ROWTYPE;
BEGIN
  PERFORM require_forecast_editor(p_tenant_id);

  SELECT * INTO l
    FROM forecast_order_links
   WHERE tenant_id = p_tenant_id
     AND forecast_id = p_forecast_id
     AND order_id = p_order_id
     AND unlinked_at IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'link not found' USING ERRCODE = 'P0002';
  END IF;

  PERFORM forecast_remove_link(l, 'manual', auth.uid());

  RETURN QUERY SELECT * FROM forecast_order_links WHERE id = l.id;
END;
$$;

REVOKE ALL ON FUNCTION unlink_forecast_order(uuid, bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION unlink_forecast_order(uuid, bigint, bigint) TO authenticated;

-- ---------------------------------------------------------------------------
-- 6. 既存の受注を結び付ける
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_order bigint;
BEGIN
  FOR v_order IN
    SELECT o.id
      FROM orders o
     WHERE o.order_type = 'production'
       AND o.product_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM forecasts f
          WHERE f.tenant_id = o.tenant_id
            AND f.customer_id = o.customer_id
            AND f.product_id = o.product_id
       )
     ORDER BY o.id
  LOOP
    PERFORM forecast_auto_link_order(v_order);
  END LOOP;
END;
$$;

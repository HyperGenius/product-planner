-- 注文書の内示を顧客 × 製品 × 期間の内示として起票する (Issue #726, Epic #721)
--
-- #676 では内示を注文書ごとに order_forecasts へ記録するだけで、同じ製品・月の内示が注文書の数だけ並んでいた。
-- 画面で人が確かめて直せるよう、注文書をまたいだ1件の内示（forecasts）を作り、注文書の明細（order_forecasts、
-- 証跡として残す）から反映する。手で直した内示は注文書で上書きせず、反映しなかった値を履歴（forecast_events）に残す。
--
-- 1. forecasts: 内示。単位は dedupe_key（顧客 × 製品（未照合なら品名）× 期間）で、(tenant_id, dedupe_key) UNIQUE
-- 2. forecast_events: 内示の履歴（追記のみ）
-- 3. order_forecasts に反映先の内示（forecast_id）と明細の納期（delivery_date）を足す
-- 4. reflect_order_forecasts: 注文書1件の明細を内示へ反映する
-- 5. replace_order_forecasts: 明細を置き換えた後に reflect_order_forecasts を呼ぶ
-- 6. 既存の order_forecasts を受信日時の順に反映する
--
-- dedupe_key は列から都度求めず保存する。製品・顧客の FK は ON DELETE SET NULL で、重複製品・重複顧客の統合
-- （merge_products / merge_customers）で統合元が消えても内示は残る。キーを列から求める部分 UNIQUE にすると、
-- SET NULL で別の内示と同じキーになって統合が一意制約で失敗しうるため。統合 RPC の付け替え対象には入れない
-- （order_forecasts と同じ。次の注文書からは統合先の製品の内示になる）。

-- ---------------------------------------------------------------------------
-- 1. forecasts
-- ---------------------------------------------------------------------------
CREATE TABLE forecasts (
  id                      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id               uuid NOT NULL REFERENCES tenants(id),
  -- 内示の単位（forecast_dedupe_key()）。作った後は変えない
  dedupe_key              text NOT NULL,
  -- 顧客不明（Issue #521）の注文書の内示は NULL
  customer_id             bigint REFERENCES customers(id) ON DELETE SET NULL,
  -- 照合できなかった内示は NULL（表記で持つ）
  product_id              bigint REFERENCES products(id) ON DELETE SET NULL,
  product_name_raw        text,
  product_number_raw      text,
  extracted_product_name  text,
  -- 対象期間の開始月・終了月（月の1日）。読めなかった内示は両方 NULL
  period_start            date,
  period_end              date,
  -- 0 は「内示なし」。読めない値は NULL
  quantity                integer CHECK (quantity >= 0),
  -- 日付付きの内示の希望納期。月単位の内示は NULL
  desired_deadline        date,
  certainty               text NOT NULL CHECK (certainty IN ('forecast', 'forecast_tentative')),
  status                  text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'canceled')),
  -- 値を反映した最後の注文書と、その受信日時（order_attachments.created_at）。古い注文書で戻さないために持つ
  source_attachment_id    uuid REFERENCES order_attachments(id) ON DELETE SET NULL,
  source_received_at      timestamptz,
  -- 手で直した内示は注文書で更新しない
  manually_edited_at      timestamptz,
  manually_edited_by      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT forecasts_tenant_dedupe_key UNIQUE (tenant_id, dedupe_key),
  CONSTRAINT forecasts_period_both_or_neither
    CHECK ((period_start IS NULL) = (period_end IS NULL)),
  CONSTRAINT forecasts_period_first_of_month
    CHECK (
      (period_start IS NULL OR EXTRACT(DAY FROM period_start) = 1)
      AND (period_end IS NULL OR EXTRACT(DAY FROM period_end) = 1)
    ),
  CONSTRAINT forecasts_period_ordered CHECK (period_start <= period_end)
);

ALTER TABLE forecasts ENABLE ROW LEVEL SECURITY;

-- 書き込みは取り込み（service role）のみ。手での変更のポリシーは内示の画面（Epic #721 の進め方 2）で足す
CREATE POLICY "tenant members can view forecasts" ON forecasts
  FOR SELECT
  USING (is_tenant_member(tenant_id));

CREATE INDEX idx_forecasts_tenant_customer ON forecasts (tenant_id, customer_id);
CREATE INDEX idx_forecasts_product ON forecasts (product_id);

CREATE TRIGGER forecasts_set_updated_at BEFORE UPDATE ON forecasts
  FOR EACH ROW EXECUTE PROCEDURE public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 2. forecast_events（追記のみ）
-- ---------------------------------------------------------------------------
-- kind:
--   created_from_document  注文書から作った（after に値）
--   updated_from_document  注文書の値で更新した（before / after）
--   document_not_applied   手で直した・取り消した内示なので注文書の値を反映しなかった（before＝今の値 / after＝注文書の値）
--   manually_updated / linked / unlinked / canceled / reopened  内示の画面・受注との結び付けで書く（進め方 2・3）
CREATE TABLE forecast_events (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  forecast_id           bigint NOT NULL REFERENCES forecasts(id) ON DELETE CASCADE,
  kind                  text NOT NULL CHECK (kind IN (
    'created_from_document', 'updated_from_document', 'document_not_applied',
    'manually_updated', 'linked', 'unlinked', 'canceled', 'reopened'
  )),
  -- きっかけの注文書（注文書から反映したとき）
  source_attachment_id  uuid REFERENCES order_attachments(id) ON DELETE SET NULL,
  before                jsonb,
  after                 jsonb,
  -- 手で操作した人（取り込みは NULL）
  actor_id              uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE forecast_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view forecast events" ON forecast_events
  FOR SELECT
  USING (is_tenant_member(tenant_id));

CREATE INDEX idx_forecast_events_forecast ON forecast_events (forecast_id, created_at);

-- ---------------------------------------------------------------------------
-- 3. order_forecasts: 反映先の内示と明細の納期
-- ---------------------------------------------------------------------------
ALTER TABLE order_forecasts
  ADD COLUMN forecast_id   bigint REFERENCES forecasts(id) ON DELETE SET NULL,
  ADD COLUMN delivery_date date;

CREATE INDEX idx_order_forecasts_forecast ON order_forecasts (forecast_id);

-- ---------------------------------------------------------------------------
-- 4. 内示の単位と反映
-- ---------------------------------------------------------------------------

-- 内示の単位。顧客 × 製品（未照合なら品名）× 期間。顧客不明・期間不明・品名も無い明細は同じ単位を決められないので、
-- 注文書の明細ごとの単位にする（同じ注文書を処理し直しても増えない）。
-- 品名は前後・連続の空白（全角を含む）を詰めて小文字にする。
CREATE OR REPLACE FUNCTION forecast_dedupe_key(
  p_customer_id   bigint,
  p_product_id    bigint,
  p_product_name  text,
  p_period_start  date,
  p_period_end    date,
  p_attachment_id uuid,
  p_line_index    integer
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  WITH n AS (
    SELECT NULLIF(
      lower(regexp_replace(btrim(COALESCE(p_product_name, ''), E' \t\r\n　'), E'[\\s　]+', ' ', 'g')),
      ''
    ) AS name
  )
  SELECT CASE
    WHEN p_customer_id IS NULL OR p_period_start IS NULL OR p_period_end IS NULL
      OR (p_product_id IS NULL AND n.name IS NULL)
      THEN 'line:' || p_attachment_id::text || ':' || p_line_index::text
    WHEN p_product_id IS NOT NULL
      THEN 'customer:' || p_customer_id::text || ':product:' || p_product_id::text
        || ':' || p_period_start::text || ':' || p_period_end::text
    ELSE 'customer:' || p_customer_id::text || ':name:' || n.name
        || ':' || p_period_start::text || ':' || p_period_end::text
  END
  FROM n
$$;

-- reflect_order_forecasts: 注文書1件の明細（order_forecasts）を内示へ反映する
--
-- - 同じ単位の明細は数量を合計し（1行でも数量不明なら不明）、希望納期は最も早い日、確度は内示を内々示より優先する
-- - 同じ単位の内示が無ければ作る。数量0（内示なし）からは作らない
-- - あれば注文書の値で更新する。ただし
--   * 手で直した・取り消した内示は更新せず、値が違えば document_not_applied を残す（同じ注文書では1回だけ）
--   * 反映済みの注文書より受信が古い注文書（処理し直し）では更新しない
-- - 明細に反映先の内示の ID を書く
--
-- 手修正の判定は行ロック（FOR UPDATE）の後に読むので、画面からの変更と取り込みが競合しても上書きしない。
-- 作った・更新した・反映しなかった数を返す。
CREATE OR REPLACE FUNCTION reflect_order_forecasts(
  p_tenant_id     uuid,
  p_attachment_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_received_at  timestamptz;
  g              record;
  f              forecasts%ROWTYPE;
  v_id           bigint;
  v_before       jsonb;
  v_after        jsonb;
  v_created      integer := 0;
  v_updated      integer := 0;
  v_not_applied  integer := 0;
BEGIN
  SELECT a.created_at INTO v_received_at
    FROM order_attachments a
   WHERE a.id = p_attachment_id
     AND a.tenant_id = p_tenant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'order attachment not found for tenant';
  END IF;

  FOR g IN
    WITH lines AS (
      SELECT o.*,
             forecast_dedupe_key(
               o.customer_id, o.product_id, o.extracted_product_name,
               o.period_start, o.period_end, o.source_attachment_id, o.line_index
             ) AS k
        FROM order_forecasts o
       WHERE o.tenant_id = p_tenant_id
         AND o.source_attachment_id = p_attachment_id
    )
    SELECT
      k,
      (array_agg(customer_id ORDER BY line_index))[1]             AS customer_id,
      (array_agg(product_id ORDER BY line_index))[1]              AS product_id,
      (array_agg(product_name_raw ORDER BY line_index))[1]        AS product_name_raw,
      (array_agg(product_number_raw ORDER BY line_index))[1]      AS product_number_raw,
      (array_agg(extracted_product_name ORDER BY line_index))[1]  AS extracted_product_name,
      min(period_start)                                           AS period_start,
      min(period_end)                                             AS period_end,
      CASE WHEN count(quantity) = count(*) THEN sum(quantity)::integer END AS quantity,
      min(delivery_date)                                          AS desired_deadline,
      CASE WHEN bool_or(certainty = 'forecast') THEN 'forecast' ELSE 'forecast_tentative' END
                                                                  AS certainty,
      array_agg(line_index)                                       AS line_indexes
    FROM lines
    GROUP BY k
    ORDER BY min(line_index)
  LOOP
    v_id := NULL;
    v_after := jsonb_build_object(
      'quantity', g.quantity,
      'desired_deadline', g.desired_deadline,
      'certainty', g.certainty
    );

    SELECT * INTO f
      FROM forecasts
     WHERE tenant_id = p_tenant_id
       AND dedupe_key = g.k
       FOR UPDATE;

    IF NOT FOUND THEN
      IF g.quantity IS DISTINCT FROM 0 THEN
        INSERT INTO forecasts (
          tenant_id, dedupe_key, customer_id, product_id,
          product_name_raw, product_number_raw, extracted_product_name,
          period_start, period_end, quantity, desired_deadline, certainty,
          source_attachment_id, source_received_at
        )
        VALUES (
          p_tenant_id, g.k, g.customer_id, g.product_id,
          g.product_name_raw, g.product_number_raw, g.extracted_product_name,
          g.period_start, g.period_end, g.quantity, g.desired_deadline, g.certainty,
          p_attachment_id, v_received_at
        )
        RETURNING id INTO v_id;

        INSERT INTO forecast_events (tenant_id, forecast_id, kind, source_attachment_id, after)
        VALUES (p_tenant_id, v_id, 'created_from_document', p_attachment_id, v_after);
        v_created := v_created + 1;
      END IF;
    ELSE
      v_id := f.id;
      v_before := jsonb_build_object(
        'quantity', f.quantity,
        'desired_deadline', f.desired_deadline,
        'certainty', f.certainty
      );

      IF f.manually_edited_at IS NOT NULL OR f.status = 'canceled' THEN
        IF v_before IS DISTINCT FROM v_after AND NOT EXISTS (
          SELECT 1 FROM forecast_events e
           WHERE e.forecast_id = f.id
             AND e.kind = 'document_not_applied'
             AND e.source_attachment_id = p_attachment_id
        ) THEN
          INSERT INTO forecast_events (
            tenant_id, forecast_id, kind, source_attachment_id, before, after
          )
          VALUES (p_tenant_id, f.id, 'document_not_applied', p_attachment_id, v_before, v_after);
          v_not_applied := v_not_applied + 1;
        END IF;
      ELSIF f.source_received_at IS NULL OR f.source_received_at <= v_received_at THEN
        UPDATE forecasts
           SET product_name_raw = g.product_name_raw,
               product_number_raw = g.product_number_raw,
               extracted_product_name = g.extracted_product_name,
               quantity = g.quantity,
               desired_deadline = g.desired_deadline,
               certainty = g.certainty,
               source_attachment_id = p_attachment_id,
               source_received_at = v_received_at
         WHERE id = f.id;

        IF v_before IS DISTINCT FROM v_after THEN
          INSERT INTO forecast_events (
            tenant_id, forecast_id, kind, source_attachment_id, before, after
          )
          VALUES (p_tenant_id, f.id, 'updated_from_document', p_attachment_id, v_before, v_after);
          v_updated := v_updated + 1;
        END IF;
      END IF;
    END IF;

    UPDATE order_forecasts
       SET forecast_id = v_id
     WHERE tenant_id = p_tenant_id
       AND source_attachment_id = p_attachment_id
       AND line_index = ANY (g.line_indexes);
  END LOOP;

  RETURN jsonb_build_object(
    'created', v_created,
    'updated', v_updated,
    'not_applied', v_not_applied
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION reflect_order_forecasts(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION reflect_order_forecasts(uuid, uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 5. replace_order_forecasts: 明細を置き換えた後に内示へ反映する
-- ---------------------------------------------------------------------------
-- 本文は 20261110000000_add_order_forecasts.sql をベースに、明細の納期（delivery_date）と反映を足した。
-- シグネチャは変えていない（p_rows の各要素に delivery_date を足しただけ）。
CREATE OR REPLACE FUNCTION replace_order_forecasts(
  p_tenant_id      uuid,
  p_attachment_id  uuid,
  p_customer_id    bigint,
  p_rows           jsonb
)
RETURNS integer
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM 1
    FROM order_attachments a
   WHERE a.id = p_attachment_id
     AND a.tenant_id = p_tenant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'order attachment not found for tenant';
  END IF;

  DELETE FROM order_forecasts
   WHERE tenant_id = p_tenant_id
     AND source_attachment_id = p_attachment_id;

  INSERT INTO order_forecasts (
    tenant_id, source_attachment_id, line_index, customer_id, product_id,
    product_name_raw, product_number_raw, extracted_product_name,
    period_start, period_end, quantity, certainty, delivery_date
  )
  SELECT
    p_tenant_id, p_attachment_id, r.line_index, p_customer_id, r.product_id,
    r.product_name_raw, r.product_number_raw, r.extracted_product_name,
    r.period_start, r.period_end, r.quantity, r.certainty, r.delivery_date
  FROM jsonb_to_recordset(COALESCE(p_rows, '[]'::jsonb)) AS r(
    line_index              integer,
    product_id              bigint,
    product_name_raw        text,
    product_number_raw      text,
    extracted_product_name  text,
    period_start            date,
    period_end              date,
    quantity                integer,
    certainty               text,
    delivery_date           date
  );

  GET DIAGNOSTICS v_count = ROW_COUNT;

  PERFORM reflect_order_forecasts(p_tenant_id, p_attachment_id);

  RETURN v_count;
END;
$$;

REVOKE EXECUTE ON FUNCTION replace_order_forecasts(uuid, uuid, bigint, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION replace_order_forecasts(uuid, uuid, bigint, jsonb)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 6. 既存の明細を受信日時の順に反映する
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  a record;
BEGIN
  FOR a IN
    SELECT DISTINCT oa.id, oa.tenant_id, oa.created_at
      FROM order_attachments oa
      JOIN order_forecasts o ON o.source_attachment_id = oa.id
     ORDER BY oa.created_at, oa.id
  LOOP
    PERFORM reflect_order_forecasts(a.tenant_id, a.id);
  END LOOP;
END;
$$;

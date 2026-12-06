-- ③「受注の無い製造を確かめる」で確かめた結果の記録 (Issue #745, Epic #739)
--
-- ③の「受注を起票する」の行で、受注を起票しないと確かめた結果（予備として残す・見込みで作った）を
-- (製品, 日報の顧客先) ごとに1件持つ。記録したときの行の数量（qty）を残し、今の行の数量がそれ以下のあいだは
-- ③に数えず「引き当てた・確かめた実績」に並べる。数量が増えたら③の「受注を起票する」に戻る（判定は API が都度行う）。
--
--   kind         spare（予備として残す。受注数を超えて作った行）/ speculative（見込みで作った。受注の無い製品の行）
--   customer_id  ③の行の日報の顧客先（照合できた顧客）。照合できていない実績は NULL で、NULL も1つの値として UNIQUE にする
--   qty          記録したときの行の数量（すべての期間の実績での、工程のうち一番多い数）。API が求める
--
-- 記録し直す（数量が増えてまた確かめた）ときは同じ行を書き換える。取り消す・元に戻すは行を消す。
-- 書き込めるロールの制限は API 側（引き当て・別名辞書と同じ）。
-- 製品・顧客を消したら一緒に消す。製品・顧客の統合 RPC の付け替え対象には入れない（統合元の記録は消え、
-- 統合先の行は次に③を開いたときにまた確かめる）。

CREATE TABLE daily_report_unordered_reviews (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  product_id   bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  customer_id  bigint REFERENCES customers(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('spare', 'speculative')),
  qty          integer NOT NULL CHECK (qty > 0),
  recorded_by  uuid NOT NULL REFERENCES auth.users(id),
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT daily_report_unordered_reviews_key
    UNIQUE NULLS NOT DISTINCT (tenant_id, product_id, customer_id)
);

ALTER TABLE daily_report_unordered_reviews ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view daily_report_unordered_reviews"
  ON daily_report_unordered_reviews FOR SELECT
  USING (is_tenant_member(tenant_id));

CREATE POLICY "tenant members can insert daily_report_unordered_reviews"
  ON daily_report_unordered_reviews FOR INSERT
  WITH CHECK (is_tenant_member(tenant_id) AND recorded_by = auth.uid());

CREATE POLICY "tenant members can update daily_report_unordered_reviews"
  ON daily_report_unordered_reviews FOR UPDATE
  USING (is_tenant_member(tenant_id))
  WITH CHECK (is_tenant_member(tenant_id) AND recorded_by = auth.uid());

CREATE POLICY "tenant members can delete daily_report_unordered_reviews"
  ON daily_report_unordered_reviews FOR DELETE
  USING (is_tenant_member(tenant_id));


-- ---------------------------------------------------------------------------
-- 確かめた結果を記録する。同じ (製品, 日報の顧客先) の記録があれば書き換える
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_daily_report_unordered_review(
  p_tenant_id    uuid,
  p_product_id   bigint,
  p_customer_id  bigint,
  p_kind         text,
  p_qty          integer
)
RETURNS daily_report_unordered_reviews
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_row  daily_report_unordered_reviews;
BEGIN
  INSERT INTO daily_report_unordered_reviews AS r
    (tenant_id, product_id, customer_id, kind, qty, recorded_by, recorded_at)
  VALUES
    (p_tenant_id, p_product_id, p_customer_id, p_kind, p_qty, auth.uid(), now())
  ON CONFLICT ON CONSTRAINT daily_report_unordered_reviews_key DO UPDATE
    SET kind = EXCLUDED.kind,
        qty = EXCLUDED.qty,
        recorded_by = EXCLUDED.recorded_by,
        recorded_at = EXCLUDED.recorded_at
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION record_daily_report_unordered_review(uuid, bigint, bigint, text, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION record_daily_report_unordered_review(uuid, bigint, bigint, text, integer)
  TO authenticated;

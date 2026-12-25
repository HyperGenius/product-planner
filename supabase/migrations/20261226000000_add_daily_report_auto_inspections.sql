-- 自動検査機の結果の保存 (Issue #820)
--
-- 検査部門のブックの `YYMM自動検査機結果` シートの1行を1行として保存する。同じロットをこの後で外観検査しているので、
-- 受注の進捗の入力になる daily_report_entries には入れない（入れると二重計上になる。#817）。
-- 外観検査の検査数との突き合わせ（GET /daily-reports/inspection-lot-differences）にだけ使う。
--
-- 書き込みは cron（service role）のみ。daily_report_entries と同じく RLS を有効にして SELECT ポリシーだけを作る。

CREATE TABLE daily_report_auto_inspections (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  source_file_id  uuid NOT NULL REFERENCES daily_report_files(id) ON DELETE CASCADE,
  sheet_name      text NOT NULL,
  row_no          integer NOT NULL CHECK (row_no > 0),
  -- 自動検査日
  work_date       date,
  homeworker_raw  text,
  -- 抜き絞り日。ロット番号は抜き絞りの期間が変わると使い回されるので、どの期間のロットかを見分けるのに使う
  drawing_date    date,
  lot_raw         text,
  input_qty       integer,
  defect_qty      integer,
  good_qty        integer CHECK (good_qty >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT daily_report_auto_inspections_sheet_row_key UNIQUE (tenant_id, sheet_name, row_no)
);

ALTER TABLE daily_report_auto_inspections ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant members can view daily report auto inspections"
  ON daily_report_auto_inspections
  FOR SELECT
  USING (is_tenant_member(tenant_id));

CREATE INDEX idx_daily_report_auto_inspections_source_file
  ON daily_report_auto_inspections (source_file_id);

-- replace_daily_report_sheet_entries（20261003000000）と同じ規則で、シート単位で最新版に丸ごと置き換える。
-- 版の管理（daily_report_sheets）と advisory lock のキーも共有する（シート名は製造・外観検査と重ならない）。
CREATE OR REPLACE FUNCTION replace_daily_report_auto_inspections(
  p_tenant_id       uuid,
  p_source_file_id  uuid,
  p_sheet_name      text,
  p_rows            jsonb
)
RETURNS text
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_new_version_at   timestamptz;
  v_new_received_at  timestamptz;
  v_current          daily_report_sheets%ROWTYPE;
  v_row_count        integer;
BEGIN
  SELECT COALESCE(f.file_modified_at, f.received_at), f.received_at
    INTO v_new_version_at, v_new_received_at
    FROM daily_report_files f
   WHERE f.id = p_source_file_id
     AND f.tenant_id = p_tenant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'daily report file not found for tenant';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('daily_report_sheet:' || p_tenant_id::text || ':' || p_sheet_name, 0)
  );

  SELECT * INTO v_current
    FROM daily_report_sheets s
   WHERE s.tenant_id = p_tenant_id
     AND s.sheet_name = p_sheet_name;

  IF FOUND
     AND (v_current.source_version_at, v_current.source_received_at)
         > (v_new_version_at, v_new_received_at) THEN
    RETURN 'stale';
  END IF;

  DELETE FROM daily_report_auto_inspections
   WHERE tenant_id = p_tenant_id
     AND sheet_name = p_sheet_name;

  INSERT INTO daily_report_auto_inspections (
    tenant_id, source_file_id, sheet_name, row_no,
    work_date, homeworker_raw, drawing_date, lot_raw, input_qty, defect_qty, good_qty
  )
  SELECT
    p_tenant_id, p_source_file_id, p_sheet_name, r.row_no,
    r.work_date, r.homeworker_raw, r.drawing_date, r.lot_raw, r.input_qty, r.defect_qty, r.good_qty
  FROM jsonb_to_recordset(COALESCE(p_rows, '[]'::jsonb)) AS r(
    row_no          integer,
    work_date       date,
    homeworker_raw  text,
    drawing_date    date,
    lot_raw         text,
    input_qty       integer,
    defect_qty      integer,
    good_qty        integer
  );

  GET DIAGNOSTICS v_row_count = ROW_COUNT;

  INSERT INTO daily_report_sheets (
    tenant_id, sheet_name, source_file_id, source_version_at, source_received_at,
    entry_count, updated_at
  )
  VALUES (
    p_tenant_id, p_sheet_name, p_source_file_id, v_new_version_at, v_new_received_at,
    v_row_count, now()
  )
  ON CONFLICT (tenant_id, sheet_name) DO UPDATE SET
    source_file_id     = EXCLUDED.source_file_id,
    source_version_at  = EXCLUDED.source_version_at,
    source_received_at = EXCLUDED.source_received_at,
    entry_count        = EXCLUDED.entry_count,
    updated_at         = EXCLUDED.updated_at;

  RETURN 'replaced';
END;
$$;

REVOKE EXECUTE ON FUNCTION replace_daily_report_auto_inspections(uuid, uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION replace_daily_report_auto_inspections(uuid, uuid, text, jsonb)
  TO service_role;

-- 保存済みの自動検査機のファイルは「対象シートなし」で parsed になっているので、次の cron で読み直す
UPDATE daily_report_files
   SET parse_status = 'pending'
 WHERE parse_status = 'parsed'
   AND file_name LIKE '%自動検査機結果%';

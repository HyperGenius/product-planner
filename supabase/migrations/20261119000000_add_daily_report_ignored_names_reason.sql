-- 日報の製品をつなぐ: 「受注待ち」を持つ (Issue #792)
--
-- 日報の製品の表記が、受注がまだ起票されていないために製品マスタに無いとき、製造部門は受注を
-- 起票できない。「受注待ち」にして①の作業から外し、受注の起票後にあらためてつなげるようにする。
--
-- 「対象外」(daily_report_ignored_names) と同じく、未照合キューに出さないだけで照合結果には影響しない。
-- キー・RLS・書き込みのロールが同じなので専用テーブルは作らず、理由の列で区別する。
-- 既存の行はすべて 'ignored'（対象外）。
ALTER TABLE daily_report_ignored_names
  ADD COLUMN reason text NOT NULL DEFAULT 'ignored'
    CONSTRAINT daily_report_ignored_names_reason_values
    CHECK (reason IN ('ignored', 'awaiting_order'));

-- 受注待ちは製品の表記だけ（顧客先が決まっていて製品マスタに無い表記）
ALTER TABLE daily_report_ignored_names
  ADD CONSTRAINT daily_report_ignored_names_awaiting_order_product_only
    CHECK (reason = 'ignored' OR kind = 'product');

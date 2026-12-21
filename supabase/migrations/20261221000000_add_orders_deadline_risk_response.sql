-- 社長ダッシュボードの「納期に間に合わない注文」への対応状況 (Issue #803)
--
-- 社長が1タップで残す印。`orders.status`（承認・生産のライフサイクル）とは別の軸なので別カラムにする。
--   customer_negotiating : 顧客と納期を調整中
--   acknowledged         : 内容を確認した（進捗遅れ。担当者のアクションが決まるまでの暫定）
-- NULL は未対応。印のある注文はダッシュボードの「納期に間に合わない注文」の件数から外し、「対応中・対応済み」に出す。
-- 納期リスクの判定は保存せず参照のたびに求める（フロントの `lib/deadline-risk.ts`）ので、ここには印だけを持つ。

ALTER TABLE orders
  ADD COLUMN deadline_risk_response text,
  ADD COLUMN deadline_risk_responded_at timestamptz,
  ADD CONSTRAINT orders_deadline_risk_response_values
    CHECK (deadline_risk_response IS NULL OR deadline_risk_response IN ('customer_negotiating', 'acknowledged'));

COMMENT ON COLUMN orders.deadline_risk_response IS
  '納期リスクへの対応状況（customer_negotiating / acknowledged / NULL=未対応）。Issue #803';
COMMENT ON COLUMN orders.deadline_risk_responded_at IS
  '納期リスクへの対応状況を最後に変えた日時。Issue #803';

---
paths:
  - "backend/app/**/*forecast*"
  - "backend/app/services/pdf_order_parsing_service.py"
  - "backend/__tests__/**/*forecast*"
  - "frontend/src/**/*forecast*"
  - "frontend/src/app/orders/forecasts/**"
  - "frontend/src/components/forecasts/**"
  - "supabase/migrations/*forecast*"
---

# 内示（注文書の内示・内々示、`forecasts`、受注との結び付け）

- **内示は受注にしない（Issue #676）**: 注文書の内示・内々示の明細（確度 `forecast` / `forecast_tentative`）は全顧客で起票せず、
  `_process_line_items()` が振り分けて RPC `replace_order_forecasts` で注文書（ステージング行）ごとに `order_forecasts` へ保存する。
  取り込みの経路を足すときも明細を `_process_line_item()` に直接渡さず `_process_line_items()` を通す。期間は抽出スキーマの
  `forecast_period_start` / `forecast_period_end`（`order_forecast_service.FORECAST_PERIOD_PROPERTIES`。PDF とメール本文で共有し、
  strict な構造化出力なので `required` にも入れる）。古い注文書の内示は前回比のために残す。製品・顧客の FK は ON DELETE SET NULL で、
  統合 RPC の付け替え対象に入れていない。詳細は [docs/features/pdf-order-parsing.md](../../docs/features/pdf-order-parsing.md#内示は受注にせず記録するissue-676)
  - **内示（`forecasts`、Issue #726・Epic #721）**: `replace_order_forecasts` が同じトランザクションで SQL 関数 `reflect_order_forecasts()` を呼び、
    顧客 × 製品（未照合なら品名）× 期間の内示へ反映する。単位は `forecast_dedupe_key()` の値を `dedupe_key` に**保存**して UNIQUE にする
    （列から求める部分 UNIQUE だと、FK の SET NULL で別の内示と同じキーになり製品・顧客の統合が失敗しうる）。**手で直した（`manually_edited_at`）・
    取り消した内示は注文書で更新しない**（`document_not_applied` の履歴だけ残す）ので、内示を書き換える画面の API は必ず `manually_edited_at` を立てる。
    受信が古い注文書は `source_received_at` で弾く。判定は行ロックの後に読むため Python に移さない。詳細は
    [docs/features/pdf-order-parsing.md](../../docs/features/pdf-order-parsing.md#内示forecastsへの反映issue-726epic-721)
  - **内示の画面（Issue #728）**: `/orders/forecasts`（一覧）・`/[id]`（詳細）、API `routers/transaction/forecasts.py`。画面からの書き込みは
    SECURITY DEFINER の RPC（`update_forecast_values` / `set_forecast_status`、`p_tenant_id` 必須）だけで、`forecasts` / `forecast_events` に
    UPDATE・INSERT のポリシーを足さない（直接書けると履歴が残らず、`manually_edited_at` を立てずに直すと次の注文書で戻る）。直せるロールは
    Backend `FORECAST_EDITOR_ROLES`・RPC `require_forecast_editor()`・Frontend `FORECAST_EDITOR_ROLES` の3か所を揃える。「受注にする」は
    `buildNewOrderHref()`（戻り先 `/orders/forecasts`）。詳細は [docs/features/forecasts.md](../../docs/features/forecasts.md)
  - **受注との結び付け（Issue #730）**: `forecast_order_links` は受注・内示の**トリガー**（`forecast_auto_link_order()` / `forecast_auto_link_forecast()`）が
    自動で書くので、受注を作る・変える経路（RPC を含む）を足しても結び付けの呼び出しは要らない。判定に効く `orders` の列（顧客・製品・希望納期・種別・確度・
    取り消し）を足す・変えるときはトリガーの `UPDATE OF` と `WHEN` を合わせる（cron の `confirmed ⇄ in_progress` で動かさないため状態は取り消しの出入りだけ見る）。
    受注1件は内示1件まで（外した行を除く部分 UNIQUE。並行した判定は `ON CONFLICT DO NOTHING`）、外した結び付けは行を消さず `unlink_reason` を残し、
    手で外した組み合わせ（`manual`）は自動で結び付け直さない。受注済み数量・状態は保存せず API で求める（`ordered_summary()`）。受注を変える
    ミューテーションは `invalidateOrdersAndShipments()` で `["forecasts"]` も無効化する。手での結び付けは SECURITY DEFINER の RPC
    `link_forecast_order` / `unlink_forecast_order` だけ（P0001 → 409）
  - **日報の実績に並べる内示（Issue #732）**: ③（未割当の理由が `no_candidate_order` のまとまり）と作り置きの行に、その製品のまだ受注になっていない内示を
    `GET /daily-reports/coverage` の `groups[].forecasts`・`GET /daily-reports/stock-estimates` の `items[].forecasts` で載せる（API は足さない）。判定は内示の画面と同じ
    `forecast_service.product_forecast_marks()`（`ordered_summary()` / `is_past_forecast()`）で、読み出しは `forecast_mark_service.load_product_forecast_marks()`。
    顧客は問わない（#625・商流）。印だけで**分類・ハブの件数・要確認は変えない**。内示・受注を変えるミューテーションは `["daily-report-coverage"]` / `["daily-report-stock"]` も
    無効化する。③・作り置きを描画するテストのフィクスチャには `forecasts: []` が要る。照合状況のサービスの unit テストの `_FakeQuery` は `.is_()`（IS NULL）と
    `.not_.is_()`（IS NOT NULL）を区別する

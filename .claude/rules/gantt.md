---
paths:
  - "frontend/src/gantt/**"
  - "frontend/src/components/schedule/**"
  - "frontend/src/app/schedule/**"
  - "frontend/src/lib/schedule-*"
  - "frontend/src/hooks/use-schedules.ts"
  - "frontend/src/types/schedule*"
  - "frontend/e2e/gantt-*"
  - "backend/app/services/schedule_shift_service.py"
  - "backend/app/routers/transaction/production_schedules.py"
  - "backend/app/routers/transaction/orders/schedule_shift.py"
  - "backend/__tests__/**/*schedule*"
---

# ガントチャート・生産スケジュール画面

- **ガントチャート**: `frontend/src/gantt/` のカスタム実装を使用。`gantt-task-react` は削除済みのため参照しない
  - 生産スケジュールの週次表示は、同じ受注・工程（`process_routing_id`）のセグメントを `GanttTask.rowId` で1行に並べ、
    バーはセグメントごとに描く。先頭〜最後の1本にまとめると、隙間に詰めて飛び飛びになった工程の空き時間まで作業中に見える（Issue #535）
  - 月次表示（オーダー別・フラット）も週次と同じく行をまとめる（Issue #537）。日次・設備グループ別は1セグメント1行のまま。均一グリッド（月次・日次）の開始列は
    **切り捨て**（開始時刻を含む列）、終了列は切り上げ。切り上げにすると月次で 09:00 開始のバーが翌日の列に描かれて1日ずれる
  - ラベル・注文行（Issue #579）: `GET /production-schedules` はレスポンスモデル `ProductionScheduleItem` で、Frontend の `Schedule` と揃える。
    **受注の希望納期の DB 列は `orders.deadline_date`**（API・画面では `desired_deadline` と呼ぶ。埋め込みの `select` に `desired_deadline` と書くと
    42703 になり、モックの unit テストでは気づけない。埋め込みを変えたら integration テスト `test_production_schedules_by_period.py` を流す）。
    API は表示期間と重なるセグメントしか返さないので、期間外へ続くかは同 API の `process_/order_start/end_datetime`（期間外を含む範囲）で判定する。
    グループ行の細いサマリーバー・子行（`parentId`）の折りたたみ・続きの印（`continuesBefore/After`）は `src/gantt` の汎用機能で、
    注文・顧客などの語は `components/schedule` 側に置く。詳細は [docs/features/production-schedule-gantt.md](../../docs/features/production-schedule-gantt.md)
  - バーの状態表示（Issue #580）: 色は製品ではなく工程の状態（`processDisplayState()`）を表す。**進捗の行が無い工程は「計画のみ」
    （未着手・遅れにしない）**。`src/gantt` には汎用の `appearance` / `badge` / `markers` だけを置き、状態名は `components/schedule` 側。
    凡例の見本は実際の `TaskBar` で描いて見た目と食い違わせない。納期マーカーは日付のみの値を `parseISO` で読み、**日の終わり**
    （翌日 0:00）に引く。超過判定は希望納期のときだけ（完成見込みは計画の終了から算出するので常に間に合う）。詳細は
    [docs/features/production-schedule-gantt.md](../../docs/features/production-schedule-gantt.md)
  - ラベル列（Issue #589）: どの行も**2行以内**に収め（3行以上は詰まって読めない）、納期・注文番号などはラベルに足さず詳細シートに置く。
    顧客は**通称**（`customers.alias`、`scheduleCustomerLabel()`）、設備は**呼称**（`short_name`）と呼び分ける（日報Excelの用語。統一しない）。
    状態・納期超過はアイコンのみで、対応表は `state-badge.tsx` の `STATE_ICONS` 1か所からラベル列・凡例・詳細シートに描く。
    凡例は常時表示せずツールバーのボタンで差し込む（**ポップオーバーにしない**: 外側のタップで閉じるのでタブレットで行と見比べられない）
  - 顧客の絞り込み（Issue #597）は API に渡さず**フロントで行う**（選択肢を表示期間の顧客から作るので、取得は全顧客分が要る）。
    詳細シートは絞り込み後、日報の進捗は絞り込み前のスケジュールから組む（絞り込みの変更で進捗を取り直さない）
  - E2E でバーの「行」を比べるときは、グリッド要素の親（行 = ラベルセル＋グリッド、#578）の並び順で見る（`gantt-segment-bars.spec.ts` の `rowOf()`）
  - タブレット対応（Issue #581）: 詳細はホバーのツールチップに頼らず、タップで開く詳細シート（モーダルにせずガントの右に並べる `aside`）に出す。
    タップは `src/gantt` の `onRowClick` / `onTaskClick` で、**スワイプの終わりのクリックを無視する判定（ポインタの移動量・スクロール量）は
    `src/gantt` 側にある**ので、ガントの中に別のクリックハンドラを足すときも `isTap()` を通す。シートの中身は表示中のスケジュールと進捗から
    `lib/schedule-detail-utils.ts` で組み立てる。スケジュールの直接編集は `president` のみ（Frontend `SCHEDULE_EDITOR_ROLES` と
    Backend `SCHEDULE_EDITOR_ROLES`（`services/schedule_shift_service.py`）を揃える）。表示の選択の保存は `useLocalStorageState()`（`useSyncExternalStore`。エフェクトで
    localStorage を読んで setState しない）で、保存値は外部入力として `parse` で検証する
  - 工程の前倒し・後ろ倒し（Issue #582）: 計算は純粋関数 `schedule_shift_service.plan_process_shift()`（元の開始から稼働日を数えた日の同じ時刻を起点に、
    稼働時間ベースの所要時間で詰め直す。前工程の終了より前には置かない。
    ただし日報で完了した前工程は予定の行が先の日付に残るので下限・完成見込みに数えず、前倒しは今日（JST）で止める、#815）、保存は RPC `shift_order_process_schedules`（計算に使った注文の全セグメントと
    突き合わせて違えば失敗）。**RPC で「やり直して」を表すエラーに `40001` を使わない**（PostgREST が再試行対象として 504 にする。`P0001` 等にする）。
    遅れの基準 `planned_end_datetime` は `order_process_progress` の列ではなく参照 API がスケジュールから都度求めるので、スケジュールを変えたら進捗の
    クエリを無効化するだけでよい。着手日は `scheduling_start_date` を優先するので、注文の最初の工程を動かす経路は作業開始日も合わせる
    （#400 の自動遷移が追従しない）。承認時のスケジューラ `schedule_order()` は**テナントの稼働カレンダーを使っていない**（`calendar_config` 未指定＝土日のみ休み）。
    プレビューのバーは `src/gantt` の `isGhost` / `dimmed` で重ね、既存の行の rowId に並べる（ゴーストだけの行を作らない）。詳細は
    [docs/features/production-schedule-gantt.md](../../docs/features/production-schedule-gantt.md#工程の前倒し後ろ倒しissue-582)
  - jsdom には `PointerEvent` が無く、`fireEvent.pointerDown(el, { clientX })` の座標が入らない。座標が要るテストは、そのファイルだけ
    `MouseEvent` を継承した `PointerEvent` を `window` に当てる（前例は `gantt/components/gantt-chart.test.tsx`）。E2E でスワイプを再現するときは
    CDP の `Input.dispatchTouchEvent`（`gantt-tablet-touch.spec.ts`）
  - 稼働時間スロットの終了列は `binarySearchFirstGe`（終了時刻ちょうどのスロットは塗らない）。`FirstGt` にすると 10:00 終了のバーが
    10:00 開始の後工程と1列重なる（#163 で一度 `FirstGt` にして #535 で戻した）。詳細は [docs/features/gantt-date-math.md](../../docs/features/gantt-date-math.md)
  - 生産スケジュール画面は**固定ラベル列＋1つのスクロールコンテナ**（Issue #578）。ヘッダーと本体を別々の `overflow` 要素に
    分けない（両方向の sticky が効かない）。ラベルはバーの外に描かず `renderRowLabel` で列に出す（`hideLabel` は廃止）。
    ページの高さは `100dvh` からレイアウトのヘッダー・余白を引いた値で決め打ちしている。詳細は
    [docs/features/production-schedule-gantt.md](../../docs/features/production-schedule-gantt.md)

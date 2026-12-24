# シミュレーションエンジン 仕様書

受注に対して「工程ごとの生産スケジュール」を自動算出する機能の設計・実装仕様。

---

## 概要

シミュレーションエンジンは、製品の工程ルーティング・設備の空き状況・稼働カレンダーを参照し、
受注の生産スケジュール（各工程の開始・終了日時）を算出する。  
算出結果は **ドライラン（DB 非保存）** と **確定（DB 保存）** の 2 モードで動作する。

---

## ワークフロー全体図

```
[ユーザー: 受注入力]
       ↓
POST /orders/simulate          ← dry_run=True, DB 書き込みなし
       ↓
[シミュレーション結果表示]
  - 算出納期 (calculated_deadline)
  - 実現可能フラグ (is_feasible)
  - 工程別スケジュール一覧
       ↓
[ユーザー: 内容を確認して「確定」]
       ↓
POST /orders/{id}/confirm      ← dry_run=False, DB に production_schedules 保存
       ↓
[受注ステータス = confirmed / ガントチャートに反映]
       ↓
PATCH /production-schedules/{id}  ← ガントチャート上でドラッグ手動修正（任意）
```

---

## スケジューリングアルゴリズム

**実装ファイル**: `backend/app/scheduler_logic.py` — `schedule_order()`

### 入力パラメータ

| パラメータ | 型 | 説明 |
|---|---|---|
| `order_id` | `int \| None` | 既存受注 ID。新規シミュレーション時は `None` |
| `product_id` | `int` | 製品 ID |
| `quantity` | `int` | 生産数量 |
| `tenant_id` | `str` | テナント ID（RLS 用） |
| `start_time` | `datetime \| None` | 作業着手の基準時刻。`None` の場合は現在時刻（JST）。受注の `scheduling_start_date`（作業開始日）が設定されていれば、`orders` ルーターがその日の稼働開始時刻（JST 09:00）を変換して渡す（Issue #372） |
| `dry_run` | `bool` | `True` = 算出のみ / `False` = DB 保存 |
| `calendar_config` | `CalendarConfig \| None` | 稼働カレンダー設定 |
| `settings_repo` | `SchedulingSettingsRepository \| None` | スケジューリング設定リポジトリ |
| `standalone` | `bool` | `True` = 既存スケジュールを無視した単体換算モード（後述） |
| `desired_deadline` | `str \| None` | 顧客希望納期。`RoutingUnconfirmedError` に付与して呼び出し側で利用 |

### 工程確定ガード（#197 / #198 追加）

`dry_run=False`（確定モード）の場合、スケジューリング処理の冒頭で工程確定状態をチェックする。

```
routings = get_routings_by_product(product_id)

if not routings:
    raise ValueError("工程が見つかりません")          # HTTP 400

if not dry_run and not routings_are_confirmed(routings):
    raise RoutingUnconfirmedError(desired_deadline)  # HTTP 422
```

| 状態 | `dry_run=True` | `dry_run=False` |
|---|---|---|
| 工程なし | `ValueError` (400) | `ValueError` (400) |
| 未確定工程あり | 通過（シミュレーション可） | `RoutingUnconfirmedError` (422) |
| 全工程確定済み | 通過 | 通過 |

**`RoutingUnconfirmedError`** は `ValueError` のサブクラスで `desired_deadline` 属性を持つ。  
`confirm_order` エンドポイントはこれを HTTP 422 + `{"error": "routing_unconfirmed", "desired_deadline": "..."}` に変換する。

**`routings_are_confirmed(routings) -> bool`** は `scheduler_logic.py` に定義されたヘルパー関数。  
工程が 0 件、または任意の工程の `is_confirmed=False`（フィールド不在を含む）で `False` を返す。

---

### アルゴリズムステップ

```
1. products → process_routings を sequence_order 昇順で取得
   ↓ 工程確定ガード（dry_run=False 時のみ）

2. 工程ごとにループ:

   a. 所要時間の計算
      duration_sec = setup_time_seconds + (unit_time_seconds × quantity)
      duration <  0 なら InvalidRoutingDurationError（→ HTTP 422 invalid_routing_duration）
      duration == 0 は「マイルストーン工程」として受理（→ b'）

   b'. マイルストーン工程（duration == 0）: 検査・承認・出荷判定など作業時間を持たない工程。
       設備選定・ギャップ詰め込みをスキップし、直前工程の終了時刻（current_process_start）を
       get_next_available_start_time() で稼働時間内に正規化した時刻に start == end の
       ゼロ長セグメントを 1 件生成する。設備は占有しないため equipment_id = NULL。
       current_process_start は start へ進める（単調増加を維持）。（Issue #378）

   b. 設備の選択（equipment_group_id が NULL の場合は設備不要）
      equipment_group_members から設備 ID 一覧を取得
      各設備について以下の順で候補時刻を計算:

      [ギャップ詰め込みフロー]
      1. スケジューリングパラメータを解決（設備 > グループ > グローバルの優先度）
         - guard_time_minutes: スケジュール間のバッファ時間
         - min_slot_minutes:   利用可能と見なすギャップの最低時間
         - max_fragments:      1 工程の最大分割数
      2. 既存スケジュールのギャップリストを構築（guard_time を考慮）
      3. greedy にギャップへ詰め込み（split_work_in_window）
      4. 断片数 > max_fragments または全量未収容 → フォールバックへ
      5. [フォールバック] 末尾追加: max(last_end_time, 前工程終了) から開始

      最も早く完了できる設備を選定

   c. 複数日への分割
      ギャップ詰め込み成功時 → 算出済みセグメントをそのまま使用
      フォールバック時 → split_work_across_days() で分割

   d. スケジュールレコードの生成（dry_run=False 時は DB INSERT）

   e. current_process_start を今工程の最終セグメント end_datetime に更新

3. 全工程分のスケジュールセグメントを返す
```

### 設備を使用中とみなす予定（Issue #811）

空きの計算（`ScheduleRepository.get_schedules_by_equipment()`）と末尾への追加（`get_last_end_time()`）は、
次の予定を除いて読む。予定の行は、ガントで計画と実績を比べるために残っているだけで、設備はもう使わない。

- `orders.status` が `shipped` / `completed` / `canceled` の受注（`NON_OCCUPYING_ORDER_STATUSES`）
- 日報の進捗（`order_process_progress.status`）が `completed` の工程

進捗の行が無い工程（日報を使っていないテナント、日報で追わない工程）は、これまでどおり使用中とみなす。
完了していない工程は、計画の日を過ぎていても扱いを変えない。

- `order_process_progress` は `production_schedules` と直接の外部キーが無く埋め込めないので、`fetch_completed_processes()` で
  別に読む。読むのは予定に出てきた受注の分だけで、同じリポジトリ（リクエスト、cron は受注ごとに作る）の中では同じ受注を読み直さない。
  進捗は再計算で `completed` から戻ることがあるので、リクエストをまたいで持たない
- 工程のずらしの重なりの判定（`schedule_shift_service._fetch_other_segments()`）も同じ条件で除く
- Go 計算サービスのシャドー比較には、除いた後の予定が渡る（受注 ID は渡さない）
- ガントの表示（`get_by_period()`）は除かない

### スケジューリングパラメータ設定

| パラメータ | デフォルト | 説明 |
|---|---|---|
| `guard_time_minutes` | 0 | スケジュール間の最小バッファ（段取り替え時間） |
| `min_slot_minutes` | 0 | ギャップを利用可能と見なす最低時間 |
| `max_fragments` | 10 | 1 工程あたりの最大セグメント分割数 |

設定の優先度: **設備 > 設備グループ > グローバル（テナント全体）**

- グローバル設定: `GET/PUT /scheduling-settings` または `/settings/scheduling` ページ
- 設備グループ・設備: 各マスタ管理画面の「スケジューリング設定」欄

### dry_run フラグの動作

| `dry_run` | 動作 |
|---|---|
| `True` | スケジュールを計算して返すのみ。DB への書き込みなし |
| `False` | 計算後に `production_schedules` へ INSERT。受注ステータスも更新 |

### standalone モード

`standalone=True` を渡すと、設備の選択時に `production_schedules` の参照をスキップし、
稼働カレンダーのみに基づいた純粋な工程所要時間を計算する。

| `standalone` | 動作 |
|---|---|
| `False`（デフォルト） | 確定済みスケジュールのギャップ埋め・末尾追加を行う通常モード |
| `True` | 既存スケジュールを無視。`current_process_start` から即時割り当て |

**用途**: 工程管理モーダルの「個数からの目安」（表の下の1行。前提の説明はダイアログのヘルプに置く。#717）。  
単位時間の入力ミス検出のため「他の受注がない場合に N 個でおよそ何日かかるか」を表示する際に使用する。  
受注管理側の通常シミュレーション（`standalone=False`）とは計算ロジックを共有しており、  
カレンダー・稼働時間・複数日分割のルールは同一のエンジンが適用される。

---

## カレンダーロジック

**実装ファイル**: `backend/app/utils/calendar.py`, `backend/app/services/calendar_service.py`

### デフォルト稼働条件

| 項目 | 値 |
|---|---|
| 稼働時間 | 9:00 〜 17:00 |
| 昼休憩 | 12:00 〜 13:00（スケジュール計算から除外） |
| 1 日の最大稼働時間 | 7 時間（`MAX_DAILY_WORK_HOURS`） |
| 定休日 | 土・日（デフォルト） |

### work_calendars テーブルによるオーバーライド

`work_calendars` テーブルの `is_holiday` フラグで、祝日追加・休日出勤を設定できる。

| `is_holiday` | 意味 | 優先度 |
|---|---|---|
| `true` | その日を休日として扱う（平日でも休み） | 高 |
| `false` | その日を稼働日として扱う（土日でも稼働） | 高 |

DB に登録がない日は「土日 = 休日、平日 = 稼働」のデフォルトに従う。

### CalendarConfig の役割

```python
class CalendarConfig:
    holidays: set[date]   # is_holiday=True のレコード
    workdays: set[date]   # is_holiday=False のレコード（土日出勤など）

    def is_holiday(self, dt: datetime) -> bool:
        # workdays に含まれる → False（稼働）
        # holidays に含まれる → True（休日）
        # それ以外 → weekday() >= 5 で判定
```

`build_calendar_config()` が DB から直近 90 日分を読み込んで `CalendarConfig` を返す。

---

## API インターフェース

### POST `/orders/simulate` — 新規受注シミュレーション（DB 保存なし）

**リクエスト**
```json
{
  "product_id": 100,
  "quantity": 50,
  "desired_deadline": "2024-12-31T17:00:00+00:00",
  "scheduling_start_date": "2024-12-20",
  "standalone": false
}
```

| フィールド | 型 | 説明 |
|---|---|---|
| `product_id` | `int` | 製品 ID |
| `quantity` | `int` | 生産数量 |
| `desired_deadline` | `string \| null` | 希望納期（ISO 8601）。未指定時は `is_feasible` が常に `true` |
| `scheduling_start_date` | `string \| null` | 作業開始日（`YYYY-MM-DD`）。指定するとその日の稼働開始時刻（JST 09:00）を起点に算出。未指定なら実行日時が起点。過去日は `president` / `platform_admin` のみ許可（それ以外は 403）。Issue #372。新規受注フォーム（`app/orders/new/page.tsx`）は初期値として JST の翌日（`jstTomorrowIso()`）を送る（バックエンドの挙動は変更なし。ユーザーが空欄に戻せば従来どおり実行日時が起点。Issue #477） |
| `standalone` | `bool` | `true` = 単体換算モード（既存スケジュール無視）。デフォルト `false` |

**レスポンス**
```json
{
  "calculated_deadline": "2024-12-25T17:00:00+00:00",
  "is_feasible": true,
  "process_schedules": [
    {
      "process_name": "切削工程",
      "start_time": "2024-12-20T09:00:00+00:00",
      "end_time": "2024-12-20T17:00:00+00:00",
      "equipment_name": "CNC Machine 1"
    },
    {
      "process_name": "研削工程",
      "start_time": "2024-12-23T09:00:00+00:00",
      "end_time": "2024-12-24T14:30:00+00:00",
      "equipment_name": "Grinder 2"
    }
  ]
}
```

| フィールド | 説明 |
|---|---|
| `calculated_deadline` | 最終工程の `end_datetime`（ISO 8601） |
| `is_feasible` | `calculated_deadline ≤ desired_deadline` なら `true`。`desired_deadline` が未指定の場合は常に `true` |
| `process_schedules` | 工程ごとの開始・終了・設備名 |

---

### POST `/orders/{order_id}/simulate` — 既存受注の再シミュレーション

パスパラメータで受注を特定し、その `product_id`・`quantity`・`desired_deadline` を使ってシミュレーション。  
レスポンス形式は上記と同じ。

`POST /orders/simulate`（without-id）と違い、**受注に副作用がある**:

| フィールド | 値 | 備考 |
|---|---|---|
| `is_scheduled` | `true` | 「シミュ済」派生ステータスの判定に使う（Issue #392） |
| `simulated_deadline` | 算出された最終工程終了日（`date` 型） | 承認前の「シミュ納期」表示用。`confirmed_deadline` と同一ロジック（`services/order_simulation_service.deadline_from_schedules()`）で算出する（Issue #394-A） |
| `scheduling_start_date` / `scheduling_start_date_auto` | 実行日（JST）の翌日 / `true` | **受注の作業開始日が未設定のときだけ**補完して同一 UPDATE で保存する（Issue #477）。保存済みの値・ボディの上書き指定があるときは書き込まない |
| `order_simulation_results.result` | レスポンスと同じ JSON | 受注詳細で工程を再表示するためのスナップショット（1受注1行、再シミュで上書き）。`orders` の UPDATE より**先に** upsert する（下記「保存済みのシミュレーション結果」） |

`production_schedules` への保存は行わない（`dry_run=True` のまま）。`product_id` /
`quantity` / `desired_deadline` / `scheduling_start_date` を `PATCH /orders/{id}` で
変更すると、`simulated_deadline` と `is_scheduled` は無効化される（下記「編集時の無効化」）。

作業開始日は次の順で解決する（Issue #372）:

1. リクエストボディ `{ "scheduling_start_date": "YYYY-MM-DD" }`（上書き指定。過去日は `president` / `platform_admin` のみ）
2. 受注に保存済みの `orders.scheduling_start_date`
3. いずれも無ければ**実行日（JST）の翌日**（`scheduling_start_service.default_scheduling_start_date()`）。
   シミュ成功時に `simulated_deadline` と同一 UPDATE で `scheduling_start_date` に保存し、
   `scheduling_start_date_auto = true` を立てる（Issue #477）

ボディは省略可（その場合は 2 または 3）。ボディの上書き指定（1）は計算のみに使い、保存しない。

Issue #477 以前は 3 が「実行日時」で、承認確定時も「承認した瞬間」を起点に再計算していたため、
シミュ納期と確定納期の起点がずれていた。作業開始日を必ず埋めることで、シミュ時点と承認時点で
同じ起点を使う。シミュ実行＋永続化（`schedule_order(dry_run=True)` → `deadline_from_schedules()` →
`mark_as_scheduled()`）は `services/order_simulation_service.simulate_and_persist()` に切り出してあり、
cron の自動起票（[pdf-order-parsing.md](pdf-order-parsing.md)「起票後の自動シミュレーション」）と共有する。
一覧の単体シミュ・一括シミュ・詳細ページのシミュはすべてこのエンドポイントを使う。フロントの
`useSimulateOrderById` は成功時に `["orders"]`（一覧・詳細の両方）を invalidate する。
レスポンスの整形（`build_simulate_response()`）も `simulate_and_persist()` の中で行い、整形済みの
結果を保存してから返す（cron の自動シミュでも保存される）。

---

### GET `/orders/{order_id}/simulation` — 保存済みのシミュレーション結果

`POST /orders/{order_id}/simulate` が保存したレスポンス（`calculated_deadline` / `is_feasible` /
`process_schedules`）を返す。受注が**シミュ済み（`is_scheduled` かつ `simulated_deadline` あり）のときだけ**
返し、それ以外（未シミュ・編集で無効化済み・修理等）は `null`（200）。受注が無ければ 404。

- **保存先を `orders` の列にしない理由**: 受注一覧（`GET /orders`）が `select("*")` で全列を返すため、
  工程の配列を一覧に載せないよう別テーブル `order_simulation_results`（`order_id` PK、`orders` / `tenants` の
  `ON DELETE CASCADE`、RLS は `is_tenant_member(tenant_id)` ＋ `order_id` が同テナントの受注であること）にした
- **陳腐化の扱い**: 「編集時の無効化」で `simulated_deadline` / `is_scheduled` がクリアされても行は消さず、
  この API の条件でシミュ納期と同じ寿命にそろえる（無効化の経路を増やさずに済む）
- **画面**: 受注詳細（`app/orders/[id]/page.tsx`）は `useOrderSimulation()` で取得し、「シミュ納期」を出す状態
  （`usesSimulatedDeadlineForOrder()`＝承認前）のときだけ右ペインに表示する。承認後は確定納期・
  `production_schedules` が正なので出さない。`useSimulateOrderById` は成功時にこのクエリへ実行結果を
  `setQueryData` してから無効化する。シミュ済み（`is_scheduled`）の下書きでは実行ボタンのラベルを
  「シミュレーション再実行」にする

**エラーレスポンス**（`POST /orders/simulate` も同方針。Issue #374）

| HTTP | 条件 | レスポンスボディ |
|---|---|---|
| 404 | 受注が見つからない（by-id のみ） | `{"detail": "Order not found"}` |
| 422 | `product_id` 未マッチ（by-id のみ） | `{"detail": {"error": "product_unmatched"}}` |
| 422 | 工程未登録 | by-id: `{"detail": {"error": "no_routing"}}` / without-id: HTTP 200 + `routing_status: "no_routing"` |
| 422 | 未確定工程あり（by-id のみ。without-id は通過） | `{"detail": {"error": "routing_unconfirmed"}}` |
| 422 | 作業開始日の形式が不正（保存済み・上書き指定いずれも） | `{"detail": {"error": "invalid_scheduling_start_date"}}` |
| 422 | 工程の合計所要時間が**負**（`setup_time_seconds` / `unit_time_seconds` / 数量のいずれかが負値というデータ不正） | `{"detail": {"error": "invalid_routing_duration", "routing_id": <id>}}` |
| 403 | 非権限ロールが過去日の作業開始日を上書き指定 | `{"detail": "..."}` |

> 工程の合計所要時間が **0** の場合はエラーにならない。「マイルストーン工程」（検査・承認・出荷判定など
> 作業時間を持たない工程）として受理され、`start == end` のゼロ長セグメントで正常応答（200）を返す（Issue #378）。
| 500 | スケジューラ内部の想定外状態（開始時刻を算出できない・スケジュールが空 等） | `{"detail": "シミュレーションの計算に失敗しました"}` |

Issue #374 以前は、スケジューラ内部の `ValueError` やパース失敗をすべて `400 Bad Request` に丸めており、
本番のアクセスログに `400 Bad Request` だけが残って原因を追えなかった。現在は:

- ユーザー入力・受注データ起因（作業開始日の形式不正・工程未確定・未マッチ・工程の所要時間が負）→ `422` に統一し、`{"error": "..."}` コードで返す
- スケジューラ内部の不整合（クライアント側では対処不能）→ `500` とし、`logger.exception` で `order_id` / `scheduling_start_date` と traceback を出力する

`invalid_routing_duration` は、`total_duration = setup_time_seconds + unit_time_seconds × quantity` が
**負**になるデータ不正のケース（通常は DB 制約上発生しない）。`schedule_order()` が
`InvalidRoutingDurationError`（`ValueError` サブクラス）を送出し、シミュレーション／確定
エンドポイントが 422 に変換する。`confirm` / `approve-bulk` も同じ `error` コードを返す。

`total_duration == 0` は Issue #374 の暫定対処（PR #377）では 422 だったが、Issue #378 で
「マイルストーン工程」として正当に受理する挙動へ変更した。所要時間 0 の工程は設備を占有せず
（`equipment_id = NULL`）、`start == end` のゼロ長セグメント 1 件として `production_schedules` に
保存され、`confirmed_deadline` も算出される。

---

### POST `/orders/{order_id}/confirm` — スケジュール確定・DB 保存

`dry_run=False` で `schedule_order()` を実行し、スケジュールを `production_schedules` に保存。  
受注に `scheduling_start_date`（作業開始日）が設定されていれば、その日の稼働開始時刻（JST 09:00）を
起点にスケジュールを算出する（保存済みの値は書き込み時に検証済みのため、確定時のロールチェックは不要。Issue #372）。  
受注テーブルも以下のフィールドを更新する。

**自動補完された作業開始日の繰り上げ（Issue #477）**: `scheduling_start_date_auto = true`（自動補完）かつ
作業開始日が**今日（JST）より前**なら、**承認日（JST）の翌日**に繰り上げてから `dry_run=False` で確定し、
繰り上げ後の値を `confirmed` への更新と同じ UPDATE で保存する。起票から承認まで日数が空いたとき、
(a) 過去日から確定スケジュールが組まれる、(b) `advance-order-status` cron（Issue #400）が承認直後に
`confirmed → in_progress` へ自動遷移させる、のを防ぐため。`scheduling_start_date_auto = false`
（`president` / `platform_admin` が「起票前着手の救済」として意図的に設定した過去日。Issue #372）は据え置く。
繰り上げ後はシミュ納期（`simulated_deadline`）と確定納期がずれうるが、確定納期（`confirmed_deadline`）を正とする。

| フィールド | 値 |
|---|---|
| `status` | `"confirmed"` |
| `is_scheduled` | `true` |
| `confirmed_deadline` | 算出された最終工程終了日（date 型） |
| `confirmed_at` | 確定操作のタイムスタンプ |
| `scheduling_start_date` | 上記の繰り上げが発生したときのみ、承認日（JST）の翌日 |

**エラーレスポンス**

| HTTP | 条件 | レスポンスボディ |
|---|---|---|
| 404 | 受注が見つからない | `{"detail": "Order not found"}` |
| 422 | 未確定工程あり | `{"detail": {"error": "routing_unconfirmed", "desired_deadline": "YYYY-MM-DD"}}` |
| 422 | 工程の合計所要時間が負（データ不正） | `{"detail": {"error": "invalid_routing_duration", "routing_id": <id>}}` |
| 400 | 工程なし・その他 ValueError | `{"detail": "<メッセージ>"}` |

> 合計所要時間 0 の工程は「マイルストーン工程」として受理され、ゼロ長セグメントで確定される（Issue #378）。

`approve-bulk` は 1 件ごとに `{"order_id", "status": "error", "detail": {"error": "invalid_routing_duration", ...}}` を返す。

未確定工程エラー（422）はシミュレーション自体はできても「ガントへ登録できない」状態を示す。  
フロントエンドはこの `error: "routing_unconfirmed"` を判定し、工程確定を促すメッセージを表示する（✅ #199 にて実装済み）。

**注文一覧での事前ブロック（Issue #406）**: `GET /orders` が返す `has_no_routings`（製品に工程が1件も無い）を使い、注文一覧（`/orders`）でも該当 draft 行に「工程未入力・起票不可」バッジを表示し、シミュレーション実行ボタンを `disabled` にする。無効な操作でエラーになる導線を事前に潰す狙い。判定は `lib/order-utils.ts` の `isNoRoutingOrder()`（`has_no_routings && product_id != null && status === "draft" && !is_scheduled`）。詳細は [process-routing-confirmation.md](process-routing-confirmation.md)。

---

### PATCH `/orders/{order_id}` — スケジュール条件の編集時の無効化（Issue #394-A）

`product_id` / `quantity` / `deadline_date`（`desired_deadline`）/ `scheduling_start_date`
のいずれかが**実質的に変化**した場合、直前のシミュレーション結果は陳腐化するため:

- `simulated_deadline` → `NULL`
- `is_scheduled` → `false`

にリセットする（既に無効な項目は書き込まずに UPDATE のペイロードを最小化する）。
これにより PR #393 が課題として挙げていた「`is_scheduled` が編集後も立ったまま陳腐化する」
問題を解消する。差し戻し（`reject`）・取り下げ（`withdraw`）では**リセットしない**（据え置き）。

また、ボディに `scheduling_start_date` が含まれていれば（手動設定・クリア）、`scheduling_start_date_auto`
を `false` に戻し、承認時の過去日繰り上げの対象外にする（Issue #477）。編集ダイアログは作業開始日を
変更したときだけ送るため、補完値を開いて保存しただけではフラグは変わらない。

---

### GET `/production-schedules` — スケジュール一覧取得

**クエリパラメータ**

| パラメータ | 型 | 必須 | 説明 |
|---|---|---|---|
| `start_date` | `YYYY-MM-DD` | 必須 | 取得範囲の開始日 |
| `end_date` | `YYYY-MM-DD` | 必須 | 取得範囲の終了日 |
| `equipment_group_id` | `int` | 任意 | 設備グループでの絞り込み |

受注番号・製品名・顧客名・工程名・設備名・設備グループ名を JOIN して返す（ガントチャート用）。

---

### PATCH `/production-schedules/{schedule_id}` — スケジュール手動更新

ガントチャート上でのドラッグ操作によるスケジュール修正に対応。

**リクエスト（全フィールド省略可）**
```json
{
  "start_datetime": "2024-12-23T10:00:00+00:00",
  "end_datetime": "2024-12-23T16:00:00+00:00",
  "equipment_id": 5
}
```

バリデーション: `start_datetime < end_datetime`（両方指定時のみチェック）

---

## データモデル

### `production_schedules` テーブル

| カラム | 型 | 説明 |
|---|---|---|
| `id` | `bigint PK` | |
| `tenant_id` | `uuid` | RLS 用 |
| `order_id` | `bigint FK` | `orders.id`（CASCADE DELETE） |
| `process_routing_id` | `bigint FK` | `process_routings.id` |
| `equipment_id` | `bigint FK \| NULL` | `equipments.id`。設備不要工程は NULL |
| `start_datetime` | `timestamptz` | |
| `end_datetime` | `timestamptz` | |

インデックス:
- `(tenant_id, equipment_id, end_datetime DESC)` — 設備の最終終了時刻を高速取得
- `(tenant_id, order_id)` — 受注ごとのスケジュール取得

### `process_routings` テーブル（関連マスタ）

| カラム | 型 | 説明 |
|---|---|---|
| `id` | `bigint PK` | |
| `product_id` | `bigint FK` | |
| `sequence_order` | `int` | 工程の実行順序 |
| `process_name` | `text` | |
| `equipment_group_id` | `bigint FK \| NULL` | NULL = 設備不要 |
| `setup_time_seconds` | `int` | 段取り時間（秒） |
| `unit_time_seconds` | `numeric(10,4)` | 1個あたり加工時間（秒） |
| `is_confirmed` | `boolean DEFAULT false` | 工程確定フラグ。`false` の工程を含む受注はガント登録不可 |
| `confirmed_by` | `uuid FK \| NULL` | 確定操作を行ったユーザーの ID（audit 用） |
| `confirmed_at` | `timestamptz \| NULL` | 確定操作のタイムスタンプ（audit 用） |

### `orders` テーブルの確定フィールド

| カラム | 型 | 説明 |
|---|---|---|
| `status` | `text` | `draft \| pending_approval \| confirmed \| completed \| canceled \| shipped` |
| `is_scheduled` | `bool` | スケジュール算出済みかどうか（simulate / confirm で `true`。編集で `false` に戻る。Issue #394-A） |
| `simulated_deadline` | `date \| NULL` | `POST /orders/{id}/simulate` が算出した完成見込み日（シミュ納期）。承認前の一覧・承認モーダルで表示。スケジュール条件の編集で `NULL` クリア（Issue #394-A） |
| `confirmed_deadline` | `date` | 確定時に算出された生産完了予定日 |
| `confirmed_at` | `timestamptz` | 確定操作のタイムスタンプ |
| `order_date` | `timestamptz` | 受注起票日（システムに受注が登録された日時）。作業開始日とは別物（Issue #372） |
| `scheduling_start_date` | `date \| NULL` | 作業開始日（工場が着手する日）。`NULL` なら実行日時から着手。過去日の設定は `president` / `platform_admin` のみ（アプリ層で制御。Issue #372）。cron 自動起票・作業開始日未設定でのシミュ実行時に JST 翌日が補完される（Issue #477） |
| `scheduling_start_date_auto` | `boolean NOT NULL DEFAULT false` | `scheduling_start_date` が自動補完なら `true`。`PATCH /orders/{id}` で手動設定すると `false`。承認時、`true` かつ過去日なら承認日 JST の翌日へ繰り上げる（Issue #477） |

### `order_scheduling_start_backdate_log` テーブル（Issue #372）

過去日の作業開始日を設定した操作の監査ログ（追記専用）。

| カラム | 型 | 説明 |
|---|---|---|
| `id` | `uuid PK` | |
| `tenant_id` | `uuid` | RLS 用 |
| `order_id` | `bigint FK` | `orders.id`（CASCADE DELETE） |
| `scheduling_start_date` | `date` | 設定された過去日 |
| `actor_user_id` | `uuid FK` | 操作者（`auth.users.id`） |
| `context` | `text` | `create`（起票時）/ `update`（受注編集時） |
| `created_at` | `timestamptz` | 記録日時 |

閲覧 RLS: `iso_officer` / `president` / `platform_admin` のみ。
INSERT RLS: `is_tenant_member(tenant_id)` かつ `actor_user_id = auth.uid()` に加え、`order_id` が指定テナントの `orders` に属すること、`auth.uid()` のロールが `president` / `platform_admin` であることも `WITH CHECK` で検証する（監査証跡の偽造耐性。`order_approval_log` の INSERT ポリシー強化と同種の対策）。

### `work_calendars` テーブル

| カラム | 型 | 説明 |
|---|---|---|
| `tenant_id` | `uuid` | |
| `date` | `date` | |
| `is_holiday` | `bool` | true = 休日指定 / false = 稼働日指定 |
| `note` | `text \| NULL` | 備考 |

---

## 主要ファイル一覧

| ファイル | 役割 |
|---|---|
| `backend/app/scheduler_logic.py` | コアスケジューリングアルゴリズム |
| `backend/app/utils/calendar.py` | カレンダーユーティリティ（稼働時間・複数日分割） |
| `backend/app/services/simulation_service.py` | シミュレーションレスポンスの整形 |
| `backend/app/services/scheduling_start_service.py` | 作業開始日（`scheduling_start_date`）の解決・過去日権限チェック（Issue #372）・既定値（JST 翌日、`default_scheduling_start_date()`。Issue #477） |
| `backend/app/services/order_simulation_service.py` | 既存受注のシミュ実行＋シミュ納期の永続化（`simulate_and_persist()`）、cron 自動起票後の自動シミュ（`auto_simulate_intake_order()`）、`deadline_from_schedules()`（Issue #477） |
| `backend/app/repositories/supa_infra/transaction/order_scheduling_start_backdate_log_repo.py` | 過去日設定の監査ログ `order_scheduling_start_backdate_log` への書き込み（Issue #372） |
| `backend/app/services/calendar_service.py` | DB から `CalendarConfig` を構築 |
| `backend/app/routers/transaction/orders/simulation.py` | `/orders/simulate`, `/orders/{id}/simulate` エンドポイント |
| `backend/app/routers/transaction/orders/approval_workflow.py` | `/orders/{id}/confirm` エンドポイント |
| `backend/app/routers/transaction/production_schedules.py` | スケジュール取得・更新エンドポイント |
| `backend/app/repositories/supa_infra/transaction/schedule_repo.py` | `production_schedules` DB 操作 |
| `backend/app/models/transaction/order_schema.py` | `OrderSimulateRequest`, `OrderSimulateResponse` Pydantic スキーマ |
| `frontend/src/hooks/use-orders.ts` | `useSimulateOrder`, `useConfirmOrder` TanStack Query フック |
| `frontend/src/types/order.ts` | `OrderSimulateRequest`, `OrderSimulateResponse`, `ProcessSchedule` TypeScript 型 |
| `frontend/src/components/product-routings-dialog.tsx` | 工程管理モーダル（`standalone: true` でカードの単体換算表示） |
| `frontend/src/types/schedule.ts` | `Schedule` TypeScript 型 |
| `frontend/src/components/simulation-result.tsx` | シミュレーション結果表示コンポーネント |

---

## 制約・既知の挙動

- **設備選択は最小負荷方式**: グループ内で「最も早く空く設備」を選択。設備の均等配分は保証しない
- **既存スケジュールは再計算されない**: confirm 実行時に他の受注の確定済みスケジュールは変更されない。設備の空き時間は `production_schedules` の最終 `end_datetime` を基準とするため、手動でキャンセルした受注のスケジュールが残っている場合は空き時間の判定に影響する
- **start_time デフォルト**: `schedule_order()` の `start_time=None` の場合、JST基準の現在時刻（`datetime.now(JST)`、`app.utils.calendar.JST`）が基準になる。テストや過去日付での計算が必要な場合は明示的に渡す
- **作業開始日（`scheduling_start_date`, Issue #372）**: シミュレーション／確定エンドポイントは、指定された作業開始日（`YYYY-MM-DD`）を `app/services/scheduling_start_service.to_scheduling_start_time()` でその日の JST 09:00 の `datetime` に変換し、`schedule_order(start_time=...)` に渡す。稼働日でない日を渡してもカレンダーロジックが次の稼働日へ繰り上げる。過去日（本日 JST より前）は `president` / `platform_admin` のみ許可し、それ以外のロールが指定すると 403（`_assert_scheduling_start_date_allowed`）。`_assert_scheduling_start_date_allowed` はまず `is_backdated()` で過去日かどうかを判定し、**過去日のときだけ** `organization_members` へロール問い合わせを行う（未来日・当日は無駄なDB参照をしない）。受注に保存済みの値は書き込み時（`POST /orders`・`PATCH /orders/{id}`）に検証済みのため、確定時は再チェックしない
- **過去日設定の監査ログ（Issue #372）**: `POST /orders`・`PATCH /orders/{id}` で過去日の `scheduling_start_date` が実際に保存された場合、`order_scheduling_start_backdate_log` テーブルに「誰が（`actor_user_id`）・いつ（`created_at`）・どの受注に（`order_id`）・どの過去日を（`scheduling_start_date`）・どの経路で（`context`: `create` / `update`）」設定したかを追記する。記録はベストエフォート（`_log_scheduling_start_backdate_safely`）で、失敗しても受注の作成／更新自体はエラーにしない。閲覧は `iso_officer` / `president` / `platform_admin` に限定（RLS。`order_approval_log` と同方針）。シミュレーション（DB非保存）では記録しない
- **タイムゾーン**: 全 datetime は UTC（`timestamptz`）で保存。フロントエンドの表示は日本語ロケールに変換。稼働時間判定（9:00-17:00・休憩12:00-13:00）は `app/utils/calendar.py` の `_to_business_tz()` により実行ホストのタイムゾーンに関わらず常に JST(`Asia/Tokyo`) へ正規化してから行われる（Issue #282: 以前はホストのローカルタイムゾーンをそのままJSTとみなしていたため、UTCで動作するホストでは実際の稼働時間が JST 18:00-翌2:00 相当にずれる不具合があった）
- **複数日分割**: 1 工程が 7 時間を超える場合、翌稼働日の 9:00 に続きが割り当てられる。分割された各セグメントが個別の `production_schedules` レコードとなる
- **工程確定ガード**: `is_confirmed=false` の工程が 1 件でもある場合、`dry_run=False`（ガント登録）はブロックされる。`dry_run=True`（シミュレーション）はブロックされない。詳細は「工程確定ガード」セクション参照
- **`is_confirmed` フィールド不在の扱い**: `routings_are_confirmed()` は `r.get("is_confirmed", False)` で評価するため、マイグレーション前のレコード（フィールドなし）も未確定として扱われる

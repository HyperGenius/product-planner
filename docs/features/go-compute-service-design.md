# Go 計算サービス（Cloud Run）の設計メモ

Epic #762 / Issue #763（Phase 0）。`backend-go/` の計算を Cloud Run 上の内部サービスとして動かし、Render の本体から段階的に呼ぶための設計を決める。
**本番のバックエンドは Python（Render）のまま**で、このメモは決定の記録であり、コードはまだ変えない。

## 決定

| 項目 | 決定 | 備考 |
| --- | --- | --- |
| API の粒度 | **b 工程単位**（`PlaceProcess`） | 入出力は DB 非依存の「事実」。将来 `ScheduleOrder`（注文単位）へ上げる |
| 認証 | **公開 + 共有シークレット**（案2） | Cloud Run は `allUsers` に `run.invoker`。下記の対策を入れる |
| Render のリージョン | Singapore (Southeast Asia) | Supabase は Tokyo（`aws-1-ap-northeast-1`） |
| Cloud Run のリージョン | **`asia-southeast1`（Singapore）で始める**。Go が DB を読む段階で Tokyo（`asia-northeast1`）に移す | Render に近づけて Phase 5 の往復を短くする。移すときは Cloud Run を作り直す（URL が変わる） |
| `min_instances` | **0**（冷間起動を許容） | シャドー比較は応答の経路の外なので、初回が遅くても本体に影響しない。常時の費用も出ない |

## 粒度 b の境界

Go に移す: `_select_best_machine` から repo 呼び出しを抜いた判断（`_try_gap_fill`・末尾追加へのフォールバック・設備間の `min(completion)`）。
Python に残す: `schedule_order` の工程ループ、ルーティング・設備 ID・パラメータの取得、既存スケジュールの取得、保存。

| | 内容 |
| --- | --- |
| 入力 | 工程の開始基準時刻、所要分、稼働カレンダー、`standalone`。候補設備ごとに、パラメータ、期間内の既存スケジュール（区間の配列）、`last_end` |
| 出力 | 選ばれた設備、区間のリスト、完了時刻 |

設計方針: 契約は DB 非依存の事実にする／純粋関数 `PlaceProcess` と HTTP ハンドラを分ける／`/v1/` で版を持ち足すだけにする／Python 側の呼び出しは1関数の裏に隠す。

## 測定: 1回の `schedule_order`（dry_run）で何が起きるか

合成データ・偽リポジトリで測った（DB・本番には触れていない）。工程数 3〜10、設備グループの設備数 1〜6、設備あたりの既存スケジュール 0〜300 件。

| 条件 | `_try_gap_fill` の回数 | DB 読み込み（概算） | Python の計算時間 |
| --- | --- | --- | --- |
| 3 工程 × 3 設備 × 既存 50 件 | 9 | 約 18 回 | 約 1.6 ms |
| 6 工程 × 3 設備 × 既存 300 件 | 18 | 約 27 回 | 約 15 ms |
| 10 工程 × 6 設備 × 既存 300 件 | 60 | 約 76 回 | 約 49 ms |

* `_try_gap_fill` の回数 ＝ 工程数 × 設備数。1工程あたり、設備ごとに `get_schedules_by_equipment`、空きが無いと `get_last_end_time`、さらに設備グループのメンバー取得が1回
* 設定リポジトリを使う本番では、設備ごとのパラメータ解決（`get_effective_params`）の読み込みが**さらに**入る（上の表には含めていない）
* **計算そのものは最大でも約 50 ms**。1回のシミュレーションの時間は、計算ではなく DB の往復（読み込み数十回）が占める
* b の往復は工程数（3〜10 回）。a（関数単位）は 3〜60 回で、`_try_gap_fill` が DB 読み込みと一体なので Go に切っても Python が毎回読む → 採らない
* 1工程の既存スケジュールの量は、合成データの 6 設備 × 300 件で約 180 KB（JSON）。本番の実測は最大でも 1 設備 72 行で、はるかに小さい（下記）

## この測定から分かったこと

1. **Python が DB を読み、Go が計算するだけの段階では、速くならない**。Go の計算が Python の約 50 ms 分ゼロになっても、工程ごとの HTTP の往復が足される。**速度の改善は、Go が DB の読み込みまで持つ段階（`ScheduleStore`）で初めて出る**。それまでの段階は、結果の一致を確かめ、運用に慣れるためのもの
2. したがって Phase 5 の判断基準を次のように分ける
   * シャドー比較の段階: **結果の差が 0 件**であること。速度は基準にしない
   * 本体への影響を避けるため、**シャドー比較は応答の後（リクエストの経路の外）で呼ぶ**。Go が遅い・落ちていても、本体の応答時間は変わらない
   * 速度の判断は、Go が DB を読む段階の設計時に、別 Issue で行う
3. Render（Singapore）と Supabase（Tokyo）はすでに離れている。DB の読み込みの往復が 1 回ごとにその距離を払うので、読み込みの数十回がシミュレーションの時間を支配している可能性が高い（**未測定。推測**）。Go が DB を読む段階で Cloud Run を Supabase の近く（Tokyo）に置けば、この往復も減らせる

## 本番データの実測（2026-12-13、読み取りのみ・集計値だけ）

本番の DB に、件数と分布を数える SELECT と、`EXPLAIN ANALYZE`（SELECT のみ）だけを流した。製品名・顧客名・注文の中身は取っていない。

| 項目 | 実測 |
| --- | --- |
| テナント / 設備 / 設備グループ / 製品 | 2 / 34 / 45 / 567 |
| 生産スケジュール（全期間） | 5,191 行 |
| 今後 90 日と重なる行 | 設備ありの行 339（7 設備。1 設備あたり 最小 4・中央値 64・p90 約 70・**最大 72**）、設備なしの行 924 |
| 設備グループのメンバー数 | 中央値 1・**最大 4**（メンバーのあるグループ 42） |
| 製品あたりの工程数（ルーティング） | 中央値 8・p90 11・最大 20（ルーティングのある製品 112） |
| 設備グループが無い工程 | 922 工程中 363（約 39%） |
| `get_schedules_by_equipment` の DB 内の実行時間 | 約 0.2 ms（`idx_schedules_equip_start` を使用。最も重い設備で 72 行） |
| `get_last_end_time` の DB 内の実行時間 | 約 0.2 ms（`idx_schedules_tenant_equip_end`） |
| `equipment_group_members` の取得 | 約 1 ms |

### 読み取れること

1. **データ量は小さい**。`existing` は 1 設備あたり最大 72 行（約 7 KB）で、合成データの 300 行の想定より 1 桁小さい。リクエストの大きさは問題にならない（上限は余裕を持って 1 MiB 程度でよい）
2. **設備の候補はほとんど 1 つ**（中央値 1・最大 4）。`min(completion)` の比較より、ギャップ詰めと末尾追加の判断が主になる
3. **工程の約 4 割は設備が無い**。この工程は `existing` を読まず、カレンダー計算だけで済む（Go に載せやすい。`no_equipment` の経路）
4. **DB 内の実行時間は 0.2 ms と小さい**。1 回の DB 読み込みの時間は、ほぼ**ネットワークの往復**（Render の Singapore ↔ Supabase の Tokyo）で決まる
5. 1 回のシミュレーションの DB 読み込みの見積もり（**回数は推定。往復時間は実測した（下の「実測（Phase 4）」）**）
   * 中央値の製品: 工程 8 のうち設備ありは約 5。1 工程あたり、メンバー取得 1 ＋ 候補 1 × （パラメータ解決 最大 3 ＋ 既存 1 ＋ 最後の終了 最大 1）≒ 6 回。合計 約 30 回
   * 最大の製品: 工程 20 のうち設備ありは約 12、候補が 4 のとき、1 工程あたり約 21 回。合計 約 250 回
   * 往復を 70 ms と仮定すると、約 2 秒（中央値）〜約 17 秒（最大）。**計算の約 1〜10 ms を大きく超える**
   * **実測した往復（約 120 ms）で計算し直すと、逐次で約 3.6 秒（中央値）〜約 30 秒（最大）**。70 ms は低すぎた。結論（速度は DB の往復の数で決まる）は強まった

### 示唆

* 速度の問題は、計算でなく **DB の往復の数**にある。Go に計算を移しても、Python が読む限り減らない（前の測定の結論と同じ）
* DB の往復を減らすだけなら、Go を待たずに **Python 側で読み込みをまとめる**（設備グループのメンバー・パラメータ・既存スケジュールを、1 回のシミュレーションの最初に一括取得する）ことで、工程 × 候補の読み込みを数回に減らせる可能性がある。Go の移行（Epic #762）とは別の、独立した改善として検討に値する（別 Issue 候補。本 Epic の範囲外）
* Go が DB を読む段階で Cloud Run を Tokyo に置く方針は、この往復を短くする意味でも妥当

## Cloud Run のリージョン（決定: Singapore で始め、Go が DB を読む段階で Tokyo）

| 案 | 長所 | 短所 |
| --- | --- | --- |
| `asia-southeast1`（Singapore） | Render と同じ地域。Phase 5 の往復が短い | Go が DB を読む段階では Supabase（Tokyo）と離れる |
| `asia-northeast1`（Tokyo） | Supabase に近い。既存の GCP 基盤（tfstate）と同じ | Render との往復が長い（Singapore ↔ Tokyo） |

リージョンは Cloud Run サービスの作り直しで変えられる（URL は変わる）。**Phase 5 は Render との往復が主なので `asia-southeast1` で始め、Go が DB を読む段階で Tokyo に移す**（決定）。Terraform は、リージョンを変数にして、移すときに値だけ変えられるようにする。Singapore ↔ Tokyo と同一地域の往復時間の実測は Phase 4（デプロイ後）に行う。

`min_instances=0`（決定）。冷間起動で初回の呼び出しが遅くなるが、シャドー比較は応答の後に呼ぶので本体の応答時間には影響しない。冷間起動の時間は Phase 4 のデプロイ後に測り、タイムアウトを決める材料にする。Go が本体の応答の経路に入る段階（速度が基準になる段階）では `min_instances` を見直す。

## 認証: 公開 + 共有シークレット

Go は DB に触れず、渡された入力を計算するだけで、機密データを持たない。このため案2を採る。

* リクエストヘッダー（例: `X-Internal-Secret`）のシークレットを、**定数時間比較**（`crypto/subtle`）で検証する。不一致は、ボディを読む前に 401 で返す
* シークレットは GCP の Secret Manager が正本。Cloud Run には Secret 参照の環境変数で渡し、Render には同じ値を環境変数で置く（`CRON_SECRET` と同じ運用。Git に入れない）
* **ローテーション**: 現在の値と次の値の2つを受け付けられるようにし、Render を切り替えてから古い値を消す（無停止）
* 公開 URL でも費用が暴走しないよう、`max_instances` を小さく、リクエストのボディの上限を設け、予算アラートを置く
* ログにシークレットと入力の中身を出さない（実データ・顧客情報をログや Issue に出さない方針）
* `/health` はシークレット無しで 200 を返してよい（中身を返さない）

## 入出力の JSON スキーマ案（`POST /v1/scheduler/place-process`）

`docs/features/go-compute-service/` に置く。

| ファイル | 内容 |
| --- | --- |
| `place-process.request.schema.json` | リクエスト（JSON Schema 2020-12） |
| `place-process.response.schema.json` | 200 のレスポンス |
| `error.schema.json` | 4xx / 5xx のエラー |
| `examples/{gap-fill,append,no-equipment,standalone}.{request,response}.json` | 例。**期待値は Python 実装（`_select_best_machine`）を実行して作った**（休日をまたぐ日またぎ・ギャップ詰め・設備なし・standalone） |

スキーマと例は、スキーマの検証（メタスキーマ、例がスキーマに合うこと、オフセットなしの日時と所要 0 を弾くこと）を通してある。

### 設計の要点

* **日時は RFC3339（オフセット必須）**。naive な日時は受け付けない。出力は JST（+09:00）で返し、比べるときは同一時刻かで比べる（既存の突き合わせの方針）
* **`duration_minutes` は Python が求めた値をそのまま渡す**（`(準備 + 単位 × 数量) / 60`）。Go で割り直すと浮動小数点の演算順がずれるため
* **`candidates` の並び順に意味がある**。完了時刻が同じなら先の設備を選ぶ（Python の `min()` と同じ）。空配列は「設備なし」（設備グループ未指定とメンバー未登録を、Go は区別しない）
* **`existing` が空のときはギャップを作らず、`last_end` の後ろに置く**（Python の `_try_gap_fill` が空なら `None` を返すのと同じ）。最後の既存の後ろは「ギャップ」ではなく末尾追加で扱う
* **`existing` の絞り込み（`process_start` から 90 日）は Python が行う**。Go は絞り直さない。`last_end` は期間で絞らない全体の最後の終了時刻
* **区間は常に Go が確定して返す**。Python の `segments` が `None` のときの `split_work_across_days` も Go 側。Python は返った区間をそのまま保存する
* `standalone` は、`existing` / `last_end` / `params` を無視する（`existing` を空・`last_end` を null にしたときと同じ結果になるはずなので、Phase 0.5 のテストで確かめる）
* `placement`（`gap_fill` / `append` / `no_equipment`）と `candidates[]` は、**シャドー比較でどの判断が食い違ったかを見る診断**。保存には使わない

### スキーマでは表せない検証（Go のハンドラで行い、`400 invalid_request`）

* `existing` が start の昇順で、各要素が `start < end`
* `candidates[].machine_id` の重複なし
* `duration_minutes` が有限（NaN・無限大を弾く）
* リクエストの大きさの上限（`413 payload_too_large`。上限値は Phase 1 で決める。本番の実測では 1 設備 72 行・約 7 KB。1 MiB 程度で十分）

### エラー

| status | code | 場合 |
| --- | --- | --- |
| 401 | `unauthorized` | シークレット不一致（ボディを読む前） |
| 413 | `payload_too_large` | 上限超え |
| 400 | `invalid_request` | スキーマ違反・上の検証 |
| 422 | `calculation_failed` | カレンダー計算が失敗（Python の `ValueError` に当たる）。比べるときはメッセージでなく有無で比べる |
| 500 | `internal` | 想定外 |

### Python 側の対応（Phase 5 の呼び出しクライアント）

`_select_best_machine` の repo 呼び出しを、リクエストを作る側に出す。

| Python の呼び出し | リクエストのフィールド |
| --- | --- |
| `_get_equipment_ids_by_group` | `candidates[].machine_id`（空なら設備なし） |
| `_resolve_params` | `candidates[].params` |
| `schedule_repo.get_schedules_by_equipment(machine, start, start+90日)` | `candidates[].existing` |
| `schedule_repo.get_last_end_time(machine)` | `candidates[].last_end` |
| `calendar_config` | `calendar` |
| `_resolve_placement` の `equipment_group_id is None` | `candidates: []` |

### 残る論点

* `last_end` と `existing` は設備ごとに2回の DB 読み込みで、今の Python と同じ数。b ではこの読み込みは減らない（Go が DB を読む段階で減る）
* 将来の c（注文単位）では、リクエストに工程の配列を持たせ、`process_start` を先頭の工程だけにして、後ろの工程は Go が前の完了時刻から求める。b のフィールドはそのまま使える（足すだけ）
* `existing` の絞り込みを Go に移すかは、Go が DB を読む段階で決める

## 実装済みの範囲（Phase 1・Issue #767）

`backend-go/cmd/server/` と `backend-go/internal/server/`。上の決定のとおり、標準ライブラリだけで実装した。

| 項目 | 内容 |
| --- | --- |
| エンドポイント | `GET /health`（シークレット不要・`{"status":"ok"}`）、`POST /v1/scheduler/place-process` |
| 認証 | `X-Internal-Secret`。**ボディを読む前**に、ハッシュしてから定数時間で比べる。`CALC_SERVICE_SECRET`（必須・32 文字以上）と `CALC_SERVICE_SECRET_NEXT`（任意）のどちらでも通す。未設定・短いと起動に失敗する |
| 入力 | `Content-Type: application/json` のみ。未知のフィールド・オフセットなしの日時・後ろの余計なデータは 400 |
| 上限・タイムアウト | ボディ 1 MiB（`Content-Length` 省略でも超えたら 413）。`ReadHeaderTimeout` 5 秒・`ReadTimeout` 10 秒・`WriteTimeout` 15 秒・`IdleTimeout` 60 秒 |
| 終了 | SIGTERM / SIGINT で `Shutdown`（処理中のリクエストを 10 秒まで待つ） |
| ログ | `log/slog` の JSON（`severity` / `message`）。route・status・処理時間・`request_id`・候補数・`placement`・`machine_id`・`error_code` だけ |
| 環境変数 | `CALC_SERVICE_SECRET`・`CALC_SERVICE_SECRET_NEXT`・`PORT`（既定 8080） |

* 422 `calculation_failed` と 500 は、メッセージに入力の値を入れない（固定の文）。詳細はログにも出さず、型名とスタックだけ
* Phase 3 の Cloud Run では、`CALC_SERVICE_SECRET` / `CALC_SERVICE_SECRET_NEXT` を Secret Manager の参照で渡す。Render（呼び出し元）の設定は Phase 5

## コンテナイメージ（Phase 2・Issue #769）

`backend-go/Dockerfile`・`backend-go/.dockerignore`。ビルドの文脈は `backend-go/`。

| 項目 | 内容 |
| --- | --- |
| 構成 | multi-stage。ビルド `golang:1.27.5-trixie`（`CGO_ENABLED=0`・`-trimpath`・`-ldflags="-s -w"`）→ 実行 `gcr.io/distroless/static-debian13:nonroot` |
| 中身 | 静的な実行ファイル 1 つ（`/server`）。シェルなし。`USER nonroot:nonroot`（uid 65532）。`ENTRYPOINT` は exec 形式 |
| ビルドの文脈 | 許可リスト方式の `.dockerignore`。`testdata/golden.json`（約 7.5 MB）・テスト・ドキュメントは入らない（転送は約 0.5 KB） |
| 版の検査 | `scripts/check-backend-go-dockerfile.sh`（pre-commit と CI）。`go.mod` と `golang` のタグの食い違い・タグなし・`latest` を検出する |
| シークレット | イメージに入れない。`CALC_SERVICE_SECRET` は起動時に渡す（Phase 3 で Secret Manager の参照） |

### ローカルでの検証と計測（2026-12-13・Docker Desktop・linux/arm64）

| 項目 | 結果 |
| --- | --- |
| イメージの大きさ | **9.3 MB**（目安 20 MB 未満） |
| 例のリクエスト（4 本） | すべて `*.response.json` と一致 |
| tzdata | 実行ファイルに埋め込み済み。`FROM scratch`（tzdata・証明書・OS のファイルなし）に実行ファイルだけ載せても、JST の判定が一致した |
| 起動の失敗 | シークレット未設定・32 文字未満で、exit 1（ログにシークレットの値は出ない） |
| 非 root | `Config.User=nonroot:nonroot`、プロセスの uid 65532 |
| `PORT` | `-e PORT=9000` で待ち受けるポートが変わる |
| `docker stop` | 約 0.2 秒・終了コード 0（`-t 15` でも 0）。OOM なし |
| メモリ | `-m 128m` で動作。200 リクエスト処理後 約 **10.5 MiB**（Cloud Run の最小 256 MiB に十分収まる） |
| 起動時間 | コンテナの開始から「起動しました」のログまで 約 150 ms（ランタイムの起動を含む）。`docker run -d` から `/health` が 200 を返すまで 約 750 ms（`docker` の起動と `curl` のポーリングを含む上限） |

* これは arm64 の Docker Desktop での値。Cloud Run（amd64）での冷間起動・往復時間は、下の「実測（Phase 4）」
* 実行用イメージの digest での固定は、Phase 3 の Artifact Registry の運用と合わせて決める（今はタグ固定）

## GCP 基盤（Phase 3・Issue #771）

`infra/terraform/calc_service.tf`・`outputs.tf`。適用の手順・確認・ローテーション・リージョン移動は [docs/infra/go-compute-service-gcp.md](../infra/go-compute-service-gcp.md)。

* Artifact Registry・サービスアカウント（実行用・デプロイ用。**キーなし**）・Workload Identity Federation（このリポジトリの `main` だけ）・Secret Manager のシークレット 2 つ（値は手で投入）・Cloud Run の枠（`min_instances=0`・`max_instances=3`・256Mi・イメージは CI が更新）・予算アラート（任意）
* リージョンは `calc_service.region`（既定 `asia-southeast1`）。Cloud Run と Artifact Registry で共通。Go が DB を読む段階で Tokyo に移すときは値を変える（作り直しになり、URL が変わる）
* **公開（`allUsers`）は、組織のポリシーで拒否される環境では Terraform で付けず手作業にする**（`manage_public_invoker = false` が既定）。ポリシーを緩められない場合は、#763 の案 1（認証必須 + ID トークン）に戻す必要がある
* `terraform apply` は、公開・課金に関わるため、`plan` を確認したユーザーが実行する

## CI/CD（Phase 4・Issue #773）

* CI（`ci-backend-go.yml`）: lint に加えて `test` ジョブが、Python で `golden.json` を作って `go test -race -v` を実行する。**skip が 1 つでもあれば失敗**にする（`golden.json` を読めないと突き合わせが skip され成功に見えるため）。Python の計算（`scheduler_logic.py`・`calendar.py`・`scheduling_settings.py`）だけを変えた PR でも動く
* デプロイ（`deploy-backend-go.yml`）: `main` → テスト → build → push（タグは git SHA）→ `--no-traffic` で新リビジョン → タグ付き URL でスモークテスト（`/health`・シークレット無しの `place-process` が 401）→ 通ったときだけトラフィックを切り替え。失敗したら旧リビジョンのまま。認証は WIF（キーなし）で、GitHub に置くのは秘密でない Variables だけ
* 手順・ロールバック・実測の方法は [docs/infra/go-compute-service-gcp.md](../infra/go-compute-service-gcp.md)
* タイムアウト・往復時間の実測値は、下の「実測（Phase 4）」

## 実測（Phase 4・Issue #773。2026-12-14）

デプロイした Cloud Run（`asia-southeast1`・256Mi・CPU 1・`min_instances=0`・`startup_cpu_boost`）と、Render（Singapore）から測った。集計値だけを書く。

| 項目 | 結果 |
| --- | --- |
| **冷間起動**（15 分以上アイドルの後の最初のリクエスト。7 回） | Cloud Run の中の時間: 最小 2.01 / 中央値 2.06 / 最大 2.09 秒。手元（日本）から応答まで: 最小 2.75 / 中央値 2.78 / 最大 3.18 秒 |
| 温まった `/health`（Render → Cloud Run。2〜20 回目の 19 回） | `total` 最小 0.114 / 中央値 **0.121** / 最大 0.157 秒（TCP の接続は約 13 ms） |
| コンテナ内の処理（`/health`） | 2〜3 ms（Cloud Run のリクエストログの `latency`） |
| Cloud Run の手前だけで返る 404（コンテナに届かない） | 約 35 ms（手元から） |
| **Render → Supabase の PostgREST**（アプリと同じ経路。anon キー・RLS で行は返らない。2〜20 回目の 19 回） | `total` 最小 0.082 / 中央値 **0.121** / 最大 0.148 秒。1 回目は接続の確立を含み 1.01 秒 |

分かったこと:

* **1 回の往復は約 0.12 秒**。見積もりの前提（70 ms）より長い。DB 読み込み約 30〜250 回の逐次の合計は、約 3.6〜30 秒になる。**速度は DB の往復の数で決まる**という結論は強まった（Go に計算を移しても、Python が読む限り減らない）
* Cloud Run の `/health` の約 0.12 秒のうち、コンテナ内は 2〜3 ms。入口までは約 35 ms で、**残りの約 85 ms は入口からコンテナまでの経路**にある。手元（日本）からでも Render（Singapore）からでも同じ値で、距離に依らない固定の遅延に見える。原因は特定していない
* 冷間起動は約 2 秒でほぼ一定（ばらつきが小さい）。起動プローブの周期（`period_seconds = 2`）と同じ桁なので、**プローブの周期が支配している可能性がある（仮説。未検証）**。冷間起動が応答の経路に入る段階で、周期を 1 秒にして測り直す
* 測定の注意: 15 分以内に他のリクエストがあるとインスタンスが残り、冷間にならない（今回も 1 回、Render からの測定が重なって無効になった）

### タイムアウトの決定

* **Cloud Run のリクエストのタイムアウト（`calc_service.timeout_seconds`）は 30 秒のまま**。冷間起動（約 2 秒）と計算（最大約 50 ms）に対して十分な余裕があり、サーバー側の `WriteTimeout`（15 秒）より長いので、実際の上限は `WriteTimeout`
* **Phase 5 のクライアントのタイムアウトの目安は、全体で 10 秒**（冷間起動の約 3.5 倍）。シャドー比較は応答の後に呼ぶので、冷間起動を許容できる。**タイムアウトの再試行はしない**（比較の対象を増やすだけで、本体に影響しない）
* Go が本体の応答の経路に入る段階では、`min_instances` を 1 以上にして冷間起動をなくす（上の `min_instances` の項のとおり見直す）。Cloud Run を Tokyo に置いて、DB の往復を短くすることも同時に行う

## シャドー比較（Phase 5・Issue #779）

実装: `backend/app/services/calc_service_client.py`（HTTP クライアント）・`calc_shadow_service.py`（記録・比較・実行）、`scheduler_logic.py` の `schedule_order`（記録の差し込み）。手順・ログ・集計は [docs/infra/go-compute-service-gcp.md](../infra/go-compute-service-gcp.md)。

* **記録**: `schedule_order(dry_run=True)` が、工程ごとに Python が**実際に読んだ値**（候補設備・パラメータ・既存スケジュール・最後の終了時刻）と Python の結果（設備・区間）を記録する。別に読み直さないので、DB の読み込みは増えない。無効のときは記録係を作らず、挙動も DB の呼び出し回数も変わらない（テストで確認）
* **比較**: 別スレッド（ワーカー 2・待ちは 20 シミュレーションまで。溢れたら捨てる）で、工程ごとに `place-process` を呼び、設備・区間（同一時刻か）・`placement` を比べる。**応答は Python の結果のまま**。記録の確定直後に別スレッドで走らせるので、厳密には「応答を返した後」ではなく「応答を待たせない」（呼び出し元の API を変えないため）
* **失敗の扱い**: タイムアウト（応答 10 秒・再試行なし）・接続・認証・5xx は「呼び出しの失敗」として数え、食い違いに入れない。接続・認証・タイムアウトの失敗は、残りの工程を送らない。連続 5 回の失敗で 60 秒は送らない
* **送らないもの**: マイルストーン（所要時間 0）の工程は Go に移植していないので送らず「対象外」に数える。**Python が例外で終わった工程も送らない**（候補の事実が途中までで、そのまま送ると Go が成功して誤った食い違いに見えるため。`python_error` に数える）
* **送る値**: 設備の ID・日時・所要時間・パラメータだけ（顧客名・製品名・テナント ID・受注 ID は送らない）。httpx が出す URL のログは、この呼び出しの分だけ抑える
* **ログ**: シミュレーションごとに要約 1 行（入力の値なし）。食い違いは詳細 1 行とリクエストのボディ（再現用。32 KB 超はハッシュと大きさだけ）

### 一致の基準（実装の前に決めた。結果を見てから動かさない）

次をすべて満たしたら「一致」とし、Phase 6 に進む判断をする。集計は `backend/scripts/calc_shadow_report.py`。

* 期間が **7 日以上**で、比べた工程が **100 以上**
* **食い違いが 0**
* 呼び出しの失敗が **5% 以下**（超える期間は、比べられた数が薄いので期間に数えずやり直す）
* 配置の種類 `gap_fill`・`append`・`no_equipment` がすべて含まれる。`standalone` は本番で出ないことがある（画面の指定が無ければ使われない）ので、出ないときは突き合わせのテスト（407 ケース・Python との端から端まで）で代える

食い違いが出たら、原因を直して**期間をやり直す**。速度は基準に入れない。

### 判断（Epic #762 の最初の判断点）

**結果: 一致の基準を満たした**（本番で 2026-12-15 から 12-22 まで有効。サンプル率は途中から 1）。集計は `backend/scripts/calc_shadow_report.py`。

| 項目 | 結果 | 基準 |
| --- | --- | --- |
| 期間 | 約 7 日 5 時間（12-15 02:37〜12-22 07:32 のログ） | 7 日以上 |
| シミュレーション | 47（Python が例外で終わったもの 0） | |
| 比べた工程 | 334（マイルストーン 49 は対象外） | 100 以上 |
| 一致・食い違い | 334・**0**（`diff` の行 0） | 食い違い 0 |
| 呼び出しの失敗 | 0（0.0%）。捨てた分（`dropped`）も 0 | 5% 以下 |
| 配置の種類 | gap_fill 108・append 59・no_equipment 157・standalone 10 | 3 種類を含む |
| Go の呼び出しの最大 | 2,758 ms（冷間起動。Phase 4 の実測 約 2 秒と同じ水準） | 基準に入れない |

**判断: Phase 6（Go の結果を応答に使う段階）に進んでよい。** 理由は、本番の入力で食い違いが 0 で、3 種類の配置と `standalone` のすべてが本番で一致したため。

Phase 6 で扱うこと（この結果が示さないもの）:

* 一致を確かめたのは **工程ごとの配置**だけ。Go の結果を使う範囲・切り替えのフラグ・戻し方は Phase 6 の Issue で決める
* 速度はまだ示していない。Python が DB を読む間は、Go を足しても速くならない（Phase 4 の実測: 往復 約 0.12 秒）。Go が DB を読む段階で、Cloud Run を Tokyo に移し `min_instances` を見直す
* 冷間起動（約 2〜2.8 秒）が応答の経路に入るので、そのときは `min_instances` と startup probe の間隔を決める

## 呼び出し箇所と切り替え

* `schedule_order` を呼ぶ `routers/transaction/orders/simulation.py`・`approval_workflow.py`・`services/order_simulation_service.py` のうち、**まずシミュレーション（dry_run）だけ**をシャドー比較の対象にする。本番保存（`dry_run=False`）は、前の工程の保存結果が次の工程に見えるため、c（注文単位）の段階で扱う
* 切り替えの単位: 環境変数（全体）→ テナント単位。リクエスト単位は不要
* シャドー比較の結果は、差分があったときだけ構造化ログに残す（工程数・設備数・差の種類。顧客名・製品名・注文の中身は書かない）

## 未決・次の作業

* [x] Cloud Run のリージョン: Singapore で始め、Go が DB を読む段階で Tokyo
* [x] `min_instances=0`
* [x] 往復のタイムアウト（Cloud Run は 30 秒のまま、Phase 5 のクライアントは全体で 10 秒の目安。上の「実測（Phase 4）」）
* [x] 本番データの実測（上記）と、往復時間の実測（Render → Supabase・Cloud Run。約 0.12 秒。上の「実測（Phase 4）」）
* [x] 入出力の JSON スキーマ案（上記。レビューして確定する）
* [ ] `standalone` が「`existing` を空・`last_end` を null にした場合」と同じ結果になるかを、Phase 0.5 のゴールデンテストで確かめる

## 測定の方法

`schedule_order(dry_run=True)` を、偽の `ProductRepository` / `ScheduleRepository`（メモリ上のリスト）で動かし、`_try_gap_fill`・`_greedy_fill_gaps`・各リポジトリのメソッドの呼び出し回数と、1回あたりの経過時間を数えた（20 回の平均）。既存スケジュールは固定シードの乱数で作った。設定リポジトリは `None`（既定パラメータ）なので、パラメータ解決の読み込みは数えていない。

# 計算サービス（backend-go）の GCP 基盤

Epic #762 / Issue #771（Phase 3）。`backend-go/` を Cloud Run に載せるための基盤を `infra/terraform/calc_service.tf` で管理する。
設計と決定は [go-compute-service-design.md](../features/go-compute-service-design.md)。イメージは GitHub Actions（`.github/workflows/deploy-backend-go.yml`。Issue #773）が build → push → deploy する。デプロイ・ロールバックの手順は「デプロイ（Phase 4）」。

## 作るもの

| リソース | 内容 |
| --- | --- |
| API | `run`・`artifactregistry`・`iam`・`iamcredentials`・`sts`・`cloudresourcemanager`（予算アラートを作るときは `billingbudgets` も） |
| Artifact Registry | Docker リポジトリ（既定 `calc-service`）。最新 10 個を残し、タグなしは 7 日・それ以外は 30 日で削除 |
| サービスアカウント | `calc-service-runtime`（Cloud Run の実行）・`calc-service-deployer`（GitHub Actions のデプロイ）。**キーは作らない** |
| Secret Manager | `calc-service-secret`（現在）・`calc-service-secret-next`（ローテーション用）。**値は Terraform で管理しない** |
| Workload Identity Federation | プール `github-actions`・プロバイダ `github`。**リポジトリとブランチ（`main`）を `attribute_condition` で絞る** |
| Cloud Run | サービス `calc-service` の枠。`min_instances=0`・`max_instances=3`・CPU 1・メモリ 256Mi・公開 ingress。イメージは CI が更新する（`ignore_changes`）。最初はプレースホルダ |
| 予算アラート | 任意（`billing_account_id`）。50% / 100% で通知 |

### 権限（最小）

| 主体 | 付与する権限 |
| --- | --- |
| 実行用 SA | 計算サービスのシークレット 2 つの `secretmanager.secretAccessor` だけ（**Gmail 用のシークレットには付けない**） |
| デプロイ用 SA | Artifact Registry リポジトリの `artifactregistry.writer`・Cloud Run サービス単位の `run.developer`・実行用 SA への `iam.serviceAccountUser` |
| GitHub Actions | このリポジトリの principalSet だけが、デプロイ用 SA の `workloadIdentityUser`。`attribute_condition` は `repository == <owner/repo> && ref == refs/heads/main`（`github_repository_id` を入れると `repository_id` も） |

## 事前の確認

```bash
gcloud auth login
gcloud auth application-default login          # Terraform が使う ADC
# 予算アラートを Terraform で作るときだけ（billingbudgets API は quota project が要る）
gcloud auth application-default set-quota-project <project-id>
```

* `infra/terraform/environments/prod/terraform.tfvars`（Git に入れない）に、`terraform.tfvars.example` の `calc_service`（と、必要なら `billing_account_id`）を足す
* **組織のポリシー（ドメイン制限共有 `iam.allowedPolicyMemberDomains`）で `allUsers` が拒否される環境**では、`manage_public_invoker` を `false` のままにして、下の「公開の手作業」で付ける

## 適用の順序

`terraform apply` は**ユーザーが `plan` を確認して実行する**（公開・課金に関わるため）。

```bash
cd infra/terraform
terraform init -backend-config=environments/prod/backend.tfvars
terraform fmt -check && terraform validate
terraform plan -var-file=environments/prod/terraform.tfvars
```

**`plan` で確認すること**

* 追加だけで（`0 to change, 0 to destroy`。追加の数は、予算アラートなしで 20、`billing_account_id` を入れると 22（予算アラートと `billingbudgets` API が増える）、`manage_public_invoker = true` ならさらに 1 増える）、**既存のリソース（Gmail のシークレット・Edge Function・既存の API）に変更・削除が出ていない**
* WIF の `attribute_condition` が、このリポジトリと `main` になっている
* Cloud Run の `min_instance_count = 0`・`max_instance_count`・メモリが設定どおり

Cloud Run は `CALC_SERVICE_SECRET` を Secret Manager の `latest` から読むので、**シークレットの version が先に無いと作成に失敗する**。API とシークレットの枠を先に作る。

```bash
# 1. API・シークレットの枠・SA などを先に作る（Cloud Run 以外）
terraform apply -var-file=environments/prod/terraform.tfvars \
  -target=google_project_service.calc_service \
  -target=google_secret_manager_secret.calc_service \
  -target=google_service_account.calc_runtime \
  -target=google_secret_manager_secret_iam_member.calc_runtime_accessor

# 2. シークレットの値を投入する（32 文字以上。生成した値をパイプでそのまま渡し、シェルの履歴・画面に残さない）
openssl rand -base64 48 | tr -d '\n' | \
  gcloud secrets versions add calc-service-secret --data-file=- --project=<project-id>

# 3. 残りを作る（Artifact Registry・WIF・Cloud Run の枠など）
terraform apply -var-file=environments/prod/terraform.tfvars
```

## 公開の手作業（`allUsers` が組織のポリシーで拒否される場合）

#763 の決定は「公開 + 共有シークレット」。組織のポリシーが `allUsers` を拒否する場合は、最初に一度だけ手で付ける。

1. 組織のポリシー管理者（`roles/orgpolicy.policyAdmin`）が、このプロジェクトだけ `iam.allowedPolicyMemberDomains`（ドメイン制限共有）を一時的に緩める（コンソール: IAM と管理 → 組織のポリシー → 親のポリシーをオーバーライド。CLI なら下記）
   ```bash
   # この制約はリスト型なので disable-enforce は使えない（CONSTRAINT_TYPE_MISMATCH）。set-policy で緩める
   printf 'constraint: constraints/iam.allowedPolicyMemberDomains\nlistPolicy:\n  allValues: ALLOW\n' > allow-all.yaml
   gcloud resource-manager org-policies set-policy allow-all.yaml --project=<project-id>
   ```
   **反映に数分かかる**。直後のバインディングが同じエラー（`do not belong to a permitted customer`）で失敗したら、数分待って再実行する
2. バインディングを付ける
   ```bash
   gcloud run services add-iam-policy-binding calc-service \
     --region=<calc_service.region> --member=allUsers --role=roles/run.invoker --project=<project-id>
   ```
3. ポリシーを元に戻す（CLI: `gcloud resource-manager org-policies delete iam.allowedPolicyMemberDomains --project=<project-id>`。`allow-all.yaml` も消す）。**付けた後に戻しても、既存のバインディングが残ることを `get-iam-policy` で確かめる**（ポリシーは付けるときに評価される想定。残らない環境なら、この方式は使えない）
4. `manage_public_invoker` は `false` のままにする（Terraform の管理外）。`true` にすると、同じバインディングを Terraform が付ける（ポリシーを緩めた状態で `apply` する）

ポリシーを緩められない場合は、公開をやめて「認証必須 + ID トークン」（#763 の案 1）に戻す必要がある。Epic #762 で決定を見直す。

Cloud Run のサービスを作り直すと（リージョン移動・`service_name` の変更・`destroy` からの再作成）、このバインディングは消えるので、同じ手作業が要る。

## シークレットのローテーション

現在と次の 2 値を受け付けて、無停止で切り替える（サーバーは `CALC_SERVICE_SECRET` と `CALC_SERVICE_SECRET_NEXT` のどちらでも通す）。

1. 次の値を投入する: `openssl rand -base64 48 | tr -d '\n' | gcloud secrets versions add calc-service-secret-next --data-file=- --project=<project-id>`
2. `calc_service.mount_next_secret = true` にして `apply`（Cloud Run が NEXT をマウントする新しいリビジョンになる）
3. 呼び出し側（Render。Phase 5）のシークレットを、次の値に切り替える
4. 現在の値を次の値で置き換える: `gcloud secrets versions access latest --secret=calc-service-secret-next --project=<project-id> | tr -d '\n' | gcloud secrets versions add calc-service-secret --data-file=- --project=<project-id>`
5. `mount_next_secret = false` に戻して `apply`、`calc-service-secret-next` の古い version を無効化する（`gcloud secrets versions disable`）

## リージョンの移動（Singapore → Tokyo）

Go が DB を読む段階で、`calc_service.region` を `asia-northeast1` にする。

* Artifact Registry と Cloud Run が**作り直しになり、イメージは消え、URL が変わる**。`plan` で `must be replaced` を確認する
* Phase 4 の CI で、新しいリージョンにイメージを再 push して deploy する。呼び出し側（Render）の URL を差し替える（Phase 5）
* 移行中のダウンタイムは、まだ誰も呼ばない段階（Phase 5 より前）なら問題ない。呼ぶ段階なら、新しいサービスを先に作ってから切り替える（`service_name` を変えて並走させる）

## 適用後の確認

```bash
P=<project-id>; R=<calc_service.region>
# 1. リソース
gcloud run services describe calc-service --region=$R --project=$P \
  --format='yaml(spec.template.spec.serviceAccountName,spec.template.spec.containers[0].resources,spec.template.metadata.annotations)'
gcloud artifacts repositories describe calc-service --location=$R --project=$P
# 2. キーが無い（ユーザー管理のキーが空であること）
gcloud iam service-accounts keys list --managed-by=user --project=$P \
  --iam-account=calc-service-deployer@$P.iam.gserviceaccount.com
gcloud iam service-accounts keys list --managed-by=user --project=$P \
  --iam-account=calc-service-runtime@$P.iam.gserviceaccount.com
# 3. WIF の条件（リポジトリと main になっている）
gcloud iam workload-identity-pools providers describe github --workload-identity-pool=github-actions \
  --location=global --project=$P --format='value(attributeCondition)'
# 4. 実行用 SA の権限が、計算サービスのシークレット 2 つだけ（Gmail 用に付いていない）
for s in calc-service-secret calc-service-secret-next gmail-oauth-client-id gmail-oauth-client-secret gmail-oauth-refresh-token; do
  printf '%s: ' $s; gcloud secrets get-iam-policy $s --project=$P --format=json | grep -c "calc-service-runtime"
done   # 前の 2 つが 1、後ろの 3 つが 0
# 5. プロジェクト全体のロールが付いていない
gcloud projects get-iam-policy $P --flatten=bindings --filter="bindings.members:calc-service" \
  --format='value(bindings.role)'   # 空であること
# 6. 公開（プレースホルダが応答する）
curl -s -o /dev/null -w '%{http_code}\n' "$(terraform output -raw calc_service_url)"
```

## デプロイ（Phase 4・Issue #773）

`main` への push（`backend-go/**`）と、`main` からの `workflow_dispatch` で `deploy-backend-go.yml` が動く。**WIF の条件が `refs/heads/main` なので、PR・別ブランチからは認証が通らず、デプロイできない**（意図どおり）。

流れ: テスト（`ci-backend-go.yml`。lint・golden 突き合わせ）→ build（amd64）→ Artifact Registry へ push（タグは git SHA）→ `--no-traffic` で新リビジョンを作る（タグ `candidate`）→ タグ付き URL でスモークテスト → 通ったときだけトラフィックを切り替え、タグを外す。

* スモークテスト: `GET /health` が `{"status":"ok"}`（プレースホルダも 200 を返すので、本文まで見る）・シークレット無しの `POST /v1/scheduler/place-process` が 401（認証が有効で、シークレットを読めて起動できている）。失敗したら**切り替えず、旧リビジョンのまま**ジョブが落ちる。シークレットの値は CI に渡さない
* ヘルスのパスは `/health`。**`/healthz` は Cloud Run の手前で奪われ、コンテナに届かない**（HTML の 404 になる）
* `gcloud run deploy` にはイメージ以外を渡さない（環境変数・シークレット・リソースは Terraform が持つ）
* 同時実行は 1 本（実行中のデプロイは中断しない）

### GitHub の Variables（初回だけ）

リポジトリの Settings → Secrets and variables → Actions → **Variables**（Secrets でない。秘密の値ではないため）に、`terraform output` の値を設定する。**サービスアカウントキー・`CALC_SERVICE_SECRET` の値は GitHub に置かない**。

| Variable | `terraform output` |
| --- | --- |
| `CALC_SERVICE_WIF_PROVIDER` | `calc_service_wif_provider` |
| `CALC_SERVICE_DEPLOYER_SERVICE_ACCOUNT` | `calc_service_deployer_service_account` |
| `CALC_SERVICE_IMAGE_REPOSITORY` | `calc_service_image_repository` |
| `CALC_SERVICE_NAME` | `calc_service_name` |
| `CALC_SERVICE_REGION` | `calc_service_region` |

### 初回の順序

1. Variables を設定する
2. PR をマージして `deploy-backend-go.yml` を動かす（または Actions から `workflow_dispatch`）。プレースホルダが計算サービスのイメージに置き換わる
3. 公開の `allUsers`・Terraform の差分を確かめる（下）
4. `calc_service.startup_probe = true` を `terraform.tfvars` に足し、`plan`（`startup_probe` の追加だけであること）→ `apply`
5. 次回以降のデプロイは、`main` へのマージで自動

初回デプロイの後の確認:

```bash
P=<project-id>; R=<calc_service.region>
# 公開の付与が残っている（デプロイでは消えない）
gcloud run services get-iam-policy calc-service --region=$R --project=$P | grep -B1 -A1 allUsers
# イメージ以外に Terraform の差分が出ない（ignore_changes が効いている）
cd infra/terraform && terraform plan -var-file=environments/prod/terraform.tfvars
```

### ロールバック

壊れたイメージは、スモークテストで止まり本番のトラフィックを受けない。**切り替わった後に問題が分かった場合**は、直前のリビジョンへ戻す。

```bash
gcloud run revisions list --service=calc-service --region=$R --project=$P   # 新しい順。戻したい名前を確かめる
gcloud run services update-traffic calc-service --region=$R --project=$P --to-revisions=<リビジョン名>=100
```

* 戻した後は `--to-latest` を実行するまで、新しいデプロイにもトラフィックは流れない。**デプロイ用ワークフローは最後に `--to-latest` で切り替える**ので、戻した状態を保ちたいなら、原因を直すまでデプロイしない
* 別の経路: Actions の `workflow_dispatch` で `image_sha` に、以前のイメージの git SHA を指定する（Artifact Registry に残っている最新 10 個まで。ビルドはせず、そのイメージをスモークテストを通して載せ直す）
* 戻した後に `terraform plan` で `traffic` の差分が出ないこと（`ignore_changes` 済み）

### デプロイが失敗したあと

壊れたイメージは 2 段階で止まり、本番のトラフィックは旧リビジョンのまま変わらない（Issue #773 で、わざと壊したイメージで確認した）。

1. 起動プローブ（`/health`）に失敗するイメージ → `gcloud run deploy` が失敗する（スモークテストには進まない）
2. 起動はするが `/health` の本文が違う・認証が効かないイメージ → スモークテストが失敗し、トラフィックを切り替えない

**失敗した後は、サービスの「最新のテンプレート」が失敗したイメージを指したままになる**（トラフィックは旧リビジョンに固定されたまま）。この状態で `terraform apply` すると、Terraform は state にある（失敗した）イメージで新しいリビジョンを作って失敗する。次のどちらかで戻してから、Terraform を使う。

* 直す変更を `main` にマージして、自動デプロイを通す
* 直前に動いていたイメージの SHA で、Actions の `workflow_dispatch`（`image_sha`）を実行する（スモークテストを通して載せ直し、トラフィックを `--to-latest` に戻す）

失敗したリビジョンとタグ `candidate` は、次のデプロイが付け替える。気になるなら `gcloud run revisions delete`（トラフィックを受けていないものだけ）で消す。

### 実測の手順（Issue #773）

結果は**集計値だけ**（最小・中央値・最大）を `docs/features/go-compute-service-design.md` に書く。実在の URL・ID・シークレットは書かない。

* **冷間起動**: 15 分以上アイドルにした後の最初のリクエストの時間（`curl -w '%{time_total}'`）を 10 回程度。
* **Render ↔ Cloud Run**: Render のシェルから、`/health` を `curl -w '%{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total}\n'` で 20 回（温まった状態）。`place-process` は `docs/features/go-compute-service/examples/` の入力で測る。**シークレットは手元のシェルの変数にだけ入れ、履歴・ログ・Issue に残さない**（`read -s`）
* **Render ↔ Supabase**: Render のシェルから `SELECT 1` を 50 回（本番のデータは読まない）。接続文字列は履歴に残さない
* 結果から、`calc_service.timeout_seconds`（今は仮の 30）と、Phase 5 のクライアントのタイムアウトの目安を決める

## シャドー比較の有効化（Phase 5・Issue #779）

Python の本体（Render）が、`dry_run=True` のスケジュール計算の工程ごとに、計算サービスへ同じ入力を送って結果を突き合わせる。**応答は Python の結果のまま**で、比較は別スレッドで行い、食い違いはログに残すだけ。環境変数が無効・未設定なら、何も呼ばない（コードを入れただけでは挙動は変わらない）。

### Render の環境変数

Render のダッシュボード → サービス → Environment に設定する（コード・Git には書かない）。

| 変数 | 値 |
| --- | --- |
| `CALC_SERVICE_URL` | 計算サービスの URL（`terraform output calc_service_url`）。秘密ではないが、ログ・Issue・docs には書かない |
| `CALC_SERVICE_SECRET` | 共有シークレット。Secret Manager の `calc-service-secret` の最新の値と同じにする |
| `CALC_SHADOW_ENABLED` | `true` で有効。未設定・それ以外は無効 |
| `CALC_SHADOW_SAMPLE_RATE` | 比べるシミュレーションの割合（0〜1。未設定は 1） |

**シークレットは画面・シェルの履歴に出さずに貼る**（手元の Mac。クリップボードに入れて、Render の欄に貼り付ける）:

```bash
gcloud secrets versions access latest --secret=calc-service-secret --project=<project-id> | pbcopy
# 貼り付けたらクリップボードを空にする
printf '' | pbcopy
```

環境変数を変えると Render は再デプロイ（再起動）する。**止めるときも同じ**（下のキルスイッチ）。

### 段階

1. **無効のままデプロイ**（`CALC_SHADOW_ENABLED` を設定しない）。挙動が変わらないことを確かめる
2. **低いサンプル率で有効化**: `CALC_SERVICE_URL`・`CALC_SERVICE_SECRET`・`CALC_SHADOW_ENABLED=true`・`CALC_SHADOW_SAMPLE_RATE=0.1`。シミュレーションを数回行い、ログの `calc_shadow summary` が出ること・`go_failures=0`・`diff=0` を確かめる
3. **サンプル率を 1 に上げる**（`CALC_SHADOW_SAMPLE_RATE` を消すか `1`）。基準を満たすまで続ける

### 止め方（キルスイッチ）

`CALC_SHADOW_ENABLED` を `false`（または削除）にする。再起動後、何も呼ばなくなる。**連続して 5 回呼び出しが失敗すると、60 秒は自動で送らない**（Cloud Run が止まっていても、本体に影響しない）。

### ログの見方

Render のログ（Logs）で `calc_shadow` を検索する。

| 行 | 内容 |
| --- | --- |
| `calc_shadow summary sim=… processes=… match=… diff=… go_failures=… gap_fill=… append=… no_equipment=… standalone=…` | シミュレーション 1 回につき 1 行。一致だけのときも出る（分母になる）。入力の値は無い |
| `calc_shadow diff sim=… process=… kind=…` | 食い違った工程。`kind` は `machine_mismatch` / `start_mismatch` / `segment_mismatch` / `segment_count_mismatch` / `placement_mismatch` / `go_calculation_failed` / `bad_response`。再現用に、リクエストのボディ（設備の ID・日時・所要時間・パラメータだけ。名前は含まない）が `request=` に付く。32 KB を超えると `request_sha256=` と大きさだけ |
| `calc_shadow dropped reason=…` | 捨てた（`queue_full`・`breaker_open`）。1 分に 1 回まで |

呼び出しの失敗は食い違いに数えない（`go_failures`。`timeout` / `connection` / `unauthorized` / `server_error` 等）。Python が例外で終わった工程は送らず、`python_error` に数える。

### 集計

Render のログを書き出して、集計スクリプトに通す（標準ライブラリだけ。入力の値は読まない）。

```bash
python3 -I backend/scripts/calc_shadow_report.py render-logs.txt
```

比べた工程数・一致・食い違い・失敗率・配置の種類・食い違いの種類を出し、**一致の基準**（`docs/features/go-compute-service-design.md`）を満たすかを終了コードで返す（達成 0・未達 1）。

### 食い違いが出たとき

1. `calc_shadow diff` の行の `request=` を取り出し、手元の計算サービス（`cd backend-go && go run ./cmd/server`）に送って再現する
2. 原因が Python か Go か入力かを調べて直す（Python を正とし、Go を直すのが基本。Python の挙動が不具合に見えるときは別 Issue）
3. **直したら期間をやり直す**（基準を動かさない）

### シークレットのローテーション

「シークレットのローテーション」の手順 3（呼び出し側の切り替え）は、Render の `CALC_SERVICE_SECRET` を次の値に変えることを指す。切り替えている間は計算サービスが両方の値を受け付けるので、呼び出しは途切れない。

## Phase 4 に渡す値

`terraform output` の値を、GitHub の Variables（秘密ではない値）に設定する。**シークレットの値は GitHub に置かない**（Cloud Run が Secret Manager から読む）。

| 出力 | 用途 |
| --- | --- |
| `calc_service_wif_provider` | `google-github-actions/auth` の `workload_identity_provider` |
| `calc_service_deployer_service_account` | 同 `service_account` |
| `calc_service_image_repository` | イメージの push 先（`<これ>/server:<git SHA>`） |
| `calc_service_name`・`calc_service_region` | `gcloud run deploy` の対象 |
| `calc_service_url` | スモークテスト（`/health`）・Phase 5 の呼び出し先 |

## 注意

* Workload Identity のプール・プロバイダは、削除しても 30 日は同じ ID を再利用できない。`destroy` して作り直すときは、ID を変える
* **CI のデプロイの後の `terraform plan` には、`template.revision`（リビジョン名）が `"calc-service-0000N-xxx" -> null` になる差分が 1 つ出る**（`gcloud run deploy` が毎回名前を付けるため）。これは想定どおりで、`apply` しても同じイメージ・設定の新しいリビジョンができるだけ。`revision` を `ignore_changes` に入れると、設定を変える更新が「同じ名前で中身が違う」と 409 になるので入れない
* `ignore_changes` で CI が付けるラベル・注釈・イメージを無視している。Terraform でコンテナの設定（環境変数・リソース）を変えると新しいリビジョンになるが、イメージは今動いているものが維持される
* Cloud Run の `startup_probe`（`/health`）は、初回デプロイで計算サービスのイメージが載った**後**に `calc_service.startup_probe = true` にする（プレースホルダは `/health` を持たず、先に付けると起動に失敗する）
* Terraform の state・tfvars は Git に入れない（`.gitignore` 済み）。このドキュメントには実際のプロジェクト ID・番号・メールアドレスを書かない

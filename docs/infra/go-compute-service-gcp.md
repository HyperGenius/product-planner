# 計算サービス（backend-go）の GCP 基盤

Epic #762 / Issue #771（Phase 3）。`backend-go/` を Cloud Run に載せるための基盤を `infra/terraform/calc_service.tf` で管理する。
設計と決定は [go-compute-service-design.md](../features/go-compute-service-design.md)。イメージは Phase 4 の GitHub Actions が build → push → deploy する。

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

## Phase 4 に渡す値

`terraform output` の値を、GitHub の Variables（秘密ではない値）に設定する。**シークレットの値は GitHub に置かない**（Cloud Run が Secret Manager から読む）。

| 出力 | 用途 |
| --- | --- |
| `calc_service_wif_provider` | `google-github-actions/auth` の `workload_identity_provider` |
| `calc_service_deployer_service_account` | 同 `service_account` |
| `calc_service_image_repository` | イメージの push 先（`<これ>/server:<git SHA>`） |
| `calc_service_name`・`calc_service_region` | `gcloud run deploy` の対象 |
| `calc_service_url` | スモークテスト（`/healthz`）・Phase 5 の呼び出し先 |

## 注意

* Workload Identity のプール・プロバイダは、削除しても 30 日は同じ ID を再利用できない。`destroy` して作り直すときは、ID を変える
* `ignore_changes` で CI が付けるラベル・注釈・イメージを無視している。Terraform でコンテナの設定（環境変数・リソース）を変えると新しいリビジョンになるが、イメージは今動いているものが維持される
* Cloud Run のコンテナの `startup_probe`（`/healthz`）は、本物のイメージが載る Phase 4 で足す（プレースホルダのイメージは `/healthz` を持たない）
* Terraform の state・tfvars は Git に入れない（`.gitignore` 済み）。このドキュメントには実際のプロジェクト ID・番号・メールアドレスを書かない

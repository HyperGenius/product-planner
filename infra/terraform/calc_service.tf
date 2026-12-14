# 計算サービス（backend-go）を Cloud Run に載せるための GCP 基盤（Epic #762 / Issue #771）。
#
# - イメージは GitHub Actions（Phase 4）が build → push → deploy する。Terraform は枠だけを作り、
#   イメージは ignore_changes にする
# - サービスアカウントキーは作らない。GitHub Actions は Workload Identity Federation で SA を借りる
# - シークレットの値（version）は Terraform で管理しない（state に平文を入れない）
# - 設計と決定は docs/features/go-compute-service-design.md、適用の手順は docs/infra/go-compute-service-gcp.md

locals {
  cs = var.calc_service

  calc_service_apis = toset(concat(
    [
      "run.googleapis.com",
      "artifactregistry.googleapis.com",
      "iam.googleapis.com",
      "iamcredentials.googleapis.com",
      "sts.googleapis.com",
      "cloudresourcemanager.googleapis.com",
    ],
    var.billing_account_id != null ? ["billingbudgets.googleapis.com"] : [],
  ))

  calc_service_secrets = {
    current = "calc-service-secret"
    next    = "calc-service-secret-next"
  }

  # GitHub Actions に SA を借りさせる条件。リポジトリとブランチを必ず絞る
  # （絞らないと、GitHub 上のどのリポジトリからでも借りられる）。PR のブランチからはデプロイできない
  github_condition = join(" && ", compact([
    "assertion.repository == \"${local.cs.github_repository}\"",
    "assertion.ref == \"refs/heads/${local.cs.github_branch}\"",
    local.cs.github_repository_id != null ? "assertion.repository_id == \"${local.cs.github_repository_id}\"" : "",
  ]))
}

resource "google_project_service" "calc_service" {
  for_each = local.calc_service_apis

  project            = var.project.id
  service            = each.value
  disable_on_destroy = false
}

# --- Artifact Registry ---

resource "google_artifact_registry_repository" "calc_service" {
  project       = var.project.id
  location      = local.cs.region
  repository_id = local.cs.repository_id
  format        = "DOCKER"
  description   = "計算サービス（backend-go）のコンテナイメージ"

  # 古いイメージを残し続けない（ストレージ費用）。KEEP は DELETE より優先されるので、
  # 直近の keep_image_count 個はロールバック用に必ず残る
  cleanup_policy_dry_run = false

  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = local.cs.keep_image_count
    }
  }
  cleanup_policies {
    id     = "delete-untagged"
    action = "DELETE"
    condition {
      tag_state  = "UNTAGGED"
      older_than = "${local.cs.untagged_delete_days * 86400}s"
    }
  }
  cleanup_policies {
    id     = "delete-old"
    action = "DELETE"
    condition {
      tag_state  = "ANY"
      older_than = "${local.cs.old_image_delete_days * 86400}s"
    }
  }

  depends_on = [google_project_service.calc_service]
}

# --- サービスアカウント（キーは作らない）---

# Cloud Run の実行用。権限は、計算サービスのシークレット 2 つの読み取りだけ
resource "google_service_account" "calc_runtime" {
  project      = var.project.id
  account_id   = "calc-service-runtime"
  display_name = "計算サービス（Cloud Run の実行）"

  depends_on = [google_project_service.calc_service]
}

# GitHub Actions のデプロイ用
resource "google_service_account" "calc_deployer" {
  project      = var.project.id
  account_id   = "calc-service-deployer"
  display_name = "計算サービス（GitHub Actions のデプロイ）"

  depends_on = [google_project_service.calc_service]
}

# --- Secret Manager（値は手で投入する。Gmail 用の secret_accessor_member とは別に管理する）---

resource "google_secret_manager_secret" "calc_service" {
  for_each = local.calc_service_secrets

  project   = var.project.id
  secret_id = each.value

  replication {
    auto {}
  }

  depends_on = [google_project_service.calc_service]
}

resource "google_secret_manager_secret_iam_member" "calc_runtime_accessor" {
  for_each = local.calc_service_secrets

  project   = var.project.id
  secret_id = google_secret_manager_secret.calc_service[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.calc_runtime.email}"
}

# --- デプロイ用 SA の権限（最小）---

resource "google_artifact_registry_repository_iam_member" "calc_deployer_writer" {
  project    = var.project.id
  location   = google_artifact_registry_repository.calc_service.location
  repository = google_artifact_registry_repository.calc_service.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.calc_deployer.email}"
}

# Cloud Run のサービス単位（プロジェクト全体にしない）
resource "google_cloud_run_v2_service_iam_member" "calc_deployer_developer" {
  project  = var.project.id
  location = google_cloud_run_v2_service.calc_service.location
  name     = google_cloud_run_v2_service.calc_service.name
  role     = "roles/run.developer"
  member   = "serviceAccount:${google_service_account.calc_deployer.email}"
}

# デプロイ時に、実行用 SA でサービスを動かすため
resource "google_service_account_iam_member" "calc_deployer_acts_as_runtime" {
  service_account_id = google_service_account.calc_runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.calc_deployer.email}"
}

# --- Workload Identity Federation（GitHub Actions）---

resource "google_iam_workload_identity_pool" "github" {
  project                   = var.project.id
  workload_identity_pool_id = "github-actions"
  display_name              = "GitHub Actions"

  depends_on = [google_project_service.calc_service]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  project                            = var.project.id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub OIDC"

  attribute_mapping = {
    "google.subject"          = "assertion.sub"
    "attribute.repository"    = "assertion.repository"
    "attribute.repository_id" = "assertion.repository_id"
    "attribute.ref"           = "assertion.ref"
  }

  # リポジトリとブランチを絞る（必須。無いと、どの GitHub リポジトリからでも SA を借りられる）
  attribute_condition = local.github_condition

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

# このリポジトリの principalSet だけが、デプロイ用 SA を借りられる
resource "google_service_account_iam_member" "calc_deployer_wif" {
  service_account_id = google_service_account.calc_deployer.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${local.cs.github_repository}"
}

# --- Cloud Run サービスの枠 ---

resource "google_cloud_run_v2_service" "calc_service" {
  project  = var.project.id
  name     = local.cs.service_name
  location = local.cs.region
  ingress  = "INGRESS_TRAFFIC_ALL"

  template {
    service_account                  = google_service_account.calc_runtime.email
    timeout                          = "${local.cs.timeout_seconds}s"
    max_instance_request_concurrency = local.cs.concurrency

    scaling {
      min_instance_count = local.cs.min_instances
      max_instance_count = local.cs.max_instances
    }

    containers {
      # 最初のイメージは公式のプレースホルダ。Phase 4 の初回デプロイで、計算サービスのイメージに置き換わる
      # （置き換わるまでの URL は、サンプルのページを返すだけ）
      image = "us-docker.pkg.dev/cloudrun/container/hello"

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = local.cs.cpu
          memory = local.cs.memory
        }
        # 冷間起動（min_instances = 0）を速くする
        startup_cpu_boost = true
        # リクエストの処理中だけ CPU を割り当てる（既定。アイドル中の費用が出ない）
        cpu_idle = true
      }

      # 起動プローブ。計算サービスのイメージが載った後に startup_probe = true にする（プレースホルダは /health を持たない）。
      # ignore_changes はイメージ以外のコンテナの設定には効かないので、プローブは Terraform が持つ
      dynamic "startup_probe" {
        for_each = local.cs.startup_probe ? [1] : []
        content {
          http_get {
            path = "/health"
            port = 8080
          }
          period_seconds    = 2
          timeout_seconds   = 1
          failure_threshold = 15
        }
      }

      # PORT は Cloud Run が渡す（container_port）ので設定しない
      env {
        name = "CALC_SERVICE_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.calc_service["current"].secret_id
            version = "latest"
          }
        }
      }

      # ローテーション中だけ。version の無いシークレットを参照するとデプロイが失敗する
      dynamic "env" {
        for_each = local.cs.mount_next_secret ? [1] : []
        content {
          name = "CALC_SERVICE_SECRET_NEXT"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.calc_service["next"].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  # イメージは CI（gcloud run deploy）が更新する。CI が付けるラベル・注釈も無視する。
  # template[0].revision（リビジョン名）は無視しない: 無視すると、state にある今のリビジョン名をそのまま送って、
  # 設定を変えた更新が「同じ名前で中身が違う」と 409 になる（Issue #773 の startup_probe の適用で発生）。
  # 代わりに、CI のデプロイの後の plan には revision の「 → null」の差分が出る（apply しても、同じイメージ・設定の新しいリビジョンができるだけ）
  lifecycle {
    ignore_changes = [
      template[0].containers[0].image,
      template[0].labels,
      template[0].annotations,
      labels,
      annotations,
      client,
      client_version,
      # デプロイ（--no-traffic → update-traffic）がトラフィックの配分とタグを書き換える
      traffic,
    ]
  }

  depends_on = [
    google_project_service.calc_service,
    google_secret_manager_secret_iam_member.calc_runtime_accessor,
  ]
}

# 公開（#763 の決定: 公開 + 共有シークレット）。組織のポリシー（ドメイン制限共有）で allUsers が拒否される環境では、
# manage_public_invoker = false のままにして手作業で付ける（docs/infra/go-compute-service-gcp.md）
resource "google_cloud_run_v2_service_iam_member" "calc_public_invoker" {
  count = local.cs.manage_public_invoker ? 1 : 0

  project  = var.project.id
  location = google_cloud_run_v2_service.calc_service.location
  name     = google_cloud_run_v2_service.calc_service.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# --- 予算アラート（任意）---

resource "google_billing_budget" "calc_service" {
  count = var.billing_account_id != null ? 1 : 0

  billing_account = "billingAccounts/${var.billing_account_id}"
  display_name    = "計算サービス（${var.project.id}）"

  budget_filter {
    projects = ["projects/${var.project.number}"]
  }

  amount {
    specified_amount {
      currency_code = var.budget.currency_code
      units         = tostring(var.budget.amount)
    }
  }

  threshold_rules {
    threshold_percent = 0.5
  }
  threshold_rules {
    threshold_percent = 1.0
  }

  depends_on = [google_project_service.calc_service]
}

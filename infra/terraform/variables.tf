variable "project" {
  type = object({
    id     = string
    region = string
    number = string
  })
}

variable "apis" {
  type = map(object({
    service = string
  }))
  default = {}
}

variable "secrets" {
  type = map(object({
    secret_id   = string
    description = string
  }))
  default = {}
}

variable "secret_accessor_member" {
  type        = string
  description = "Secret Manager secretAccessor ロールを付与する IAM メンバー (例: serviceAccount:xxx@yyy.iam.gserviceaccount.com)"
}

variable "supabase_project_ref" {
  type        = string
  description = "Supabase プロジェクトの参照ID（ダッシュボードURLの xxxx.supabase.co の xxxx 部分）"
}

# 計算サービス（backend-go を Cloud Run に載せる。Epic #762 / Issue #771）。
# region は Cloud Run と Artifact Registry の両方に使う（別リージョンからの pull を避ける）。
# Go が DB を読む段階で Tokyo（asia-northeast1）へ移すときは、この値だけを変える（作り直しになり、URL が変わる）。
variable "calc_service" {
  type = object({
    region        = optional(string, "asia-southeast1")
    service_name  = optional(string, "calc-service")
    repository_id = optional(string, "calc-service")

    # GitHub Actions からのデプロイを許可するリポジトリ（owner/repo）とブランチ。
    # github_repository_id（数値）を入れると、リポジトリの名前が別の人に取られた場合も弾ける（任意）。
    github_repository    = string
    github_branch        = optional(string, "main")
    github_repository_id = optional(string)

    # Cloud Run。max_instances は費用の暴走を防ぐ歯止め。
    min_instances   = optional(number, 0)
    max_instances   = optional(number, 3)
    cpu             = optional(string, "1")
    memory          = optional(string, "256Mi")
    concurrency     = optional(number, 80)
    timeout_seconds = optional(number, 30)

    # true にすると、起動プローブ（GET /healthz）を付ける。**初回デプロイで計算サービスのイメージが載った後**に true にする
    # （最初のプレースホルダのイメージは /healthz を持たないので、先に付けると起動に失敗する）。Issue #773
    startup_probe = optional(bool, false)

    # ローテーション中だけ true にして、次のシークレットをマウントする（version が無いと、デプロイが失敗する）。
    mount_next_secret = optional(bool, false)
    # true にすると allUsers に run.invoker を付ける。組織のポリシー（ドメイン制限共有）で拒否される環境では
    # false のままにして、手作業で付ける（docs/infra/go-compute-service-gcp.md）。
    manage_public_invoker = optional(bool, false)

    # Artifact Registry のクリーンアップ。最新の keep_image_count 個は残し、タグなしは untagged_delete_days 日、
    # それ以外は old_image_delete_days 日より古いものを削除する。
    keep_image_count      = optional(number, 10)
    untagged_delete_days  = optional(number, 7)
    old_image_delete_days = optional(number, 30)
  })

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.calc_service.github_repository))
    error_message = "github_repository は owner/repo の形で指定してください。"
  }
  validation {
    condition     = var.calc_service.max_instances >= 1 && var.calc_service.min_instances >= 0 && var.calc_service.min_instances <= var.calc_service.max_instances
    error_message = "min_instances は 0 以上、max_instances は 1 以上で、min_instances <= max_instances にしてください。"
  }
  validation {
    condition     = var.calc_service.keep_image_count >= 1 && var.calc_service.untagged_delete_days >= 1 && var.calc_service.old_image_delete_days >= 1
    error_message = "keep_image_count と、削除までの日数は 1 以上にしてください。"
  }
}

# 予算アラート（任意）。課金アカウント ID（XXXXXX-XXXXXX-XXXXXX）を入れると作る。
# 通貨は課金アカウントの通貨に合わせる。ADC で実行するときは quota project が要る（docs/infra/go-compute-service-gcp.md）。
variable "billing_account_id" {
  type        = string
  default     = null
  description = "予算アラートを作る課金アカウント ID。null なら作らない（手作業で設定する）"
}

variable "budget" {
  type = object({
    amount        = optional(number, 1000)
    currency_code = optional(string, "JPY")
  })
  default     = {}
  description = "予算アラートの月額と通貨（50% と 100% で通知）"
}

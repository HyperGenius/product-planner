# Phase 4（CI/CD）が GitHub の Variables に設定する値。シークレットの値は出力しない。

output "calc_service_url" {
  description = "計算サービスの URL（Render の BACKEND 側の設定は Phase 5）"
  value       = google_cloud_run_v2_service.calc_service.uri
}

output "calc_service_name" {
  value = google_cloud_run_v2_service.calc_service.name
}

output "calc_service_region" {
  value = google_cloud_run_v2_service.calc_service.location
}

output "calc_service_image_repository" {
  description = "イメージの push 先（このパスの後ろに /<イメージ名>:<タグ> を付ける）"
  value       = "${google_artifact_registry_repository.calc_service.location}-docker.pkg.dev/${var.project.id}/${google_artifact_registry_repository.calc_service.repository_id}"
}

output "calc_service_wif_provider" {
  description = "google-github-actions/auth の workload_identity_provider に渡す値"
  value       = google_iam_workload_identity_pool_provider.github.name
}

output "calc_service_deployer_service_account" {
  description = "google-github-actions/auth の service_account に渡す値"
  value       = google_service_account.calc_deployer.email
}

output "calc_service_runtime_service_account" {
  value = google_service_account.calc_runtime.email
}

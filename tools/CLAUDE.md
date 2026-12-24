# CLAUDE.md — `tools/` での作業ガイドライン

顧客の共有PCで動くスクリプト（日報取り込みエージェント）。送品ファイルの回収（`targets` の `kind`）は `.claude/rules/shipments.md`。

- **共有PC用の PowerShell スクリプト（`tools/`）**: 顧客の Windows PC で動かすため **PowerShell 5.1・追加モジュール無し**で
  動くように書く（`??`・三項演算子・`-SkipHttpErrorCheck` 等の PS 7 専用構文は使わない）。日本語を含む `.ps1` は
  **BOM 付き UTF-8** で保存する（PS 5.1 は BOM 無しを Shift-JIS として読み文字化けする）。.NET メソッドの string 引数に
  `$null` を渡すと PowerShell が `""` に変換するので `[NullString]::Value` を使う（`File.Replace` の第3引数で踏んだ）。
  ローカルに PowerShell が無い場合は `mcr.microsoft.com/dotnet/sdk:8.0`（arm64 あり・pwsh 同梱）のコンテナで動かし、
  バックエンドへは `host.docker.internal` で接続する（`mcr.microsoft.com/powershell` は arm64 が無く Apple Silicon ではクラッシュする）。
  トークンを含む `config.json`・状態・ログはコミットしない。詳細は
  [tools/daily-report-agent/README.md](../tools/daily-report-agent/README.md)
  - `New-Object` のコンストラクタの例外は `catch [System.IO.IOException]` に当たっても `$_.Exception` は
    `MethodInvocationException` なので、`HResult` は `GetBaseException()` で読む。日報は一日中開いたまま記入されるので、
    開かれていても保存済みの内容を読む（`$TargetKinds` の `ReadWhileOpen`）
  - タスクスケジューラ登録（`Install-DailyReportAgentTask.ps1`、Issue #478）: 「管理者として実行」で別の管理者アカウントに
    昇格すると `$env:USERNAME` は管理者になるので、実行アカウントの既定は `Win32_ComputerSystem.UserName`（コンソールの
    ログオンユーザー）から取る。UNC を読むため `SYSTEM`・S4U は使わない。パスワードは `Get-Credential` 以外で受け取らない。
    コンテナの `pwsh` には `ScheduledTasks` が無いので、ロジックの確認は `New-ScheduledTask*` / `Register-ScheduledTask` を
    スタブ関数で差し替えて実行し、PS 5.1 互換性は PSScriptAnalyzer の `PSUseCompatibleSyntax`（TargetVersions 5.1）で見る

#!/usr/bin/env bash
# backend-go/Dockerfile の Go の版が、backend-go/go.mod と食い違っていないかを検査する（Issue #769）。
#
# Go の版は go.mod を正とし、Dockerfile の `FROM golang:<版>-<OS のコード名>` を合わせる。
# （.golangci-lint-version と同じく「版は 1 か所を正にして、ずれたら落とす」方針。Docker は要らず、文字列を比べるだけ）
# あわせて、すべての FROM のタグが固定されている（タグなし・latest でない）ことを確かめる。
#
# 使い方: scripts/check-backend-go-dockerfile.sh   （リポジトリのどこからでも）
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
go_mod="$repo_root/backend-go/go.mod"
dockerfile="$repo_root/backend-go/Dockerfile"

fail() {
    echo "ERROR: $*" >&2
    exit 1
}

[ -f "$go_mod" ] || fail "$go_mod がありません"
[ -f "$dockerfile" ] || fail "$dockerfile がありません"

# go.mod の `go 1.27.5`（`toolchain` の行は見ない）
go_version="$(sed -n 's/^go[[:space:]][[:space:]]*\([0-9][0-9.]*\)[[:space:]]*$/\1/p' "$go_mod" | head -n 1)"
[ -n "$go_version" ] || fail "$go_mod から go の版を読めません"

# FROM golang:<タグ> のタグ（`AS build` などは除く）
tags="$(sed -n 's/^FROM[[:space:]][[:space:]]*golang:\([^[:space:]]*\).*/\1/p' "$dockerfile")"
[ -n "$tags" ] || fail "$dockerfile に FROM golang:<版>-<コード名> がありません"

while IFS= read -r tag; do
    # <go の版>-<OS のコード名>（例: 1.27.5-trixie）。コード名まで固定する
    case "$tag" in
        "${go_version}"-[a-z]*) ;;
        *)
            fail "golang のタグ「${tag}」が go.mod の版（${go_version}）と合っていません。
  FROM golang:${go_version}-<OS のコード名> の形にしてください（コード名まで固定する。例: ${go_version}-trixie）"
            ;;
    esac
done <<<"$tags"

# すべての FROM で、タグが固定されていること（タグなし・latest は不可）。`FROM <stage>`（ビルドの段）は除く
stages="$(sed -n 's/^FROM[[:space:]].*[[:space:]][Aa][Ss][[:space:]][[:space:]]*\([^[:space:]]*\)[[:space:]]*$/\1/p' "$dockerfile")"
while IFS= read -r image; do
    [ -n "$image" ] || continue
    if grep -qx -- "$image" <<<"$stages"; then
        continue
    fi
    case "$image" in
        *@sha256:*) ;;
        *:latest | *:) fail "FROM ${image} は latest です。タグを固定してください" ;;
        *:*) ;;
        *) fail "FROM ${image} にタグがありません。タグを固定してください" ;;
    esac
done < <(sed -n 's/^FROM[[:space:]][[:space:]]*\(--platform=[^[:space:]]*[[:space:]][[:space:]]*\)\{0,1\}\([^[:space:]]*\).*/\2/p' "$dockerfile")

echo "OK: backend-go/Dockerfile の Go の版は go.mod（${go_version}）と一致しています"

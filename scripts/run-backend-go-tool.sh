#!/usr/bin/env bash
# pre-commit のフックから、backend-go の開発ツール（golangci-lint / gofmt）を呼ぶ（Issue #760）。
#
# golangci-lint の版は backend-go/.golangci-lint-version だけで持ち、CI と同じ版で動かす。
# PATH 上の版が違うときは、黙って違う版で通さずに失敗させる（run-backend-dev-tool.sh と同じ方針）。
# gofmt は Go 本体に同梱で、版は backend-go/go.mod の Go に従う。
#
# 使い方: run-backend-go-tool.sh <golangci-lint|gofmt> [args...]
#   backend-go/ に移動してから実行する（go.mod・.golangci.yml のある場所）。
#   pre-commit から渡されるファイルのパスはリポジトリルート基準なので、backend-go/ を取り除く。
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
go_dir="$repo_root/backend-go"

tool="${1:?使い方: run-backend-go-tool.sh <golangci-lint|gofmt> [args...]}"
shift

if ! command -v "$tool" >/dev/null 2>&1; then
    echo "$tool が見つかりません。" >&2
    case "$tool" in
        golangci-lint)
            echo "  brew install golangci-lint（版は backend-go/.golangci-lint-version に合わせる）" >&2 ;;
        gofmt)
            echo "  Go 本体を入れてください（brew install go）" >&2 ;;
    esac
    exit 1
fi

if [ "$tool" = "golangci-lint" ]; then
    expected="$(tr -d '[:space:]' < "$go_dir/.golangci-lint-version")"
    # "golangci-lint has version 2.16.0 built with go1.27.5 from ..."
    actual="$(golangci-lint version | sed -n 's/^golangci-lint has version \([^ ]*\) .*/\1/p')"
    if [ "$actual" != "$expected" ]; then
        echo "golangci-lint の版（${actual}）が backend-go/.golangci-lint-version（${expected}）と違います。" >&2
        echo "  brew upgrade golangci-lint、または go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v${expected}" >&2
        exit 1
    fi
fi

# 引数のうち backend-go/ 配下のファイルのパスは、backend-go/ からの相対に直す
args=()
for a in "$@"; do
    args+=("${a#backend-go/}")
done

cd "$go_dir"
exec "$tool" "${args[@]}"

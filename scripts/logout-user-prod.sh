#!/usr/bin/env bash
# 特定の利用者を、すべての端末からログアウトさせる（端末の紛失時などに開発者が使う。Issue #863）。
#
# 画面のログアウトはその端末だけが対象なので、全端末のセッションはここで消す。
# 接続のしかたは supabase-db-push-prod.sh と同じ（セッションプーラー経由）。
# できること・残ることは docs/features/device-trust-pin-auth.md の「端末を紛失したとき」。
#
# 使い方: scripts/logout-user-prod.sh <メールアドレス> [--execute] [--local]
#   （既定）     対象の利用者のセッションを表示するだけ
#   --execute    セッションを削除する（元に戻せない。本人はログインし直せる）
#   --local      本番でなくローカルの Supabase を対象にする
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EMAIL=""
EXECUTE=false
LOCAL=false

for arg in "$@"; do
  case "$arg" in
    --execute) EXECUTE=true ;;
    --local) LOCAL=true ;;
    -*) echo "ERROR: 不明なオプションです: $arg" >&2; exit 1 ;;
    *)
      if [ -n "$EMAIL" ]; then
        echo "ERROR: メールアドレスは1つだけ指定してください" >&2
        exit 1
      fi
      EMAIL="$arg"
      ;;
  esac
done

# SQL に埋め込むので、引用符などを含む値は受け付けない
if ! [[ "$EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]]; then
  echo "使い方: $0 <メールアドレス> [--execute] [--local]" >&2
  exit 1
fi

if $LOCAL; then
  TARGET=(--local)
  echo "対象: ローカル"
else
  ENV_FILE="$ROOT/backend/.env"
  if [ ! -f "$ENV_FILE" ]; then
    echo "ERROR: $ENV_FILE がありません" >&2
    exit 1
  fi
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
  if [ -z "${SUPABASE_PROJECT_ID:-}" ] || [ -z "${SUPABASE_DB_PASSWORD:-}" ]; then
    echo "ERROR: backend/.env に SUPABASE_PROJECT_ID / SUPABASE_DB_PASSWORD が必要です" >&2
    exit 1
  fi
  ENCODED_PASSWORD="$(python3 -c 'import os, urllib.parse; print(urllib.parse.quote(os.environ["SUPABASE_DB_PASSWORD"], safe=""))')"
  TARGET=(--db-url "postgresql://postgres.${SUPABASE_PROJECT_ID}:${ENCODED_PASSWORD}@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres")
  echo "対象: 本番"
fi

cd "$ROOT"
WHERE="lower(u.email) = lower('${EMAIL}')"

# 利用者がいなければ0行、いてもセッションが無ければ session_id が空の1行になる
supabase db query "${TARGET[@]}" "
  SELECT u.email, s.id AS session_id, s.created_at,
         COALESCE(s.refreshed_at AT TIME ZONE 'UTC', s.created_at) AS last_used_at, s.user_agent
  FROM auth.users u LEFT JOIN auth.sessions s ON s.user_id = u.id
  WHERE ${WHERE} ORDER BY s.created_at"

if ! $EXECUTE; then
  echo "表示だけで終わりました。ログアウトさせるには --execute を付けてください"
  exit 0
fi

# refresh token はセッションの削除に連動して消える（ON DELETE CASCADE）
supabase db query "${TARGET[@]}" "
  WITH deleted AS (
    DELETE FROM auth.sessions s USING auth.users u
    WHERE s.user_id = u.id AND ${WHERE} RETURNING s.id
  ) SELECT count(*) AS deleted_sessions FROM deleted"

#!/usr/bin/env bash
# Obtains a short-lived production connection env from the Supabase CLI's own
# --dry-run output and execs "$@" with it. The credential is parsed without
# eval, is never printed, and never reaches a file.
set -euo pipefail

REPO="${REPO_DIR:-$(git rev-parse --show-toplevel)}"
REF="${SUPABASE_REF:?set SUPABASE_REF to the Supabase project ref}"

raw="$(cd "$REPO" && npx --no-install supabase db dump --remote="$REF" --role-only --dry-run 2>/dev/null || true)"

pick() { printf '%s\n' "$raw" | sed -nE "s/^export $1=\"(.*)\"\$/\1/p" | head -1; }

PGHOST="$(pick PGHOST)"
PGPORT="$(pick PGPORT)"
PGUSER="$(pick PGUSER)"
PGPASSWORD="$(pick PGPASSWORD)"
PGDATABASE="$(pick PGDATABASE)"

missing=""
for v in PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE; do
  eval "val=\${$v}"
  [ -n "$val" ] || missing="$missing $v"
done
if [ -n "$missing" ]; then
  echo "pgenv: CLI did not provide:$missing (mint failed or output shape changed)" >&2
  exit 3
fi

export PGHOST PGPORT PGUSER PGDATABASE PGPASSWORD
export PGSSLMODE=require
export PGCONNECT_TIMEOUT=30
export PGCLIENTENCODING=UTF8
echo "pgenv: connected as the CLI-minted ephemeral role on ${PGHOST%%.*}... (credential withheld)" >&2
exec "$@"

#!/usr/bin/env bash
# Regenerates the official Supabase CLI dump scripts, with the credential lines
# stripped, into $1. Each invocation mints a short-lived production login role.
set -euo pipefail
WORK="${1:?usage: dryrun-capture.sh <work-dir>}"
REPO="${REPO_DIR:-$(git rev-parse --show-toplevel)}"
REF="${SUPABASE_REF:?set SUPABASE_REF to the Supabase project ref}"
mkdir -p "$WORK"
cd "$REPO"
for spec in "role:--role-only" "schema:" "data:--data-only --use-copy" "auth:--schema auth"; do
  name="${spec%%:*}"; flags="${spec#*:}"
  # shellcheck disable=SC2086
  npx --no-install supabase db dump --remote="$REF" $flags --dry-run 2>/dev/null \
    | grep -vE '^export |PGPASSWORD' > "$WORK/official_${name}.txt"
  [ -s "$WORK/official_${name}.txt" ] || { echo "empty dry-run for $name" >&2; exit 1; }
done
sed 's/--schema=auth/--schema=storage/' "$WORK/official_auth.txt" > "$WORK/official_storage.txt"
echo "regenerated: $(cd "$WORK" && echo official_*.txt)"

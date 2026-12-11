#!/usr/bin/env bash
# Phase 1. Captures a consistent production recovery point: one exported
# snapshot shared by every dump pass and by the production inventory queries.
# The five official Supabase CLI dump scripts are replayed natively and
# concatenated into a single stream encrypted in flight, so no plaintext dump
# ever reaches disk. Production access is read-only.
set -euo pipefail

BIN="${PG_BIN:?set PG_BIN to the PostgreSQL 17 bin directory}"
F1A="$1"; WORK="$2"; DEST="$3"
export PATH="$BIN:$PATH"
export GNUPGHOME="${GNUPG_RUN:?set GNUPG_RUN to a SHORT path for the throwaway GnuPG home}"  # a long path exceeds the agent socket limit

for _tool in psql pg_dump pg_dumpall gpg sha256sum; do
  command -v "$_tool" >/dev/null || { echo "missing tool on PATH: $_tool" >&2; exit 2; }
done

mkdir -p "$WORK/inv_prod" "$DEST"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
echo "[capture] utc stamp      : $STAMP"

# --- snapshot holder: exports the snapshot, then runs the inventory in it -----
sed "s|@OUT@|$WORK/inv_prod|g" "$F1A/inventory.sql.tmpl" > "$WORK/inventory_prod.sql"
{
  echo "\\set ON_ERROR_STOP on"
  echo "\\pset format unaligned"
  echo "\\pset tuples_only on"
  echo "\\pset null ''"
  echo "set role postgres;"
  echo "set statement_timeout = 0;"
  echo "set idle_in_transaction_session_timeout = 0;"
  echo "begin isolation level repeatable read;"
  echo "select pg_export_snapshot() \\g $WORK/inv_prod/00_snapshot.txt"
  cat "$WORK/inventory_prod.sql"
  echo "select 'done' \\g $WORK/inv_prod/98_inventory_done.txt"
  echo "select pg_sleep(2400) \\g $WORK/inv_prod/99_hold_released.txt"
  echo "commit;"
} > "$WORK/hold.sql"

rm -f "$WORK/inv_prod/00_snapshot.txt" "$WORK/inv_prod/98_inventory_done.txt"
psql -X -q -f "$WORK/hold.sql" > "$WORK/hold.log" 2>&1 &
HOLD_PID=$!
trap 'kill "$HOLD_PID" 2>/dev/null || true' EXIT

for _ in $(seq 1 120); do
  [ -s "$WORK/inv_prod/00_snapshot.txt" ] && break
  if ! kill -0 "$HOLD_PID" 2>/dev/null; then
    echo "[capture] snapshot holder exited early:" >&2; sed -n '1,40p' "$WORK/hold.log" >&2; exit 4
  fi
  sleep 1
done
SNAPSHOT="$(tr -d ' \r\n' < "$WORK/inv_prod/00_snapshot.txt" 2>/dev/null || true)"
case "$SNAPSHOT" in
  [0-9A-F]*-[0-9A-F]*-[0-9]*) : ;;
  *) echo "[capture] unusable snapshot id: '$SNAPSHOT'" >&2; sed -n '1,40p' "$WORK/hold.log" >&2; exit 4 ;;
esac
echo "[capture] shared snapshot: $SNAPSHOT"

# --- per-part runners, each pinned to that snapshot --------------------------
# The Windows builds use PostgreSQL's bundled getopt_long, which does not accept
# the abbreviated --quote-all-identifier that glibc resolves; use the full name.
for part in auth storage schema data; do
  sed -e "s|^pg_dump \\\\$|pg_dump \\\\\n    --snapshot \"$SNAPSHOT\" \\\\|" \
      -e "s|--quote-all-identifier |--quote-all-identifiers |" \
      "$WORK/official_${part}.txt" > "$WORK/run_${part}.sh"
  grep -q -- "--snapshot" "$WORK/run_${part}.sh" || { echo "[capture] snapshot pinning failed for $part" >&2; exit 5; }
done
sed -e "s|--quote-all-identifier |--quote-all-identifiers |" \
    "$WORK/official_role.txt" > "$WORK/run_roles.sh"   # pg_dumpall cannot import a snapshot
echo "[capture] four passes pinned to the snapshot; roles pass is not snapshot-capable"

# --- one encrypted stream ----------------------------------------------------
ART="$DEST/fintrack_${STAMP}.sql.gpg"
echo "[capture] encrypting to  : $(basename "$ART")"
echo "[capture] GnuPG will now prompt for the passphrase (enter it twice)."

# Each pass records its own exit status. set -e is unreliable inside compound
# commands, so every pass is checked explicitly instead of inferred.
: > "$WORK/part_status"
emit_part() {
  local name="$1" rc
  printf -- '\n-- @@FINTRACK-PART %s %s\n' "$name" "$STAMP"
  bash "$WORK/run_${name}.sh"
  rc=$?
  printf '%s %s\n' "$name" "$rc" >> "$WORK/part_status"
  [ "$rc" = "0" ] || exit 90
}

set +e
{
  emit_part roles
  emit_part auth
  emit_part storage
  emit_part schema
  emit_part data
  printf -- '\n-- @@FINTRACK-END %s\n' "$STAMP"
} 2> "$WORK/dump_stderr.log" \
  | gpg --yes --quiet --symmetric --cipher-algo AES256 \
        --s2k-mode 3 --s2k-digest-algo SHA512 --s2k-count 65011712 \
        --force-mdc --compress-algo zlib --compress-level 6 \
        --output "$ART" 2> "$WORK/gpg_encrypt.log"
CODES=("${PIPESTATUS[@]}")
set -e

echo "[capture] exit codes     : dumps=${CODES[0]} gpg=${CODES[1]}"
echo "[capture] per-pass status: $(tr '\n' ' ' < "$WORK/part_status")"
OK_PARTS="$(grep -c " 0$" "$WORK/part_status" || true)"
if [ "${CODES[0]}" != "0" ] || [ "${CODES[1]}" != "0" ] || [ "$OK_PARTS" != "5" ]; then
  echo "[capture] pipeline failed (${OK_PARTS}/5 passes succeeded)" >&2
  sed -n '1,30p' "$WORK/dump_stderr.log" >&2
  sed -n '1,10p' "$WORK/gpg_encrypt.log" >&2
  rm -f "$ART"
  exit 7
fi
[ -s "$ART" ] || { echo "[capture] artifact empty" >&2; exit 7; }

# --- the production inventory must have completed inside the same snapshot ---
for _ in $(seq 1 180); do
  [ -s "$WORK/inv_prod/98_inventory_done.txt" ] && break
  sleep 1
done
[ -s "$WORK/inv_prod/98_inventory_done.txt" ] || {
  echo "[capture] production inventory incomplete" >&2; sed -n '1,40p' "$WORK/hold.log" >&2; exit 6; }

kill "$HOLD_PID" 2>/dev/null || true
wait "$HOLD_PID" 2>/dev/null || true
printf '%s\n' "$STAMP" > "$WORK/stamp.txt"
printf '%s\n' "$SNAPSHOT" > "$WORK/snapshot_id.txt"
printf '%s\n' "$ART" > "$WORK/artifact.txt"
echo "[capture] snapshot released, production access finished"
echo "[capture] OK"

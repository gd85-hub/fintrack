#!/usr/bin/env bash
# Phase 1. Captures a consistent recovery point: one exported snapshot shared by
# every dump pass, by the migration-history pass and by the inventory queries.
# The official Supabase CLI dump scripts are replayed natively and concatenated
# into a single stream encrypted in flight, so no plaintext dump ever reaches
# disk. Source access is read-only.
set -euo pipefail

F1A="$1"; WORK="$2"; DEST="$3"
# shellcheck source=lib.sh
. "$F1A/lib.sh"

BIN="${PG_BIN:?set PG_BIN to the PostgreSQL 17 bin directory}"
export PATH="$BIN:$PATH"
export GNUPGHOME="${GNUPG_RUN:?set GNUPG_RUN to a SHORT path for the throwaway GnuPG home}"  # a long path exceeds the agent socket limit
rec_require_tools psql pg_dump pg_dumpall gpg sha256sum
rec_gnupg_home_init

mkdir -p "$WORK/inv_prod" "$DEST"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
echo "[capture] utc stamp      : $STAMP"

ART="$DEST/fintrack_${STAMP}.sql.gpg"
HOLD_PID=""
CAPTURE_OK=0
# Scoped cleanup: the snapshot holder is always released, and a failed run
# leaves behind neither a partial artifact nor the inventory's figures. The
# GnuPG home and the sandbox belong to the caller, which owns their lifetime.
release_holder() {
  local pid="" left="" i
  if [ -s "$WORK/holder_pid.txt" ]; then pid="$(tr -d ' \r\n' < "$WORK/holder_pid.txt")"; fi
  if [ -n "$HOLD_PID" ]; then
    kill "$HOLD_PID" 2>/dev/null || true
    wait "$HOLD_PID" 2>/dev/null || true
  fi
  case "$pid" in ''|*[!0-9]*) rm -f "$WORK/holder_pid.txt"; return 0 ;; esac
  for i in 1 2 3 4 5; do
    psql -X -At -c "select pg_terminate_backend($pid) where exists (select 1 from pg_stat_activity where pid = $pid)" \
      > /dev/null 2>&1 || true
    left="$(psql -X -At -c "select count(*) from pg_stat_activity where pid = $pid" 2>/dev/null || echo "?")"
    if [ "$left" = "0" ]; then break; fi
    sleep 2
  done
  rm -f "$WORK/holder_pid.txt"
  if [ "$left" != "0" ]; then
    printf '[BLOCKED] the snapshot holder (backend %s) is still open on the source.\n' "$pid" >&2
    printf '          It holds a transaction snapshot and ACCESS SHARE locks: end it before\n' >&2
    printf '          applying any migration (select pg_terminate_backend(%s)).\n' "$pid" >&2
    return 1
  fi
  echo "[capture] snapshot holder backend $pid terminated on the server"
  return 0
}

capture_cleanup() {
  local rc=$?
  trap - EXIT
  release_holder || rc=1
  if [ "$CAPTURE_OK" != "1" ]; then
    rm -f "$ART" 2>/dev/null || true
    rm -rf "$WORK/inv_prod" 2>/dev/null || true
    echo "[capture] failed run: partial artifact and inventory figures removed" >&2
  fi
  exit "$rc"
}
trap capture_cleanup EXIT
trap 'printf "\n[INTERRUPTED] capture\n" >&2; exit 130' INT
trap 'printf "\n[TERMINATED] capture\n" >&2; exit 143' TERM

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
  echo "select pg_backend_pid() \\g $WORK/holder_pid.txt"
  cat "$WORK/inventory_prod.sql"
  echo "select 'done' \\g $WORK/inv_prod/98_inventory_done.txt"
    # Many short waits, not one long one: the backend writes a row every two
  # seconds, so it detects a dead client in seconds instead of holding the
  # snapshot and its locks for the whole sleep.
  echo "select pg_sleep(2) from generate_series(1, 1200) \\g $WORK/inv_prod/99_hold_released.txt"
  echo "commit;"
} > "$WORK/hold.sql"

rm -f "$WORK/inv_prod/00_snapshot.txt" "$WORK/inv_prod/98_inventory_done.txt"
psql -X -q -f "$WORK/hold.sql" > "$WORK/hold.log" 2>&1 &
HOLD_PID=$!

for _ in $(seq 1 120); do
  [ -s "$WORK/inv_prod/00_snapshot.txt" ] && break
  if ! kill -0 "$HOLD_PID" 2>/dev/null; then
    sed -n '1,40p' "$WORK/hold.log" >&2; rec_die "snapshot holder exited early"
  fi
  sleep 1
done
SNAPSHOT="$(tr -d ' \r\n' < "$WORK/inv_prod/00_snapshot.txt" 2>/dev/null || true)"
case "$SNAPSHOT" in
  [0-9A-F]*-[0-9A-F]*-[0-9]*) : ;;
  *) sed -n '1,40p' "$WORK/hold.log" >&2; rec_die "unusable snapshot id: '$SNAPSHOT'" ;;
esac
echo "[capture] shared snapshot: $SNAPSHOT"

# --- the inventory must complete inside the snapshot before anything else ----
# It runs first so that a failing inventory stops the run before the dumps, and
# so the migration-history state is known from the same instant as the data.
for _ in $(seq 1 300); do
  [ -s "$WORK/inv_prod/98_inventory_done.txt" ] && break
  if ! kill -0 "$HOLD_PID" 2>/dev/null; then
    sed -n '1,60p' "$WORK/hold.log" >&2; rec_die "snapshot holder died during the inventory"
  fi
  sleep 1
done
[ -s "$WORK/inv_prod/98_inventory_done.txt" ] || {
  sed -n '1,60p' "$WORK/hold.log" >&2; rec_die "source inventory did not complete inside the snapshot"; }
rec_grep_absent "source inventory reported an error" "^(psql:|ERROR:)" "$WORK/hold.log"
rec_assert_nonempty_file "migration-history probe" "$WORK/inv_prod/32_migration_history.txt"
HISTORY_STATE="$(cat "$WORK/inv_prod/32_migration_history.txt")"
echo "[capture] inventory done, migration history: $HISTORY_STATE"

# --- per-part runners, each pinned to that snapshot --------------------------
# The Windows builds use PostgreSQL's bundled getopt_long, which does not accept
# the abbreviated --quote-all-identifier that glibc resolves; use the full name.
for part in auth storage schema data; do
  rec_assert_nonempty_file "official dump script for $part" "$WORK/official_${part}.txt"
  sed -e "s|^pg_dump \\\\$|pg_dump \\\\\n    --snapshot \"$SNAPSHOT\" \\\\|" \
      -e "s|--quote-all-identifier |--quote-all-identifiers |" \
      "$WORK/official_${part}.txt" > "$WORK/run_${part}.sh"
  grep -q -- "--snapshot" "$WORK/run_${part}.sh" || rec_die "snapshot pinning failed for $part"
done
rec_assert_nonempty_file "official dump script for roles" "$WORK/official_role.txt"
sed -e "s|--quote-all-identifier |--quote-all-identifiers |" \
    "$WORK/official_role.txt" > "$WORK/run_roles.sh"   # pg_dumpall cannot import a snapshot

# --- migration history: its own pass, inside the same snapshot ---------------
# supabase_migrations is excluded from every CLI dump pass, so a restore built
# from them alone would look complete while the project's migration history had
# silently vanished. An absent history is recorded as an explicit fact: it is
# production's current state, and it must not be mistaken for an empty table.
case "$HISTORY_STATE" in
  schema=present*)
    cat > "$WORK/run_history.sh" <<HISTORY
# The platform owns supabase_migrations and the CLI's ephemeral dump role has
# no rights on it, so this pass assumes postgres for its own session - the same
# role the inventory probe uses to read the history. --role issues SET ROLE over
# SQL after connecting; a startup "options" parameter is rejected by the pooler
# (FATAL (EAUTHQUERY) unsupported or invalid secret format). Read-only, one
# pass, and nothing in production is granted or changed.
pg_dump \\
    --role=postgres \\
    --snapshot "$SNAPSHOT" \\
    --schema=supabase_migrations \\
    --no-owner --no-privileges --quote-all-identifiers
HISTORY
    echo "[capture] history pass  : pg_dump --schema=supabase_migrations, pinned to the snapshot"
    ;;
  schema=absent*)
    cat > "$WORK/run_history.sh" <<'HISTORY'
cat <<'MARKER'
-- @@FINTRACK-HISTORY-ABSENT
-- At capture time the source had no supabase_migrations schema: the CLI has
-- never recorded a migration history for this project. A restore cannot
-- recreate what was never there, so `supabase migration repair --status applied`
-- has to be re-run against the restored database before `db push` is usable.
-- See scripts/recovery/README.md, "Migration history".
MARKER
HISTORY
    echo "[capture] history pass  : none to dump; the absence is recorded explicitly"
    ;;
  *) rec_die "unrecognised migration-history probe output: '$HISTORY_STATE'" ;;
esac

echo "[capture] passes pinned to the snapshot (roles pass is not snapshot-capable)"

# --- one encrypted stream ----------------------------------------------------
echo "[capture] encrypting to  : $(basename "$ART")"
if [ "${REC_SELFTEST:-0}" = "1" ]; then
  echo "[capture] SELF-TEST MODE : synthetic source, passphrase from file"
else
  echo "[capture] GnuPG will now prompt for the passphrase (enter it twice)."
fi

# Each pass records its own exit status. set -e is unreliable inside compound
# commands, so every pass is checked explicitly instead of inferred.
: > "$WORK/part_status"
emit_part() {
  local name="$1" rc
  printf -- '\n-- @@FINTRACK-PART %s %s\n' "$name" "$STAMP"
  # -o pipefail: the CLI's auth, schema and storage scripts end in a pipe, so
  # without it a failed pg_dump would be reported as a successful pass.
  bash -o pipefail "$WORK/run_${name}.sh"
  rc=$?
  printf '%s %s\n' "$name" "$rc" >> "$WORK/part_status"
  [ "$rc" = "0" ] || exit 90
}

GPG_PASS_ARGS=()
mapfile -t GPG_PASS_ARGS < <(rec_gpg_passphrase_args)

set +e
{
  for part in "${REC_EXPECTED_PARTS[@]}"; do emit_part "$part"; done
  printf -- '\n-- @@FINTRACK-END %s\n' "$STAMP"
} 2> "$WORK/dump_stderr.log" \
  | gpg "${GPG_PASS_ARGS[@]+"${GPG_PASS_ARGS[@]}"}" \
        --yes --quiet --symmetric --cipher-algo AES256 \
        --s2k-mode 3 --s2k-digest-algo SHA512 --s2k-count 65011712 \
        --force-mdc --compress-algo zlib --compress-level 6 \
        --output "$ART" 2> "$WORK/gpg_encrypt.log"
CODES=("${PIPESTATUS[@]}")
set -e

WANT_PARTS="${#REC_EXPECTED_PARTS[@]}"
echo "[capture] exit codes     : dumps=${CODES[0]} gpg=${CODES[1]}"
echo "[capture] per-pass status: $(tr '\n' ' ' < "$WORK/part_status")"
OK_PARTS="$(grep -c " 0$" "$WORK/part_status" || true)"
if [ "${CODES[0]}" != "0" ] || [ "${CODES[1]}" != "0" ] || [ "$OK_PARTS" != "$WANT_PARTS" ]; then
  sed -n '1,30p' "$WORK/dump_stderr.log" >&2
  sed -n '1,10p' "$WORK/gpg_encrypt.log" >&2
  rec_die "capture pipeline failed (${OK_PARTS}/${WANT_PARTS} passes succeeded, dumps=${CODES[0]} gpg=${CODES[1]})"
fi
[ -s "$ART" ] || rec_die "artifact is empty"

kill "$HOLD_PID" 2>/dev/null || true
wait "$HOLD_PID" 2>/dev/null || true
HOLD_PID=""
printf '%s\n' "$STAMP" > "$WORK/stamp.txt"
printf '%s\n' "$SNAPSHOT" > "$WORK/snapshot_id.txt"
printf '%s\n' "$ART" > "$WORK/artifact.txt"
printf '%s\n' "$HISTORY_STATE" > "$WORK/history_state.txt"
CAPTURE_OK=1
echo "[capture] source access finished"
echo "[capture] OK"

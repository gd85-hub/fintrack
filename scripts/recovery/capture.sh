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
CAPTURE_OK=0
# A failed run must leave nothing a later step could mistake for a recovery
# point, so the previous run's recorded facts go before this one starts: an
# aborted capture then has no stamp, snapshot id, artifact path or history
# state at all, rather than the last successful run's.
rm -f "$WORK/stamp.txt" "$WORK/snapshot_id.txt" "$WORK/artifact.txt" "$WORK/history_state.txt"
rec_holder_arm "$WORK/holder_id.txt"

# Scoped cleanup: the snapshot holder is always released and the release is
# confirmed by PostgreSQL itself, and a failed run leaves behind neither a
# partial artifact nor the inventory's figures. The GnuPG home and the sandbox
# belong to the caller, which owns their lifetime. The success line is printed
# from here, after the release is confirmed: a capture whose holder is still
# open on the source has not finished, however many passes succeeded.
capture_cleanup() {
  local rc=$?
  trap - EXIT
  rec_holder_release || rc=$(( rc == 0 ? 1 : rc ))
  if [ "$CAPTURE_OK" != "1" ]; then
    rm -f "$ART" 2>/dev/null || true
    rm -rf "$WORK/inv_prod" 2>/dev/null || true
    rm -f "$WORK/stamp.txt" "$WORK/snapshot_id.txt" "$WORK/artifact.txt" "$WORK/history_state.txt"
    echo "[capture] failed run: partial artifact, recorded facts and inventory figures removed" >&2
  elif [ "$rc" = "0" ]; then
    echo "[capture] OK"
  else
    printf '[capture] FAILED  every pass succeeded, but the snapshot holder was not released\n' >&2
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
  # The identity goes down before the transaction opens, so there is no instant
  # at which a holder exists that the cleanup path cannot name and confirm.
  rec_holder_sql_prologue
  echo "begin isolation level repeatable read;"
  echo "select pg_export_snapshot() \\g $WORK/inv_prod/00_snapshot.txt"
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
rec_holder_adopt_child "$!"

# The identity first, the snapshot second: every later failure, including a
# snapshot that never arrives, then has a backend to name and to confirm gone.
for _ in $(seq 1 60); do
  [ -s "$WORK/holder_id.txt" ] && break
  if ! kill -0 "$REC_HOLDER_CHILD" 2>/dev/null; then
    sed -n '1,40p' "$WORK/hold.log" >&2; rec_die "snapshot holder exited before recording its identity"
  fi
  sleep 1
done
rec_holder_note_identity || {
  sed -n '1,40p' "$WORK/hold.log" >&2; rec_die "the snapshot holder never recorded its backend identity"; }
echo "[capture] holder backend : ${REC_HOLDER_ID%%|*}"

for _ in $(seq 1 120); do
  [ -s "$WORK/inv_prod/00_snapshot.txt" ] && break
  if ! kill -0 "$REC_HOLDER_CHILD" 2>/dev/null; then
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
  if ! kill -0 "$REC_HOLDER_CHILD" 2>/dev/null; then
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

# The recovery point is recorded only once the source is provably let go. The
# cleanup path calls this again; the second call is a no-op by construction.
rec_holder_release || rec_die "the capture succeeded but its snapshot holder could not be released"
printf '%s\n' "$STAMP" > "$WORK/stamp.txt"
printf '%s\n' "$SNAPSHOT" > "$WORK/snapshot_id.txt"
printf '%s\n' "$ART" > "$WORK/artifact.txt"
printf '%s\n' "$HISTORY_STATE" > "$WORK/history_state.txt"
CAPTURE_OK=1
echo "[capture] source access finished"

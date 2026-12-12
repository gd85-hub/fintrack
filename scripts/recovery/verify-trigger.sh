#!/usr/bin/env bash
# Verifies the CORRECTED restore procedure against an existing artifact: that
# recreating on_auth_user_created_seed_categories after the schema and data
# parts yields the source's trigger definition and working behaviour. The source
# database is not contacted at all.
#
#   bash verify-trigger.sh <recovery-dir> <work-dir> <artifact> <expected plaintext sha256>
#
# Fail closed: every probe goes through rec_capture, so an unreachable sandbox
# cannot make two empty values compare equal, and the sandbox, GnuPG home and
# sensitive temporary files are removed on success, failure and interruption.
set -euo pipefail

F1A="$1"; WORK="$2"; ART="$3"; EXPECT_SHA="$4"
# shellcheck source=lib.sh
. "$F1A/lib.sh"
# shellcheck source=auth-trigger.sh
. "$F1A/auth-trigger.sh"

B="${PG_BIN:?set PG_BIN to the PostgreSQL 17 bin directory}"
SB="${SANDBOX_DIR:?set SANDBOX_DIR to the throwaway cluster directory}"
PORT="${SANDBOX_PORT:-55433}"
DB="${REC_SANDBOX_DB:-fintrack_restore}"
export PATH="$B:$PATH"
export GNUPGHOME="${GNUPG_RUN:?set GNUPG_RUN to a SHORT path for the throwaway GnuPG home}"  # a long path exceeds the agent socket limit
rec_require_tools psql initdb pg_ctl pg_isready gpg sha256sum
rec_gnupg_home_init
[ -f "$ART" ] || rec_die "artifact not found: $ART"

PSQL=("$B/psql" -h 127.0.0.1 -p "$PORT" -U postgres -X -q)
PSQLT=("${PSQL[@]}" -At)
REC_PSQL="$B/psql -h 127.0.0.1 -p $PORT -U postgres -X -q"
mkdir -p "$WORK"
rec_cleanup_register_db "$DB"
rec_cleanup_register_path "$WORK/v_restore.log"
rec_cleanup_register_path "$WORK/v_trigger_stmt.sql"
rec_cleanup_register_path "$WORK/v_triggerdef.txt"
rec_cleanup_init

rec_step "sandbox cluster"
rec_sandbox_claim "$SB" "$F1A" "$WORK" "$ART"
rec_assert_port_free "$PORT"
rec_run "initdb" "$B/initdb" -D "$SB/data" -U postgres -A trust --encoding=UTF8 \
  --locale=C --locale-provider=icu --icu-locale=en-US > "$WORK/initdb2.log" 2>&1
cat >> "$SB/data/postgresql.conf" <<CONF

listen_addresses = '127.0.0.1'
port = $PORT
fsync = off
full_page_writes = off
synchronous_commit = off
log_min_messages = warning
lc_messages = 'C'
timezone = 'UTC'
CONF
"$B/pg_ctl" -D "$SB/data" -l "$SB/server.log" start > "$WORK/pgctl2.log" 2>&1 &
for _ in $(seq 1 60); do
  "${PSQLT[@]}" -d postgres -c "select 1" >/dev/null 2>&1 && break
  sleep 1
done
SB_WHERE="$(rec_capture "sandbox readiness" "${PSQLT[@]}" -d postgres -c "select current_setting('listen_addresses') || ':' || current_setting('port')")"
rec_assert_eq "sandbox must listen on loopback only" "127.0.0.1:$PORT" "$SB_WHERE"
rec_sandbox_assert_owned "$SB" "${PSQL[@]}" -d postgres
rec_note "cluster up on $SB_WHERE"

rec_step "artifact integrity (same bytes as the verified capture)"
set +e
rec_gpg_decrypt_to "$ART" - "$WORK/v_decrypt.log" | sha256sum > "$WORK/v_plain.sha256"
C=("${PIPESTATUS[@]}")
set -e
if [ "${C[0]}" != "0" ] || [ "${C[1]}" != "0" ]; then
  sed -n '1,6p' "$WORK/v_decrypt.log" >&2; rec_die "decryption failed"
fi
GOT="$(awk '{print $1}' "$WORK/v_plain.sha256")"
rec_note "expected $EXPECT_SHA"
rec_note "actual   $GOT"
rec_assert_eq "plaintext digest against the captured recovery point" "$EXPECT_SHA" "$GOT"
rec_gpg_assert_clean_log "$WORK/v_decrypt.log"
rec_note "digest matches: restoring the same verified bytes"

rec_step "restore in corrected order"
"${PSQL[@]}" -d postgres -c "drop database if exists $DB" >/dev/null 2>&1 || true
rec_run "create sandbox database" "${PSQL[@]}" -d postgres \
  -c "create database $DB encoding 'UTF8' locale_provider icu icu_locale 'en-US' template template0" >/dev/null
rec_run "bootstrap" "${PSQL[@]}" -d "$DB" -v ON_ERROR_STOP=1 -f "$F1A/bootstrap.sql" \
  > "$WORK/v_bootstrap.log" 2>&1
set +e
rec_gpg_decrypt_to "$ART" - "$WORK/v_gpg_restore.log" \
  | "${PSQL[@]}" -d "$DB" -v ON_ERROR_STOP=0 > "$WORK/v_restore.log" 2>&1
C=("${PIPESTATUS[@]}")
set -e
[ "${C[0]}" = "0" ] || rec_die "decryption failed during restore"
[ "${C[1]}" = "0" ] || rec_die "psql could not run the restore (exit ${C[1]})"
if rec_classify_restore_errors "$WORK/v_restore.log" "$F1A/expected-restore-errors.txt" \
     "$WORK/v_restore_errors.txt" "$WORK/v_restore_unexpected.txt"; then
  rec_note "restore errors before the remedy, all declared:"
  sed 's/^/    /' "$WORK/v_restore_errors.txt"
else
  echo "  undeclared restore errors:" >&2
  sed 's/^/    /' "$WORK/v_restore_unexpected.txt" >&2
  rec_die "the restore produced errors that are not declared as expected"
fi

rec_step "the documented remedy, replayed from the artifact's own auth part"
rec_auth_trigger_verify "$F1A" "$WORK" "$ART" "$DB" "v"
rec_assert_eq "the auth trigger remedy must have been verified" "1" "$REC_TRIGGER_VERIFIED"

# Not printed here: the verdict is the exit handler's, after cleanup.
rec_pass_when_clean "corrected restore procedure verified"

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

B="${PG_BIN:?set PG_BIN to the PostgreSQL 17 bin directory}"
SB="${SANDBOX_DIR:?set SANDBOX_DIR to the throwaway cluster directory}"
PORT="${SANDBOX_PORT:-55433}"
DB="${REC_SANDBOX_DB:-fintrack_restore}"
SYNTH_ID="00000000-0000-4000-8000-00000000f1aa"
SYNTH_EMAIL="f1a-synthetic@example.invalid"
export PATH="$B:$PATH"
export GNUPGHOME="${GNUPG_RUN:?set GNUPG_RUN to a SHORT path for the throwaway GnuPG home}"  # a long path exceeds the agent socket limit
rec_require_tools psql initdb pg_ctl gpg sha256sum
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
rec_stop_cluster "$SB/data"
rm -rf "$SB"; mkdir -p "$SB"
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
BEFORE="$(rec_capture "trigger presence before the remedy" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='auth' and c.relname='users' and t.tgname='on_auth_user_created_seed_categories'")"
rec_note "trigger present before remedy: $BEFORE"
rec_assert_eq "the restore must not create the auth trigger" "0" "$BEFORE"

rec_step "remedy taken from the artifact's own auth part"
set +e
rec_gpg_decrypt_to "$ART" - "$WORK/v_gpg_stmt.log" \
  | awk '/CREATE (OR REPLACE )?TRIGGER "on_auth_user_created_seed_categories"/{f=1} f{print; if (/;[[:space:]]*$/) exit}' \
  > "$WORK/v_trigger_stmt.sql"
C=("${PIPESTATUS[@]}")
set -e
[ "${C[0]}" = "0" ] || rec_die "decryption failed while extracting the trigger statement"
rec_assert_nonempty_file "trigger statement in the artifact" "$WORK/v_trigger_stmt.sql"
rec_note "statement from the backup:"; sed 's/^/    /' "$WORK/v_trigger_stmt.sql"
rec_run "recreate the trigger" "${PSQL[@]}" -d "$DB" -v ON_ERROR_STOP=1 -f "$WORK/v_trigger_stmt.sql" \
  > "$WORK/v_trigger_apply.log" 2>&1
rec_note "trigger recreated"

rec_step "definition check"
"${PSQLT[@]}" -d "$DB" -c "select pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='auth' and c.relname='users' and t.tgname='on_auth_user_created_seed_categories'" > "$WORK/v_triggerdef.txt"
rec_assert_nonempty_file "trigger definition after the remedy" "$WORK/v_triggerdef.txt"
rec_note "restored definition:"; sed 's/^/    /' "$WORK/v_triggerdef.txt"
norm() { tr 'A-Z' 'a-z' < "$1" | tr -d '"' | sed -E 's/or replace //; s/public\.//g; s/;[[:space:]]*$//; s/[[:space:]]+/ /g; s/^ //; s/ $//' | tr -d '\n'; }
A="$(norm "$WORK/v_trigger_stmt.sql")"; Bn="$(norm "$WORK/v_triggerdef.txt")"
if [ "$A" = "$Bn" ]; then
  rec_note "MATCH: recreated definition is identical to the backup's statement"
else
  echo "  backup  : $A" >&2; echo "  restored: $Bn" >&2
  rec_die "trigger definition differs from the backup"
fi
ENABLED="$(rec_capture "trigger enabled state" "${PSQLT[@]}" -d "$DB" -c "select t.tgenabled::text from pg_trigger t where t.tgname='on_auth_user_created_seed_categories'")"
rec_note "enabled state: $ENABLED (O = fires normally)"
rec_assert_eq "trigger must fire normally" "O" "$ENABLED"

rec_step "functional check with an isolated synthetic account"
TOTAL_BEFORE="$(rec_capture "category count before" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories")"
TEMPLATES="$(rec_capture "template category count" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories where user_id is null")"
rec_note "template categories available: $TEMPLATES"
[ "$TEMPLATES" -gt 0 ] || rec_die "no template categories in the restored database: the functional check would prove nothing"
rec_run "insert the synthetic account" "${PSQL[@]}" -d "$DB" -v ON_ERROR_STOP=1 \
  -c "insert into auth.users (id, email) values ('$SYNTH_ID', '$SYNTH_EMAIL')" > "$WORK/v_insert.log" 2>&1
SEEDED="$(rec_capture "seeded category count" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories where user_id = '$SYNTH_ID'")"
UNCAT="$(rec_capture "personal uncategorized count" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories where user_id = '$SYNTH_ID' and slug = 'uncategorized'")"
rec_note "categories seeded for the synthetic account: $SEEDED (expected $TEMPLATES)"
rec_note "personal uncategorized rows: $UNCAT (expected 1)"
rec_assert_eq "seeded category count" "$TEMPLATES" "$SEEDED"
rec_assert_eq "personal uncategorized rows" "1" "$UNCAT"

rec_step "remove the synthetic account"
rec_run "delete the synthetic account" "${PSQL[@]}" -d "$DB" -v ON_ERROR_STOP=1 \
  -c "delete from auth.users where id = '$SYNTH_ID'" >/dev/null 2>&1
LEFT="$(rec_capture "rows left for the synthetic account" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories where user_id = '$SYNTH_ID'")"
TOTAL_AFTER="$(rec_capture "category count after" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories")"
rec_note "rows left for the synthetic account: $LEFT (expected 0, by on delete cascade)"
rec_assert_eq "synthetic rows must not survive deletion" "0" "$LEFT"
rec_assert_eq "category count must return to its pre-test value" "$TOTAL_BEFORE" "$TOTAL_AFTER"
rec_note "restored data is back to its pre-test state"

printf '\n[RESULT] PASS  corrected restore procedure verified\n'

#!/usr/bin/env bash
# SEARCH-02F.1A follow-up: verifies the CORRECTED restore procedure, i.e. that
# recreating on_auth_user_created_seed_categories after the schema and data parts
# yields production's trigger definition and working behaviour. Reuses the
# existing encrypted artifact; production is not contacted at all.
set -uo pipefail

B="${PG_BIN:?set PG_BIN to the PostgreSQL 17 bin directory}"
SB="${SANDBOX_DIR:?set SANDBOX_DIR to the throwaway cluster directory}"
F1A="$1"; WORK="$2"; ART="$3"; EXPECT_SHA="$4"
DB="fintrack_restore"
SYNTH_ID="00000000-0000-4000-8000-00000000f1aa"
SYNTH_EMAIL="f1a-synthetic@example.invalid"
export PATH="$B:$PATH"
export GNUPGHOME="${GNUPG_RUN:?set GNUPG_RUN to a SHORT path for the throwaway GnuPG home}"  # a long path exceeds the agent socket limit
PSQL="$B/psql -h 127.0.0.1 -p "${SANDBOX_PORT:-55433}" -U postgres -X -q"
PSQLT="$PSQL -At"

step() { printf '\n=== %s ===\n' "$1"; }
die()  { printf '\n[BLOCKED] %s\n' "$1" >&2; exit 1; }
for t in psql initdb pg_ctl gpg sha256sum; do command -v "$t" >/dev/null || die "missing tool: $t"; done
[ -f "$ART" ] || die "artifact not found: $ART"

step "sandbox cluster"
rm -rf "$SB"; mkdir -p "$SB"
"$B/initdb" -D "$SB/data" -U postgres -A trust --encoding=UTF8 --locale=C \
  --locale-provider=icu --icu-locale=en-US > "$WORK/initdb2.log" 2>&1 || die "initdb failed"
cat >> "$SB/data/postgresql.conf" <<CONF

listen_addresses = '127.0.0.1'
port = ${SANDBOX_PORT:-55433}
fsync = off
full_page_writes = off
synchronous_commit = off
log_min_messages = warning
timezone = 'UTC'
CONF
"$B/pg_ctl" -D "$SB/data" -l "$SB/server.log" start > "$WORK/pgctl2.log" 2>&1 &
for _ in $(seq 1 60); do $PSQLT -d postgres -c "select 1" >/dev/null 2>&1 && break; sleep 1; done
$PSQLT -d postgres -c "select 'cluster up, port ' || current_setting('port') || ', listening on ' || current_setting('listen_addresses')" || die "sandbox did not start"

step "artifact integrity (same bytes as the verified capture)"
mkdir -p "$WORK/gnupg" 2>/dev/null || true
gpg --quiet --decrypt "$ART" 2> "$WORK/v_decrypt.log" | sha256sum > "$WORK/v_plain.sha256"
C=("${PIPESTATUS[@]}"); [ "${C[0]}" = "0" ] && [ "${C[1]}" = "0" ] || { sed -n '1,6p' "$WORK/v_decrypt.log" >&2; die "decryption failed"; }
GOT="$(awk '{print $1}' "$WORK/v_plain.sha256")"
echo "  expected $EXPECT_SHA"
echo "  actual   $GOT"
[ "$GOT" = "$EXPECT_SHA" ] || die "plaintext digest does not match the captured recovery point"
grep -qi "not integrity protected" "$WORK/v_decrypt.log" && die "message is not integrity protected"
echo "  digest matches: restoring the same verified bytes"

step "restore in corrected order"
$PSQL -d postgres -c "drop database if exists $DB" >/dev/null 2>&1
$PSQL -d postgres -c "create database $DB encoding 'UTF8' locale_provider icu icu_locale 'en-US' template template0" >/dev/null || die "cannot create database"
$PSQL -d "$DB" -v ON_ERROR_STOP=1 -f "$F1A/bootstrap.sql" > "$WORK/v_bootstrap.log" 2>&1 || {
  sed -n '1,20p' "$WORK/v_bootstrap.log" >&2; die "bootstrap failed"; }
gpg --quiet --decrypt "$ART" 2>/dev/null | $PSQL -d "$DB" -v ON_ERROR_STOP=0 > "$WORK/v_restore.log" 2>&1
C=("${PIPESTATUS[@]}"); [ "${C[0]}" = "0" ] || die "decryption failed during restore"
grep -oE "ERROR:  .*" "$WORK/v_restore.log" | sed -E 's/^ERROR:  //' | sort -u > "$WORK/v_restore_errors.txt"
echo "  restore errors before the remedy:"; sed 's/^/    /' "$WORK/v_restore_errors.txt"
$PSQLT -d "$DB" -c "select 'trigger present before remedy: ' || count(*)::text from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='auth' and c.relname='users' and t.tgname='on_auth_user_created_seed_categories'" | sed 's/^/  /'

step "remedy taken from the artifact's own auth part"
gpg --quiet --decrypt "$ART" 2>/dev/null \
  | awk '/CREATE (OR REPLACE )?TRIGGER "on_auth_user_created_seed_categories"/{f=1} f{print; if (/;[[:space:]]*$/) exit}' \
  > "$WORK/v_trigger_stmt.sql"
[ -s "$WORK/v_trigger_stmt.sql" ] || die "trigger statement not found in the artifact"
echo "  statement from the backup:"; sed 's/^/    /' "$WORK/v_trigger_stmt.sql"
$PSQL -d "$DB" -v ON_ERROR_STOP=1 -f "$WORK/v_trigger_stmt.sql" > "$WORK/v_trigger_apply.log" 2>&1 || {
  sed -n '1,10p' "$WORK/v_trigger_apply.log" >&2; die "could not recreate the trigger"; }
echo "  trigger recreated"

step "definition check"
$PSQLT -d "$DB" -c "select pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='auth' and c.relname='users' and t.tgname='on_auth_user_created_seed_categories'" > "$WORK/v_triggerdef.txt"
[ -s "$WORK/v_triggerdef.txt" ] || die "trigger missing after remedy"
echo "  restored definition:"; sed 's/^/    /' "$WORK/v_triggerdef.txt"
norm() { tr 'A-Z' 'a-z' < "$1" | tr -d '"' | sed -E 's/or replace //; s/public\.//g; s/;[[:space:]]*$//; s/[[:space:]]+/ /g; s/^ //; s/ $//' | tr -d '\n'; }
A="$(norm "$WORK/v_trigger_stmt.sql")"; Bn="$(norm "$WORK/v_triggerdef.txt")"
if [ "$A" = "$Bn" ]; then echo "  MATCH: recreated definition is identical to the backup's statement"
else echo "  backup : $A"; echo "  restored: $Bn"; die "trigger definition differs from the backup"; fi
$PSQLT -d "$DB" -c "select 'enabled state: ' || t.tgenabled::text || ' (O = fires normally)' from pg_trigger t where t.tgname='on_auth_user_created_seed_categories'" | sed 's/^/  /'

step "functional check with an isolated synthetic account"
TOTAL_BEFORE="$($PSQLT -d "$DB" -c "select count(*) from public.categories")"
TEMPLATES="$($PSQLT -d "$DB" -c "select count(*) from public.categories where user_id is null")"
echo "  template categories available: $TEMPLATES"
$PSQL -d "$DB" -v ON_ERROR_STOP=1 -c "insert into auth.users (id, email) values ('$SYNTH_ID', '$SYNTH_EMAIL')" > "$WORK/v_insert.log" 2>&1 || {
  sed -n '1,10p' "$WORK/v_insert.log" >&2; die "synthetic account insert failed"; }
SEEDED="$($PSQLT -d "$DB" -c "select count(*) from public.categories where user_id = '$SYNTH_ID'")"
UNCAT="$($PSQLT -d "$DB" -c "select count(*) from public.categories where user_id = '$SYNTH_ID' and slug = 'uncategorized'")"
echo "  categories seeded for the synthetic account: $SEEDED (expected $TEMPLATES)"
echo "  personal uncategorized rows: $UNCAT (expected 1)"
[ "$SEEDED" = "$TEMPLATES" ] || die "trigger seeded $SEEDED categories, expected $TEMPLATES"
[ "$UNCAT" = "1" ] || die "expected exactly one personal uncategorized row, found $UNCAT"

step "remove the synthetic account"
$PSQL -d "$DB" -v ON_ERROR_STOP=1 -c "delete from auth.users where id = '$SYNTH_ID'" >/dev/null 2>&1 || die "could not delete the synthetic account"
LEFT="$($PSQLT -d "$DB" -c "select count(*) from public.categories where user_id = '$SYNTH_ID'")"
TOTAL_AFTER="$($PSQLT -d "$DB" -c "select count(*) from public.categories")"
echo "  rows left for the synthetic account: $LEFT (expected 0, by on delete cascade)"
[ "$LEFT" = "0" ] || die "synthetic rows survived deletion"
[ "$TOTAL_AFTER" = "$TOTAL_BEFORE" ] || die "category count changed from $TOTAL_BEFORE to $TOTAL_AFTER"
echo "  restored data is back to its pre-test state"

step "cleanup"
$PSQL -d postgres -c "drop database if exists $DB" >/dev/null 2>&1
"$B/pg_ctl" -D "$SB/data" -m fast stop > "$WORK/pgctl2_stop.log" 2>&1
rm -rf "$SB"
gpgconf --kill gpg-agent >/dev/null 2>&1
rm -rf "$GNUPGHOME"
rm -f "$WORK/v_trigger_stmt.sql" "$WORK/v_triggerdef.txt"
echo "  sandbox removed, agent stopped, passphrase cache destroyed"
printf '\n[RESULT] PASS  corrected restore procedure verified\n'

#!/usr/bin/env bash
# Synthetic tests for the recovery tooling: one passing end-to-end run plus the
# failure paths that must never be able to reach PASS. No production access, no
# production data, no network: a local cluster stands in for the source.
#
#   PG_BIN=... GNUPG_RUN=<short path> bash scripts/recovery/selftest.sh <scratch-root>
#
# The scratch root is destroyed and recreated. Every artifact it writes contains
# synthetic rows only, which is why this is the one place a passphrase may come
# from a file.
set -uo pipefail   # deliberately not -e: this script runs failing commands

ROOT="${1:?usage: selftest.sh <scratch-root>}"
F1A="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${REPO_DIR:-$(cd "$F1A/../.." && pwd)}"
B="${PG_BIN:?set PG_BIN to the PostgreSQL 17 bin directory}"
GPGRUN="${GNUPG_RUN:?set GNUPG_RUN to a SHORT path for the throwaway GnuPG home}"
export PATH="$B:$PATH"

SRC="$ROOT/source"; WORK="$ROOT/work"; DEST="$ROOT/artifacts"; SBX="$ROOT/sandbox"
LOGS="$ROOT/logs"
SRC_PORT="${SELFTEST_SRC_PORT:-55435}"
SBX_PORT="${SELFTEST_SANDBOX_PORT:-55436}"
DEAD_PORT="${SELFTEST_DEAD_PORT:-55999}"
SRC_DB="selftest_source"
PASS_FILE="$ROOT/passphrase.txt"

PASSED=0; FAILED=0
ok()   { PASSED=$((PASSED+1)); printf '  [ok]   %s\n' "$1"; }
bad()  { FAILED=$((FAILED+1)); printf '  [FAIL] %s\n' "$1"; }
check(){ if [ "$2" = "0" ]; then ok "$1"; else bad "$1"; fi; }
head2(){ printf '\n--- %s ---\n' "$1"; }

selftest_cleanup() {
  "$B/pg_ctl" -D "$SRC/data" -m immediate stop >/dev/null 2>&1 || true
  "$B/pg_ctl" -D "$SBX/data" -m immediate stop >/dev/null 2>&1 || true
  gpgconf --kill gpg-agent >/dev/null 2>&1 || true
  rm -rf "$GPGRUN" "$PASS_FILE" "$SRC" "$SBX" "$DEST" 2>/dev/null || true
  printf '\nsynthetic clusters, artifacts and the passphrase file are removed; logs: %s\n' "$LOGS"
}
trap selftest_cleanup EXIT
trap 'echo "[selftest interrupted]" >&2; exit 130' INT TERM

rm -rf "$ROOT"; mkdir -p "$SRC" "$WORK" "$DEST" "$LOGS"
printf 'selftest-not-a-production-passphrase-%s\n' "$$" > "$PASS_FILE"

# --------------------------------------------------------------------- A ---
head2 "A  synthetic source cluster"
"$B/initdb" -D "$SRC/data" -U postgres -A trust --encoding=UTF8 --locale=C \
  --locale-provider=icu --icu-locale=en-US > "$LOGS/src_initdb.log" 2>&1 || { bad "source initdb"; exit 1; }
cat >> "$SRC/data/postgresql.conf" <<CONF

listen_addresses = '127.0.0.1'
port = $SRC_PORT
fsync = off
synchronous_commit = off
log_min_messages = warning
lc_messages = 'C'
timezone = 'UTC'
CONF
"$B/pg_ctl" -D "$SRC/data" -l "$SRC/server.log" start > "$LOGS/src_pgctl.log" 2>&1 &
SRCQ=("$B/psql" -h 127.0.0.1 -p "$SRC_PORT" -U postgres -X -q)
for _ in $(seq 1 60); do "${SRCQ[@]}" -At -d postgres -c "select 1" >/dev/null 2>&1 && break; sleep 1; done
"${SRCQ[@]}" -At -d postgres -c "select 1" >/dev/null 2>&1 || { bad "source cluster did not start"; exit 1; }
"${SRCQ[@]}" -d postgres -c "create database $SRC_DB encoding 'UTF8' locale_provider icu icu_locale 'en-US' template template0" >/dev/null 2>&1
SRCDB=("${SRCQ[@]}" -d "$SRC_DB" -v ON_ERROR_STOP=1)
"${SRCDB[@]}" -f "$F1A/bootstrap.sql"        > "$LOGS/src_bootstrap.log" 2>&1 || { bad "source bootstrap"; exit 1; }
"${SRCDB[@]}" -f "$F1A/selftest-platform.sql" > "$LOGS/src_platform.log" 2>&1 || { bad "platform stand-ins"; exit 1; }
for m in 20260729000000_phase_0_foundation 20260802000000_item_categorization \
         20260802010000_item_display_names 20260803000000_merchant_brand_labels \
         20261107000000_feedback 20261115000000_per_account_categories; do
  "${SRCDB[@]}" -f "$REPO/supabase/migrations/$m.sql" > "$LOGS/src_$m.log" 2>&1 \
    || { bad "applying $m to the synthetic source"; sed -n '1,8p' "$LOGS/src_$m.log"; exit 1; }
done
"${SRCDB[@]}" -f "$F1A/selftest-data.sql" > "$LOGS/src_data.log" 2>&1 || { bad "synthetic rows"; sed -n '1,8p' "$LOGS/src_data.log"; exit 1; }
SRC_USERS="$("${SRCQ[@]}" -At -d "$SRC_DB" -c "select count(*) from auth.users")"
SRC_EXP="$("${SRCQ[@]}" -At -d "$SRC_DB" -c "select count(*) from public.expenses")"
SRC_CAT="$("${SRCQ[@]}" -At -d "$SRC_DB" -c "select count(*) from public.categories")"
ok "source ready: $SRC_USERS auth users, $SRC_EXP expenses, $SRC_CAT categories (trigger-seeded)"

# --------------------------------------------------------------------- B ---
head2 "B  local stand-ins for the CLI dump scripts"
# Same shape the CLI emits, including the abbreviated --quote-all-identifier that
# capture.sh has to rewrite for the Windows getopt, and the same idempotent-DDL
# and commented-platform-roles post-processing the CLI applies.
IDEMPOTENT="sed -E 's/^CREATE SCHEMA /CREATE SCHEMA IF NOT EXISTS /; s/^CREATE TABLE /CREATE TABLE IF NOT EXISTS /'"
PLATFORM_ROLES='anon|authenticated|authenticator|dashboard_user|pgbouncer|postgres|service_role|supabase_admin|supabase_auth_admin|supabase_storage_admin|supabase_functions_admin|supabase_read_only_user|supabase_replication_admin|pgsodium_keyholder|pgsodium_keyiduser|pgsodium_keymaker|pgtle_admin'
cat > "$WORK/official_role.txt" <<EOF
pg_dumpall \\
    --roles-only --no-role-passwords --quote-all-identifier  \\
  | sed -E 's/^(CREATE|ALTER) ROLE ("?)($PLATFORM_ROLES)\\2/-- &/'
EOF
for spec in "auth:--schema-only --schema=auth" "storage:--schema-only --schema=storage" \
            "schema:--schema-only --schema=public" "data:--data-only --schema=public --schema=auth --schema=storage"; do
  name="${spec%%:*}"; flags="${spec#*:}"
  cat > "$WORK/official_${name}.txt" <<EOF
pg_dump \\
    $flags --no-owner --no-privileges --quote-all-identifier  \\
  | $IDEMPOTENT
EOF
done
ok "generated $(cd "$WORK" && echo official_*.txt | wc -w) dump-script stand-ins"

export PGHOST=127.0.0.1 PGPORT="$SRC_PORT" PGUSER=postgres PGDATABASE="$SRC_DB"
export PG_BIN="$B" SANDBOX_DIR="$SBX" SANDBOX_PORT="$SBX_PORT" GNUPG_RUN="$GPGRUN"
export REC_SELFTEST=1 REC_SELFTEST_PASSPHRASE_FILE="$PASS_FILE"
export SUPABASE_REF="selftest" SUPABASE_REGION="selftest"

run_verify() {   # run_verify <logname> [extra env assignments are already exported]
  local log="$LOGS/$1.log" rc=0
  bash "$F1A/verify-restore.sh" "$F1A" "$WORK" "$DEST" > "$log" 2>&1 || rc=$?
  echo "$rc" > "$LOGS/$1.rc"
  return "$rc"
}
assert_cleaned() {  # assert_cleaned <label>
  local leftovers=""
  [ -e "$SBX" ] && leftovers="$leftovers sandbox"
  [ -e "$GPGRUN" ] && leftovers="$leftovers gnupg-home"
  [ -e "$WORK/inv_prod" ] && leftovers="$leftovers inv_prod"
  [ -e "$WORK/inv_sandbox" ] && leftovers="$leftovers inv_sandbox"
  [ -e "$WORK/restore.log" ] && leftovers="$leftovers restore.log"
  [ -e "$WORK/tamper.gpg" ] && leftovers="$leftovers tamper.gpg"
  [ -e "$WORK/diffs" ] && leftovers="$leftovers diffs"
  if [ -z "$leftovers" ]; then ok "$1: sandbox, GnuPG home and sensitive temporaries removed"
  else bad "$1: left behind:$leftovers"; fi
}
assert_source_clean() {  # nothing may be left holding a snapshot on the source
  local n
  n="$("${SRCQ[@]}" -At -d "$SRC_DB" -c "select count(*) from pg_stat_activity where datname = '$SRC_DB' and pid <> pg_backend_pid() and (xact_start is not null or query like 'select pg_sleep%')" 2>/dev/null || echo "?")"
  if [ "$n" = "0" ]; then ok "$1: no session left open on the source"
  else bad "$1: $n session(s) still open on the source (snapshot holder leak)"; fi
}
make_inv_prod() {  # rebuild the source-side inventory for artifact-only runs
  rm -rf "$WORK/inv_prod"; mkdir -p "$WORK/inv_prod"
  sed "s|@OUT@|$WORK/inv_prod|g" "$F1A/inventory.sql.tmpl" > "$WORK/inv_src.sql"
  "${SRCQ[@]}" -d "$SRC_DB" -v ON_ERROR_STOP=1 -f "$WORK/inv_src.sql" > "$LOGS/inv_src.log" 2>&1 \
    || { bad "rebuilding the source inventory"; return 1; }
  : > "$WORK/inv_prod/00_snapshot.txt"; : > "$WORK/inv_prod/98_inventory_done.txt"
}
reencrypt() {  # reencrypt <source-artifact> <out-artifact> <mutator-command...>
  local src="$1" out="$2"; shift 2
  local plain="$ROOT/mutate.sql"
  gpg --batch --pinentry-mode loopback --passphrase-file "$PASS_FILE" --quiet \
      --decrypt --output "$plain" "$src" 2>/dev/null || return 1
  "$@" "$plain" || return 1
  rm -f "$out"
  gpg --batch --pinentry-mode loopback --passphrase-file "$PASS_FILE" --yes --quiet \
      --symmetric --cipher-algo AES256 --s2k-mode 3 --s2k-digest-algo SHA512 \
      --s2k-count 65011712 --force-mdc --compress-algo zlib --output "$out" "$plain" 2>/dev/null || return 1
  rm -f "$plain"
}
expect_blocked() {  # expect_blocked <label> <log> <pattern>
  local label="$1" log="$2" pattern="$3" rc
  rc="$(cat "${log%.log}.rc" 2>/dev/null || echo 0)"
  if [ "$rc" = "0" ]; then bad "$label: the run exited 0"; return; fi
  if grep -q "\[RESULT\] PASS" "$log"; then bad "$label: the run still printed PASS"; return; fi
  if grep -qE "$pattern" "$log"; then ok "$label: blocked ($(grep -oE "$pattern" "$log" | head -1))"
  else bad "$label: blocked, but not for the expected reason"; sed -n '$p' "$log"; fi
}

# --------------------------------------------------------------------- C ---
head2 "C  passing end-to-end run, with no migration history at the source"
if run_verify good_absent; then
  ok "verify-restore PASS"
  grep -q "^VERDICT|PASS" "$WORK/comparison.txt" && ok "comparison VERDICT|PASS" || bad "comparison verdict"
  grep -q "parts=6 end_marker=1" "$LOGS/good_absent.log" && ok "six parts, stream terminated" || bad "part census"
  grep -q "history_absent_marker=1" "$LOGS/good_absent.log" && ok "absent history recorded in the artifact" || bad "absent-history marker"
  grep -q "MATCH|30_auth_row_counts" "$WORK/comparison.txt" && ok "auth row counts compared and identical" || bad "auth row counts"
  grep -q "MATCH|31_storage_row_counts" "$WORK/comparison.txt" && ok "storage row counts compared and identical" || bad "storage row counts"
  grep -q "MATCH|32_migration_history" "$WORK/comparison.txt" && ok "migration-history state compared and identical" || bad "history comparison"
  grep -q "MATCH|fk_orphans|0 orphan rows across [1-9]" "$WORK/comparison.txt" && ok "FK scan covered a non-zero number of keys" || bad "FK scan coverage"
  grep -q "SQL gate: no statement reaches outside the sandbox" "$LOGS/good_absent.log" \
    && ok "SQL gate passed although a row's text contains COPY FROM PROGRAM, dblink and pg_read_file" \
    || bad "SQL gate false positive on row text"
  ls "$DEST"/MANIFEST_*.txt >/dev/null 2>&1 && ok "manifest written" || bad "manifest"
  GOOD_ART="$(ls -t "$DEST"/fintrack_*.sql.gpg | head -1)"
  assert_cleaned "C"
  assert_source_clean "C"
else
  bad "verify-restore did not pass on the happy path"; sed -n '1,40p' "$LOGS/good_absent.log"
  GOOD_ART=""
fi

# --------------------------------------------------------------------- D ---
head2 "D  passing run with a migration history present at the source"
"${SRCQ[@]}" -d "$SRC_DB" -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<'SQL'
create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (version text not null primary key);
alter table supabase_migrations.schema_migrations add column if not exists statements text[];
alter table supabase_migrations.schema_migrations add column if not exists name text;
insert into supabase_migrations.schema_migrations(version, name) values
  ('20260729000000','phase_0_foundation'), ('20260802000000','item_categorization'),
  ('20261115000000','per_account_categories') on conflict (version) do nothing;
SQL
if run_verify good_present; then
  ok "verify-restore PASS with a history present"
  grep -q "history_objects=[1-9]" "$LOGS/good_present.log" && ok "history objects carried in the artifact" || bad "history objects"
  grep -qE "restored: schema=present\|versions=20260729000000,20260802000000,20261115000000" "$LOGS/good_present.log" \
    && ok "restored history lists exactly the captured versions" || bad "restored history versions"
  grep -q "MATCH|32_migration_history" "$WORK/comparison.txt" && ok "history state identical after restore" || bad "history comparison"
  PRESENT_ART="$(ls -t "$DEST"/fintrack_*.sql.gpg | head -1)"
  assert_cleaned "D"
  assert_source_clean "D"
else
  bad "verify-restore did not pass with a history present"; sed -n '1,40p' "$LOGS/good_present.log"
  PRESENT_ART=""
fi
"${SRCQ[@]}" -d "$SRC_DB" -c "drop schema supabase_migrations cascade" >/dev/null 2>&1

# --------------------------------------------------------------------- E ---
head2 "E  failure paths: none of these may produce PASS"
inject_unsafe() { printf '\nCOPY "public"."loot" FROM PROGRAM %s;\n' "'curl http://example.invalid'" >> "$1"; }
inject_conflict() { printf '\nCREATE TABLE "public"."expenses" ("x" integer);\n' >> "$1"; }
drop_history_part() { awk '/^-- @@FINTRACK-PART history /{skip=1} /^-- @@FINTRACK-END /{skip=0} !skip' "$1" > "$1.tmp" && mv "$1.tmp" "$1"; }
drop_auth_row() { awk 'BEGIN{done=0} /^COPY "auth"\."schema_migrations"/{c=1} {if (c==1 && done==0 && /^20240303000000/) {done=1; next} print}' "$1" > "$1.tmp" && mv "$1.tmp" "$1"; }

if [ -n "$GOOD_ART" ]; then
  for case in "unsafe:inject_unsafe:unsafe SQL found in the artifact" \
              "conflict:inject_conflict:not declared as expected" \
              "nohistory:drop_history_part:artifact parts" \
              "authrow:drop_auth_row:comparison did not pass"; do
    name="${case%%:*}"; rest="${case#*:}"; mut="${rest%%:*}"; pattern="${rest#*:}"
    if reencrypt "$GOOD_ART" "$ROOT/mutated_$name.sql.gpg" "$mut"; then
      make_inv_prod || continue
      REC_ARTIFACT="$ROOT/mutated_$name.sql.gpg" run_verify "fail_$name"
      expect_blocked "E/$name" "$LOGS/fail_$name.log" "$pattern"
      if [ "$name" = "unsafe" ]; then
        if [ -f "$WORK/restore.log" ]; then bad "E/unsafe: a restore log exists, so statements ran before the gate"
        else ok "E/unsafe: refused before any statement ran (no restore log)"; fi
      fi
      assert_cleaned "E/$name"
      rm -f "$ROOT/mutated_$name.sql.gpg"
    else
      bad "E/$name: could not build the mutated artifact"
    fi
  done
else
  bad "E: skipped, no good artifact to mutate"
fi

head2 "E5 a verification command that cannot run must fail, not pass"
if make_inv_prod; then
  rc=0
  SANDBOX_PORT="$DEAD_PORT" bash "$F1A/compare.sh" "$F1A" "$WORK" > "$LOGS/fail_deadport.log" 2>&1 || rc=$?
  [ "$rc" != "0" ] && ok "compare.sh exited $rc against an unreachable sandbox" || bad "compare.sh exited 0 against an unreachable sandbox"
  grep -q "^VERDICT|FAIL" "$WORK/comparison.txt" && ok "verdict FAIL" || bad "verdict was not FAIL"
  grep -q "BLOCKED|fk_orphans" "$WORK/comparison.txt" && ok "the FK scan reports BLOCKED instead of 0 orphans" || bad "FK scan did not report BLOCKED"
  grep -q "MATCH|fk_orphans" "$WORK/comparison.txt" && bad "the FK scan still claimed a match" || ok "no false MATCH anywhere in the report"
fi

head2 "E6 interruption"
# A background child of a non-interactive shell inherits SIGINT ignored, and a
# signal ignored on entry cannot be trapped, so job control has to be on for the
# interrupt to reach the script at all. Both signals the tooling claims to handle
# are exercised.
if [ -n "$GOOD_ART" ]; then
  for sig in INT TERM; do
    make_inv_prod || continue
    rm -f "$LOGS/fail_sig$sig.log"
    set -m
    REC_ARTIFACT="$GOOD_ART" bash "$F1A/verify-restore.sh" "$F1A" "$WORK" "$DEST" \
      > "$LOGS/fail_sig$sig.log" 2>&1 &
    BGPID=$!
    set +m
    for _ in $(seq 1 60); do [ -e "$SBX/data/postmaster.pid" ] && break; sleep 1; done
    kill -"$sig" "$BGPID" 2>/dev/null
    IRC=0; wait "$BGPID" || IRC=$?
    if [ "$IRC" != "0" ]; then ok "SIG$sig: run exited $IRC"; else bad "SIG$sig: run exited 0"; fi
    if grep -q "\[RESULT\] PASS" "$LOGS/fail_sig$sig.log"; then bad "SIG$sig: run printed PASS"
    else ok "SIG$sig: no PASS printed"; fi
    assert_cleaned "E6/$sig"
    assert_source_clean "E6/$sig"
  done
fi

head2 "summary"
printf '  passed: %s\n  failed: %s\n' "$PASSED" "$FAILED"
if [ "$FAILED" = "0" ]; then printf '\n[SELFTEST] PASS\n'; exit 0; fi
printf '\n[SELFTEST] FAIL\n'; exit 1

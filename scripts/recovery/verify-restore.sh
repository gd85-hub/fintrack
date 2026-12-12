#!/usr/bin/env bash
# End to end: provision the isolated sandbox -> capture (or reuse an artifact)
# -> verify encryption, decryption and integrity -> gate the SQL before any of
# it executes -> restore -> classify every restore error -> compare against the
# source snapshot -> document -> clean up.
#
# Fail closed throughout: an unexpected restore error, a failed verification
# command or an unsafe statement stops the run, and the sandbox, the GnuPG home
# and the sensitive temporary files are removed on success, failure and
# interruption alike.
#
#   bash verify-restore.sh <recovery-dir> <work-dir> <artifact-dir>
#
# Optional:
#   REC_ARTIFACT           verify an existing artifact instead of capturing
#   REC_EXPECT_PLAIN_SHA   require this plaintext digest (with REC_ARTIFACT)
#   REC_SELFTEST=1         synthetic source: skip pgenv, allow a passphrase file
set -euo pipefail

F1A="$1"; WORK="$2"; DEST="$3"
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
rec_require_tools psql pg_dump pg_dumpall initdb pg_ctl pg_isready gpg sha256sum
rec_gnupg_home_init

PSQL=("$B/psql" -h 127.0.0.1 -p "$PORT" -U postgres -X -q)
PSQLT=("${PSQL[@]}" -At)
REC_PSQL="$B/psql -h 127.0.0.1 -p $PORT -U postgres -X -q"
mkdir -p "$WORK" "$DEST" "$WORK/diffs"

# Everything below holds source rows, money aggregates or a copy of the
# ciphertext. None of it survives the run, whatever the outcome.
rec_cleanup_register_db "$DB"
rec_cleanup_register_path "$WORK/inv_prod"
rec_cleanup_register_path "$WORK/inv_sandbox"
rec_cleanup_register_path "$WORK/diffs"
rec_cleanup_register_path "$WORK/orphans.sql"
rec_cleanup_register_path "$WORK/orphans.txt"
rec_cleanup_register_path "$WORK/tamper.gpg"
rec_cleanup_register_path "$WORK/restore.log"
rec_cleanup_register_path "$WORK/inventory_sandbox.log"
rec_cleanup_register_path "$WORK/sql_gate_findings.txt"
rec_cleanup_register_path "$WORK/sql_gate_lines.txt"
rec_cleanup_init

# ----------------------------------------------------------------- phase 0 ---
rec_step "PHASE 0  isolated sandbox cluster"
# Claim the directory and the port before anything is created or destroyed: an
# unmarked directory is not ours to delete, and a port that already answers
# belongs to another cluster.
rec_sandbox_claim "$SB" "$F1A" "$WORK" "$DEST" "${REC_ARTIFACT:-}"
rec_assert_port_free "$PORT"
rec_run "initdb" "$B/initdb" -D "$SB/data" -U postgres -A trust --encoding=UTF8 \
  --locale=C --locale-provider=icu --icu-locale=en-US > "$WORK/initdb.log" 2>&1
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
"$B/pg_ctl" -D "$SB/data" -l "$SB/server.log" start > "$WORK/pgctl.log" 2>&1 &
for _ in $(seq 1 60); do
  "${PSQL[@]}" -At -d postgres -c "select 1" >/dev/null 2>&1 && break
  sleep 1
done
SB_WHERE="$(rec_capture "sandbox readiness" "${PSQL[@]}" -At -d postgres -c "select current_setting('listen_addresses') || ':' || current_setting('port')")"
rec_assert_eq "sandbox must listen on loopback only" "127.0.0.1:$PORT" "$SB_WHERE"
# Ownership before any destructive statement: from here on, every statement and
# the cleanup's DROP DATABASE are known to address this cluster and no other.
rec_sandbox_assert_owned "$SB" "${PSQL[@]}" -d postgres
rec_note "cluster up on $SB_WHERE, fsync off, no archiving, no preload libraries"

# ----------------------------------------------------------------- phase 1 ---
if [ -n "${REC_ARTIFACT:-}" ]; then
  rec_step "PHASE 1  reuse an existing recovery point (source not contacted)"
  ART="$REC_ARTIFACT"
  [ -f "$ART" ] || rec_die "artifact not found: $ART"
  rec_assert_nonempty_file "source inventory from the capture" "$WORK/inv_prod/32_migration_history.txt"
  STAMP="$(cat "$WORK/stamp.txt" 2>/dev/null || basename "$ART" | sed -E 's/^fintrack_//; s/\.sql\.gpg$//')"
  SNAPSHOT="$(cat "$WORK/snapshot_id.txt" 2>/dev/null || echo "(from the recorded capture)")"
  HISTORY_STATE="$(cat "$WORK/inv_prod/32_migration_history.txt")"
else
  rec_step "PHASE 1  capture from the source (read-only, single snapshot)"
  if [ "${REC_SELFTEST:-0}" = "1" ]; then
    rec_run "capture" bash "$F1A/capture.sh" "$F1A" "$WORK" "$DEST"
  else
    rec_run "capture" bash "$F1A/pgenv.sh" bash "$F1A/capture.sh" "$F1A" "$WORK" "$DEST"
  fi
  STAMP="$(cat "$WORK/stamp.txt")"
  SNAPSHOT="$(cat "$WORK/snapshot_id.txt")"
  ART="$(cat "$WORK/artifact.txt")"
  HISTORY_STATE="$(cat "$WORK/history_state.txt")"
fi
BYTES="$(stat -c %s "$ART")"
CIPHER_SHA="$(sha256sum "$ART" | awk '{print $1}')"
rec_note "artifact : $(basename "$ART")  ${BYTES} bytes"
rec_note "sha256   : $CIPHER_SHA  (ciphertext)"
rec_note "history  : $HISTORY_STATE"

# ----------------------------------------------------------------- phase 2 ---
rec_step "PHASE 2  encryption, decryption and integrity"
set +e
rec_gpg_decrypt_to "$ART" - "$WORK/gpg_decrypt.log" | sha256sum > "$WORK/plain.sha256"
C=("${PIPESTATUS[@]}")
set -e
rec_note "decrypt exit=${C[0]} sha256 exit=${C[1]}"
if [ "${C[0]}" != "0" ] || [ "${C[1]}" != "0" ]; then
  sed -n '1,10p' "$WORK/gpg_decrypt.log" >&2; rec_die "decryption failed"
fi
PLAIN_SHA="$(awk '{print $1}' "$WORK/plain.sha256")"
rec_note "sha256   : $PLAIN_SHA  (plaintext, verified through full decryption)"
rec_gpg_assert_clean_log "$WORK/gpg_decrypt.log"
if [ -n "${REC_EXPECT_PLAIN_SHA:-}" ]; then
  rec_assert_eq "plaintext digest against the recorded recovery point" "$REC_EXPECT_PLAIN_SHA" "$PLAIN_SHA"
  rec_note "digest matches the recorded capture: the same verified bytes"
fi

rec_run "gpg --list-packets" rec_gpg_list_packets "$ART" "$WORK/packets.txt"
grep -iE "symkey|cipher|aead|mdc|encrypted data|compressed" "$WORK/packets.txt" | sed 's/^/  /' | head -6
grep -qiE "cipher 9|AES256|aes256" "$WORK/packets.txt" || rec_die "artifact is not AES-256"
grep -qiE "encrypted data packet|mdc_method|aead" "$WORK/packets.txt" || rec_die "no integrity-protected packet found"

rec_step "PHASE 2b parts, landmarks and the unsafe-SQL gate"
set +e
rec_gpg_decrypt_to "$ART" - "$WORK/gpg_scan.log" | awk -v partfile="$WORK/parts.txt" '
  /^-- @@FINTRACK-PART / { parts++; print $3 > partfile }
  /^-- @@FINTRACK-END /  { ended++ }
  /^-- @@FINTRACK-HISTORY-ABSENT/ { hist_absent++ }
  /CREATE SCHEMA .*supabase_migrations|COPY "supabase_migrations"/ { hist_present++ }
  /CREATE TABLE IF NOT EXISTS "public"\."expenses"/ { exp_ddl++ }
  /^COPY "public"\."expenses"/ { exp_copy++ }
  /CREATE POLICY/ { policies++ }
  /CREATE TABLE IF NOT EXISTS "auth"\."users"/ { auth_ddl++ }
  /^COPY "auth"\."users"/ { auth_copy++ }
  /CREATE ROLE/ { roles++ }
  { lines++ }
  END {
    printf "parts=%d end_marker=%d lines=%d roles_stmts=%d\n", parts, ended, lines, roles
    printf "expenses_ddl=%d expenses_copy=%d policies=%d auth_users_ddl=%d auth_users_copy=%d\n", exp_ddl, exp_copy, policies, auth_ddl, auth_copy
    printf "history_absent_marker=%d history_objects=%d\n", hist_absent, hist_present
  }' > "$WORK/landmarks.txt"
C=("${PIPESTATUS[@]}")
set -e
[ "${C[0]}" = "0" ] && [ "${C[1]}" = "0" ] || rec_die "landmark scan failed (decrypt=${C[0]} awk=${C[1]})"
sed 's/^/  /' "$WORK/landmarks.txt"

WANT_PARTS="$(printf '%s\n' "${REC_EXPECTED_PARTS[@]}" | sort | tr '\n' ' ')"
GOT_PARTS="$(sort "$WORK/parts.txt" | tr '\n' ' ')"
rec_assert_eq "artifact parts" "$WANT_PARTS" "$GOT_PARTS"
grep -q "end_marker=1" "$WORK/landmarks.txt" || rec_die "artifact has no end marker: the stream was truncated"
rec_note "all ${#REC_EXPECTED_PARTS[@]} declared parts present, stream terminated"

# The gate runs before a single statement is executed, and the sandbox database
# does not exist yet, so a refusal here cannot have executed anything.
set +e
rec_gpg_decrypt_to "$ART" - "$WORK/gpg_gate.log" \
  | rec_sql_gate "$WORK/sql_gate_findings.txt" "$WORK/sql_gate_lines.txt"
C=("${PIPESTATUS[@]}")
set -e
[ "${C[0]}" = "0" ] || rec_die "decryption failed during the SQL gate"
case "${C[1]}" in
  0) : ;;
  1) echo "  statements that must never run in the sandbox:" >&2
     sed 's/^/    /' "$WORK/sql_gate_findings.txt" >&2
     rec_die "unsafe SQL found in the artifact; nothing was executed" ;;
  *) sed 's/^/    /' "$WORK/sql_gate_findings.txt" >&2
     rec_die "the SQL gate could not run to completion (exit ${C[1]}): it proved nothing, so nothing was executed" ;;
esac
# A scan that silently read nothing would also report no findings. The gate must
# have seen exactly the stream the landmark census counted.
GATE_LINES="$(cat "$WORK/sql_gate_lines.txt" 2>/dev/null || true)"
CENSUS_LINES="$(sed -n '1s/.*lines=\([0-9][0-9]*\).*/\1/p' "$WORK/landmarks.txt")"
[ -n "$GATE_LINES" ] || rec_die "the SQL gate recorded no line count: its coverage cannot be proven"
rec_assert_eq "lines the SQL gate scanned" "$CENSUS_LINES" "$GATE_LINES"
rec_note "SQL gate: $GATE_LINES lines scanned, no statement reaches outside the sandbox"
rec_note "(COPY data blocks excluded; defence in depth on a trusted artifact, not a SQL security boundary)"

rec_step "PHASE 2c tamper detection"
cp "$ART" "$WORK/tamper.gpg"
OFF=$(( BYTES / 2 ))
ORIG="$(dd if="$WORK/tamper.gpg" bs=1 skip="$OFF" count=1 2>/dev/null | od -An -tu1 | tr -d ' \n')"
NEW=$(( (ORIG + 1) % 256 ))
printf "$(printf '\\%03o' "$NEW")" | dd of="$WORK/tamper.gpg" bs=1 seek="$OFF" count=1 conv=notrunc 2>/dev/null
if rec_gpg_decrypt_to "$WORK/tamper.gpg" - "$WORK/tamper.err" > /dev/null 2>&1; then
  rec_die "a tampered artifact decrypted without error"
fi
rec_note "tampered copy rejected: $(grep -iE 'mdc|checksum|decrypt|integrity|invalid|CRC' "$WORK/tamper.err" | head -2 | tr '\n' ' ')"
rm -f "$WORK/tamper.gpg"

# ----------------------------------------------------------------- phase 3 ---
rec_step "PHASE 3  restore into the sandbox"
"${PSQL[@]}" -d postgres -c "drop database if exists $DB" >/dev/null 2>&1 || true
rec_run "create sandbox database" "${PSQL[@]}" -d postgres \
  -c "create database $DB encoding 'UTF8' locale_provider icu icu_locale 'en-US' template template0" >/dev/null
rec_run "sandbox bootstrap" "${PSQL[@]}" -d "$DB" -v ON_ERROR_STOP=1 -f "$F1A/bootstrap.sql" \
  > "$WORK/restore_bootstrap.log" 2>&1
rec_note "bootstrap applied (platform roles, schemas and contrib extensions)"

set +e
rec_gpg_decrypt_to "$ART" - "$WORK/gpg_restore.log" \
  | "${PSQL[@]}" -d "$DB" -v ON_ERROR_STOP=0 > "$WORK/restore.log" 2>&1
C=("${PIPESTATUS[@]}")
set -e
rec_note "decrypt exit=${C[0]} psql exit=${C[1]}"
[ "${C[0]}" = "0" ] || rec_die "decryption failed during restore"
[ "${C[1]}" = "0" ] || rec_die "psql could not run the restore (exit ${C[1]})"

# Every distinct error must match a declared expectation. This is the check that
# makes an unexpected failure unable to reach PASS.
if rec_classify_restore_errors "$WORK/restore.log" "$F1A/expected-restore-errors.txt" \
     "$WORK/restore_errors_classified.txt" "$WORK/restore_errors_unexpected.txt"; then
  rec_note "restore errors, all declared and platform-managed:"
  sed 's/^/    /' "$WORK/restore_errors_classified.txt"
else
  echo "  undeclared restore errors:" >&2
  sed 's/^/    /' "$WORK/restore_errors_unexpected.txt" >&2
  echo "  (declared expectations live in expected-restore-errors.txt)" >&2
  rec_die "the restore produced errors that are not declared as expected"
fi

rec_step "PHASE 3b migration history"
SANDBOX_HISTORY="$(rec_capture "sandbox migration-history probe" "${PSQL[@]}" -At -d "$DB" -c "select 'schema=' || case when to_regclass('supabase_migrations.schema_migrations') is null then 'absent' else 'present' end || '|versions=' || case when to_regclass('supabase_migrations.schema_migrations') is null then '' else coalesce((xpath('/row/c/text()', query_to_xml('select coalesce(string_agg(version, '','' order by version), '''') as c from supabase_migrations.schema_migrations', false, true, '')))[1]::text, '') end")"
rec_note "source  : $HISTORY_STATE"
rec_note "restored: $SANDBOX_HISTORY"
case "$HISTORY_STATE" in
  schema=absent*)
    grep -q "history_absent_marker=1" "$WORK/landmarks.txt" \
      || rec_die "the source had no migration history, but the artifact does not record that fact"
    rec_assert_eq "restored migration history" "$HISTORY_STATE" "$SANDBOX_HISTORY"
    rec_note "absence captured explicitly and reproduced: supabase migration repair must be"
    rec_note "re-run against a restored database before db push is usable"
    ;;
  schema=present*)
    grep -q "history_objects=[1-9]" "$WORK/landmarks.txt" \
      || rec_die "the source had a migration history, but the artifact carries no supabase_migrations objects"
    rec_assert_eq "restored migration history" "$HISTORY_STATE" "$SANDBOX_HISTORY"
    rec_note "migration history restored with the same versions as the source"
    ;;
  *) rec_die "unrecognised captured migration-history state: '$HISTORY_STATE'" ;;
esac

# ----------------------------------------------------------------- phase 4 ---
rec_step "PHASE 4  compare the restored sandbox against the source snapshot"
VERDICT=0
bash "$F1A/compare.sh" "$F1A" "$WORK" || VERDICT=$?
grep "^VERDICT" "$WORK/comparison.txt" || true
[ "$VERDICT" = "0" ] || rec_die "the comparison did not pass (see $WORK/comparison.txt)"

# ---------------------------------------------------------------- phase 4b ---
# The documented remedy is part of the recovery procedure, so the verdict
# depends on it: the trigger is recreated from the artifact's own statement and
# proven to seed categories for a new account. It runs after the comparison,
# because the synthetic account would change the row counts it compares.
rec_step "PHASE 4b auth trigger remedy and functional proof"
rec_auth_trigger_verify "$F1A" "$WORK" "$ART" "$DB" "r"
rec_assert_eq "the auth trigger remedy must have been verified" "1" "$REC_TRIGGER_VERIFIED"

# ----------------------------------------------------------------- phase 5 ---
rec_step "PHASE 5  manifest"
PARTS_LINE="$(sed -n '1p' "$WORK/landmarks.txt")"
SUMMARY="$(awk -F'|' '{print $1}' "$WORK/comparison.txt" | sort | uniq -c | tr '\n' ' ')"
HISTORY_NOTE="captured separately; ${HISTORY_STATE}"
case "$HISTORY_STATE" in
  schema=absent*) HISTORY_NOTE="$HISTORY_NOTE (no history exists yet: re-run supabase migration repair after a restore)" ;;
esac
cat > "$DEST/MANIFEST_${STAMP}.txt" <<MANIFEST
Fintrack recovery point
=======================

Captured (UTC)      : ${STAMP}
Source project      : Supabase project ${SUPABASE_REF:-unknown}, region ${SUPABASE_REGION:-unknown}
Consistency         : one exported snapshot ${SNAPSHOT} shared by the auth, storage,
                      schema, data and migration-history passes and by every source
                      verification query. The roles pass uses pg_dumpall, which cannot
                      import a snapshot; role definitions are not transactional data.
Captured with       : native PostgreSQL 17 binaries replaying the Supabase CLI dump
                      scripts verbatim. Source access was read-only throughout.
Self-test mode      : ${REC_SELFTEST:-0} (1 means synthetic data, not production)

Artifact            : $(basename "${ART}")
Size                : ${BYTES} bytes
SHA-256 ciphertext  : ${CIPHER_SHA}
SHA-256 plaintext   : ${PLAIN_SHA}
Encryption          : GnuPG symmetric, AES-256, S2K mode 3 with SHA-512 and 65011712
                      iterations, MDC integrity protection, zlib compressed. In
                      production the passphrase is entered through pinentry only; it is
                      not stored in this folder, in any script, or in any log.
Verified            : full decryption reproduces the recorded plaintext digest, the
                      OpenPGP packets show AES-256 with integrity protection, and a
                      single-byte-modified copy is rejected.

Contents (${PARTS_LINE})
  part roles    pg_dumpall --roles-only --no-role-passwords  (no password hashes)
  part auth     auth schema DDL      (platform-managed, excluded by the default dump)
  part storage  storage schema DDL   (platform-managed, excluded by the default dump)
  part schema   application schema DDL, constraints, indexes, RLS policies, functions
  part data     all non-internal schema data, including auth and storage rows
  part history  supabase_migrations, ${HISTORY_NOTE}

Safeguards exercised by this run
  - Sandbox ownership: the sandbox directory was claimed by marker, the port was proven
    free before initdb, and the cluster's own data_directory was matched against the
    sandbox path before a single destructive statement ran. Cleanup is gated on the
    same two facts, so an unrelated cluster can be neither dropped nor deleted.
  - Unsafe-SQL gate: the decrypted stream was scanned before any statement ran, the
    number of lines scanned matched the landmark census, and nothing that could reach
    outside the sandbox was present. COPY data blocks are excluded, so row text cannot
    trip it. This is defence in depth on an artifact this tooling produced and
    integrity-checked; it is a line scanner, not a SQL security boundary, and a scan
    that cannot complete stops the run instead of reporting a clean result.
  - Restore errors: every distinct error matched a declared expectation in
    expected-restore-errors.txt. An undeclared error stops the run.
  - Platform rows: auth and storage per-table row counts were compared against the
    same snapshot, table by table, not inferred from the public schema. The service
    tables listed in platform-unrestored-tables.txt are the only exceptions; they are
    recorded with both counts, and any other difference fails the run.
  - Migration history: captured in its own pass and compared after restore, including
    the case where no history exists.
  - Auth trigger: recreated from the artifact's own statement, compared against
    pg_get_triggerdef, and proven functional with a synthetic account that seeded a
    full personal category set and was then removed. The verdict requires this.
  - Cleanup: the sandbox cluster, the GnuPG home and the sensitive temporary files are
    removed on success, failure and interruption, and PASS is printed only after that
    cleanup has succeeded.

Recovery procedure
  1. gpg --decrypt $(basename "${ART}") | psql -d <empty database>
     (piping keeps the plaintext off disk)
  2. The target must be PostgreSQL 17 with ICU locale en-US, and must already have the
     platform roles and schemas the hosted service owns: see bootstrap.sql.
  3. Feed the stream in file order; the parts are already in dependency order.
  4. Recreate the auth trigger afterwards, which the restore cannot create because the
     auth part precedes the public function it calls. This run replayed and verified it:
       create trigger on_auth_user_created_seed_categories after insert on auth.users
         for each row execute function public.seed_user_categories();
  5. Re-run supabase migration repair if the history part records an absent history.

Scope of this recovery point
  COVERED      application database recovery: schema, constraints, indexes, RLS
               policies, functions, grants, all application rows, the auth and storage
               table rows apart from the declared service tables below, and the
               migration-history state.
  NOT COVERED  full Supabase platform recovery: Auth service configuration and secrets,
               supabase_vault contents, Edge Functions, API keys and JWT secrets,
               realtime/publication state, platform event triggers, database settings,
               platform-installed extensions, and point-in-time recovery. Also the Auth
               and Storage services' own migration logs - auth.schema_migrations and
               storage.migrations - whose rows the CLI's dump passes do not carry; the
               hosted services own those tables and reconcile them themselves. See
               platform-unrestored-tables.txt and the DECLARED lines of the comparison.
               Restoring this artifact produces a working application database, not a
               clone of the project.

Limitations
  - Not a cluster image and not a PITR point.
  - The roles pass carries no role passwords, and reserved platform roles are commented
    out by the CLI's own post-processing; a restore target must create them.
  - Residual risk: restore verification necessarily writes source rows as plaintext into
    a local PostgreSQL data directory, on a volume whose encryption at rest could not be
    confirmed without administrator rights. The directory is removed on every exit path,
    but the plaintext existed for the duration of the run and may persist in free space.
    Only full-disk encryption closes that window.
  - A fresh verified recovery point is required immediately before migrations are
    applied; this one does not carry over.

Verification result  : ${SUMMARY}
Auth trigger         : recreated from the artifact and functionally verified
MANIFEST
rec_note "manifest written: MANIFEST_${STAMP}.txt"

# Not printed here: the verdict is the exit handler's, after cleanup.
rec_pass_when_clean "restore verified, auth trigger verified, sandbox removed"

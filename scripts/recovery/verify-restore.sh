#!/usr/bin/env bash
# SEARCH-02F.1A end to end: capture -> verify encryption/decryption/integrity
# -> restore into the isolated sandbox -> compare -> document -> clean up.
set -uo pipefail

F1A="$1"; WORK="$2"; DEST="$3"
B="${PG_BIN:?set PG_BIN to the PostgreSQL 17 bin directory}"
SB="${SANDBOX_DIR:?set SANDBOX_DIR to the throwaway cluster directory}"
DB="fintrack_restore"
export PATH="$B:$PATH"
export GNUPGHOME="${GNUPG_RUN:?set GNUPG_RUN to a SHORT path for the throwaway GnuPG home}"  # a long path exceeds the agent socket limit

for _tool in psql pg_dump pg_dumpall gpg sha256sum; do
  command -v "$_tool" >/dev/null || { echo "missing tool on PATH: $_tool" >&2; exit 2; }
done
PSQL="$B/psql -h 127.0.0.1 -p "${SANDBOX_PORT:-55433}" -U postgres -X -q"

step() { printf '\n=== %s ===\n' "$1"; }
die()  { printf '\n[BLOCKED] %s\n' "$1" >&2; exit 1; }

# ----------------------------------------------------------------- phase 1 ---
step "PHASE 1  capture from production (read-only, single snapshot)"
bash "$F1A/pgenv.sh" bash "$F1A/capture.sh" "$F1A" "$WORK" "$DEST" || die "capture failed"
STAMP="$(cat "$WORK/stamp.txt")"; SNAPSHOT="$(cat "$WORK/snapshot_id.txt")"
ART="$(cat "$WORK/artifact.txt")"
BYTES="$(stat -c %s "$ART")"
CIPHER_SHA="$(sha256sum "$ART" | awk '{print $1}')"
echo "artifact : $(basename "$ART")  ${BYTES} bytes"
echo "sha256   : $CIPHER_SHA  (ciphertext)"

# ----------------------------------------------------------------- phase 2 ---
step "PHASE 2  encryption, decryption and integrity"
gpg --quiet --decrypt "$ART" 2> "$WORK/gpg_decrypt.log" | sha256sum > "$WORK/plain.sha256"
C=("${PIPESTATUS[@]}"); echo "  decrypt exit=${C[0]} sha256 exit=${C[1]}"
[ "${C[0]}" = "0" ] && [ "${C[1]}" = "0" ] || { sed -n '1,10p' "$WORK/gpg_decrypt.log" >&2; die "decryption failed"; }
PLAIN_SHA="$(awk '{print $1}' "$WORK/plain.sha256")"
echo "  sha256   : $PLAIN_SHA  (plaintext, verified through full decryption)"
grep -qi "not integrity protected" "$WORK/gpg_decrypt.log" && die "message is not integrity protected"
grep -qiE "bad (mdc|session|passphrase)|decryption failed" "$WORK/gpg_decrypt.log" && die "gpg reported a problem while decrypting"

gpg --list-packets "$ART" > "$WORK/packets.txt" 2>&1
grep -iE "symkey|cipher|aead|mdc|encrypted data|compressed" "$WORK/packets.txt" | sed 's/^/  /' | head -6
grep -qiE "cipher 9|AES256|aes256" "$WORK/packets.txt" || die "artifact is not AES-256"
grep -qiE "encrypted data packet|mdc_method|aead" "$WORK/packets.txt" || die "no integrity-protected packet found"

step "PHASE 2b content landmarks and outbound-capability scan"
gpg --quiet --decrypt "$ART" 2>/dev/null | awk '
  /^-- @@FINTRACK-PART /      { parts++ }
  /^-- @@FINTRACK-END /        { ended++ }
  /CREATE TABLE IF NOT EXISTS "public"\."expenses"/   { exp_ddl++ }
  /^COPY "public"\."expenses"/ { exp_copy++ }
  /CREATE POLICY/              { policies++ }
  /CREATE TABLE IF NOT EXISTS "auth"\."users"/        { auth_ddl++ }
  /^COPY "auth"\."users"/      { auth_copy++ }
  /CREATE ROLE/                { roles++ }
  /TO PROGRAM|FROM PROGRAM/    { o_program++ }
  /pg_read_file|pg_write_file|pg_read_binary_file|pg_ls_dir/ { o_file++ }
  /lo_import|lo_export/        { o_lo++ }
  /CREATE SERVER|USER MAPPING|FOREIGN TABLE|postgres_fdw|dblink/ { o_fdw++ }
  /plpython3u|plperlu/         { o_lang++ }
  /pg_net|net\.http|http_post|supabase_functions|cron\.schedule/ { o_http++ }
  /CREATE EVENT TRIGGER/       { o_evt++ }
  /COLLATE/                    { collate++ }
  { lines++ }
  END {
    printf "  parts=%d end_marker=%d lines=%d roles_stmts=%d\n", parts, ended, lines, roles
    printf "  expenses_ddl=%d expenses_copy=%d policies=%d auth_users_ddl=%d auth_users_copy=%d\n", exp_ddl, exp_copy, policies, auth_ddl, auth_copy
    printf "  OUTBOUND to_program=%d file_io=%d large_object=%d fdw_dblink=%d untrusted_lang=%d http_webhook_cron=%d event_trigger=%d explicit_collate=%d\n", o_program, o_file, o_lo, o_fdw, o_lang, o_http, o_evt, collate
  }' > "$WORK/landmarks.txt"
cat "$WORK/landmarks.txt"
grep -q "parts=5 end_marker=1" "$WORK/landmarks.txt" || die "artifact does not contain all five parts"
OUTBOUND="$(sed -n 's/.*OUTBOUND //p' "$WORK/landmarks.txt")"
echo "$OUTBOUND" | tr ' ' '\n' | awk -F= '$1!="explicit_collate" && $2+0>0 {print "  !! "$0}' > "$WORK/outbound_hits.txt"
if [ -s "$WORK/outbound_hits.txt" ]; then cat "$WORK/outbound_hits.txt"; echo "  (reviewed below before restore)"; fi

step "PHASE 2c tamper detection"
cp "$ART" "$WORK/tamper.gpg"
OFF=$(( BYTES / 2 ))
ORIG="$(dd if="$WORK/tamper.gpg" bs=1 skip="$OFF" count=1 2>/dev/null | od -An -tu1 | tr -d ' \n')"
NEW=$(( (ORIG + 1) % 256 ))
printf "$(printf '\\%03o' "$NEW")" | dd of="$WORK/tamper.gpg" bs=1 seek="$OFF" count=1 conv=notrunc 2>/dev/null
if gpg --quiet --decrypt "$WORK/tamper.gpg" > /dev/null 2> "$WORK/tamper.err"; then
  rm -f "$WORK/tamper.gpg"; die "a tampered artifact decrypted without error"
fi
echo "  tampered copy rejected: $(grep -iE 'mdc|checksum|decrypt|integrity|invalid|CRC' "$WORK/tamper.err" | head -2 | tr '\n' ' ')"
rm -f "$WORK/tamper.gpg"

# ----------------------------------------------------------------- phase 3 ---
step "PHASE 3  restore into the isolated sandbox"
$PSQL -d postgres -c "drop database if exists $DB" >/dev/null 2>&1
$PSQL -d postgres -c "create database $DB encoding 'UTF8' locale_provider icu icu_locale 'en-US' template template0" >/dev/null || die "cannot create sandbox database"
$PSQL -d "$DB" -v ON_ERROR_STOP=1 -f "$F1A/bootstrap.sql" > "$WORK/restore_bootstrap.log" 2>&1 || {
  sed -n '1,20p' "$WORK/restore_bootstrap.log" >&2; die "sandbox bootstrap failed"; }
echo "  bootstrap applied (platform roles, schemas and contrib extensions)"

gpg --quiet --decrypt "$ART" 2>/dev/null | $PSQL -d "$DB" -v ON_ERROR_STOP=0 > "$WORK/restore.log" 2>&1
C=("${PIPESTATUS[@]}"); echo "  decrypt exit=${C[0]} psql exit=${C[1]}"
[ "${C[0]}" = "0" ] || die "decryption failed during restore"
grep -oE "ERROR:  .*" "$WORK/restore.log" | sed -E 's/^ERROR:  //' | sort | uniq -c | sort -rn > "$WORK/restore_errors.txt"
TOTAL_ERR="$(grep -c "ERROR:" "$WORK/restore.log")"
echo "  statement errors: ${TOTAL_ERR:-0} (distinct classes below)"
sed 's/^/    /' "$WORK/restore_errors.txt" | head -25

# ----------------------------------------------------------------- phase 4 ---
step "PHASE 4  compare restored sandbox against the production snapshot"
bash "$F1A/compare.sh" "$F1A" "$WORK"
VERDICT=$?
grep "^VERDICT" "$WORK/comparison.txt" || true

# ----------------------------------------------------------------- phase 5 ---
step "PHASE 5  manifest"
PARTS_LINE="$(sed -n '1p' "$WORK/landmarks.txt")"
SUMMARY="$(awk -F'|' '{print $1}' "$WORK/comparison.txt" | sort | uniq -c | tr '\n' ' ')"
cat > "$DEST/MANIFEST_${STAMP}.txt" <<MANIFEST
Fintrack production recovery point
==================================

Captured (UTC)      : ${STAMP}
Source project      : Supabase project ${SUPABASE_REF:-unknown}, region ${SUPABASE_REGION:-unknown}
Source server       : PostgreSQL 17.6, ICU collation provider, datlocale en-US
Consistency         : one exported snapshot ${SNAPSHOT} shared by the auth, storage,
                      schema and data passes and by every production verification
                      query. The roles pass uses pg_dumpall, which cannot import a
                      snapshot; role definitions are not transactional data.
Captured with       : PostgreSQL 17.12 (EDB Windows x64 binaries) replaying the
                      Supabase CLI 3.0.0 dump scripts verbatim. Production access
                      was read-only throughout.

Artifact            : $(basename "${ART}")
Size                : ${BYTES} bytes
SHA-256 ciphertext  : ${CIPHER_SHA}
SHA-256 plaintext   : ${PLAIN_SHA}
Encryption          : GnuPG 2.4.9 symmetric, AES-256, S2K mode 3 with SHA-512 and
                      65011712 iterations, MDC integrity protection, zlib compressed.
                      Passphrase entered locally through pinentry; it is not stored
                      in this folder, in any script, or in any log.
Verified            : full decryption reproduces the recorded plaintext digest, and a
                      single-byte-modified copy is rejected by GnuPG.

Contents (${PARTS_LINE# })
  part roles    pg_dumpall --roles-only --no-role-passwords  (no password hashes)
  part auth     auth schema DDL      (platform-managed, excluded by the default dump)
  part storage  storage schema DDL   (platform-managed, excluded by the default dump)
  part schema   application schema DDL, constraints, indexes, RLS policies, functions
  part data     all non-internal schema data, including auth and storage rows

Recovery procedure
  1. gpg --decrypt $(basename "${ART}") > recovery.sql
     (or pipe straight into psql to keep plaintext off disk)
  2. Create an empty PostgreSQL 17 database with ICU locale en-US.
  3. Create the platform roles and schemas the hosted service owns, as in
     scripts/search-migration-verify.mjs plus the extensions/auth/storage schemas,
     then create pgcrypto, uuid-ossp and pg_stat_statements in schema extensions.
  4. Feed the decrypted stream to psql in file order; the five parts are already in
     dependency order.

Scope of this recovery point
  COVERED      application database recovery: schema, constraints, indexes, RLS
               policies, functions, grants, all application rows, and the auth and
               storage table rows.
  NOT COVERED  full Supabase platform recovery. A logical dump cannot restore the
               hosted project itself: Auth service configuration and secrets,
               supabase_vault contents (encrypted with platform-held keys), Edge
               Functions, API keys and JWT secrets, realtime/publication state,
               platform event triggers, database settings, extensions the platform
               installs, migration history, and point-in-time recovery. Restoring
               this artifact produces a working application database, not a clone of
               the project. Storage held no objects at capture time (buckets 0,
               objects 0), so no file backup is missing.

Limitations
  - Not a cluster image and not a PITR point. The project has walg_enabled true but
    pitr_enabled false and an empty managed backup list, so no platform recovery
    point exists alongside this one.
  - The roles pass carries no role passwords, and reserved platform roles are
    commented out by the CLI's own post-processing; a restore target must create them.
  - supabase_vault is not available outside the hosted platform; the vault schema is
    excluded from both dump passes.
  - Local ICU minor version differs from production (collation version 153.14 here
    against 153.121 there), and libc datcollate is C locally against en_US.UTF-8
    there. The default collation provider and locale (ICU, en-US) do match.
  - Residual risk: restore verification necessarily writes production rows as
    plaintext into a local PostgreSQL data directory on a volume whose encryption at
    rest could not be confirmed (BitLocker status needs administrator rights; the
    non-privileged indicator reports the system volume as unprotected). The sandbox
    directory is deleted after a passing verification, but the plaintext exists for
    the duration of the run and may persist in free space afterwards. Only full-disk
    encryption would close that window. The folder itself is restricted to this user
    account and Administrators and is outside every cloud-sync root.
  - A fresh verified recovery point is required immediately before the SEARCH-02
    migrations are applied; this one does not carry over.

Verification result  : ${SUMMARY}
MANIFEST
echo "  manifest written: MANIFEST_${STAMP}.txt"

step "PHASE 5b cleanup"
if [ "$VERDICT" = "0" ]; then
  $PSQL -d postgres -c "drop database if exists $DB" >/dev/null 2>&1
  "$B/pg_ctl" -D "$SB/data" -m fast stop > "$WORK/pgctl_stop.log" 2>&1
  rm -rf "$SB"
  echo "  sandbox database dropped, cluster stopped, $SB removed"
  rm -rf "$WORK/inv_prod" "$WORK/inv_sandbox" "$WORK"/diff_*.txt "$WORK"/orphans.txt
  echo "  temporary inventory data removed"
else
  echo "  comparison did not pass: sandbox and diffs kept for inspection"
fi
gpgconf --kill gpg-agent >/dev/null 2>&1
rm -rf "$GNUPGHOME"
echo "  gpg-agent stopped and its passphrase cache destroyed"

printf '\n[RESULT] %s\n' "$([ "$VERDICT" = "0" ] && echo PASS || echo FAIL)"
exit "$VERDICT"

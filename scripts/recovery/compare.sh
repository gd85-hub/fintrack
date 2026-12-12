#!/usr/bin/env bash
# Compares the restored sandbox against the source snapshot inventory, asserts
# the sandbox has no mechanism for external side effects, and fails closed: a
# check that could not be run is a failure, never a pass. Every scalar read goes
# through rec_capture, so an unreachable sandbox cannot be reported as "(none)"
# or "0".
set -euo pipefail

F1A="$1"; WORK="$2"
# shellcheck source=lib.sh
. "$F1A/lib.sh"

B="${PG_BIN:?set PG_BIN to the PostgreSQL 17 bin directory}"
DB="${REC_SANDBOX_DB:-fintrack_restore}"
PSQL=("$B/psql" -h 127.0.0.1 -p "${SANDBOX_PORT:-55433}" -U postgres -X -q -d "$DB")
PROD="$WORK/inv_prod"; SAND="$WORK/inv_sandbox"
REPORT="$WORK/comparison.txt"
mkdir -p "$SAND" "$WORK/diffs"

# Byte-identical checks: structure, security, money, platform rows and history.
IDENTICAL=(10_tables 11_columns 12_constraints 13_indexes 14_rls 15_policies
           16_functions 17_acls 18_fk_single_column 20_row_counts
           21_expenses_by_currency 22_subscriptions_by_currency
           23_receipts_by_currency 24_expenses_totals 25_template_categories
           32_migration_history)
# Platform row counts: identical table by table, except for the service tables
# declared in platform-unrestored-tables.txt, whose rows the CLI's own dump
# passes do not carry. Those are recorded with both counts, never ignored.
PLATFORM=(30_auth_row_counts:auth 31_storage_row_counts:storage)
# Recorded with both values, never asserted equal.
RECORDED=(01_server_version 02_locale 03_extensions)

sed "s|@OUT@|$SAND|g" "$F1A/inventory.sql.tmpl" > "$WORK/inventory_sandbox.sql"
SAND_RC=0
"${PSQL[@]}" -v ON_ERROR_STOP=0 -f "$WORK/inventory_sandbox.sql" \
  > "$WORK/inventory_sandbox.log" 2>&1 || SAND_RC=$?
: > "$REPORT"
fail=0

# A report that stops early must still say so: without this, a probe that dies
# mid-run leaves a file with matches in it and no verdict at all.
compare_abort() {
  local rc=$?
  if [ "$rc" != "0" ] && ! grep -q '^VERDICT|' "$REPORT" 2>/dev/null; then
    printf 'VERDICT|FAIL (aborted, exit %s)\n' "$rc" >> "$REPORT"
    # Echo what it did collect: the report file is a temporary this run deletes,
    # so an abort that printed nothing left the reader with no findings at all.
    cat "$REPORT"
  fi
}
trap compare_abort EXIT

if [ "$SAND_RC" != "0" ]; then
  # The exit code alone sends the reader looking for a log this run deletes, so
  # carry the first message into the report. DETAIL payloads are dropped and the
  # line is capped, because a failing statement can quote row values.
  REASON="$(grep -m1 -iE "error|fatal|panic|could not" "$WORK/inventory_sandbox.log" 2>/dev/null \
            | sed -E 's/DETAIL:.*/DETAIL: <redacted>/; s/[[:cntrl:]]/ /g' | cut -c1-160 || true)"
  printf 'BLOCKED|sandbox_inventory|psql exit %s|%s\n' "$SAND_RC" "${REASON:-no message in the log}" >> "$REPORT"
  fail=1
fi
# ON_ERROR_STOP=0 keeps collecting after a failed statement, so the exit code
# alone proves nothing: every expected file must exist, and the log must carry
# no error.
if grep -qE "^(psql:[^ ]* )?ERROR:" "$WORK/inventory_sandbox.log" 2>/dev/null; then
  printf 'BLOCKED|sandbox_inventory_errors|%s\n' \
    "$(grep -cE 'ERROR:' "$WORK/inventory_sandbox.log" | tr -d ' ')" >> "$REPORT"
  fail=1
fi

for f in "${IDENTICAL[@]}"; do
  if [ ! -f "$PROD/$f.txt" ]; then
    printf 'MISSING-SOURCE|%s\n' "$f" >> "$REPORT"; fail=1; continue
  fi
  if [ ! -f "$SAND/$f.txt" ]; then
    printf 'MISSING-SANDBOX|%s\n' "$f" >> "$REPORT"; fail=1; continue
  fi
  if diff -q "$PROD/$f.txt" "$SAND/$f.txt" >/dev/null 2>&1; then
    printf 'MATCH|%s|%s lines\n' "$f" "$(wc -l < "$PROD/$f.txt" | tr -d ' ')" >> "$REPORT"
  else
    printf 'DIFFER|%s\n' "$f" >> "$REPORT"
    diff -u "$PROD/$f.txt" "$SAND/$f.txt" > "$WORK/diffs/diff_$f.txt" 2>&1 || true
    fail=1
  fi
done

DECL="$F1A/platform-unrestored-tables.txt"
[ -f "$DECL" ] || rec_die "the platform-table declaration is missing: $DECL"
for spec in "${PLATFORM[@]}"; do
  f="${spec%%:*}"; schema="${spec#*:}"
  if [ ! -f "$PROD/$f.txt" ]; then
    printf 'MISSING-SOURCE|%s\n' "$f" >> "$REPORT"; fail=1; continue
  fi
  if [ ! -f "$SAND/$f.txt" ]; then
    printf 'MISSING-SANDBOX|%s\n' "$f" >> "$REPORT"; fail=1; continue
  fi
  pat="$WORK/diffs/declared_$schema.pat"
  : > "$pat"
  while IFS= read -r line; do
    line="${line%$'\r'}"
    case "$line" in ''|'#'*) continue ;; esac
    case "$line" in "$schema".*) printf '^%s|\n' "${line#"$schema".}" >> "$pat" ;; esac
  done < "$DECL"
  grep -vf "$pat" "$PROD/$f.txt" > "$WORK/diffs/cmp_${f}_source.txt" || true
  grep -vf "$pat" "$SAND/$f.txt" > "$WORK/diffs/cmp_${f}_sandbox.txt" || true
  ndecl="$(wc -l < "$pat" | tr -d ' ')"
  if diff -q "$WORK/diffs/cmp_${f}_source.txt" "$WORK/diffs/cmp_${f}_sandbox.txt" >/dev/null 2>&1; then
    printf 'MATCH|%s|%s lines (%s declared platform tables compared separately)\n' \
      "$f" "$(wc -l < "$WORK/diffs/cmp_${f}_source.txt" | tr -d ' ')" "$ndecl" >> "$REPORT"
  else
    printf 'DIFFER|%s\n' "$f" >> "$REPORT"
    diff -u "$WORK/diffs/cmp_${f}_source.txt" "$WORK/diffs/cmp_${f}_sandbox.txt" > "$WORK/diffs/diff_$f.txt" 2>&1 || true
    fail=1
  fi
  while IFS= read -r p; do
    tbl="${p#^}"; tbl="${tbl%|}"
    # A declared table may be absent on either side, and under pipefail a grep
    # that matches nothing would otherwise abort the whole comparison.
    src="$(grep "^$tbl|" "$PROD/$f.txt" 2>/dev/null | head -1 | cut -d'|' -f2 || true)"
    sbx="$(grep "^$tbl|" "$SAND/$f.txt" 2>/dev/null | head -1 | cut -d'|' -f2 || true)"
    printf 'DECLARED|%s|%s.%s|source=%s|sandbox=%s|platform-managed, rows not carried by the CLI dump passes\n' \
      "$f" "$schema" "$tbl" "${src:-absent}" "${sbx:-absent}" >> "$REPORT"
  done < "$pat"
done

for f in "${RECORDED[@]}"; do
  if [ ! -s "$PROD/$f.txt" ] || [ ! -s "$SAND/$f.txt" ]; then
    printf 'BLOCKED|%s|one side produced no value\n' "$f" >> "$REPORT"; fail=1; continue
  fi
  printf 'EXPECTED-DIFF|%s|source=%s|sandbox=%s\n' "$f" \
    "$(tr '\n' ' ' < "$PROD/$f.txt")" "$(tr '\n' ' ' < "$SAND/$f.txt")" >> "$REPORT"
done

# Referential integrity of the restored data. The generated scan must cover
# every single-column foreign key the source inventory listed: a scan that
# silently covered nothing used to look exactly like a scan that found nothing.
WANT_FK="$(wc -l < "$PROD/18_fk_single_column.txt" | tr -d ' ')"
"${PSQL[@]}" -At -c "select format('select %L || ''|'' || count(*)::text from %s s where s.%I is not null and not exists (select 1 from %s r where r.%I = s.%I)', c.conname, c.conrelid::regclass, a.attname, c.confrelid::regclass, ra.attname, a.attname) from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] join pg_attribute ra on ra.attrelid = c.confrelid and ra.attnum = c.confkey[1] where c.contype='f' and c.connamespace='public'::regnamespace and cardinality(c.conkey)=1 order by c.conname" \
  | sed 's/$/;/' > "$WORK/orphans.sql" 2>/dev/null || true
ORPH_RC=0
"${PSQL[@]}" -At -v ON_ERROR_STOP=1 -f "$WORK/orphans.sql" > "$WORK/orphans.txt" 2>&1 || ORPH_RC=$?
checked="$(grep -cE '^[A-Za-z0-9_]+\|[0-9]+$' "$WORK/orphans.txt" | tr -d ' ' || true)"
orphans="$(awk -F'|' '/^[A-Za-z0-9_]+\|[0-9]+$/ && $2 != 0 {n++} END {print n+0}' "$WORK/orphans.txt")"
malformed="$(awk '!/^[A-Za-z0-9_]+\|[0-9]+$/ {n++} END {print n+0}' "$WORK/orphans.txt")"
if [ "$ORPH_RC" != "0" ] || [ "$malformed" != "0" ] || [ "$checked" != "$WANT_FK" ]; then
  printf 'BLOCKED|fk_orphans|scan did not complete: exit=%s malformed=%s checked=%s expected=%s\n' \
    "$ORPH_RC" "$malformed" "$checked" "$WANT_FK" >> "$REPORT"
  fail=1
elif [ "$orphans" = "0" ]; then
  printf 'MATCH|fk_orphans|0 orphan rows across %s single-column foreign keys\n' "$checked" >> "$REPORT"
else
  printf 'DIFFER|fk_orphans|%s constraints with orphan rows\n' "$orphans" >> "$REPORT"; fail=1
fi

multi="$(rec_capture "multi-column FK count" "${PSQL[@]}" -At -c "select count(*)::text from pg_constraint where contype='f' and connamespace='public'::regnamespace and cardinality(conkey)>1")"
printf 'INFO|fk_multicolumn_unchecked|%s\n' "$multi" >> "$REPORT"

# No mechanism for external side effects in the sandbox.
outbound="$(rec_capture "outbound extension probe" "${PSQL[@]}" -At -c "select coalesce(string_agg(extname,','),'(none)') from pg_extension where extname in ('dblink','postgres_fdw','http','pg_net','plpython3u','plperlu','pgsodium','pg_cron')")"
servers="$(rec_capture "foreign server probe" "${PSQL[@]}" -At -c "select coalesce(string_agg(srvname,','),'(none)') from pg_foreign_server")"
langs="$(rec_capture "untrusted language probe" "${PSQL[@]}" -At -c "select coalesce(string_agg(lanname,','),'(none)') from pg_language where lanpltrusted=false and lanispl=true")"
evtrig="$(rec_capture "event trigger probe" "${PSQL[@]}" -At -c "select coalesce(string_agg(evtname,','),'(none)') from pg_event_trigger")"
if [ "$outbound" = "(none)" ] && [ "$servers" = "(none)" ] && [ "$langs" = "(none)" ]; then
  printf 'MATCH|no_outbound_mechanism|extensions=%s servers=%s untrusted_langs=%s event_triggers=%s\n' \
    "$outbound" "$servers" "$langs" "$evtrig" >> "$REPORT"
else
  printf 'DIFFER|no_outbound_mechanism|extensions=%s servers=%s untrusted_langs=%s\n' \
    "$outbound" "$servers" "$langs" >> "$REPORT"; fail=1
fi

printf 'VERDICT|%s\n' "$([ "$fail" = "0" ] && echo PASS || echo FAIL)" >> "$REPORT"
cat "$REPORT"
exit "$fail"

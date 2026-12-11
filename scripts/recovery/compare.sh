#!/usr/bin/env bash
# Compares the restored sandbox against the production snapshot inventory and
# asserts the sandbox has no mechanism for external side effects.
set -uo pipefail

B="${PG_BIN:?set PG_BIN to the PostgreSQL 17 bin directory}"
F1A="$1"; WORK="$2"
DB="fintrack_restore"
PSQL="$B/psql -h 127.0.0.1 -p "${SANDBOX_PORT:-55433}" -U postgres -X -q -d $DB"
PROD="$WORK/inv_prod"; SAND="$WORK/inv_sandbox"
REPORT="$WORK/comparison.txt"
mkdir -p "$SAND"

sed "s|@OUT@|$SAND|g" "$F1A/inventory.sql.tmpl" > "$WORK/inventory_sandbox.sql"
$PSQL -v ON_ERROR_STOP=0 -f "$WORK/inventory_sandbox.sql" > "$WORK/inventory_sandbox.log" 2>&1

: > "$REPORT"
fail=0
# Byte-identical checks: structure, security and money.
for f in 10_tables 11_columns 12_constraints 13_indexes 14_rls 15_policies \
         16_functions 17_acls 20_row_counts 21_expenses_by_currency \
         22_subscriptions_by_currency 23_receipts_by_currency 24_expenses_totals \
         25_template_categories; do
  if [ ! -s "$PROD/$f.txt" ] && [ ! -f "$PROD/$f.txt" ]; then
    printf 'MISSING-PROD|%s\n' "$f" >> "$REPORT"; fail=1; continue
  fi
  if [ ! -f "$SAND/$f.txt" ]; then
    printf 'MISSING-SANDBOX|%s\n' "$f" >> "$REPORT"; fail=1; continue
  fi
  if diff -q "$PROD/$f.txt" "$SAND/$f.txt" >/dev/null 2>&1; then
    printf 'MATCH|%s|%s lines\n' "$f" "$(wc -l < "$PROD/$f.txt" | tr -d ' ')" >> "$REPORT"
  else
    printf 'DIFFER|%s\n' "$f" >> "$REPORT"
    diff -u "$PROD/$f.txt" "$SAND/$f.txt" > "$WORK/diff_$f.txt" 2>&1
    fail=1
  fi
done
# Expected-difference checks: recorded with both values, never asserted equal.
for f in 01_server_version 02_locale 03_extensions; do
  printf 'EXPECTED-DIFF|%s|prod=%s|sandbox=%s\n' "$f" \
    "$(tr '\n' ' ' < "$PROD/$f.txt" 2>/dev/null)" \
    "$(tr '\n' ' ' < "$SAND/$f.txt" 2>/dev/null)" >> "$REPORT"
done

# Referential integrity of the restored data.
$PSQL -At -c "select format('select %L || ''|'' || count(*)::text from %s s where s.%I is not null and not exists (select 1 from %s r where r.%I = s.%I)', c.conname, c.conrelid::regclass, a.attname, c.confrelid::regclass, ra.attname, a.attname) from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] join pg_attribute ra on ra.attrelid = c.confrelid and ra.attnum = c.confkey[1] where c.contype='f' and c.connamespace='public'::regnamespace and cardinality(c.conkey)=1 order by c.conname" \
  | sed 's/$/;/' > "$WORK/orphans.sql"
$PSQL -At -f "$WORK/orphans.sql" > "$WORK/orphans.txt" 2>&1
orphans="$(awk -F'|' '$2 != 0 {print}' "$WORK/orphans.txt" | wc -l | tr -d ' ')"
checked="$(wc -l < "$WORK/orphans.txt" | tr -d ' ')"
if [ "$orphans" = "0" ]; then
  printf 'MATCH|fk_orphans|0 orphan rows across %s single-column foreign keys\n' "$checked" >> "$REPORT"
else
  printf 'DIFFER|fk_orphans|%s constraints with orphan rows\n' "$orphans" >> "$REPORT"; fail=1
fi
multi="$($PSQL -At -c "select count(*) from pg_constraint where contype='f' and connamespace='public'::regnamespace and cardinality(conkey)>1")"
printf 'INFO|fk_multicolumn_unchecked|%s\n' "$multi" >> "$REPORT"

# No mechanism for external side effects in the sandbox.
outbound="$($PSQL -At -c "select coalesce(string_agg(extname,','),'(none)') from pg_extension where extname in ('dblink','postgres_fdw','http','pg_net','plpython3u','plperlu','pgsodium','pg_cron')")"
servers="$($PSQL -At -c "select coalesce(string_agg(srvname,','),'(none)') from pg_foreign_server")"
langs="$($PSQL -At -c "select coalesce(string_agg(lanname,','),'(none)') from pg_language where lanpltrusted=false and lanispl=true")"
evtrig="$($PSQL -At -c "select coalesce(string_agg(evtname,','),'(none)') from pg_event_trigger")"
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

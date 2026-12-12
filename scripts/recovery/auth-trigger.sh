#!/usr/bin/env bash
# The auth-trigger remedy and its functional proof, shared by the orchestrator
# and by the standalone check. Sourced, never run.
#
# The restore cannot create on_auth_user_created_seed_categories: the auth part
# must precede the public schema, so the function the trigger calls does not
# exist yet. A restored database that nobody repaired therefore looks complete
# while silently seeding no categories for new accounts. That makes this remedy
# part of the recovery procedure, not an optional extra, so a recovery verdict
# is only valid once the remedy has been replayed and proven to work.
#
# rec_auth_trigger_verify <recovery-dir> <work-dir> <artifact> <database> [prefix]
# Requires PSQL and PSQLT (arrays) addressing the sandbox cluster, without -d.
REC_TRIGGER_NAME="on_auth_user_created_seed_categories"
REC_TRIGGER_SYNTH_ID="00000000-0000-4000-8000-00000000f1aa"
REC_TRIGGER_SYNTH_EMAIL="f1a-synthetic@example.invalid"

# rec_extract_trigger_statement <artifact> <out> <gpg-log>
#
# Reads the stream to the end on purpose. An awk that exits as soon as it has
# the statement closes the pipe, and GnuPG then dies of a broken pipe on any
# artifact larger than the pipe buffer - which reads exactly like a decryption
# failure, and only shows up at production size. Both pipeline stages are
# checked, so a scan that could not run cannot look like an absent statement.
rec_extract_trigger_statement() {
  local art="$1" out="$2" log="$3"
  local -a C=()
  set +e
  rec_gpg_decrypt_to "$art" - "$log" \
    | awk -v t="$REC_TRIGGER_NAME" '
        BEGIN { f = 0; found = 0 }
        found { next }
        !f && $0 ~ ("CREATE (OR REPLACE )?TRIGGER \"" t "\"") { f = 1 }
        f { print; if (/;[[:space:]]*$/) { f = 0; found = 1 } }
      ' > "$out"
  C=("${PIPESTATUS[@]}")
  set -e
  [ "${C[0]}" = "0" ] || rec_die "decryption failed while extracting the trigger statement (exit ${C[0]})"
  [ "${C[1]}" = "0" ] || rec_die "the trigger-statement scan failed (exit ${C[1]})"
}

rec_auth_trigger_verify() {
  local F1A="$1" WORK="$2" ART="$3" DB="$4" P="${5:-t}"
  local stmt="$WORK/${P}_trigger_stmt.sql" def="$WORK/${P}_triggerdef.txt"
  local -a C=()
  rec_cleanup_register_path "$stmt"
  rec_cleanup_register_path "$def"

  local before
  before="$(rec_capture "trigger presence before the remedy" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='auth' and c.relname='users' and t.tgname='$REC_TRIGGER_NAME'")"
  rec_note "trigger present before the remedy: $before"
  rec_assert_eq "the restore must not create the auth trigger" "0" "$before"

  # The statement comes out of the artifact itself, so the remedy cannot drift
  # from what the source actually had.
  rec_extract_trigger_statement "$ART" "$stmt" "$WORK/${P}_gpg_stmt.log"
  rec_assert_nonempty_file "trigger statement in the artifact" "$stmt"
  rec_note "statement from the backup:"; sed 's/^/    /' "$stmt"
  rec_run "recreate the trigger" "${PSQL[@]}" -d "$DB" -v ON_ERROR_STOP=1 -f "$stmt" \
    > "$WORK/${P}_trigger_apply.log" 2>&1

  "${PSQLT[@]}" -d "$DB" -c "select pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='auth' and c.relname='users' and t.tgname='$REC_TRIGGER_NAME'" > "$def"
  rec_assert_nonempty_file "trigger definition after the remedy" "$def"
  rec_note "restored definition:"; sed 's/^/    /' "$def"
  local a b
  a="$(rec_trigger_norm "$stmt")"; b="$(rec_trigger_norm "$def")"
  if [ "$a" = "$b" ]; then
    rec_note "MATCH: recreated definition is identical to the backup's statement"
  else
    echo "  backup  : $a" >&2; echo "  restored: $b" >&2
    rec_die "trigger definition differs from the backup"
  fi
  local enabled
  enabled="$(rec_capture "trigger enabled state" "${PSQLT[@]}" -d "$DB" -c "select t.tgenabled::text from pg_trigger t where t.tgname='$REC_TRIGGER_NAME'")"
  rec_note "enabled state: $enabled (O = fires normally)"
  rec_assert_eq "trigger must fire normally" "O" "$enabled"

  # Functional proof with one synthetic account, removed again afterwards. A
  # definition that merely exists is not evidence that recovery works.
  local total_before templates seeded uncat left total_after
  total_before="$(rec_capture "category count before" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories")"
  templates="$(rec_capture "template category count" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories where user_id is null")"
  rec_note "template categories available: $templates"
  [ "$templates" -gt 0 ] || rec_die "no template categories in the restored database: the functional check would prove nothing"
  rec_run "insert the synthetic account" "${PSQL[@]}" -d "$DB" -v ON_ERROR_STOP=1 \
    -c "insert into auth.users (id, email) values ('$REC_TRIGGER_SYNTH_ID', '$REC_TRIGGER_SYNTH_EMAIL')" \
    > "$WORK/${P}_insert.log" 2>&1
  seeded="$(rec_capture "seeded category count" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories where user_id = '$REC_TRIGGER_SYNTH_ID'")"
  uncat="$(rec_capture "personal uncategorized count" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories where user_id = '$REC_TRIGGER_SYNTH_ID' and slug = 'uncategorized'")"
  rec_note "categories seeded for the synthetic account: $seeded (expected $templates)"
  rec_note "personal uncategorized rows: $uncat (expected 1)"
  rec_assert_eq "seeded category count" "$templates" "$seeded"
  rec_assert_eq "personal uncategorized rows" "1" "$uncat"

  rec_run "delete the synthetic account" "${PSQL[@]}" -d "$DB" -v ON_ERROR_STOP=1 \
    -c "delete from auth.users where id = '$REC_TRIGGER_SYNTH_ID'" >/dev/null 2>&1
  left="$(rec_capture "rows left for the synthetic account" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories where user_id = '$REC_TRIGGER_SYNTH_ID'")"
  total_after="$(rec_capture "category count after" "${PSQLT[@]}" -d "$DB" -c "select count(*)::text from public.categories")"
  rec_note "rows left for the synthetic account: $left (expected 0, by on delete cascade)"
  rec_assert_eq "synthetic rows must not survive deletion" "0" "$left"
  rec_assert_eq "category count must return to its pre-test value" "$total_before" "$total_after"
  rec_note "restored data is back to its pre-test state"
  REC_TRIGGER_VERIFIED=1
}

rec_trigger_norm() {
  tr 'A-Z' 'a-z' < "$1" | tr -d '"' \
    | sed -E 's/or replace //; s/public\.//g; s/;[[:space:]]*$//; s/[[:space:]]+/ /g; s/^ //; s/ $//' \
    | tr -d '\n'
}

REC_TRIGGER_VERIFIED=0

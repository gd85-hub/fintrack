#!/usr/bin/env bash
# Shared fail-closed primitives for the recovery tooling. Sourced, never run.
#
# The governing rule: a verification step that could not be executed must never
# be mistaken for one that passed. Every helper here either succeeds or stops the
# run, and the cleanup path runs on success, failure and interruption alike.

# --------------------------------------------------------------- reporting ---
rec_step() { printf '\n=== %s ===\n' "$1"; }
rec_note() { printf '  %s\n' "$1"; }

rec_die() {
  printf '\n[BLOCKED] %s\n' "$1" >&2
  exit 1
}

rec_require_tools() {
  local t
  for t in "$@"; do
    command -v "$t" >/dev/null 2>&1 || rec_die "missing tool on PATH: $t"
  done
}

# --------------------------------------------------- checked command running ---
# rec_run <label> <command...>: a non-zero exit stops the run.
rec_run() {
  local label="$1"; shift
  local rc=0
  "$@" || rc=$?
  [ "$rc" = "0" ] || rec_die "$label failed (exit $rc)"
}

# rec_capture <label> <command...>: stdout on success; empty output is a failure,
# because an unreadable value must not silently become "0" or "(none)".
rec_capture() {
  local label="$1"; shift
  local out rc=0
  out="$("$@" 2>/dev/null)" || rc=$?
  [ "$rc" = "0" ] || rec_die "$label failed (exit $rc)"
  out="${out%%$'\n'*}"
  [ -n "$out" ] || rec_die "$label returned no value"
  printf '%s' "$out"
}

rec_assert_eq() {
  local label="$1" want="$2" got="$3"
  [ "$want" = "$got" ] || rec_die "$label: expected '$want', got '$got'"
}

rec_assert_nonempty_file() {
  [ -s "$2" ] || rec_die "$1: expected a non-empty file at $2"
}

# rec_grep_absent <label> <pattern> <file>: present pattern stops the run.
# Written as an if, because `grep -q ... && rec_die` returns non-zero when the
# pattern is absent, which under `set -e` would abort on the healthy path.
rec_grep_absent() {
  if grep -qiE "$2" "$3" 2>/dev/null; then rec_die "$1"; fi
}

# ------------------------------------------------------------- gpg wrappers ---
# Self-test mode is the only way a passphrase may come from a file, and it is
# never the production path: production always prompts through pinentry.
# GnuPG does not create its home directory: without this, every gpg call fails
# with "keyblock resource ...: No such file or directory".
rec_gnupg_home_init() {
  [ -n "${GNUPGHOME:-}" ] || rec_die "GNUPGHOME is not set"
  mkdir -p "$GNUPGHOME" || rec_die "cannot create the GnuPG home $GNUPGHOME"
  chmod 700 "$GNUPGHOME" 2>/dev/null || true
  if [ "${REC_SELFTEST:-0}" != "1" ] && [ ! -f "$GNUPGHOME/gpg-agent.conf" ]; then
    printf '  note: %s has no gpg-agent.conf; GnuPG will use its defaults for pinentry\n' "$GNUPGHOME"
  fi
}

rec_gpg_passphrase_args() {
  if [ "${REC_SELFTEST:-0}" = "1" ] && [ -n "${REC_SELFTEST_PASSPHRASE_FILE:-}" ]; then
    [ -f "$REC_SELFTEST_PASSPHRASE_FILE" ] \
      || rec_die "REC_SELFTEST_PASSPHRASE_FILE does not exist: $REC_SELFTEST_PASSPHRASE_FILE"
    printf '%s\n%s\n%s\n' --batch --pinentry-mode loopback
    printf '%s\n%s\n' --passphrase-file "$REC_SELFTEST_PASSPHRASE_FILE"
  fi
}

# rec_gpg_decrypt_to <artifact> <destination|-> <logfile>
rec_gpg_decrypt_to() {
  local art="$1" dest="$2" log="$3"
  local -a pass=()
  mapfile -t pass < <(rec_gpg_passphrase_args)
  if [ "$dest" = "-" ]; then
    gpg "${pass[@]+"${pass[@]}"}" --quiet --decrypt "$art" 2> "$log"
  else
    gpg "${pass[@]+"${pass[@]}"}" --quiet --decrypt --output "$dest" "$art" 2> "$log"
  fi
}

rec_gpg_list_packets() {
  local art="$1" out="$2"
  local -a pass=()
  mapfile -t pass < <(rec_gpg_passphrase_args)
  gpg "${pass[@]+"${pass[@]}"}" --list-packets "$art" > "$out" 2>&1
}

rec_gpg_assert_clean_log() {
  local log="$1"
  rec_grep_absent "artifact is not integrity protected" "not integrity protected" "$log"
  rec_grep_absent "GnuPG reported a problem while decrypting" \
    "bad (mdc|session|passphrase)|decryption failed|invalid packet" "$log"
}

# -------------------------------------------------------- unsafe-SQL gate ---
# Scans the decrypted stream before a single statement is executed. COPY data
# blocks are skipped, so a row whose text happens to contain "dblink" cannot
# block a restore, and a statement that would reach outside the sandbox cannot
# slip through inside one. Assumes COPY-format data, which is what these dump
# passes produce; INSERT-format data would be scanned as statements.
#
# rec_sql_gate <findings-file>: reads the plaintext stream on stdin, so the gate
# never needs a plaintext dump on disk. Non-zero when anything is found.
rec_sql_gate() {
  local findings="$1"
  awk '
    BEGIN { in_copy = 0 }
    /^COPY .* FROM stdin;$/ { in_copy = 1; next }
    $0 == "\\."            { in_copy = 0; next }
    in_copy                { next }
    /^[[:space:]]*--/      { next }   # a commented line executes nothing
    {
      line = $0
      if (line ~ /(COPY|copy)[^;]*(TO|FROM|to|from)[[:space:]]+(PROGRAM|program)/) emit("copy_program", line)
      if (line ~ /pg_read_file|pg_write_file|pg_read_binary_file|pg_ls_dir|pg_reload_conf|pg_file_write/) emit("server_file_io", line)
      if (line ~ /lo_import|lo_export/) emit("large_object_file", line)
      if (line ~ /CREATE[[:space:]]+SERVER|USER[[:space:]]+MAPPING|CREATE[[:space:]]+FOREIGN[[:space:]]+TABLE|postgres_fdw|dblink/) emit("fdw_or_dblink", line)
      if (line ~ /plpython3?u|plperlu|CREATE[[:space:]]+(TRUSTED[[:space:]]+)?(PROCEDURAL[[:space:]]+)?LANGUAGE/) emit("untrusted_language", line)
      if (line ~ /pg_net|net\.http|http_post|http_get|supabase_functions\.|cron\.schedule|pg_background/) emit("outbound_or_scheduler", line)
      if (line ~ /CREATE[[:space:]]+EVENT[[:space:]]+TRIGGER/) emit("event_trigger", line)
      if (line ~ /ALTER[[:space:]]+SYSTEM/) emit("alter_system", line)
      if (line ~ /^[[:space:]]*\\!/) emit("psql_shell_escape", line)
      if (line ~ /CREATE[[:space:]]+EXTENSION/) {
        allowed = "pgcrypto|uuid-ossp|pg_stat_statements|plpgsql|supabase_vault|pg_graphql|pgjwt"
        if (line !~ allowed) emit("unlisted_extension", line)
      }
    }
    function emit(kind, line) {
      gsub(/[[:cntrl:]]/, " ", line)
      if (length(line) > 160) line = substr(line, 1, 160) "..."
      printf "%s|%d|%s\n", kind, NR, line
    }
  ' > "$findings"
  [ ! -s "$findings" ]
}

# --------------------------------------------- restore-error classification ---
# Every distinct restore error must match a declared expectation. An error that
# matches none of them stops the verification, so an unexpected failure cannot
# reach PASS. DETAIL and key payloads are redacted, because a failing statement
# can quote row values.
#
# rec_classify_restore_errors <restore-log> <allowlist> <classified> <unexpected>
rec_classify_restore_errors() {
  local log="$1" allow="$2" classified="$3" unexpected="$4"
  grep -oE "ERROR:  .*" "$log" 2>/dev/null \
    | sed -E 's/^ERROR:  //; s/Key \([^)]*\) ?= ?\([^)]*\)/Key (<redacted>)=(<redacted>)/g; s/DETAIL:.*/DETAIL: <redacted>/' \
    | sed -E 's/[[:space:]]+$//' | sort | uniq -c | sed -E 's/^[[:space:]]*//' > "$classified"
  : > "$unexpected"
  local count message
  while read -r count message; do
    [ -n "${message:-}" ] || continue
    local matched=0 pattern
    while IFS= read -r pattern; do
      case "$pattern" in ''|'#'*) continue ;; esac
      if printf '%s' "$message" | grep -qE "$pattern"; then matched=1; break; fi
    done < "$allow"
    [ "$matched" = "1" ] || printf '%s %s\n' "$count" "$message" >> "$unexpected"
  done < "$classified"
  [ ! -s "$unexpected" ]
}

# ------------------------------------------------------------------ cleanup ---
# Registered paths are removed on every exit path, including a signal. The
# sandbox data directory holds production rows in the clear, so leaving it
# behind for a post-mortem is not an option the tooling offers.
REC_CLEANUP_PATHS=()
REC_CLEANUP_DB=""
REC_CLEANUP_DONE=0

rec_cleanup_register_path() { REC_CLEANUP_PATHS+=("$1"); }
rec_cleanup_register_db()   { REC_CLEANUP_DB="$1"; }

rec_stop_cluster() {
  local datadir="$1" rc=0
  [ -d "$datadir" ] || return 0
  "${PG_BIN}/pg_ctl" -D "$datadir" -m fast -w -t 20 stop >/dev/null 2>&1 || rc=$?
  if [ -f "$datadir/postmaster.pid" ]; then
    "${PG_BIN}/pg_ctl" -D "$datadir" -m immediate -w -t 20 stop >/dev/null 2>&1 || true
  fi
  if [ -f "$datadir/postmaster.pid" ]; then
    local pid
    pid="$(head -1 "$datadir/postmaster.pid" 2>/dev/null || true)"
    case "$pid" in [0-9]*) kill -9 "$pid" 2>/dev/null || true ;; esac
  fi
  return 0
}

rec_remove_path() {
  local p="$1" i
  [ -n "$p" ] || return 0
  for i in 1 2 3 4 5; do
    [ -e "$p" ] || return 0
    rm -rf "$p" 2>/dev/null || true
    [ -e "$p" ] || return 0
    sleep 1
  done
  [ ! -e "$p" ]
}

rec_secure_cleanup() {
  [ "$REC_CLEANUP_DONE" = "1" ] && return 0
  REC_CLEANUP_DONE=1
  local leftovers=""

  if [ -n "$REC_CLEANUP_DB" ] && [ -n "${REC_PSQL:-}" ]; then
    # shellcheck disable=SC2086
    $REC_PSQL -d postgres -c "drop database if exists $REC_CLEANUP_DB" >/dev/null 2>&1 || true
  fi
  if [ -n "${SANDBOX_DIR:-}" ]; then
    rec_stop_cluster "$SANDBOX_DIR/data"
    rec_remove_path "$SANDBOX_DIR" || leftovers="$leftovers $SANDBOX_DIR"
  fi
  if [ -n "${GNUPGHOME:-}" ]; then
    gpgconf --kill gpg-agent >/dev/null 2>&1 || true
    rec_remove_path "$GNUPGHOME" || leftovers="$leftovers $GNUPGHOME"
  fi
  local p
  for p in ${REC_CLEANUP_PATHS[@]+"${REC_CLEANUP_PATHS[@]}"}; do
    rec_remove_path "$p" || leftovers="$leftovers $p"
  done

  if [ -n "$leftovers" ]; then
    printf '\n[CLEANUP INCOMPLETE] still present:%s\n' "$leftovers" >&2
    printf '  Remove these by hand: they may contain production rows in the clear.\n' >&2
    return 1
  fi
  printf '  secure cleanup: sandbox, GnuPG home and sensitive temporary files removed\n'
  return 0
}

rec_on_exit() {
  local rc=$?
  trap - EXIT
  rec_secure_cleanup || rc=$(( rc == 0 ? 9 : rc ))
  exit "$rc"
}

rec_cleanup_init() {
  trap rec_on_exit EXIT
  trap 'printf "\n[INTERRUPTED] cleaning up\n" >&2; exit 130' INT
  trap 'printf "\n[TERMINATED] cleaning up\n" >&2; exit 143' TERM
  trap 'printf "\n[HUP] cleaning up\n" >&2; exit 129' HUP
}

# ----------------------------------------------------------------- manifest ---
# The parts an artifact must contain, declared once and asserted by both the
# capture and the verification. "history" is captured separately because the
# CLI's dump passes exclude supabase_migrations.
REC_EXPECTED_PARTS=(roles auth storage schema data history)

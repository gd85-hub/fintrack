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

# ------------------------------------------------------- path normalisation ---
# Windows reports data_directory as "C:/...", while these scripts hold "/c/..."
# paths. Comparing those as strings would make the ownership assertion below
# unprovable, so both sides go through one canonical form.
rec_path_key() {
  local p="$1"
  if command -v cygpath >/dev/null 2>&1; then
    p="$(cygpath -m -a "$p" 2>/dev/null || printf '%s' "$p")"
  elif command -v realpath >/dev/null 2>&1; then
    p="$(realpath -m "$p" 2>/dev/null || printf '%s' "$p")"
  fi
  p="$(printf '%s' "$p" | tr '\\' '/')"
  while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done
  printf '%s' "$p" | tr 'A-Z' 'a-z'
}

# ---------------------------------------------------------- sandbox safety ---
# The throwaway sandbox is the only thing this tooling may destroy, so three
# facts are established before any destructive statement runs, and the cleanup
# path is gated on the same facts:
#   1. the directory is empty, absent, or one this tooling created (marker file);
#   2. nothing else is already listening on the sandbox port;
#   3. the cluster answering on that port really runs from our data directory.
# Without (3) a port collision would point every statement - including the
# cleanup's DROP DATABASE - at an unrelated cluster.
REC_SANDBOX_MARKER=".fintrack-recovery-sandbox"
REC_SANDBOX_CLAIMED=0
REC_SANDBOX_OWNED=0

# rec_sandbox_claim <dir> [paths that must not live inside it...]
rec_sandbox_claim() {
  local dir="$1"; shift
  case "$dir" in
    "") rec_die "SANDBOX_DIR is empty" ;;
    /|[A-Za-z]:|[A-Za-z]:/|[A-Za-z]:\\) rec_die "SANDBOX_DIR must not be a filesystem or drive root: $dir" ;;
    /*|[A-Za-z]:/*|[A-Za-z]:\\*) : ;;
    *) rec_die "SANDBOX_DIR must be an absolute path, got: $dir" ;;
  esac
  local key depth p pkey
  key="$(rec_path_key "$dir")"
  depth="$(printf '%s\n' "${key#/}" | awk -F/ '{print NF}')"
  [ "${depth:-0}" -ge 2 ] || rec_die "SANDBOX_DIR is too close to the filesystem root to be a scratch directory: $dir"
  [ "$key" != "$(rec_path_key "${HOME:-/nonexistent-home}")" ] \
    || rec_die "SANDBOX_DIR must not be the home directory: $dir"
  for p in "$@"; do
    [ -n "$p" ] || continue
    pkey="$(rec_path_key "$p")"
    case "$pkey" in
      "$key"|"$key"/*)
        rec_die "SANDBOX_DIR contains $p; the sandbox is deleted on every exit path and must not hold the tooling, the work directory or the artifacts" ;;
    esac
  done

  if [ -e "$dir" ]; then
    [ -d "$dir" ] || rec_die "SANDBOX_DIR exists and is not a directory: $dir"
    if [ -f "$dir/$REC_SANDBOX_MARKER" ]; then
      rec_stop_cluster "$dir/data"
    elif [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
      rec_die "SANDBOX_DIR exists, is not empty and carries no $REC_SANDBOX_MARKER marker: refusing to reuse or delete a directory this tooling did not create ($dir)"
    fi
    rec_remove_path "$dir" || rec_die "cannot clear the previous sandbox directory $dir"
  fi
  mkdir -p "$dir" || rec_die "cannot create the sandbox directory $dir"
  printf 'fintrack recovery sandbox\ncreated %s by pid %s\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$$" > "$dir/$REC_SANDBOX_MARKER" \
    || rec_die "cannot write the sandbox marker in $dir"
  REC_SANDBOX_CLAIMED=1
  printf '  sandbox directory claimed: %s (marker written)\n' "$dir"
}

rec_assert_port_free() {
  local port="$1" rc=0
  "${PG_BIN}/pg_isready" -h 127.0.0.1 -p "$port" -t 5 -q >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) rec_die "port $port already has a PostgreSQL server accepting connections: the sandbox must never share a port with another cluster" ;;
    1) rec_die "port $port already has a PostgreSQL server (it rejects connections): refusing to start the sandbox there" ;;
    2) printf '  port %s is free (pg_isready: no response)\n' "$port" ;;
    *) rec_die "pg_isready could not check port $port (exit $rc)" ;;
  esac
}

# rec_sandbox_assert_owned <sandbox-dir> <psql command including -d ...>
rec_sandbox_assert_owned() {
  local dir="$1"; shift
  local reported want got
  reported="$(rec_capture "sandbox data_directory probe" "$@" -At -c "select current_setting('data_directory')")"
  want="$(rec_path_key "$dir/data")"
  got="$(rec_path_key "$reported")"
  [ "$want" = "$got" ] \
    || rec_die "the server on this port runs from '$reported', not from the sandbox at '$dir/data': refusing to run any statement against an unrelated cluster"
  [ -f "$dir/$REC_SANDBOX_MARKER" ] \
    || rec_die "the sandbox marker disappeared from $dir: ownership cannot be proven"
  REC_SANDBOX_OWNED=1
  printf '  sandbox ownership proven: data_directory is %s\n' "$reported"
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
# WHAT THIS GATE IS. A defence-in-depth check on an artifact that is already
# trusted: it was produced by this tooling from pg_dump output, it is integrity
# protected, and it decrypts only with the owner's passphrase. Its job is to
# catch a surprising statement - a platform object that would reach out of the
# sandbox, a corrupted or substituted stream - before it executes with
# superuser rights in a throwaway cluster.
#
# WHAT IT IS NOT. It is not a SQL security boundary and must never be relied on
# as one. It matches line by line without parsing SQL, so a dollar-quoted
# function body, a statement split across lines, dynamic SQL built at run time,
# INSERT-format data or an unexpected quoting style can all carry something past
# it. Restoring genuinely untrusted SQL needs a disposable machine, not this.
#
# rec_sql_gate <findings-file> [lines-scanned-file]: reads the plaintext stream
# on stdin, so the gate never needs a plaintext dump on disk.
#   0  nothing found
#   1  findings, listed in the findings file
#   2  the scan itself could not run: proves nothing, and must stop the run
rec_sql_gate() {
  local findings="$1" linefile="${2:-/dev/null}" rc=0
  : > "$findings"
  awk -v linefile="$linefile" '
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
    END { printf "%d\n", NR > linefile }
    function emit(kind, line) {
      gsub(/[[:cntrl:]]/, " ", line)
      if (length(line) > 160) line = substr(line, 1, 160) "..."
      printf "%s|%d|%s\n", kind, NR, line
    }
  ' >> "$findings" || rc=$?
  # A scanner that crashed, was not on PATH or died on a broken pipe leaves an
  # empty findings file, which would otherwise read exactly like a clean stream.
  if [ "$rc" != "0" ]; then
    printf 'gate_scanner_failed|0|the scan exited %s\n' "$rc" >> "$findings"
    return 2
  fi
  [ ! -s "$findings" ] || return 1
  return 0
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

  # Destructive SQL only against a cluster this run proved is its own, and the
  # directory is removed only if this run created it: a port collision or a
  # misconfigured SANDBOX_DIR must never cost an unrelated cluster its data.
  if [ -n "$REC_CLEANUP_DB" ] && [ -n "${REC_PSQL:-}" ]; then
    if [ "$REC_SANDBOX_OWNED" = "1" ]; then
      # shellcheck disable=SC2086
      $REC_PSQL -d postgres -c "drop database if exists $REC_CLEANUP_DB" >/dev/null 2>&1 || true
    else
      printf '  cleanup: sandbox ownership was never proven; no database was dropped\n'
    fi
  fi
  if [ -n "${SANDBOX_DIR:-}" ]; then
    if [ "$REC_SANDBOX_CLAIMED" = "1" ] && [ -f "$SANDBOX_DIR/$REC_SANDBOX_MARKER" ]; then
      rec_stop_cluster "$SANDBOX_DIR/data"
      rec_remove_path "$SANDBOX_DIR" || leftovers="$leftovers $SANDBOX_DIR"
    elif [ -e "$SANDBOX_DIR" ]; then
      printf '  cleanup: %s was not claimed by this run; left untouched\n' "$SANDBOX_DIR"
    fi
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

# ------------------------------------------------------------ final verdict ---
# PASS is printed by the exit handler, after cleanup, and only when cleanup
# succeeded: a run that leaves production rows in a plaintext data directory has
# not passed, however many checks it got through.
REC_PASS_PENDING=0
REC_PASS_LABEL=""
rec_pass_when_clean() {
  REC_PASS_PENDING=1
  REC_PASS_LABEL="${1:-}"
  printf '\n  every check passed; the verdict is printed after cleanup\n'
}

rec_on_exit() {
  local rc=$? crc=0
  trap - EXIT
  rec_secure_cleanup || crc=$?
  [ "$crc" = "0" ] || rc=$(( rc == 0 ? 9 : rc ))
  if [ "$REC_PASS_PENDING" = "1" ]; then
    if [ "$rc" = "0" ]; then
      printf '\n[RESULT] PASS  %s\n' "$REC_PASS_LABEL"
    else
      printf '\n[RESULT] FAIL  every check passed, but cleanup did not complete (exit %s)\n' "$rc" >&2
    fi
  fi
  exit "$rc"
}

rec_cleanup_init() {
  trap rec_on_exit EXIT
  trap 'printf "\n[INTERRUPTED] cleaning up\n" >&2; exit 130' INT
  trap 'printf "\n[TERMINATED] cleaning up\n" >&2; exit 143' TERM
  trap 'printf "\n[HUP] cleaning up\n" >&2; exit 129' HUP
}

# ------------------------------------------------------- snapshot holder ---
# A capture holds one exported snapshot open in a dedicated psql session so that
# every dump pass sees the same instant. That session also holds ACCESS SHARE on
# every table it touched, so releasing it is mandatory on every exit path: a
# leaked holder blocks the next DDL against lock_timeout and pins xmin.
#
# Releasing it is not the same as ending the local psql process. The backend
# only notices a dead client the next time it touches the socket, so release is
# confirmed by asking PostgreSQL, never by the local process having gone.
#
# IDENTITY. The session records (backend pid, backend_start as integer
# microseconds) into an identity file before it opens its transaction. Both
# halves must match before anything is terminated: a pid alone is not an
# identity, because pids are reused and a stale identity file from an earlier
# run would otherwise aim pg_terminate_backend at an unrelated session.
# Recording it before BEGIN also closes the window the old code had: a run that
# died between exporting the snapshot and writing the pid file left a holder
# that cleanup could neither name nor see.
#
# LIMITS. SIGKILL of this script, a power loss or an unreachable server cannot
# be covered from here: nothing runs, or nothing can be asked. Those leave the
# holder for the operator, which is why an unconfirmed release is a non-zero
# exit with the pid printed, not a silent success.
REC_HOLDER_IDFILE=""
REC_HOLDER_ID=""
REC_HOLDER_CHILD=""
REC_HOLDER_RELEASED=0
REC_HOLDER_ARMED=0
# Bounded by construction: at most TRIES * (connect timeout + statement timeout
# + WAIT) seconds, so cleanup cannot hang a run waiting on a dead server.
REC_HOLDER_TRIES="${REC_HOLDER_TRIES:-5}"
REC_HOLDER_WAIT="${REC_HOLDER_WAIT:-2}"
REC_HOLDER_CONNECT_TIMEOUT="${REC_HOLDER_CONNECT_TIMEOUT:-10}"
REC_HOLDER_STATEMENT_TIMEOUT="${REC_HOLDER_STATEMENT_TIMEOUT:-10s}"
REC_HOLDER_CHILD_GRACE="${REC_HOLDER_CHILD_GRACE:-5}"

# rec_holder_arm <identity-file>: call before the holder session is started.
# Removes any identity left by an earlier run, so cleanup can never act on one.
rec_holder_arm() {
  REC_HOLDER_IDFILE="${1:?rec_holder_arm needs an identity file}"
  REC_HOLDER_ID=""
  REC_HOLDER_CHILD=""
  REC_HOLDER_RELEASED=0
  REC_HOLDER_ARMED=1
  rm -f "$REC_HOLDER_IDFILE" 2>/dev/null || true
  [ ! -e "$REC_HOLDER_IDFILE" ] \
    || rec_die "cannot clear a previous run's snapshot-holder identity at $REC_HOLDER_IDFILE"
}

rec_holder_adopt_child() { REC_HOLDER_CHILD="${1:-}"; }

# rec_holder_note_identity: take what the holder session wrote into the process
# that has to release it. The file is only psql's way of handing the identity
# over; once it is in memory, losing or clearing the work directory later can no
# longer hide an open holder.
rec_holder_note_identity() {
  [ -s "$REC_HOLDER_IDFILE" ] || return 1
  REC_HOLDER_ID="$(tr -d ' \r\n' < "$REC_HOLDER_IDFILE")"
  [ -n "$REC_HOLDER_ID" ]
}

# The psql lines that record the identity. They must be emitted before BEGIN,
# and after \set ON_ERROR_STOP on, so a failed write stops the session instead
# of leaving an unnameable holder behind.
rec_holder_sql_prologue() {
  printf 'select pg_backend_pid() || %s || (extract(epoch from backend_start) * 1000000)::bigint\n' "'|'"
  printf '  from pg_stat_activity where pid = pg_backend_pid() \\g %s\n' "$REC_HOLDER_IDFILE"
}

# Internal: one short-lived question to the server. Non-zero means the question
# could not be asked, which is never the same as a "no" answer.
rec_holder_ask() {
  PGCONNECT_TIMEOUT="$REC_HOLDER_CONNECT_TIMEOUT" \
    psql -X -At -q -c "set statement_timeout = '$REC_HOLDER_STATEMENT_TIMEOUT'" -c "$1" 2>/dev/null
}

# Internal: end the local psql client, bounded, then reap it.
rec_holder_stop_child() {
  local i
  [ -n "$REC_HOLDER_CHILD" ] || return 0
  kill -0 "$REC_HOLDER_CHILD" 2>/dev/null || { wait "$REC_HOLDER_CHILD" 2>/dev/null || true; return 0; }
  kill -TERM "$REC_HOLDER_CHILD" 2>/dev/null || true
  for i in $(seq 1 "$REC_HOLDER_CHILD_GRACE"); do
    kill -0 "$REC_HOLDER_CHILD" 2>/dev/null || break
    sleep 1
  done
  if kill -0 "$REC_HOLDER_CHILD" 2>/dev/null; then kill -KILL "$REC_HOLDER_CHILD" 2>/dev/null || true; fi
  wait "$REC_HOLDER_CHILD" 2>/dev/null || true
  return 0
}

# rec_holder_release: 0 only when PostgreSQL itself confirms the holder is gone,
# or when no transaction can have been opened at all. Idempotent and re-entrant.
rec_holder_release() {
  [ "$REC_HOLDER_ARMED" = "1" ] || return 0
  if [ "$REC_HOLDER_RELEASED" = "1" ]; then return 0; fi
  local raw="$REC_HOLDER_ID" pid="" started="" left="" i
  if [ -z "$raw" ] && [ -s "$REC_HOLDER_IDFILE" ]; then raw="$(tr -d ' \r\n' < "$REC_HOLDER_IDFILE")"; fi
  rec_holder_stop_child

  if [ -z "$raw" ]; then
    # No identity was ever recorded. The prologue runs before BEGIN, so the
    # session cannot have exported a snapshot or opened a transaction; and with
    # the client gone an idle backend ends with its socket.
    if [ -n "$REC_HOLDER_CHILD" ] && kill -0 "$REC_HOLDER_CHILD" 2>/dev/null; then
      printf '\n[BLOCKED] the snapshot-holder client (local pid %s) will not stop and never\n' "$REC_HOLDER_CHILD" >&2
      printf '          recorded its backend identity: check pg_stat_activity by hand before\n' >&2
      printf '          applying any migration.\n' >&2
      return 1
    fi
    REC_HOLDER_RELEASED=1
    printf '  snapshot holder: none was ever opened (no transaction had begun)\n'
    return 0
  fi

  pid="${raw%%|*}"; started="${raw#*|}"
  case "$pid" in ''|*[!0-9]*) pid="" ;; esac
  case "$started" in ''|*[!0-9]*) started="" ;; esac
  if [ -z "$pid" ] || [ -z "$started" ] || [ "$started" = "$raw" ]; then
    printf '\n[BLOCKED] the snapshot-holder identity file is unreadable, so no backend can be\n' >&2
    printf '          named for release. Check pg_stat_activity by hand before applying any\n' >&2
    printf '          migration; the file is kept at %s for diagnosis.\n' "$REC_HOLDER_IDFILE" >&2
    return 1
  fi

  # Both halves of the identity are matched, so a reused pid or a stale file can
  # never cost an unrelated session its backend.
  local whose="pid = $pid and (extract(epoch from backend_start) * 1000000)::bigint = $started"
  local hit=""
  for i in $(seq 1 "$REC_HOLDER_TRIES"); do
    hit="$hit$(rec_holder_ask "select pg_terminate_backend(pid) from pg_stat_activity where $whose" 2>/dev/null || true)"
    left="$(rec_holder_ask "select count(*) from pg_stat_activity where $whose" || true)"
    case "$left" in
      0) REC_HOLDER_RELEASED=1
         rm -f "$REC_HOLDER_IDFILE" 2>/dev/null || true
         if [ -n "$hit" ]; then
           printf '  snapshot holder: backend %s terminated, and pg_stat_activity confirms it is gone\n' "$pid"
         else
           # Nothing answered to the full identity, so this run's backend had
           # already ended. Whatever holds that pid now is somebody else's.
           printf '  snapshot holder: no open backend matches this run (pid %s is not it any more)\n' "$pid"
         fi
         return 0 ;;
      '') left="(the server could not be asked)" ;;
    esac
    [ "$i" = "$REC_HOLDER_TRIES" ] || sleep "$REC_HOLDER_WAIT"
  done

  printf '\n[BLOCKED] the snapshot holder (backend %s) could not be confirmed released: %s.\n' "$pid" "$left" >&2
  printf '          It holds a transaction snapshot and ACCESS SHARE locks on the captured\n' >&2
  printf '          tables. End it before applying any migration:\n' >&2
  printf '            select pg_terminate_backend(%s) from pg_stat_activity\n' "$pid" >&2
  printf '             where pid = %s and (extract(epoch from backend_start)*1000000)::bigint = %s;\n' "$pid" "$started" >&2
  printf '          The identity is kept at %s until release is confirmed.\n' "$REC_HOLDER_IDFILE" >&2
  return 1
}

# ----------------------------------------------------------------- manifest ---
# The parts an artifact must contain, declared once and asserted by both the
# capture and the verification. "history" is captured separately because the
# CLI's dump passes exclude supabase_migrations.
REC_EXPECTED_PARTS=(roles auth storage schema data history)

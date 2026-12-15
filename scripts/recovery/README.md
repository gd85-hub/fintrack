# Recovery tooling

Captures and verifies a logical recovery point of the hosted Supabase database
when `supabase db dump` cannot run, because it executes `pg_dump`/`pg_dumpall`
inside a container and no container runtime is available. These scripts replay
the CLI's own dump scripts verbatim with native PostgreSQL 17 binaries, encrypt
the result, restore it into a throwaway cluster and compare it against the
source. Nothing here applies migrations or writes to production.

This is **application database** recovery, not full Supabase platform recovery.
See "Scope" below.

Everything fails closed. A verification step that could not be executed is never
treated as one that passed: an unexpected restore error, an unreachable sandbox,
a dump pass that failed inside a pipeline, an incomplete foreign-key scan or an
unsafe statement in the artifact all stop the run with `[BLOCKED]`. `PASS` is
printed only by a run that reached the end *and* cleaned up after itself, and
only against a sandbox it proved it owns. `selftest.sh` proves this on synthetic
data, including the failure paths.

## Files

| File | Role |
| --- | --- |
| `lib.sh` | shared fail-closed primitives: assertions, the unsafe-SQL gate, restore-error classification, cleanup |
| `dryrun-capture.sh` | regenerates the CLI's official dump scripts, one `--dry-run` call per pass |
| `pgenv.sh` | turns a `--dry-run` script into a short-lived connection environment, without `eval` |
| `capture.sh` | one snapshot, six dump passes, straight into GnuPG; writes the source-side inventory |
| `inventory.sql.tmpl` | the inventory both sides run: schema, data invariants, auth/storage row counts, migration history |
| `bootstrap.sql` | the platform roles, schemas and extensions a restore target must already have |
| `compare.sh` | compares the restored sandbox against the source inventory |
| `verify-restore.sh` | the orchestrator: provision, capture or reuse, verify, gate, restore, classify, compare, replay the auth-trigger remedy, document |
| `auth-trigger.sh` | the auth-trigger remedy and its functional proof, shared by the orchestrator and the standalone check |
| `verify-trigger.sh` | the same remedy against an existing artifact, with its recorded plaintext digest |
| `expected-restore-errors.txt` | the only restore errors allowed to occur; anything else fails the run |
| `platform-unrestored-tables.txt` | the only auth/storage tables whose row counts may differ; anything else fails the run |
| `selftest.sh`, `selftest-platform.sql`, `selftest-data.sql` | synthetic end-to-end and failure-path tests |

## Prerequisites

- PostgreSQL **17** client *and* server binaries (`pg_dump`, `pg_dumpall`,
  `psql`, `initdb`, `pg_ctl`). Verified with the EDB Windows x64 17.12 archive,
  unpacked into a user-owned directory: no installer, no service, no
  administrator rights. The dump client must be at least the server's version.
- GnuPG 2.4 or newer with a working pinentry.
- The repository's `supabase` CLI devDependency, authenticated, with the project
  linked (`supabase/.temp/linked-project.json`).
- A non-elevated shell: PostgreSQL refuses to run the server from an elevated
  token.

## Configuration

Every machine-specific path comes from the environment; nothing is hardcoded.

| Variable | Meaning |
| --- | --- |
| `PG_BIN` | PostgreSQL 17 `bin` directory, POSIX-style (`/c/...` on Git Bash) |
| `GNUPG_RUN` | Throwaway GnuPG home, created if absent. **Keep it short**: the agent socket path has a ~108 character limit, which a temp-directory path exceeds |
| `SANDBOX_DIR` | Directory for the throwaway cluster; destroyed on every exit path. It must be absolute, must not be a drive root or the home directory, and must not contain this tooling, the work directory or the artifacts. A run claims it by writing a `.fintrack-recovery-sandbox` marker: an existing directory that is not empty and has no marker is refused, not deleted |
| `SANDBOX_PORT` | Sandbox port, default `55433`. Refused if anything already answers there |
| `REC_SANDBOX_DB` | Sandbox database name, default `fintrack_restore` |
| `SUPABASE_REF` | Supabase project ref |
| `SUPABASE_REGION` | Recorded in the manifest only |
| `REPO_DIR` | Repository root; defaults to the parent of this directory |
| `REC_ARTIFACT` | Verify an existing artifact instead of capturing a new one. The source is not contacted; the source-side inventory must already be in the work directory |
| `REC_EXPECT_PLAIN_SHA` | With `REC_ARTIFACT`: require this plaintext digest, so a run cannot silently verify different bytes |
| `REC_SELFTEST` | `1` only for `selftest.sh`: skips `pgenv.sh` and allows a passphrase file. Recorded in the manifest, so a synthetic run can never be mistaken for a real one |
| `REC_SELFTEST_PASSPHRASE_FILE` | Passphrase file, honoured **only** when `REC_SELFTEST=1`. In every other mode the passphrase comes from pinentry and from nowhere else |

`GNUPG_RUN` needs a `gpg-agent.conf` with a pinentry program, a timeout and
cache TTLs. The passphrase is entered there and nowhere else.

On Git Bash the two toolchains want different path forms, and both are checked
by nothing but the resulting error message, so get them right first:

- **Work directory, artifact directory and `SANDBOX_DIR`: native Windows form**
  (`C:/Users/...`). The EDB PostgreSQL binaries are native, and a `/c/...` path
  written into a `\g` meta-command inside a generated SQL file reaches `psql`
  unconverted and resolves against the current drive.
- **`GNUPG_RUN`: POSIX form** (`/c/Users/...`). Git for Windows ships an
  MSYS-built GnuPG, which treats `C:/Users/...` in `GNUPGHOME` as a *relative*
  path and looks for the keyring under the current directory.
- `PG_BIN` is only ever used by the shell, so either form works there.

## Procedure

```bash
# 1. regenerate the official dump scripts (one CLI call per pass)
bash scripts/recovery/dryrun-capture.sh "$WORK"

# 2. capture, verify, restore and compare
bash scripts/recovery/verify-restore.sh scripts/recovery "$WORK" "$BACKUP_DIR"

# 3. verify the corrected restore procedure against an existing artifact
bash scripts/recovery/verify-trigger.sh scripts/recovery "$WORK" \
     "$BACKUP_DIR/fintrack_<stamp>.sql.gpg" "<recorded plaintext sha256>"

# re-verify an existing recovery point without touching the source
REC_ARTIFACT="$BACKUP_DIR/fintrack_<stamp>.sql.gpg" \
REC_EXPECT_PLAIN_SHA="<recorded plaintext sha256>" \
  bash scripts/recovery/verify-restore.sh scripts/recovery "$WORK" "$BACKUP_DIR"

# exercise the tooling itself, on synthetic data only
PG_BIN=... GNUPG_RUN=<short path> bash scripts/recovery/selftest.sh "$SCRATCH"
```

`capture.sh` runs inside `pgenv.sh`, which obtains a short-lived connection
environment from the CLI's own `--dry-run` output. **Never paste `--dry-run`
output anywhere**: it prints the ephemeral role's password in plaintext. The
scripts parse it without `eval`, keep it in the environment only, and never
write or echo it.

**If a capture fails.** Read the last lines first. A run that ends without
`[BLOCKED] the snapshot holder ... could not be confirmed released` has already
let the source go — the server was asked and answered — so nothing on the source
needs attention and the run can simply be repeated. If that line *is* there, the
source still has an open backend holding the snapshot and `ACCESS SHARE` on the
captured tables: run the statement the message prints (it matches on the backend
pid **and** its `backend_start`, so it cannot hit anything else), confirm it is
gone, and only then apply any migration. The same applies after a `SIGKILL`, a
crash or a power loss during a capture, where no cleanup ran at all: there the
identity is in `$WORK/holder_id.txt`, which is kept until release is confirmed.

## Restore order, and the one statement that needs replaying

The auth DDL must be restored before the application schema, because public
tables carry foreign keys to `auth.users`. That ordering means a trigger in
`auth` that calls a `public` function cannot be created during the restore:

```
bootstrap platform roles and schemas
  -> roles -> auth -> storage -> schema -> data -> history
  -> recreate the auth.users trigger
```

```sql
create trigger on_auth_user_created_seed_categories
  after insert on auth.users
  for each row execute function public.seed_user_categories();
```

Without this, a restored database will not seed categories for newly created
accounts, which is why the remedy is part of the verdict rather than a separate
exercise: `verify-restore.sh` replays it as phase 4b, after the comparison, and
cannot report `PASS` without it. The shared implementation in `auth-trigger.sh`
recreates the trigger from the backup's own statement, compares the resulting
definition against `pg_get_triggerdef`, checks that it fires normally, and proves
it works with one synthetic account that it then deletes, asserting the category
count returns to its pre-test value. `verify-trigger.sh` runs the same check
against an existing artifact and its recorded digest, without a capture.

## Migration history

`supabase_migrations.schema_migrations` is excluded from both of the CLI's dump
passes, so it is captured in a pass of its own, as the artifact's sixth part.
Both states are handled, and both are verified after restore:

- **Present**: the part carries the schema, the table and its rows, and the
  restored version list must equal the captured one.
- **Absent**, which is the current production state: the part carries an
  explicit `-- @@FINTRACK-HISTORY-ABSENT` marker instead of silence, and the
  restored database must likewise have no history. A restore from such an
  artifact therefore needs `supabase migration repair --status applied` before
  `db push` is usable, and the manifest says so.

An artifact that claims one state while carrying the other fails the run, as
does an artifact missing any of the six parts or the terminating end marker.

## What the verification asserts

Byte-identical between the source snapshot and the restored sandbox: tables,
columns with types, defaults and generated expressions, constraints, indexes,
row-level-security flags, policies, functions, relation ACLs, single-column
foreign-key names, per-table row counts, per-currency money aggregates for
expenses, subscriptions and receipts, EUR-anchor null counts, template-category
counts, **per-table `auth` and `storage` row counts**, and the **migration
history state**. The `auth` and `storage` counts are compared table by table,
with one declared exception: the Auth and Storage services' own migration logs
(`auth.schema_migrations`, `storage.migrations`), whose rows the CLI's dump
passes do not carry. Those appear as `DECLARED` lines with both counts, and any
other difference still fails the run. Plus zero orphan rows across every single-column foreign key —
with the number of keys scanned asserted against the source's own list, so a
scan that silently produced nothing cannot read as a clean result — and the
absence of any outbound-capable extension, foreign server, untrusted language or
event trigger.

Then the recovery procedure itself: the auth trigger is recreated from the
artifact's own statement and proven to seed a full personal category set for a
new account, which is the difference between a database that restored and a
database that works.

Differences recorded but not asserted equal: server patch version, database
`datcollate`/`datctype`, and platform-only extensions such as `supabase_vault`.
Each is still required to be non-empty on both sides.

## Fail-closed safeguards

- **The sandbox, and only the sandbox.** Before anything is created or
  destroyed, the directory is claimed by marker file and the port is proven free
  with `pg_isready`; once the cluster is up, its own `data_directory` is matched
  against the sandbox path before a single destructive statement runs. Cleanup
  is gated on the same two facts: the `DROP DATABASE` happens only if ownership
  was proven, and the directory is removed only if this run created it. A port
  collision or a mistyped `SANDBOX_DIR` therefore costs an unrelated cluster
  nothing — it stops the run instead.
- **Unsafe SQL, before execution.** The decrypted stream is scanned before a
  single statement runs and before the sandbox database exists: `COPY ... FROM
  PROGRAM`, server-side file I/O, large-object file access, `dblink`/FDW use,
  untrusted procedural languages, outbound or scheduler extensions, event
  triggers, `ALTER SYSTEM`, `psql` shell escapes, and any `CREATE EXTENSION`
  outside a short allowlist. `COPY` data blocks are excluded from the scan, so
  row text cannot trip it; `selftest.sh` keeps a row whose text contains those
  constructs to prove both halves of that rule. The number of lines scanned is
  asserted against the landmark census, and a scan that exits non-zero — a
  missing or crashing scanner, a broken pipe — is reported as a failure of the
  gate itself, never as a clean stream.
  **What this gate is not:** a SQL security boundary. It is defence in depth on
  an artifact this tooling produced from `pg_dump` output, integrity-protected
  and decryptable only with the owner's passphrase; its job is to catch a
  surprising or corrupted statement before it runs with superuser rights. It
  matches line by line without parsing SQL, so a dollar-quoted body, a statement
  split across lines, dynamic SQL or `INSERT`-format data could carry something
  past it. Restoring genuinely untrusted SQL needs a disposable machine instead.
- **Restore errors.** Every distinct error from the restore must match a pattern
  in `expected-restore-errors.txt`. Anything else stops the run. Error text is
  redacted — `DETAIL:` payloads and unique-violation key values are dropped —
  before it reaches a log or a report.
- **Pipelines.** Each dump pass runs under `bash -o pipefail`. The CLI's own
  `auth`, `schema` and `storage` scripts end in `| sed`, so without it a failed
  `pg_dump` would have been recorded as a successful pass.
- **Empty is not equal.** Every scalar probe fails if the command fails *or*
  returns nothing, so two unreachable queries cannot compare equal.
- **Cleanup.** The sandbox cluster is stopped (`fast`, then `immediate`, then by
  PID from `postmaster.pid`), and the sandbox directory, the GnuPG home and every
  sensitive temporary file — source and sandbox inventories, diffs, orphan-scan
  output, the raw restore log, the tamper copy — are removed on success, on
  failure and on interruption, through a trap on `EXIT`, `INT`, `TERM` and `HUP`.
  Cleanup is idempotent and reports `[CLEANUP INCOMPLETE]` with a non-zero status
  if anything survives.
- **The verdict comes last.** `PASS` is printed by the exit handler, after
  cleanup, and only if cleanup succeeded. A run that passed every check but left
  production rows behind in a plaintext data directory reports
  `[RESULT] FAIL  every check passed, but cleanup did not complete` and exits
  non-zero. Nothing in the body of a script prints `PASS`.
- **The snapshot holder is let go, and the server says so.** The capture holds
  one session open on the source for the exported snapshot, which also holds
  `ACCESS SHARE` on every captured table. Before that session opens its
  transaction it records its own identity — backend pid **and** `backend_start`
  in microseconds — and `capture.sh` keeps that identity in memory. On every
  exit path, success, handled error and `INT`/`TERM` alike, the local `psql` is
  stopped and then `pg_stat_activity` is asked whether a backend matching the
  *full* identity is still open; only `0` counts as released. A pid on its own
  never authorises `pg_terminate_backend`, so an identity left over from an
  earlier run, or a pid the operating system has since reused, cannot cost an
  unrelated session its backend. `[capture] OK` is printed from the cleanup
  path, after that confirmation. If the server cannot be asked, the run exits
  non-zero, prints the backend to end and the exact query to end it with, and
  keeps the identity file for diagnosis. The attempt is bounded
  (`REC_HOLDER_TRIES` × connect/statement timeouts), so cleanup cannot hang.
  **Not covered:** `SIGKILL` of the capture, a power loss, or a source that
  stays unreachable. Nothing runs or nothing can be asked in those cases, so the
  holder is left for the operator — which is exactly why an unconfirmed release
  is a failure and not a silent success.

## Self-test

`selftest.sh` builds a synthetic source cluster — platform stand-ins, the six
pre-search migrations, trigger-seeded accounts, three currencies — generates
local stand-ins for the CLI's dump scripts, and then runs the real tooling
against it. It asserts a passing end-to-end run with and without a migration
history, and these failure paths, none of which may print `PASS`:

| Case | Must be blocked by |
| --- | --- |
| `COPY ... FROM PROGRAM` injected into the artifact | the SQL gate, with no restore log written at all |
| a statement that conflicts with the restored schema | the restore-error classifier |
| the history part removed from the artifact | the part census |
| one `auth` row removed from the artifact | the per-table auth row-count comparison |
| the trigger statement removed from the artifact | the auth-trigger remedy in phase 4b |
| the sandbox unreachable during comparison | `BLOCKED|fk_orphans`, never `MATCH` |
| `SIGINT` or `SIGTERM` mid-run | a non-zero exit with the sandbox, GnuPG home and temporaries gone |
| `SANDBOX_DIR` pointing at the synthetic source cluster | the marker check, with that cluster still running and its rows unchanged |
| `SANDBOX_PORT` pointing at the synthetic source cluster | `pg_isready`, with no database dropped on it, ownership never having been proven |
| a registered path that cannot be removed | `[CLEANUP INCOMPLETE]` and no `PASS`, although every check passed |
| a SQL scanner that exits non-zero | the gate's own exit code 2, not a clean stream |
| a statement extracted from a multi-megabyte stream | the extraction reads to the end, so a closed pipe cannot look like a failed decryption |

Section `G` drives `capture.sh` directly, with the fault injected from outside
the script, and then asks the synthetic server what is still open:

| Case | Must end with |
| --- | --- |
| a successful capture | the holder confirmed gone from `pg_stat_activity`, the release run once, `OK` printed only after that confirmation, and the identity recorded before `BEGIN` |
| a failing dump pass, a failing GnuPG step, a failing inventory | a non-zero exit, no `OK`, no session left open, and no artifact, stamp, snapshot id or inventory left to read as a recovery point |
| `SIGINT` or `SIGTERM` during a dump pass | the same, for both signals |
| an identity file naming a pid that is not this run's backend | nothing terminated, the release reported as confirmed, and a repeat call that is a no-op |
| a source that cannot be asked | a non-zero release, the backend and the query to end it with printed, no credential or connection string in the diagnosis, and the identity file kept |
| an identifier planted in the work directory before the run | the planted session untouched, and the run's own holder released all the same |
| the identity file removed while the holder is open | the holder still released, from the identity the capture holds in memory |

It needs no production access and writes nothing outside its scratch root, which
it destroys at the end. It is the one place a passphrase may come from a file,
because every artifact it produces contains synthetic rows only.

## Security properties

- Production access is read-only. All dump passes and every source verification
  query share one exported `pg_export_snapshot()`, so the artifact and the
  recorded figures describe the same instant; the inventory must complete inside
  that snapshot before the dump passes start. `pg_dumpall` cannot import a
  snapshot; the roles pass carries no role passwords.
- No plaintext dump reaches disk: the passes stream straight into GnuPG, the
  restore and every scan stream straight out of it, and the SQL gate reads the
  stream on standard input.
- Symmetric AES-256 with MDC integrity protection. Verification re-decrypts to
  the recorded digest, inspects the OpenPGP packets, and confirms a single-byte
  modification is rejected.
- Every pipeline stage's exit status is checked explicitly: `set -e` is ignored
  inside a compound command in an `&&` list, so each pass records its own code.
- The sandbox listens on loopback only, on a nonstandard port, with no preload
  libraries and no archiving, and installs no outbound-capable extension.
- **Residual risk:** restore verification necessarily writes source rows as
  plaintext into the sandbox data directory. It is deleted on every exit path,
  but the data existed in the clear for the duration and may remain in free
  space. Only full-disk encryption closes that window.
- Store artifacts outside the repository, in a directory restricted to the owner
  and outside every cloud-sync root. The passphrase belongs in a password
  manager: it is the only way back into the artifact, so a key bound to the local
  user account must not be used.

## Scope

**Covered:** schema, constraints, indexes, RLS policies, functions, grants, all
application rows, `auth` and `storage` table rows, and the migration-history
state.

**Not covered:** Auth service configuration and secrets, `supabase_vault`
contents, Edge Functions, API keys and JWT secrets, realtime and publication
state, platform event triggers, database settings, platform-installed
extensions, and point-in-time recovery. Restoring an artifact yields a working
application database, not a clone of the hosted project.

A recovery point does not carry over: capture a fresh one, verified, immediately
before applying migrations.

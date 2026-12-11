# Recovery tooling

Captures and verifies a logical recovery point of the hosted Supabase database
when `supabase db dump` cannot run, because it executes `pg_dump`/`pg_dumpall`
inside a container and no container runtime is available. These scripts replay
the CLI's own dump scripts verbatim with native PostgreSQL 17 binaries, encrypt
the result, restore it into a throwaway cluster and compare it against the
source. Nothing here applies migrations or writes to production.

This is **application database** recovery, not full Supabase platform recovery.
See "Scope" below.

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
| `GNUPG_RUN` | Throwaway GnuPG home. **Keep it short**: the agent socket path has a ~108 character limit, which a temp-directory path exceeds |
| `SANDBOX_DIR` | Directory for the throwaway cluster; destroyed after a passing verification |
| `SANDBOX_PORT` | Sandbox port, default `55433` |
| `SUPABASE_REF` | Supabase project ref |
| `SUPABASE_REGION` | Recorded in the manifest only |
| `REPO_DIR` | Repository root; defaults to `git rev-parse --show-toplevel` |

`GNUPG_RUN` needs a `gpg-agent.conf` with a pinentry program, a timeout and
cache TTLs. The passphrase is entered there and nowhere else.

## Procedure

```bash
# 1. regenerate the official dump scripts (one CLI call per pass)
bash scripts/recovery/dryrun-capture.sh "$WORK"

# 2. capture, verify, restore and compare
bash scripts/recovery/verify-restore.sh scripts/recovery "$WORK" "$BACKUP_DIR"

# 3. verify the corrected restore procedure against an existing artifact
bash scripts/recovery/verify-trigger.sh scripts/recovery "$WORK" \
     "$BACKUP_DIR/fintrack_<stamp>.sql.gpg" "<recorded plaintext sha256>"
```

`capture.sh` runs inside `pgenv.sh`, which obtains a short-lived connection
environment from the CLI's own `--dry-run` output. **Never paste `--dry-run`
output anywhere**: it prints the ephemeral role's password in plaintext. The
scripts parse it without `eval`, keep it in the environment only, and never
write or echo it.

## Restore order, and the one statement that needs replaying

The auth DDL must be restored before the application schema, because public
tables carry foreign keys to `auth.users`. That ordering means a trigger in
`auth` that calls a `public` function cannot be created during the restore:

```
bootstrap platform roles and schemas
  -> roles -> auth -> storage -> schema -> data
  -> recreate the auth.users trigger
```

```sql
create trigger on_auth_user_created_seed_categories
  after insert on auth.users
  for each row execute function public.seed_user_categories();
```

Without this, a restored database will not seed categories for newly created
accounts. `verify-trigger.sh` recreates it from the backup's own statement,
compares the resulting definition, and proves it works with a synthetic account
that it then deletes.

## What the verification asserts

Byte-identical between the production snapshot and the restored sandbox: tables,
columns with types, defaults and generated expressions, constraints, indexes,
row-level-security flags, policies, functions, relation ACLs, per-table row
counts, per-currency money aggregates for expenses, subscriptions and receipts,
EUR-anchor null counts, and template-category counts. Plus zero orphan rows
across every single-column foreign key, and the absence of any outbound-capable
extension, foreign server, untrusted language or event trigger.

Differences recorded but not asserted equal: server patch version, libc
`datcollate`, and platform-only extensions such as `supabase_vault`.

Expected restore errors, all platform-managed: `supabase_vault is not
available`, `publication "supabase_realtime" does not exist`, and the trigger
statement described above. Anything else is a failure.

## Security properties

- Production access is read-only. All dump passes and every production
  verification query share one exported `pg_export_snapshot()`, so the artifact
  and the recorded figures describe the same instant. `pg_dumpall` cannot import
  a snapshot; the roles pass carries no role passwords.
- No plaintext dump reaches disk: the passes stream straight into GnuPG, and the
  restore streams straight out of it.
- Symmetric AES-256 with MDC integrity protection. Verification re-decrypts to
  the recorded digest, inspects the OpenPGP packets, and confirms a single-byte
  modification is rejected.
- Every pipeline stage's exit status is checked explicitly: `set -e` is ignored
  inside a compound command in an `&&` list, so each pass records its own code.
- The sandbox listens on loopback only, on a nonstandard port, with no preload
  libraries and no archiving, and installs no outbound-capable extension. The
  artifact is scanned for outbound constructs before any of it executes.
- **Residual risk:** restore verification necessarily writes production rows as
  plaintext into the sandbox data directory. It is deleted after a passing run,
  but the data existed in the clear for the duration and may remain in free
  space. Only full-disk encryption closes that window.
- Store artifacts outside the repository, in a directory restricted to the owner
  and outside every cloud-sync root. The passphrase belongs in a password
  manager: it is the only way back into the artifact, so a key bound to the local
  user account must not be used.

## Scope

**Covered:** schema, constraints, indexes, RLS policies, functions, grants, all
application rows, and `auth` and `storage` table rows.

**Not covered:** Auth service configuration and secrets, `supabase_vault`
contents, Edge Functions, API keys and JWT secrets, realtime and publication
state, platform event triggers, database settings, platform-installed
extensions, migration history, and point-in-time recovery. Restoring an artifact
yields a working application database, not a clone of the hosted project.

A recovery point does not carry over: capture a fresh one, verified, immediately
before applying migrations.

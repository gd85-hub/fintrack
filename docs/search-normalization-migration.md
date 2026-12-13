# Search normalization migration — runbook (SEARCH-02B.2C)

Owner-facing instructions for `supabase/migrations/20261203000000_search_normalization_v1.sql`.

## Status

| | |
| --- | --- |
| Migration committed to `main` | **yes** |
| Verified by executing the committed file in disposable PostgreSQL 15 and 17 | **yes**, on every push (`postgres-migration` CI job) |
| Applied to the deployed database | **yes** — applied and verified 2026-12-13 (SEARCH-02F.2D); the post-migration checks of §6 were executed and passed |

Committing and verifying are not deploying. Nothing in CI or in the app
applies this migration, and no production credential is used anywhere in the
verification.

## What it does

1. Creates `public.search_normalize_v1(text)` — `immutable`, `strict`,
   `security invoker`, `parallel safe`, `search_path` pinned to
   `pg_catalog, pg_temp`, `EXECUTE` revoked from `PUBLIC` and granted to
   `authenticated` and `service_role`.
2. Adds six **stored generated columns**, each from its own row's source
   field:

| Table | Column | Source | Nullable |
| --- | --- | --- | --- |
| `expenses` | `description_norm` | `description` | no (source is `not null default ''`) |
| `expenses` | `raw_name_norm` | `raw_name` | yes |
| `expenses` | `note_norm` | `note` | yes |
| `merchants` | `name_norm` | `name` | no |
| `categories` | `name_norm` | `name` | no |
| `receipts` | `merchant_label_norm` | `merchant_label` | yes |

It adds no trigger, no projection table, no index and no extension, and
touches no financial field, foreign key, policy, ownership column or
timestamp.

### Why the grants are there

A stored generated column is evaluated **as the writing role**. Without
`EXECUTE` on the normalizer, an ordinary `INSERT` fails with
`permission denied for function search_normalize_v1`. The CI job proves both
directions: it revokes the grant, shows the insert failing, re-grants it, and
shows the insert succeeding. These are the normalizer's internal write-path
privileges and are unrelated to the future search RPC, which will be
`authenticated`-only.

## 1. Preflight — read-only, run these first

```sql
-- Server, encoding, locale provider and ICU: the normalizer's lowercase comes
-- from a derived table, so it is collation-independent, but normalize() still
-- uses the server's Unicode data.
select version(), current_setting('server_version_num') as version_num,
       current_setting('server_encoding') as encoding,
       current_setting('standard_conforming_strings') as scs;
select datname, datcollate, datctype, datlocprovider
  from pg_database where datname = current_database();
select collname, collversion from pg_collation where collname = 'und-x-icu';

-- Nothing of ours should exist yet.
select count(*) as normalizer_present from pg_proc
 where proname like 'search_normalize%';
select attrelid::regclass::text as table_name, attname
  from pg_attribute where attgenerated <> '' and not attisdropped
   and attrelid in ('public.expenses'::regclass, 'public.merchants'::regclass,
                    'public.categories'::regclass, 'public.receipts'::regclass);

-- Size of the work: the rewrite is proportional to these.
select relname,
       case relname
         when 'expenses'   then (select count(*) from public.expenses)
         when 'merchants'  then (select count(*) from public.merchants)
         when 'categories' then (select count(*) from public.categories)
         when 'receipts'   then (select count(*) from public.receipts)
       end as rows_hint,
       pg_size_pretty(pg_total_relation_size(c.oid)) as total_size,
       pg_size_pretty(pg_relation_size(c.oid)) as heap_size
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public'
   and relname in ('expenses', 'merchants', 'categories', 'receipts');

select (select count(*) from public.expenses)   as expenses,
       (select count(*) from public.merchants)  as merchants,
       (select count(*) from public.categories) as categories,
       (select count(*) from public.receipts)   as receipts;

-- Free space must comfortably exceed the largest table, because a rewrite
-- builds a new copy before dropping the old one.
select pg_size_pretty(sum(pg_total_relation_size(c.oid))) as public_total
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind = 'r';

-- Roles that must be able to execute the normalizer.
select rolname from pg_roles
 where rolname in ('authenticated', 'service_role', 'anon');
```

The `rows_hint` query above is executed by the disposable PostgreSQL 15/17
verification job. It deliberately uses `CASE`: `FILTER` applies to aggregate
calls, not to a scalar subquery.

**Record the server version and ICU build.** They are owner-provided inputs:
the parity gate ran against PostgreSQL 15.20 and 17.12 with ICU collation
version 153.128, and a materially different build is a reason to re-run the
gate before applying, not a reason to skip it.

## 2. Locks and rewrites

Each `ALTER TABLE … ADD COLUMN … GENERATED … STORED` takes **`ACCESS
EXCLUSIVE`** on that table and **rewrites it**. While it runs, that table
cannot be read or written — selects queue too.

| Table | Statements | Rewrites | Notes |
| --- | --- | --- | --- |
| `expenses` | one `ALTER TABLE` with three `ADD COLUMN`s | once | the only large table; the three columns are deliberately in one statement so the rewrite happens once instead of three times |
| `merchants` | one | once | small |
| `categories` | one | once | small; includes the NULL-user template rows |
| `receipts` | one | once | medium |

Benchmarked cost on synthetic data (SEARCH-02B.2B): ~0.4 ms per expense row
for the three columns — about 35–40 s for 100,000 expenses on a CI runner.
**That number does not predict your database.** Hardware, concurrent load,
`shared_buffers`, WAL settings and row width all change it. Use the preflight
row counts and treat the synthetic figure as an order of magnitude only.

## 3. Transaction boundaries and session policy

Apply the file **in one transaction** (the Supabase CLI does this), so a
failure at any point leaves the database exactly as it was.

The file sets three session GUCs, deliberately with `SET` rather than
`SET LOCAL`: `SET LOCAL` is silently ineffective outside a transaction block,
and a safety policy that can silently not apply is worse than none.

| Setting | Value | Why |
| --- | --- | --- |
| `standard_conforming_strings` | `on` | the regex patterns are plain single-quoted literals whose backslashes must reach the regex engine verbatim |
| `lock_timeout` | `5s` | bounded lock acquisition: if application traffic holds a conflicting lock, the migration fails fast instead of queueing and blocking every reader behind it |
| `statement_timeout` | `15min` | bounds the rewrite; at the benchmarked throughput this covers a table an order of magnitude larger than 100,000 rows while still guaranteeing the migration cannot hang indefinitely |

The file resets `statement_timeout` and `lock_timeout` at the end so they do
not leak into later migrations in the same session.

`statement_timeout` is **per statement**, not a bound for the whole migration
transaction. Each table rewrite receives its own 15-minute budget. The
transaction can therefore run longer than 15 minutes in total, and every
`ACCESS EXCLUSIVE` lock acquired by a successful statement is retained until
the surrounding transaction commits or rolls back. `lock_timeout` bounds each
lock acquisition; it does not release locks already acquired by earlier
statements.

### On timeout or failure

- **`lock_timeout` fires** → `ERROR: canceling statement due to lock timeout`.
  The transaction aborts, nothing is added, the database is untouched. Retry in
  a quieter window. CI exercises exactly this: a second session holds a
  conflicting lock, the `ALTER` fails fast, and the verification then confirms
  no partial column was left behind.
- **`statement_timeout` fires** → the same, mid-rewrite: the partial new heap
  is discarded by the rollback. Expect disk space to be reclaimed by
  autovacuum, not instantly.
- **Any other error** → the whole file rolls back. Re-applying is safe; the
  function is created with `CREATE FUNCTION`, not `CREATE OR REPLACE`, so a
  partial success followed by a retry fails loudly instead of silently
  replacing a normalizer that stored columns already depend on.

## 4. Disk, WAL and maintenance

- All four rewritten heaps coexist with their originals until the **single
  transaction** commits. Free-space planning must therefore cover the
  **combined size of every rewritten table**, plus the generated-column
  growth and operational margin — not merely the largest table.
- WAL volume is roughly the combined size of all rewritten tables (plus the added
  columns, ~94 % of the source text size, about a fifth of the `expenses`
  table including overhead). Check WAL archiving/replication headroom if
  either is configured.
- The rewrite leaves fresh, densely packed heaps; planner statistics for the
  new columns do not exist until analyzed. Run `ANALYZE` afterwards
  (step 6).

## 5. Recommended window

A short, announced maintenance window with writes paused:

1. Run the preflight queries and record the output.
2. Confirm free space comfortably exceeds the combined rewritten-table size,
   generated-column growth and expected WAL/replication backlog.
3. Apply during low traffic; expect the `expenses` table to be unavailable for
   the rewrite's duration.
4. If `lock_timeout` fires, stop and retry later rather than removing the
   bound.

## 6. Post-migration verification

```sql
-- The six columns exist, generated, with the expected expressions.
select attrelid::regclass::text as table_name, attname,
       pg_get_expr(adbin, adrelid) as expression
  from pg_attribute join pg_attrdef on adrelid = attrelid and adnum = attnum
 where attgenerated = 's'
   and attrelid in ('public.expenses'::regclass, 'public.merchants'::regclass,
                    'public.categories'::regclass, 'public.receipts'::regclass)
 order by 1, 2;

-- The function's properties and privileges.
select proname, provolatile, proisstrict, prosecdef, proparallel, proconfig,
       array_to_string(proacl, ' ') as acl
  from pg_proc where proname = 'search_normalize_v1';

-- Nothing unnormalized is left behind: these must all be 0.
select count(*) from public.expenses where description_norm is null;
select count(*) from public.expenses where raw_name is not null and raw_name_norm is null;
select count(*) from public.expenses where note is not null and note_norm is null;
select count(*) from public.merchants where name_norm is null;
select count(*) from public.categories where name_norm is null;
select count(*) from public.receipts where merchant_label is not null and merchant_label_norm is null;

-- Spot-check against the app's own expectation for a known row.
select description, description_norm from public.expenses limit 5;

analyze public.expenses;
analyze public.merchants;
analyze public.categories;
analyze public.receipts;
```

### Effective function privileges

Supabase-style environments may install explicit default `EXECUTE` grants for
`anon`, `authenticated` and `service_role`. Such a named-role grant survives
`REVOKE ... FROM PUBLIC`. Inspect effective privileges, not only `proacl` text:

```sql
select role_name,
       has_function_privilege(role_name,
         'public.search_normalize_v1(text)', 'EXECUTE') as normalizer,
       has_function_privilege(role_name,
         'public.search_purchases_v1(text,integer,jsonb)', 'EXECUTE') as search_rpc
from unnest(array['anon','authenticated','service_role']) role_name;
```

After SEARCH-02C, the expected result is: normalizer — `authenticated` and
`service_role`; search RPC — `authenticated` only. The RPC migration revokes
the possible explicit `anon` grant on the normalizer without changing its two
required writer grants.

## 7. Rollback

```sql
-- 0. Disable all-history search in the client/configuration first. Month
--    search remains available. Then remove the dependent read API.
drop function public.search_purchases_v1(text, integer, jsonb);

-- 1. Check what still depends on the normalizer. Expect exactly the six columns.
select a.attrelid::regclass::text as table_name, a.attname
  from pg_depend d
  join pg_attrdef ad on ad.oid = d.objid
  join pg_attribute a on a.attrelid = ad.adrelid and a.attnum = ad.adnum
 where d.refobjid = 'public.search_normalize_v1(text)'::regprocedure
   and d.classid = 'pg_attrdef'::regclass
   and not a.attisdropped;

-- 2. Drop the derived columns first. Never CASCADE: the dependency is the
--    safety net that stops the function disappearing from under them.
alter table public.expenses
  drop column description_norm,
  drop column raw_name_norm,
  drop column note_norm;
alter table public.merchants drop column name_norm;
alter table public.categories drop column name_norm;
alter table public.receipts drop column merchant_label_norm;

-- 3. Then the function.
drop function public.search_normalize_v1(text);
```

The dependent RPC must be removed before its foundation. `DROP COLUMN` is a
catalog operation — it does not rewrite the table — so
rollback is fast and **preserves every source value**: no financial field,
amount, date or frozen EUR anchor is touched at any point. CI runs this exact
procedure and then re-counts rows and sums amounts to prove it.

**What rollback means for the product:** all-history search **must be
disabled**, not degraded. It must not silently fall back to normalizing the
whole history on every request — that was measured at 20–25 s per query for
100,000 expenses, which is an outage dressed up as a feature. The retrieval
layer built in SEARCH-02C therefore has to detect the absence of its
foundation (the function and the six columns) and turn the all-history scope
off, leaving the accepted month-scoped search working.

## 8. Versioning and rebuilds

**Never change `search_normalize_v1` in place.** PostgreSQL trusts the
`IMMUTABLE` declaration: replacing the function body neither refuses nor
recomputes anything, so stored values silently stop agreeing with the
function. This was demonstrated on a live server in SEARCH-02B.2B, and
`CREATE FUNCTION` (not `CREATE OR REPLACE`) in the migration is the guard
against doing it by accident.

### A deliberate policy change → `v2`

1. Author `public.search_normalize_v2(text)` as a new generated artifact.
2. Add parallel columns (`description_norm_v2`, …) referencing it. Both
   versions coexist, so the new values can be compared against the oracle
   before anything depends on them.
3. Switch the retrieval RPC to the v2 columns in one deploy.
4. Drop the v1 columns and function.

This is the preferred path precisely because the switch is atomic from the
reader's point of view.

### A runtime change (PostgreSQL, ICU or Unicode upgrade)

The normalizer's lowercase comes from a derived table and is therefore
collation- and ICU-independent, but `normalize()` (NFKC/NFD/NFC) uses the
server's Unicode tables. After an upgrade, stored values may no longer equal
what the function now computes.

Detect it, do not assume it:

```sql
-- Any row where the stored value disagrees with a fresh computation.
select count(*) from public.expenses
 where description_norm is distinct from public.search_normalize_v1(description);
```

Run the same query per column. A non-zero count means the runtime moved and a
rebuild is required. The generator side has its own detector: Jest re-derives
the committed migration and fails if the generator's Unicode tables have
changed.

### Batched rebuild, and its two real side effects

A no-op `UPDATE` recomputes a generated column for the rows it touches, which
allows a rebuild in resumable batches with no DDL lock:

```sql
update public.expenses set description = description
 where id in (select id from public.expenses order by id limit 5000 offset :n);
```

Two consequences must be handled, not discovered:

1. **Mixed-version visibility.** While the rebuild runs, some rows hold old
   values and some new ones, so search results are inconsistent in a way the
   user cannot see. All-history search must be **disabled for the duration**,
   or the v2-column path used instead, which has no mixed state.
2. **`updated_at` triggers fire.** `expenses` and `merchants` carry
   `before update` triggers (`expenses_set_updated_at`,
   `merchants_set_updated_at`) that set `updated_at = now()`. A batched rebuild
   therefore rewrites those timestamps for every touched row. `categories` and
   `receipts` have no such trigger. If `updated_at` matters to anything
   downstream, prefer the v2-column path, which never updates a source row.

Either way, re-run the parity gate (`postgres-migration` + `postgres-parity`)
against the rebuilt database before re-enabling search.

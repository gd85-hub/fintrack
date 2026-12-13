# Scalable lexical retrieval — SEARCH-02B.2B

Architecture validation for all-history search. SEARCH-02B.2A proved that the
server-side normalizer reproduces the JavaScript oracle, and measured that
normalizing the searchable text on every request costs 0.007–0.085 ms per
value — seconds of server time per query over a real history. This
contribution answers the question that follows, with measurements from a
disposable PostgreSQL instance: **where should the normalized text live?**

Scope: a storage and retrieval design, its evidence, and a revised
implementation sequence. **No production migration, no RPC, no application or
UI change, no production database access, no new extension or index.** This
does not authorize a schema change.

## 1. Where the searchable text actually lives

The six searchable fields the oracle joins come from four tables:

| Field | Table.column | Nullability |
| --- | --- | --- |
| description | `expenses.description` | `not null default ''` |
| rawName | `expenses.raw_name` | nullable |
| merchantName | `merchants.name` | `not null` |
| merchantLabel | `receipts.merchant_label` | nullable |
| categoryName | `categories.name` | `not null` (template rows have `user_id is null`) |
| note | `expenses.note` | nullable |

Three facts from the repository shape the decision:

1. **The app already joins exactly these four tables on every expense read.**
   `lib/db/internal.ts` selects
   `…,category:categories!expenses_category_id_fkey(emoji,name,slug),merchant:merchants!expenses_merchant_id_fkey(name),receipt:receipts!expenses_receipt_id_fkey(merchant_label)`.
   A search that joins the same four tables adds no new access path and no new
   consistency surface.
2. **Reference changes are one-row edits, but re-pointing is many-row.**
   `renameMerchant`, `mergeMerchants` (which re-points `expenses.merchant_id`),
   `deleteCategory` (which re-points expenses to the account's personal
   `uncategorized` row) and `deleteMerchant` already exist. AGENTS.md forbids a
   client transaction across such multi-row saves; they use explicit
   compensating cleanup.
3. **Ownership is per row.** `expenses`, `merchants`, `receipts` carry
   `user_id not null` with `for all using (user_id = auth.uid())`;
   `categories` additionally exposes NULL-user template rows for registration.

## 2. Approach A — stored normalization on the source tables (recommended)

Six `STORED` generated columns, one per searchable field, each depending only
on its own row:

```sql
-- SEARCH-02B.2C will author this as a migration; it is not applied here.
alter table expenses
  add column description_norm text generated always as (search_normalize_v1(description)) stored,
  add column raw_name_norm    text generated always as (search_normalize_v1(raw_name)) stored,
  add column note_norm        text generated always as (search_normalize_v1(note)) stored;

alter table merchants
  add column name_norm text generated always as (search_normalize_v1(name)) stored;

alter table categories
  add column name_norm text generated always as (search_normalize_v1(name)) stored;

alter table receipts
  add column merchant_label_norm text generated always as (search_normalize_v1(merchant_label)) stored;
```

That is the smallest viable set: one column per field, no new table, no
cross-table expression (PostgreSQL forbids one anyway), and no trigger.

Search then reads the same join the app already uses, with the normalization
already done:

```sql
concat_ws(' ',
  nullif(e.description_norm, ''),
  nullif(e.raw_name_norm, ''),
  nullif(m.name_norm, ''),
  nullif(r.merchant_label_norm, ''),
  nullif(c.name_norm, ''),
  nullif(e.note_norm, '')
)
```

Field order is the oracle's own (`MATCHING_FIELDS`), per-field normalization is
preserved, and `search_normalize` is `STRICT`, so a NULL source stays NULL and
`concat_ws` drops it — which is exactly what the oracle's
`filter(Boolean)` does.

### Freshness, without any synchronization code

| Change | Effect |
| --- | --- |
| Expense description, raw name or note edited | PostgreSQL recomputes that row's generated columns on `UPDATE`. Nothing else runs. |
| Merchant renamed | One row's `name_norm` changes. Every expense that joins to it sees the new value on the next search. **No expense row is rewritten.** |
| Category renamed | Same, one row. |
| Receipt `merchant_label` changed | Same, one row — and it is reflected in subsequent searches. |
| Merchant deleted | `expenses.merchant_id` becomes NULL (`on delete set null`), the join yields no merchant name, and the field drops out of `concat_ws`. No stale text can survive. |
| Category deleted | The existing flow re-points expenses to the personal `uncategorized` row first; the join then resolves to that row's `name_norm`. |
| Merchants merged | `expenses.merchant_id` is re-pointed; the join resolves to the target's `name_norm`. |

Every one of those is free of extra maintenance **because the normalized value
lives next to its source**. Nothing can go stale, because nothing is copied.

### Security

No new table, so no new RLS policy, no new ownership invariant and no new way
to leak another account's rows: a generated column is subject to the same
policies as the row it belongs to. The future RPC still filters by
`user_id = auth.uid()` explicitly in addition to RLS.

## 3. Approach B — per-expense search projection (rejected)

One denormalized row per expense (`expense_search(expense_id, user_id,
searchable)`), maintained by triggers.

What it would require:

- Triggers on `expenses` (insert, update of description/raw_name/note or of
  `merchant_id`/`category_id`/`receipt_id`, delete), on `merchants` (update of
  `name`), on `categories` (update of `name`) and on `receipts` (update of
  `merchant_label`) — four tables, seven events.
- A new table with its own RLS policy and ownership guarantee.
- A backfill job for existing accounts.
- Fan-out writes on every reference rename, and on the existing re-pointing
  operations (`mergeMerchants`, `deleteCategory`, `deleteMerchant`) which
  AGENTS.md explicitly runs **without a transaction**, using compensating
  cleanup. A projection row missed by one of those paths produces a silently
  wrong "nothing found" — the worst failure mode a search can have, because the
  user cannot tell it from an empty history.

It buys a single-table scan and no join. The benchmark below quantifies that
benefit and the fan-out it costs.

## 4. Benchmark method

`scripts/search-retrieval-bench.mjs`, run by the `postgres-retrieval-bench` CI
job against `postgres:15` and `postgres:17` service containers. Everything is
synthetic: a `bench` schema, dropped and rebuilt per run, in a disposable
database the harness refuses to point anywhere else.

Three storage shapes over the same rows:

- **read** — `search_normalize()` on all six fields at query time (the
  SEARCH-02B.2A baseline);
- **stored** — approach A's generated columns;
- **projection** — approach B's single denormalized row per expense.

Datasets of 1,000 / 10,000 / 50,000 / 100,000 expenses, deterministically
generated: four accounts (one searched, three as isolation noise), repeated
merchant and category names, ~80 % receipt-backed expenses of about seven line
items each with one in fifty deliberately split across two dates, a fifth
manual, nulls and empty strings in every optional field, four currencies,
dates across three years, long notes on a tenth of rows, and planted tokens
with known selectivity.

Queries: no-match, rare match, common match, two-token AND, each with
`strpos(…) > 0` per token (a literal substring primitive — no wildcards, no
pattern escaping), plus a representative **purchase-group selection and full
hydration** query so the measurement is not limited to an isolated predicate.
Timings are server-side milliseconds from `clock_timestamp()`, repeated within
one job; `EXPLAIN (ANALYZE, BUFFERS)` is captured at the largest size.

Absolute numbers belong to one runner. **No comparison between PostgreSQL
major versions is drawn from them**, and only ratios measured inside one run
are used.


### Provenance of the numbers below

The brief permits temporary branches for disposable-PostgreSQL experiments, so
the evidence comes from CI runs on `ci/retrieval-bench-probe` (since deleted):

| Run | What it produced |
| --- | --- |
| [47089125749](https://github.com/gd85-hub/fintrack/actions/runs/47089125749) | the 1,000 / 10,000 / 50,000 / 100,000 datasets, all query, storage, write and plan measurements, on PostgreSQL 15 and 17 |
| [47092683590](https://github.com/gd85-hub/fintrack/actions/runs/47092683590) | the generated-column versioning demonstration (§10) |

To reproduce on `main`: run the CI workflow with `retrieval_bench: true` (and
`bench_sizes` if smaller datasets are enough), or locally against a disposable
database with `node scripts/search-retrieval-bench.mjs`.

## 5. Evidence: query cost

Server-side milliseconds, median of three runs (read-mode: one run above
10,000 rows, which is why those cells carry no repeat statistics). Both
PostgreSQL versions were measured in the same CI run; neither is presented as
faster than the other.

### PostgreSQL 17, common-match query

| Expenses | read | stored | projection |
| --- | --- | --- | --- |
| 1,000 | 440.2 ms | 0.8 ms | 0.3 ms |
| 10,000 | 4,417 ms | 6.7 ms | 2.5 ms |
| 50,000 | 22,200 ms | 36.6 ms | 15.6 ms |
| 100,000 | 20,475 ms | 41.7 ms | 22.3 ms |

### PostgreSQL 17 at 100,000 expenses, all query shapes

| Query | matched rows | read | stored | projection |
| --- | --- | --- | --- | --- |
| no-match | 0 | 20,406 ms | 42.0 ms | 13.8 ms |
| rare match | 20 | 20,427 ms | 42.2 ms | 24.0 ms |
| common match | 9,730 | 20,475 ms | 41.7 ms | 22.3 ms |
| two-token AND | 3,243 | 22,096 ms | 43.4 ms | 20.7 ms |
| purchase group + full hydration | — | 43,690 ms | 99.9 ms | 58.0 ms |

### PostgreSQL 15 at 100,000 expenses

| Query | read | stored | projection |
| --- | --- | --- | --- |
| no-match | 22,802 ms | 50.0 ms | 15.5 ms |
| common match | 22,838 ms | 50.6 ms | 24.8 ms |
| two-token AND | 25,017 ms | 51.5 ms | 24.3 ms |
| purchase group + full hydration | 49,652 ms | 113.9 ms | 68.2 ms |

**What this settles.**

- Normalizing on every read is not an option at any realistic history size:
  **20–25 seconds** for one query over 100,000 expenses, and 44–50 seconds
  once the matched purchase groups are hydrated. SEARCH-02B.2A's warning is
  confirmed with a full query, not an isolated function call.
- Precomputation removes the problem outright: **432–663× faster** on every
  query shape, on both versions. A full-history search lands at **42–52 ms**,
  and **100–114 ms** including purchase-group hydration — without any index.
- The projection is about **2× faster than stored columns** (14–25 ms versus
  42–52 ms), because it scans one table instead of joining four. Both are far
  inside a usable budget.
- Selectivity barely matters: a no-match query costs the same as one matching
  9,730 rows, because every candidate row is scanned either way. That is the
  property an index would change, and the reason no index is needed yet.

Two measurements are less regular than the row counts suggest: read-mode at
50,000 came out slower than at 100,000, and stored-mode grew only 14 % between
those sizes. Plans were captured only at the largest size, so the cause is not
established; both anomalies are inside the read-mode single-sample range and
neither affects the ratios above.

## 6. Evidence: storage

| Expenses | expenses table | stored normalization | reference tables | projection table |
| --- | --- | --- | --- | --- |
| 1,000 | 0.42 MB | +0.06 MB | +0.01 MB | 0.25 MB |
| 10,000 | 3.40 MB | +0.61 MB | +0.03 MB | 2.09 MB |
| 50,000 | 16.21 MB | +3.07 MB | +0.12 MB | 10.23 MB |
| 100,000 | 32.19 MB | +6.14 MB | +0.23 MB | 20.38 MB |

Stored normalization adds **94 % of the source text size** (the normalized form
is slightly shorter than the original), which is **~20 % of the expenses table**
including row overhead and indexes. The projection table costs **20.4 MB at
100,000 expenses — about 63 % of the expenses table** — because it repeats the
merchant, category and label text for every line item of every receipt.

Measured as `pg_total_relation_size` for tables and as the sum of
`pg_column_size` over the normalized columns for payload.

## 7. Evidence: write, migration and maintenance cost

PostgreSQL 17 / PostgreSQL 15, at 100,000 expenses:

| Operation | Without stored columns | With stored columns | Projection |
| --- | --- | --- | --- |
| Insert 1,000 expenses | 4.7 / 4.8 ms | 351.6 / 396.4 ms | — |
| Update 1,000 descriptions | 18.4 / 22.3 ms | 145.7 / 162.7 ms | — |
| Rename one merchant (598 expenses reference it) | — | **0.6 / 0.7 ms** | 27.2 / 31.4 ms |
| Rename one category (3,174 expenses reference it) | — | **0.6 / 0.7 ms** | 44.7 / 53.2 ms |
| Change one receipt label | — | **0.6 / 0.7 ms** | — |
| Add the three expense columns (migration) | — | **34.5 / 38.4 s**, `ACCESS EXCLUSIVE` | — |
| Rebuild the whole projection | — | — | 105 ms |

**What this settles.**

- The write-path cost is real but small in absolute terms: **0.35–0.40 ms
  per inserted expense** (three fields normalized) and ~0.15 ms per updated
  row. A receipt of twelve line items pays about 4–5 ms once. Accepted, as the brief
  allows, because it buys a 432–663× read improvement.
- **A reference rename is O(1) with stored columns and O(referencing rows) with
  a projection** — 0.6 ms versus 27–53 ms here, and the fan-out grows with
  history (598 expenses for one merchant, 3,174 for one category at this size).
- **The migration is a full table rewrite**: 34.5–38.4 s under
  `ACCESS EXCLUSIVE` for 100,000 expenses, during which that table is
  unavailable. That is the single largest operational risk in this design and
  it belongs in SEARCH-02B.2C's rollout plan, measured per table.
- The projection's own rebuild is cheap (105 ms), so approach B's cost is not
  speed — it is the synchronization machinery and its failure modes (§3).

## 8. Query plans, and why no index is proposed

`EXPLAIN (ANALYZE, BUFFERS)` at 100,000 expenses, common-match:

- **read** — `Seq Scan on expenses` → two hash left joins → a filter that calls
  `search_normalize` six times per surviving row:
  `Filter: (strpos(concat_ws(' ', NULLIF(search_normalize(e.description), ''), …)) > 0)`,
  `Rows Removed by Filter: 72342`, `Buffers: shared hit=3668`. The scan is
  cheap; the per-row function calls are the entire cost.
- **stored** — the same scan and joins, with the predicate moved into the join
  filter over precomputed columns: `Buffers: shared hit=3633`, no function
  call anywhere in the plan.
- **projection** — `Seq Scan on p_100000` with
  `Filter: (strpos(searchable, 'mlijeko') > 0)` hashed against a scan of
  `expenses`: `Buffers: shared hit=5817`, more buffers for fewer milliseconds.

All three are sequential scans, as expected: a substring predicate is not
indexable without trigrams. **No index is proposed**, and the evidence supports
that choice:

- the scan over precomputed text already answers a full-history query in
  42–52 ms at 100,000 expenses, and selectivity does not change the cost, so an
  index would only help a much larger history;
- `pg_trgm` is an extension, needs its own approval, adds write cost and index
  storage, and cannot be justified by these numbers;
- the account filter (`user_id = auth.uid()`) already restricts the scan, and
  `expenses_user_date_idx` exists for the date-scoped paths.

If a future history makes 50 ms unacceptable, that is a separate, measured
decision — not a prerequisite for this architecture.

## 9. Recommendation

**Approach A: stored normalization on the four source tables.** Six `STORED`
generated columns, the exact set in §2, with a versioned normalizer.

The reasoning, in the order the evidence supports it:

1. **It removes the problem.** 432–663× faster than read-time normalization on
   every query shape and both server versions; 42–52 ms for a full-history
   search, 100–114 ms with purchase-group hydration.
2. **It needs no synchronization at all.** No trigger, no backfill job, no
   invalidation rule, nothing to forget on one of the existing write paths —
   because the normalized value never leaves the row that owns it. The
   projection's 2× read advantage buys seven trigger events across four tables,
   a new RLS surface, and a failure mode (a stale row) that is invisible to the
   user: an empty result is indistinguishable from an empty history.
3. **A reference rename stays O(1)** — 0.6 ms regardless of how many expenses
   reference it, against 27–53 ms and growing for the projection. The repository
   already has three many-row re-pointing operations (`mergeMerchants`,
   `deleteCategory`, `deleteMerchant`) that AGENTS.md runs without a
   transaction; approach A requires no coordination with any of them.
4. **It costs about a fifth of the expenses table** in storage against the
   projection's two thirds.
5. **It changes no read path.** The search query is the join the app already
   performs for every expense (§1).

The accepted costs, both measured: 0.35–0.40 ms per inserted expense on the write
path, and a one-time 34.5–38.4 s `ACCESS EXCLUSIVE` rewrite per migrated table.

The projection is not rejected on performance — it is rejected because it
trades a correctness surface for milliseconds the product does not need.
## 10. Data integrity and maintenance

### Backfill for existing accounts

`ALTER TABLE … ADD COLUMN … GENERATED ALWAYS AS (…) STORED` computes the value
for every existing row as part of the statement. There is **no separate
backfill job and no window in which the column is empty** — but the statement
takes `ACCESS EXCLUSIVE` and rewrites the table, so reads and writes to it
block for the duration measured in §7. Approach B, by contrast, needs an
explicit backfill plus a plan for rows written while it runs.

### Consistency on writes

Automatic, and the server guarantees it: a generated column cannot be written
directly, so no code path can set it wrong, and every `INSERT`/`UPDATE`
recomputes it. There is no trigger to forget and no client responsibility.

### Deleted and renamed related records

Covered by the existing foreign keys and flows (§2). The only operation that
needs a thought is a **merchant merge**, which re-points
`expenses.merchant_id` across many rows with no transaction: with approach A
the search text follows the pointer automatically, so a partially completed
merge yields *consistent-with-the-data* search results rather than stale text.

### Normalizer versioning — the one real maintenance requirement

**A stored generated column is not refreshed when the function it calls
changes.** PostgreSQL trusts the `IMMUTABLE` declaration. This was demonstrated
on the live server rather than asserted:

| Step | Stored values |
| --- | --- |
| Two rows inserted, column generated by `demo_norm` | `["abc","def"]` |
| `create or replace function demo_norm` with changed behaviour | `["abc","def"]` — **unchanged**, while recomputing on read would give `["abc!","def!"]` |
| `update … set source = source where id = 1` | `["abc!","def"]` — only the touched row refreshed |

Three facts follow, and all three matter:

1. **The replacement is allowed and silent.** PostgreSQL did not refuse to
   replace a function that a stored generated column depends on, and did not
   recompute anything. From that moment the column disagrees with the function,
   and nothing in the database says so.
2. **A no-op `UPDATE` recomputes the column** for the rows it touches, so a
   rebuild can run in resumable batches with no DDL lock and no table rewrite.
3. Therefore the function must be **versioned by name** — `search_normalize_v1`
   — and never replaced in place once a column depends on it.

A behaviour change (an ICU or Unicode upgrade that moves the data, or a policy
change) is then handled one of two ways:

- *Batched rebuild, no lock*: replace the function body, then
  `UPDATE table SET source = source` over ranges of the primary key. Cheap per
  batch, resumable, and the parity gate can verify slices as they land.
- *Versioned switch*: add columns referencing `search_normalize_v2`, repoint the
  RPC, then drop the v1 columns. Two rewrites, but old and new values coexist,
  so the switch is verifiable before anything is dropped.

The parity gate must run against **the version the columns actually use**, which
is why SEARCH-02B.2C should author the function with its version in the name and
pin the corpus to it.

### Rollback

Dropping the six columns is a catalog operation (`DROP COLUMN` does not rewrite
the table), and nothing in the rollback path touches source data: the original
columns are never modified, and no money, date or frozen EUR anchor is involved
anywhere in this design.

**Correction to the first version of this report, which said the RPC would
"fall back to read-time normalization".** It must not. Normalizing the whole
history per request was measured at 20–25 s for one query over 100,000
expenses — an outage dressed up as a feature. If the foundation is absent (the
function or the six columns), all-history search must be **disabled**, leaving
the accepted month-scoped search working. SEARCH-02C therefore has to detect
its foundation and switch the scope off, not degrade into a scan.

### RLS and account isolation

Unchanged. No new table, no new policy, no `SECURITY DEFINER`. The future RPC
keeps `SECURITY INVOKER`, a pinned `search_path`, an explicit
`user_id = auth.uid()` filter in addition to RLS, and `REVOKE ALL … FROM
PUBLIC` with `EXECUTE` granted only to `authenticated`.

## 11. Parity gate: closing an attribution hole

SEARCH-02B.2A excused a cross-runtime difference when *any* code point in the
input had *any* differing server primitive. Reviewed as instructed, that is too
weak: a known-divergent code point anywhere in a string could excuse a genuine
SQL regression elsewhere in the same string, because co-occurrence was treated
as explanation.

The gate now requires **two independent conditions** before a difference may
be attributed to the runtime:

1. a server primitive (`normalize` NFKC/NFD, `lower`, or context-sensitive
   `lower` where the collation proves context-aware) genuinely differs for a
   code point involved in that input, **and**
2. the SQL composition is proven to be the intended one for that input: the
   harness re-runs the pipeline with every *composition* step in JavaScript and
   every *data-driven* step taken from the server, and requires the result to
   equal what the server's function returned.

If (2) fails, the difference is the candidate's fault whatever else the string
contains. The two gates are complementary and neither is sufficient alone:

- the JavaScript gate (oracle versus candidate model, 1,112,064 code points and
  16,176 contextual probes) catches an error in the derived classes or in the
  composition itself, because both sides there use the oracle as reference;
- the PostgreSQL gate catches a divergence between the SQL and that same
  intended composition.

A new test asserts that the staged composition reproduces the whole pipeline
for every corpus fixture and every contextual probe, so the proof in (2) cannot
quietly stop meaning anything.

The allowlist was not widened, no expectation was regenerated, and the
61-fixture corpus remains a strict gate with zero tolerance.

## 12. Remaining limitations

1. **The deployed PostgreSQL version and ICU build are still unknown** and are
   owner-provided inputs; no production access was attempted. Everything here
   is measured on PostgreSQL 15.20 and 17.12 with libc `en_US.utf8` and an
   available `und-x-icu`. Deployment verification remains a prerequisite.
2. **Absolute timings are runner-specific.** Only within-run ratios are used,
   and no version comparison is drawn.
3. **Synthetic data is not user data.** Distribution of description lengths,
   token frequencies and receipt sizes is modelled, not sampled; the row counts
   are what a long history would look like, not what any account holds today.
4. **No index was measured**, by instruction. If a future scale makes the
   stored-column scan too slow, that is a separate, evidence-led decision
   (`pg_trgm` remains deferred backlog work and needs its own approval).
5. **Keyset pagination is still not snapshot-consistent**; unchanged from
   SEARCH-02A, and the RPC contract must not claim otherwise.
6. The benchmark measures a single connection with the container's default
   `shared_buffers`/`work_mem`; concurrency effects are out of scope.

## 13. Proposed sequence of contributions

Unchanged in shape from the brief, with the storage step made explicit by the
evidence above:

| Contribution | Content |
| --- | --- |
| **SEARCH-02B.2C** | `search_normalize_v1` plus the six stored generated columns, authored as a migration and **not applied**. Parity corpus pinned to the versioned function; rebuild and rollback procedures documented with the migration; lock window stated from §7. |
| **SEARCH-02C** | Read-only retrieval RPC: `SECURITY INVOKER`, explicit account filter, pinned `search_path`, revoke/grant, AND-token `strpos` matching over the stored columns, keyset pagination by day-qualified purchase group, honest "no results" and result counts. |
| **SEARCH-02D** | Typed client wrapper in `lib/db/`, request-ownership lifecycle alongside the existing `loadExpenses` owner, no UI change. |
| **SEARCH-02E** | Home integration: scope switch between month and all history, reusing the accepted result model and presentation keys. |
| **SEARCH-02F** | Live Web/Android verification, deployment checklist, and the owner-provided PostgreSQL/ICU confirmation. |

Applying the migration to a deployed database was a separate owner decision;
it was taken and executed on 2026-12-13 (SEARCH-02F.2D). The scope table row
above describes what SEARCH-02B.2C delivered at authoring time.

SEARCH-02C's accepted concrete transport contract, cursor, ACL and rollback
order are documented in [`search-historical-rpc.md`](./search-historical-rpc.md).
It returns one bounded JSONB envelope so PostgREST cannot truncate positions
inside a selected purchase; page counts are deliberately page-local rather
than an expensive claim about the whole history.

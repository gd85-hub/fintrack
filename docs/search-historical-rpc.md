# Historical purchase search RPC — contract (SEARCH-02C)

Owner and client-implementation reference for
`supabase/migrations/20261203010000_search_purchases_v1.sql`.

## Status

The migration is committed code, is exercised in disposable PostgreSQL 15 and
17 by CI, and was **applied to the deployed project on 2026-12-13**
(SEARCH-02F.2D): the contract below — signature, bounds, envelope, ACL and
account isolation — was re-verified there against real data. The client
wrapper, scope switch and Home integration remain SEARCH-02D/02E, and the
`HISTORICAL_SEARCH_UI` gate stays `false` until the live Web/Android acceptance
in [`search-activation-acceptance.md`](./search-activation-acceptance.md)
passes.

The RPC depends on `20261203000000_search_normalization_v1.sql`. Absence of
either `public.search_purchases_v1` or its normalization foundation means that
all-history scope is unavailable; the client must keep accepted month search
working and must not fall back to normalizing history at read time.
Every invocation also verifies that the versioned function and all six STORED
columns still exist; catalog drift fails explicitly as “Historical search
foundation is unavailable.” SEARCH-02D must treat a missing RPC or this error
as an unavailable scope, not as an empty result.

## Call

```sql
public.search_purchases_v1(
  p_query text,
  p_page_size integer default 20,
  p_cursor jsonb default null
) returns jsonb
```

Bounds are explicit:

- query: at most 512 Unicode characters and 16 normalized tokens;
- page: 1–50 complete purchases (default 20);
- response: at most 5,000 hydrated expense rows and 8 MiB serialized UTF-8.

Arguments outside those bounds, `NULL` query/page size, and malformed or
incomplete cursors fail with an error. Limits never truncate a query or a
purchase. Blank, whitespace-only and punctuation-only queries return the
empty envelope without scanning historical rows.

## Response

The function returns one JSONB value, so PostgREST's row cap cannot split the
expense rows of a selected purchase:

```json
{
  "purchases": [
    {
      "kind": "receipt",
      "groupId": "uuid",
      "occurredOn": "2026-12-03",
      "representativeCreatedAt": "2026-12-03T10:00:00+00:00",
      "representativeExpenseId": "uuid",
      "matchingExpenseIds": ["uuid"],
      "expenses": [{ "id": "uuid", "receipt_id": "uuid" }]
    }
  ],
  "purchaseCount": 1,
  "expenseCount": 3,
  "matchingExpenseCount": 1,
  "hasMore": false,
  "nextCursor": null
}
```

Each expense object contains the snake-case fields expected by
`ExpenseQueryRow`/`mapExpense`, including nullable `category`, `merchant` and
`receipt` relation objects. It does not expose `user_id` or generated search
columns. Counts describe only the current page; they are not global history
counts.

## Matching

The query is normalized once through `public.search_normalize_v1`. Searchable
text is assembled in the JavaScript oracle's order:

1. expense description;
2. raw receipt-item name;
3. owned merchant name;
4. owned receipt merchant label;
5. owned or system-template category name;
6. expense note.

Empty normalized fields are omitted with `concat_ws`. Every token uses literal
`strpos`; all tokens must occur in the same persisted expense, although they
may occur in different fields of that expense. Tokens never combine across
positions. There is no FTS, wildcard `ILIKE`, trigram or ranking. Category
names remain raw-only until BUG-5 has a provenance-safe solution.

## Purchase identity, hydration and order

- Receipt purchase: `(occurred_on, 'receipt', receipt_id)`.
- Manual purchase: `(occurred_on, 'expense', expense_id)`.

A receipt spanning dates is therefore multiple independently addressable
groups. Match ids select groups; the RPC then hydrates **all** persisted
expenses owned by the account in each returned group, including nonmatching
positions. Within a purchase, expenses remain `created_at DESC, id DESC`.

The group's ordering representative is the first row of the complete group in
that order, not the first match. Total group order and keyset are:

```text
occurred_on DESC,
representative_created_at DESC,
representative_expense_id DESC
```

The UUID tie-breaker makes the order total. The cursor additionally repeats
`kind` and `groupId` so the transport preserves complete identity:

```json
{
  "occurredOn": "YYYY-MM-DD",
  "representativeCreatedAt": "timestamptz",
  "representativeExpenseId": "uuid",
  "kind": "receipt|expense",
  "groupId": "uuid"
}
```

The RPC fetches one extra group to determine `hasMore`, hydrates only the
actual page, and returns `nextCursor` only when another page existed at read
time. Offset pagination is not used. On a stable dataset, progression has no
duplicate or omitted groups. Separate calls are **not a transaction
snapshot**: concurrent inserts, edits or deletes can move/remove future groups
or add rows before the cursor; the client must not claim snapshot consistency.

## Authorization

The function is `STABLE`, `SECURITY INVOKER`, has a pinned
`search_path = pg_catalog, pg_temp`, contains no dynamic SQL and accepts no
account id. `auth.uid()` is authoritative; missing identity is rejected.

Every matching and hydration read repeats `expenses.user_id = auth.uid()` in
addition to existing RLS. Merchant and receipt joins require the same owner;
categories allow the current account or NULL-user system templates. Invisible
or missing relations produce nullable relation objects rather than dropping
the owned expense.

Effective application ACL after the migration:

| Role | `search_normalize_v1` | `search_purchases_v1` |
| --- | --- | --- |
| `anon` | no | no |
| `authenticated` | yes (generated-column writes) | yes |
| `service_role` | yes (generated-column writes) | no |

The migration explicitly revokes named roles because a Supabase-style default
grant can survive a `PUBLIC` revoke. Database ownership/admin privileges remain
outside the application-role contract.

## Verification and rollback

`scripts/search-rpc-verify.mjs` runs the committed migration and RPC under
actual non-superuser roles with RLS enabled. It compares the matching corpus
with the JavaScript oracle, tests complete hydration/keysets/ACL/error cases,
and records real 5,000-row response size plus `EXPLAIN ANALYZE` output for
common/no-match calls. Measurements are synthetic runner evidence, not a
production latency prediction.

Rollback order is mandatory:

1. disable all-history scope;
2. drop `search_purchases_v1`;
3. drop the six stored columns;
4. drop `search_normalize_v1`.

Never use `CASCADE`, and never replace the missing foundation with per-request
normalization. See `docs/search-normalization-migration.md` for the full owner
runbook.

# Historical search — activation acceptance checklist (SEARCH-02F.3)

Owner-facing manual acceptance for turning on all-history Home search.
Everything the database must provide is already verified (SEARCH-02F.2D); what
this checklist covers is the client on **live Web and live Android**, which
cannot be exercised from an agent session: signing in requires the owner's own
credentials against the deployed Supabase project.

Mark each row `PASS` / `FAIL` with the platform and build. A `FAIL` on any row
in §2–§3 blocks release.

## 1. Preconditions

| | |
| --- | --- |
| Both search migrations applied to the deployed project | **yes** — verified 2026-12-13, see `HANDOFF.md` |
| `HISTORICAL_SEARCH_UI` in the checked-out build | must be `true` (`lib/features.ts`); the committed value stays `false` until this checklist passes |
| Account | the owner's main account (≈1 520 expenses, 2016-09-15 … 2026-12-09) |
| Web | `npm run web`, or an EAS Hosting preview of the same commit |
| Android | dev client / preview APK of the same commit |

Run the same rows on both platforms. Web must be checked at phone width (bottom
tabs) and wide width (sidebar), because the navigation chrome differs there.

## 2. Functional rows

Reference numbers were measured directly against production on 2026-12-13 by
calling `search_purchases_v1` under the account's own identity, at the client's
default page size of 20. They are exact: a different count means the client is
filtering, dropping or re-grouping rows.

| # | Step | Expected |
| --- | --- | --- |
| 2.1 | Type `hleb`, leave scope on **Месяц** | Month-local SEARCH-01 behaviour, unchanged: results from the selected month only, no backend call |
| 2.2 | Switch scope to **Вся история** | Query is preserved, not retyped; brief checking/loading hint, then results |
| 2.3 | Observe the result count for `karabatak` | **16 purchases**, matching items **37**, no "load more" (single page) |
| 2.4 | Scroll the `karabatak` results | 16 distinct days from `2026-11-30` down to `2016-11-03`, spanning **2016, 2025 and 2026** — exactly one 2025 purchase (`2025-12-08`) and one 2016 purchase (`2016-11-03`); newest first |
| 2.5 | Expand one `karabatak` purchase | The complete purchase is shown — all of its items, not only the matching ones; collapsed state shows the matching-count label; the purchase total is the full receipt total, never the matched subset |
| 2.6 | Search `hleb` in all history | First page **20 purchases**, "load more" offered |
| 2.7 | Press load more | **8 more purchases** (28 total), button disappears, **no duplicated purchase** between pages, oldest becomes `2026-08-24` |
| 2.8 | Search `zzzqqq` in all history | Empty state with the history subtitle and a working "clear search" button — **not** a month-search zero count |
| 2.9 | Clear the search | Scope returns to **Месяц**, the ordinary month feed is restored, expansions reset |
| 2.10 | Search `google` in all history | **8 purchases**; the `2026-09-02` one carries the KZT row with no frozen EUR anchor and must show the honest "amount unavailable / partial" treatment, never `0` and never a silent month-FX recomputation |
| 2.11 | Switch the home display currency (Settings → «Валюты», `/(app)/manage-currency`) and search again | Amounts re-render in the new currency without a new lexical search |
| 2.12 | Open a historical result, edit its amount, go back | The all-history result list reflects the edit without retyping the query |
| 2.13 | Delete a historical purchase (synthetic record only) | It leaves the all-history results immediately; the month feed also refreshes |
| 2.14 | Sign in on a second account and repeat 2.3 | **Zero** rows from the first account; counts are that account's own |

## 3. Degraded-path rows

| # | Step | Expected |
| --- | --- | --- |
| 3.1 | Airplane mode / offline, then search in all history | Error banner with a working **Retry**; month scope keeps working |
| 3.2 | Restore connectivity and press Retry | The same query loads; no duplicated or lost page |
| 3.3 | Offline during **load more** | Pagination error banner with Retry that resumes from the same cursor, not from page 1 |
| 3.4 | Paste a query over 512 characters | The invalid-query message, not a generic failure |

## 4. Scenarios not reachable from live production data

These have no live trigger on the current dataset, and the owner must not
create one by changing production. They are covered by the automated suites
listed beside them, which drive the same UI states through controlled local
boundaries:

| Scenario | Why unreachable live | Covered by |
| --- | --- | --- |
| Capability fallback (`search_purchases_v1` or the normalizer absent) | both are present in production, and removing them is a rollback, not a test | `lib/__tests__/homeHistoricalSearch.test.tsx`, `lib/__tests__/historicalSearchLifecycle.test.ts` |
| Missing display rates | `fx_rates` covers RSD from `2016-09-15`, the oldest expense date, so no purchase lacks an on-or-before rate | `lib/__tests__/historicalSearchDisplay.test.ts` |
| `response-too-large` / `invalid-response` | server-side bounds the current corpus never reaches | `lib/__tests__/historicalSearch.test.ts`, `lib/__tests__/historicalSearchLifecycle.test.ts` |

## 5. Verdict

Release requires every §2 and §3 row `PASS` on **both** Web and Android. Until
then `HISTORICAL_SEARCH_UI` stays `false` on `main`, and no web deploy or
tester rollout carries the feature.

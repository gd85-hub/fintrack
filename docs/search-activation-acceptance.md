# Historical search — activation acceptance checklist (SEARCH-02F.3)

Owner-facing manual acceptance for turning on all-history Home search.
Everything the database must provide is verified (SEARCH-02F.2D); this
checklist covers the client.

**Status: Web PASS (17 of 18 rows), Android PENDING.** Web was walked on
2026-12-14 against the deployed backend, on the owner's real data, in a dev
build with `HISTORICAL_SEARCH_UI = true`. Android has not been exercised at
all. Release requires both.

## 1. Preconditions

| | |
| --- | --- |
| Both search migrations applied to the deployed project | **yes** — verified 2026-12-13, see `HANDOFF.md` |
| `HISTORICAL_SEARCH_UI` in the checked-out build | must be `true` (`lib/features.ts`); the committed value stays `false` until Android passes too |
| Account | the owner's main account (1 524 expenses, 2016-09-15 … 2026-12-09) |
| Web | `npm run web`, or an EAS Hosting preview of the same commit |
| Android | dev client / preview APK of the same commit |

Run the same rows on both platforms. Web must be checked at phone width (bottom
tabs) and wide width (sidebar), because the navigation chrome differs there.
Both were checked: 646 px gives bottom tabs, 1280 px gives the left sidebar,
and search, scope control and results render correctly in both.

## 2. Functional rows

Reference numbers were measured directly against production on 2026-12-13 by
calling `search_purchases_v1` under the account's own identity, at the client's
default page size of 20. They are exact: a different count means the client is
filtering, dropping or re-grouping rows. The Web column records what the UI
actually showed on 2026-12-14.

| # | Step | Expected | Web | Android |
| --- | --- | --- | --- | --- |
| 2.1 | Type `hleb`, leave scope on **Месяц** | Month-local SEARCH-01 behaviour, unchanged: results from the selected month only, no backend call | **PASS** — «Найдена 1 покупка», MAXI 2 дек, «Совпадений: 1 из 14», full 20,38 EUR | — |
| 2.2 | Switch scope to **Вся история** | Query is preserved, not retyped; brief checking/loading hint, then results | **PASS** — query kept, hint «По всем месяцам и годам» | — |
| 2.3 | Observe the result count for `karabatak` | **16 purchases**, matching items **37**, no "load more" (single page) | **PASS** — «Загружено 16 покупок», no load-more | — |
| 2.4 | Scroll the `karabatak` results | 16 distinct days from `2026-11-30` down to `2016-11-03`, spanning **2016, 2025 and 2026** — exactly one 2025 purchase (`2025-12-08`) and one 2016 purchase (`2016-11-03`); newest first | **PASS** — all 16 days, 2025-12-08 and 2016-11-03 present, newest first | — |
| 2.5 | Expand one `karabatak` purchase | The complete purchase is shown — all of its items, not only the matching ones; collapsed state shows the matching-count label; the purchase total is the full receipt total, never the matched subset | **PASS** — 2016 LIDL purchase: header stays «Совпадений: 4 из 23 · 47,47 EUR», body pages 10 → 20 → «Показать ещё 3» | — |
| 2.6 | Search `hleb` in all history | First page **20 purchases**, "load more" offered | **PASS** | — |
| 2.7 | Press load more | **8 more purchases** (28 total), button disappears, **no duplicated purchase** between pages, oldest becomes `2026-08-24` | **PASS** — 28 purchases, 28 unique rows, zero repeats, oldest `24 августа 2026`, button gone | — |
| 2.8 | Search `zzzqqq` in all history | Empty state with the history subtitle and a working "clear search" button — **not** a month-search zero count | **PASS** — «Ничего не найдено» + «Попробуйте другое ключевое слово по всей истории.» | — |
| 2.9 | Clear the search | Scope returns to **Месяц**, the ordinary month feed is restored, expansions reset | **PASS** — December feed with day totals, scope control hidden again | — |
| 2.10 | Search `google` in all history | **8 purchases**; the `2026-09-02` one carries the KZT row with no frozen EUR anchor and must show the honest "amount unavailable / partial" treatment, never `0` and never a silent month-FX recomputation | **PASS** — 8 purchases; Google One on 2 сен shows «Недоступно» for item and purchase total, while YouTube Premium the same day shows 13,97 EUR | — |
| 2.11 | Switch the home display currency (Settings → «Валюты», `/(app)/manage-currency`) and search again | Amounts re-render in the new currency without a new lexical search | **PASS** — RSD re-render; the 2016 purchase showed 5 845,83 RSD for 47,47 EUR = **123,15 RSD/EUR, the 2016 rate**, not the current 117,75. The "no repeated lexical retrieval" half is covered by `historicalSearchHome.test.ts`: on Web the picker is a separate tab and Home re-mounts with an empty query | — |
| 2.12 | Open a historical result, edit its amount, go back | The all-history result list reflects the edit without retyping the query | **PASS** — synthetic `QA SEARCH TEST ZZTEST` 1,00 → 2,00 EUR; list showed 2,00 EUR without retyping, month total 143,57 → 144,57 EUR | — |
| 2.13 | Delete a historical purchase (synthetic record only) | It leaves the all-history results immediately; the month feed also refreshes | **PASS** — «Удалить всю покупку (1 трата)?» → «Загружено 0 покупок», month total back to 142,57 EUR; database re-check: 1 524 expenses, 0 rows matching `zztest`, December total `142.57` — no residue | — |
| 2.14 | Sign in on a second account and repeat 2.3 | **Zero** rows from the first account; counts are that account's own | **PENDING (UI)** — the second account was not signed in on Web. Server side verified 2026-12-13: under both accounts' identities the first account's 162 rows were all its own (0 foreign), the second returned 0 for the same query, result sets overlapped by 0. What is unverified is only that the client re-renders correctly after an account switch | — |

## 3. Degraded-path rows

On Web these were produced by faulting `window.fetch` to the Supabase host from
the dev build's console — a controlled local boundary, not real airplane mode.
On Android, use airplane mode.

| # | Step | Expected | Web | Android |
| --- | --- | --- | --- | --- |
| 3.1 | Airplane mode / offline, then search in all history | Error banner with a working **Retry**; month scope keeps working | **PASS** — «Не удалось выполнить поиск по истории. Повторите.» + Повторить, no stale rows; month scope still answered «Найдена 1 покупка» while the backend was unreachable | — |
| 3.2 | Restore connectivity and press Retry | The same query loads; no duplicated or lost page | **PASS** — `maslac` loaded 10 purchases, `2026-12-02` … `2016-10-01`, exactly the measured envelope. A scope switch while faulted produced the distinct capability failure («Не удалось проверить поиск по истории»), whose retry also recovered | — |
| 3.3 | Offline during **load more** | Pagination error banner with Retry that resumes from the same cursor, not from page 1 | **PASS** — «Не удалось загрузить ещё покупки. Уже загруженные результаты сохранены.», the 20 loaded stayed; retry resumed the cursor → 28, no duplicates | — |
| 3.4 | Paste a query over 512 characters | The invalid-query message, not a generic failure | **PASS** — «Этот поисковый запрос нельзя использовать.» | — |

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

Note: the capability-failure *banner* was reached live on Web after all (3.2),
because a scope switch re-probes; what stays unreachable is the deployed
foundation actually being absent.

## 5. Verdict

Release requires every §2 and §3 row `PASS` on **both** Web and Android.
Web is there apart from 2.14's UI half; **Android has not been run**, so the
verdict stays NO-GO and `HISTORICAL_SEARCH_UI` stays `false` on `main`. No web
deploy or tester rollout carries the feature until the Android column is filled
in and 2.14 is closed on a real account switch.

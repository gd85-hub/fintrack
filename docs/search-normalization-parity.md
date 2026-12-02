# Search normalization parity — SEARCH-02B.1 / SEARCH-02B.2A

Compatibility report for the server-side search normalizer.

- **SEARCH-02B.1** built the parity corpus, the deterministic Unicode tooling
  and a candidate PostgreSQL normalizer, with JavaScript-side evidence only.
- **SEARCH-02B.2A** corrects a confirmed defect in that candidate and replaces
  the "unverified" status with **actual PostgreSQL execution evidence**. It is
  the cross-runtime verification gate before any production migration.

`lib/expenseSearch.ts` is the behavioural oracle. It was not modified by either
step. **No migration, no RPC, no deployment, no production database access.**

## 1. Accepted architecture direction

Recorded here so later steps do not re-litigate it:

1. **Approach C** — a server-side read-only PostgreSQL RPC with purchase-group
   keyset pagination (from the SEARCH-02A audit).
2. **Authoring** the SQL migration is the next contribution, **SEARCH-02B.2B**.
   **Applying** it to a deployed database needs separate owner approval and
   verification.
3. **Category names stay raw-only in both scopes.** Localized aliases are
   deferred until a provenance-safe BUG-5 solution can be applied to both
   scopes at once. No localized alias appears in the corpus.

Standing constraints for the future RPC: `SECURITY INVOKER`, explicit
authenticated-account filtering in addition to RLS, pinned `search_path`,
`REVOKE ALL … FROM PUBLIC` with execution granted only to `authenticated`, no
`SECURITY DEFINER`, and no new extension or index without measured evidence.

## 2. Corrections to earlier reports

| Claim | Status |
| --- | --- |
| SEARCH-02A: "PostgreSQL regular expressions lack lookbehind" | **Wrong.** Lookbehind exists, including variable-length (`(?<=ab*)`), and is now confirmed by execution, not only by reading the documentation. |
| SEARCH-02B.1: the `Final_Sigma` context is `Cased Case_Ignorable*` | **Wrong.** See §3. Corrected and pinned by regression tests. |
| SEARCH-02B.1: "variation selectors … are neither marks nor punctuation and therefore survive" | **Wrong.** Variation selectors (U+FE00–FE0F, U+E0100–E01EF) are `Mn` — Unicode **marks** — so they follow the same Latin-base rule as any other mark: stripped after a Latin base, kept after a non-Latin one. ZWJ (U+200D) and tag characters are `Cf` format characters and are not marks; those do survive. Fixtures `variation-selector-after-latin`, `variation-selector-after-cyrillic` and `variation-selector-supplement` pin the real behaviour. |
| `FX-LATEST-01`: "descending date order makes the defect harmless" | Already corrected in SEARCH-02B.1 and unchanged here: the order is global, so a server row cap does not guarantee that each requested currency's newest row survives. Not implemented. |

## 3. The confirmed `Final_Sigma` defect and its correction

Independent review found a contextual mismatch in the SEARCH-02B.1 candidate.
It is real, and these are the counterexamples:

| Input | Oracle | SEARCH-02B.1 candidate |
| --- | --- | --- |
| U+0345 U+03A3 | U+0345 **U+03C3** | U+0345 **U+03C2** |
| U+0041 U+03A3 U+0345 | U+0061 **U+03C2** U+0345 | U+0061 **U+03C3** U+0345 |

**Cause.** The candidate spelled the Unicode `Final_Sigma` context as
`Cased Case_Ignorable*`. **268 code points are both `Cased` and
`Case_Ignorable`** — U+0345 COMBINING GREEK YPOGEGRAMMENI, the modifier letters
U+02B0…, the phonetic modifiers U+1D2C…, and others. The Unicode algorithm
tests `Case_Ignorable` **first** and skips such a character, so the character
that terminates the scan must be cased **and not** case-ignorable. A regex with
overlapping classes can instead satisfy the cased half with an ignorable
character, which mis-cases sigma in both directions.

**Correction.** A derived set difference, `casedNotCaseIgnorable`
(`Cased` minus `Case_Ignorable`, 151 ranges / 4,364 members), is now the
terminal class in both lookarounds. Nothing is hand-listed: the difference is
computed from the same two patterns the oracle's own engine evaluates.

**Regression cover.** Both counterexamples are corpus fixtures, with eight more
surrounding-context variants. A test also asserts that the *superseded*
`Cased`-only context still mis-cases **all 268** both-cased-and-ignorable code
points, so a revert fails loudly instead of silently changing search results.

A single-code-point sweep cannot see this class of defect at all, because
`Final_Sigma` depends on both neighbours. SEARCH-02B.2A therefore adds a
**deterministic multi-character probe set**: every both-cased-and-ignorable code
point and both endpoints of every derived range, each placed in eight contexts
(before/after sigma, between cased letters, after a Latin base, after a
Cyrillic base, and so on) — **16,176 probes**.

## 4. The pipeline being reproduced

`normalizeSearchText` performs, in order: NFKC → JavaScript Unicode lowercase →
`ё`→`е` → explicit non-decomposing Latin mappings → NFD → remove combining
marks **only when the preceding non-mark character is Script=Latin** → NFC →
replace Unicode punctuation/symbol runs with a space → trim and collapse
ECMAScript whitespace.

Fields are normalized **individually**, empty results are dropped, and the
survivors are joined with a single space. SEARCH-02B.2B must reproduce the join
as `concat_ws(' ', nullif(search_normalize(description), ''), …)`; normalizing
the concatenation instead would differ at field edges. The six fields and their
order are shared in code (`MATCHING_FIELDS`) so the harness cannot drift from
the oracle, and the join is **verified in SQL**, not assumed (§6).

Two transport guards belong to the caller, not to the normalizer, and are
replayed by the harness exactly as the client contract states them:

- a query that is empty or all ECMAScript whitespace returns **every** record
  (so the RPC must not be called at all), and
- a query that normalizes to empty (punctuation only) returns **no** records.

## 5. Parity strategy

**Derive, never hand-maintain.** `lib/__fixtures__/searchNormalizationSql.ts`
probes the *same* regex engine and Unicode tables the oracle uses to enumerate
the code-point ranges of `\p{Script=Latin}`, `\p{M}`, `[\p{P}\p{S}]`, `\s`,
`\p{Cased}`, `\p{Case_Ignorable}` and `Cased − Case_Ignorable`, then emits them
as PostgreSQL bracket expressions in pure ASCII. The single-character
replacement table (8 entries) and the 1,487 simple lowercase mappings are
likewise derived by sweeping the scalar range. No language-specific character
list exists anywhere in this contribution.

Two gaps a per-character `lower()` cannot close are handled explicitly:

- **U+0130** is the only code point in Unicode whose lowercase form is more
  than one code point (`i` + U+0307); a sweep confirms it, so it is one
  enumerated replacement rather than a policy.
- **Greek `Final_Sigma`** is applied as a pre-pass *before* lowercasing, using
  the derived classes from §3. After lowercasing would be wrong: an input that
  already ends in `σ` must keep `σ`.

### Candidate variants

The harness installs five variants so the questions are answered by
measurement rather than by assumption:

| Variant | Lowercase | Pre-passes | SQL bytes |
| --- | --- | --- | --- |
| `search_normalize` | `lower()`, database default collation | yes | 28,829 |
| `search_normalize_icu` | `lower(… collate "und-x-icu")` | yes | 28,926 |
| `search_normalize_icu_plain` | `lower(… collate "und-x-icu")` | **no** | 12,073 |
| `search_normalize_derived_case` | derived `translate()` table | yes | 49,029 |
| `search_normalize_tr` | `lower(… collate "tr-TR-x-icu")` | yes | 28,924 |

## 6. Evidence — actual PostgreSQL execution

Produced by `node scripts/search-parity-postgres.mjs --full-sweep` in the
dedicated CI job, against a disposable service container. No production
database, no production credentials, no service-role key, synthetic data only.

### Environment

| | PostgreSQL 15 | PostgreSQL 17 |
| --- | --- | --- |
| Server | 15.20 (Debian 15.20-1.pgdg13+1) | 17.12 (Debian 17.12-1.pgdg13+1) |
| `server_encoding` | UTF8 | UTF8 |
| `datcollate` / `datctype` | en_US.utf8 / en_US.utf8 | en_US.utf8 / en_US.utf8 |
| Locale provider | libc (`c`) | libc (`c`) |
| `und-x-icu` collation | available, collversion 153.128 | available, collversion 153.128 |
| ICU Unicode version | `icu_unicode_version()` absent before 16 | **16.0** |
| `standard_conforming_strings` | on | on |
| Client | psql 18.7 | psql 18.7 |
| Oracle runtime | Node v24.22.3, Unicode 17.0, ICU 78.3 | same |

**The deployed PostgreSQL major version is not recorded in this repository**
(`supabase/config.toml` carries no `major_version`, and no migration pins one).
These two versions are therefore a **test baseline, not proof of production
equivalence**. SEARCH-02B.2B must confirm the deployed version and ICU build
before the RPC is accepted.

### Primitives, measured one at a time

All eleven pass on both versions, which retires most of the SEARCH-02B.1 risk
list:

| Primitive | Result |
| --- | --- |
| Character-entry escape inside a bracket expression (`[A]`) | works |
| An escaped `]` inside a bracket expression does not close it | works |
| Escaped range endpoints (`[A-Z]`) | works |
| Eight-digit escapes for supplementary endpoints (`[\U0001D400-…]`) | works |
| Lookbehind | works |
| **Variable-length** lookbehind (`(?<=ab*)`) | works |
| Variable-length negative lookahead | works |
| `E''` Unicode escapes arrive as the intended code point | works |
| `standard_conforming_strings = on` | confirmed |
| `normalize()` (PostgreSQL 13+) | available |
| `strpos()` as a literal substring primitive, with `strpos(x, '') = 1` | confirmed |

The ~16 KB `Final_Sigma` regex **compiles and executes**: the first call in a
session costs 1.3–1.7 ms including regex compilation, and every later call in
that session is cached. No "regular expression is too complex" error on either
version.

### How a difference is classified

The candidate's contract is to compose PostgreSQL primitives so that they
reproduce the oracle **given the same Unicode data**. Where the server's data
itself differs — a code point its build does not know is cased, or that it
decomposes differently — no composition can fix it.

So every mismatch is attributed automatically, by asking the server for the
primitive and comparing it with Node: `normalize(chr(cp), NFKC)`,
`normalize(chr(cp), NFD)`, `lower(chr(cp))`, and — only for a collation whose
`lower()` is proven context-sensitive — `lower(chr(cp) || 'Σ')` and
`lower('Σ' || chr(cp))`. A mismatch no primitive explains is reported as
`candidate` and **fails the gate**. Nothing is excused by assertion, and a
variant that lowercases through the derived table may not appeal to the
server's case data at all.

### Results

| Comparison | PG 15 | PG 17 | Gate |
| --- | --- | --- | --- |
| Normalization corpus, 61 fixtures | `search_normalize`, `_icu`, `_icu_plain`, `_derived_case` **all match exactly** | same | strict: any difference fails |
| Multi-character contextual probes, 16,176 | 528 / 530 / 512 differences, **0 candidate** | 32 / 34 / 16 differences, **0 candidate** | attributed |
| Recent-Unicode canaries, 4 | all variants match | all variants match | informational |
| Field join in SQL (`concat_ws` of 6 normalized fields), 7 records | all records match the oracle | same | strict |
| AND-token matching via `strpos`, 33 queries | all queries return the oracle's ids, in order | same | strict |
| Full scalar sweep, 1,112,063 code points | 127 / 127 / 99 differ, **0 candidate** | 65 / 65 / 37 differ, **0 candidate** | attributed |

Counts above are, in order, `search_normalize` / `search_normalize_icu` /
`search_normalize_derived_case`. **Every gated comparison passes on both
versions.**

The differences that remain are the server's own Unicode data, each named with
its code point and primitive. On PostgreSQL 17 the contextual set reduces to
four code points: U+16EA0 and U+16EB8 (`lower` — the server does not know they
are cased), U+1CCEF and U+A7F1 (`nfkc` — the server does not decompose them).
PostgreSQL 15 adds the whole U+1E030–U+1E06D modifier-Cyrillic block (`nfkc`),
which is why its count is an order of magnitude higher: its normalization
tables are older. One further difference appears only for the ICU-pinned
variant on PG 17 — U+0295 `lower-context`, where ICU's `Cased`/`Case_Ignorable`
data disagrees with Node's about U+02E4.

### The variant without pre-passes is the only real failure

`search_normalize_icu_plain` — ICU's own context-sensitive `lower()` with no
`Final_Sigma` and no U+0130 pre-pass — produces **18 differences that the
server's Unicode data does not explain**, on both versions. They are all
`cased-then-probe-then-sigma` cases such as U+0391 U+10EC5 U+03A3, where the
oracle produces a final sigma and ICU does not.

That settles the "simpler candidate" question with evidence: **the pre-passes
are not redundant**, even on a server whose `lower()` is already
context-sensitive.

### The collation risk is real, not theoretical

`search_normalize_tr` differs from the oracle on **6 of the 61 corpus
fixtures** — ordinary Serbian, fullwidth, Roman-numeral and Turkish text —
because `lower('I')` is `ı` under a Turkish collation. The ledger names the
cause exactly: `U+0049 lower (×5)`, `U+0130 lower (×1)`.

A non-Turkish locale is therefore an assumption, not a guarantee. The pinned
`und-x-icu` variant removes the database's own locale from the result, and
`search_normalize_derived_case` removes the server's case data entirely.

### Performance

Server-side milliseconds from `clock_timestamp()` inside one `DO` block, so
process startup and transport are excluded; a trivial `psql` round trip is
27–37 ms by comparison, and SQL generation in Node takes 1–2 ms (45–89 ms for
the derived table). The table below is one PostgreSQL 17 job.

| Workload | `search_normalize` | `search_normalize_icu` | `search_normalize_derived_case` |
| --- | --- | --- | --- |
| First call in a session (regex compile) | 1.33 ms | 1.39 ms | 1.31 ms |
| 1,000 warm calls, one value | 0.33 ms total | 0.34 ms | 0.45 ms |
| Short descriptions ×1,000 | 6.96 ms (0.007 ms/row) | 7.14 ms | 51.6 ms (0.052 ms/row) |
| Short descriptions ×10,000 | 68.1 ms (0.007 ms/row) | 70.1 ms | 512 ms (0.051 ms/row) |
| Mixed multilingual ×1,000 | 9.74 ms (0.010 ms/row) | 10.4 ms | 85.4 ms (0.085 ms/row) |
| Longer notes ×1,000 (~340 characters) | 82.6 ms (0.083 ms/row) | 83.9 ms | 1,521 ms (1.52 ms/row) |

**No version-to-version comparison can be drawn from these numbers.** The two
servers run as separate CI jobs on separate shared runners, and absolute
figures move by up to ~2× between runs of the same job: short descriptions
×1,000 took 6.96 ms in the PostgreSQL 17 job above and 12.3 ms in a later run,
where the PostgreSQL 15 job of that same run measured 9.93 ms. What is stable
across every run is the **ordering and the ratio between variants**, which is
what the table is for.

Two things follow, and both matter to SEARCH-02B.2B:

1. **The derived table costs ~7× more per value** than `lower()`, because
   `translate()` scans a 1,487-character mapping per character. It is linear,
   predictable and still sub-millisecond for ordinary rows, but 1.5–2.5 ms for
   a long note.
2. **No variant is cheap enough to normalize the whole history per request.**
   At 0.007–0.085 ms per value and six fields per expense, a full scan of tens
   of thousands of expenses is seconds of server time per keystroke-level
   query. The retrieval design — not the normalizer — has to solve this
   (a stored normalized column or an index), and both need their own approval.
   No indexing or denormalization is implemented or proposed here.

## 7. Evidence — JavaScript side

Produced by `node scripts/search-parity.mjs` (**exits non-zero** on any
mismatch, so a failed sweep cannot be read as success) on Node v24.18.0,
Unicode 17.0, ICU 78.3:

| Measure | Result |
| --- | --- |
| Scalar code-point sweep, oracle vs candidate model | **1,112,064 checked, 0 mismatches** |
| Multi-character contextual sweep | **16,176 checked, 0 mismatches** |
| Normalization fixtures | 61 |
| Matching fixtures / records | 33 queries over 7 records |
| Recent-Unicode canaries | 4 |
| Derived single-character replacements | 8 |
| Derived simple lowercase mappings | 1,487 |
| Both `Cased` and `Case_Ignorable` | 268 |
| Derived ranges | 1,501 (latin 36, mark 327, punct/symbol 355, whitespace 10, cased 158, case-ignorable 464, cased-not-ignorable 151) |
| Automated tests | 199 in `lib/__tests__/searchNormalizationParity.test.ts` |

A JavaScript model of PostgreSQL is **not** evidence of PostgreSQL behaviour.
`candidateNormalize` exists only to pin down what the candidate claims to
compute; `simpleLower` deliberately models a per-code-point `lower()` instead
of calling `String.prototype.toLowerCase` on the whole string, so the gap this
report measures cannot hide.

The corpus covers the groups the briefs name: ASCII case; Serbian `č ć š ž đ`;
composed versus decomposed diacritics; the `æ ð đ ł ø œ þ` mappings; German `ß`;
Turkish dotted and dotless I; consecutive combining marks; `ё`/`е` equivalence
and the `й`/`и` distinction; composed and decomposed Cyrillic; Greek contextual
lowercase including every `Final_Sigma` context from §3; mixed script; Arabic,
Hebrew with and without points, Devanagari, Thai, CJK and Hangul; marks that
must survive; fullwidth forms; compatibility ligatures; superscripts and
fractions; Roman numerals; emoji; variation selectors (base and supplement);
ZWJ sequences; ASCII and Unicode punctuation; non-breaking spaces; ECMAScript
whitespace including BOM; empty, whitespace-only and punctuation-only input;
SQL and regex metacharacters; supplementary-plane casing (Deseret, Adlam,
mathematical alphanumerics, a supplementary combining mark, tag characters);
and a Greek record in the matching corpus that pins `ς` and `σ` as **not**
folded together.

Three behaviours the corpus pins down:

- **No token can contain a LIKE or regex metacharacter.** `%`, `_`, `\`, `*`,
  `.`, `?`, `[`, `]`, `(`, `)`, `{`, `}`, `+`, `|`, `^`, `$` are all in `\p{P}`
  or `\p{S}`, so normalization replaces every one with a space. Escaping is
  still advisable in SEARCH-02B.2B as defence in depth, and the harness uses
  `strpos` rather than a pattern, so no wildcard can reach a matcher.
- **Blank and whitespace-only queries return every record** in the local
  matcher: a transport contract for the RPC, not a matcher change (§4).
- Format characters (ZWJ, tag characters) survive normalization; variation
  selectors are marks and do not (§2).

### Inputs PostgreSQL `text` cannot represent

Excluded from parity fixtures by design, not silently dropped, and listed in
`UNREPRESENTABLE_IN_POSTGRES`: **NUL** (rejected by PostgreSQL `text`) and
**lone surrogates** (not scalar values, not encodable as UTF-8). JavaScript
strings can hold both; a test asserts they are absent from the parity set, and
the sweep excludes NUL and the surrogate block explicitly — which is why it
checks 1,112,063 code points server-side against 1,112,064 in JavaScript.

## 8. Remaining limitations and risks

1. **Unicode data version skew is permanent, not resolved.** The server's
   `normalize()` and `lower()` tables come from its own build; Node's come from
   its ICU. Every difference measured above is of this kind. For the characters
   this product actually stores it is invisible (the 61-fixture corpus matches
   exactly), but a newly assigned code point can differ until the runtimes
   agree. `search_normalize_derived_case` removes the case half of this
   exposure; the normalization half cannot be removed without reimplementing
   NFKC.
2. **The deployed PostgreSQL version and ICU build are unknown** (§6). Confirm
   them in SEARCH-02B.2B.
3. **`IMMUTABLE` carries the usual caveat.** The function is marked immutable so
   it can be used in expressions, but `lower()` and `normalize()` depend on the
   server's data; an OS, ICU or PostgreSQL upgrade can change results. That
   matters the moment an expression index is built on it — which is not
   proposed here.
4. **Cost at scale is unsolved** (§6, performance). This contribution measures
   it and does not design around it.
5. **Offset pagination is not a snapshot.** Unchanged from SEARCH-02A: the
   future RPC's keyset cursor must not be described as snapshot-consistent
   without a server-side transaction design.
6. The harness talks to PostgreSQL through `psql`, so it needs that client on
   PATH. It refuses any host that is not a loopback or the CI service
   container, and refuses a connection string that looks hosted, so it cannot
   be pointed at production by accident.

## 9. How to reproduce

```bash
# JavaScript side: full sweep, contextual sweep, exits non-zero on mismatch
node scripts/search-parity.mjs

# Regenerate the generated expectations from the oracle (never to make a
# failing test pass — see below)
node scripts/search-parity.mjs --write

# Print the recommended candidate SQL / every variant the harness compares
node scripts/search-parity.mjs --sql
node scripts/search-parity-postgres.mjs --sql-only

# Cross-runtime gate against a disposable PostgreSQL 13+ (UTF8) database
export PARITY_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/parity
node scripts/search-parity-postgres.mjs              # corpus, probes, matching
node scripts/search-parity-postgres.mjs --perf       # + performance
node scripts/search-parity-postgres.mjs --full-sweep # + every scalar code point
```

In CI, the `postgres-parity` job of `.github/workflows/ci.yml` runs the gate
against `postgres:15` and `postgres:17` service containers on every push and
pull request, with `--perf`. The **full scalar sweep is not part of routine
CI**: it costs 8–22 s of server time per variant plus 1.4–2.4 s of oracle
digests, so it runs on `workflow_dispatch` with `full_sweep: true`, or locally.
Routine CI therefore covers the 61-fixture corpus, the 16,176 contextual
probes, the field join and all 33 matching queries.

The sweep compares an md5 digest per 8,192-code-point batch, then drills into
only the batches that disagree, so it stays exact while sending a few hundred
bytes per batch instead of a megabyte of expectations.

Expectations are **generated, not hand-written**
(`searchParityExpected.generated.ts`), so a change in oracle behaviour fails a
test instead of being absorbed — and regenerating them to make a failing test
pass is explicitly not the remedy. The generated file records the generation
environment (Node, Unicode, ICU versions), the derived range counts and the
probe-set sizes, so Unicode-table drift surfaces as a failed assertion that
prompts a review rather than as a silent matching change.

## 10. Readiness for SEARCH-02B.2B

**The cross-runtime gate passes.** The candidate compiles and executes in
PostgreSQL 15 and 17; the real-world corpus, the field join and every matching
query reproduce the oracle exactly; the confirmed `Final_Sigma` counterexamples
pass; and every remaining difference across 1.1 M code points and 16,176
contextual probes is attributed, by the server's own primitives, to the
server's Unicode data rather than to the candidate.

The recommendation carried into SEARCH-02B.2B
(`RECOMMENDED_CANDIDATE_OPTIONS`) is the **derived-table lowercase with both
pre-passes**: it is the only variant whose result cannot be changed by how the
database was created, it had the fewest cross-runtime differences on both
versions, and the evidence against dropping the pre-passes is explicit. Its
~7× cost is recorded in §6 and is a decision the owner should confirm against
the retrieval design, which has the larger cost problem to solve first.

Still required before a production RPC is accepted: confirm the deployed
PostgreSQL version and ICU build, author the migration (SEARCH-02B.2B), and
obtain separate owner approval to apply it.

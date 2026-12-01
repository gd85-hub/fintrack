# Search normalization parity — SEARCH-02B.1

Compatibility report for the server-side search normalizer. Scope of this
contribution: a reusable parity corpus, deterministic Unicode tooling, a
candidate PostgreSQL normalizer and JavaScript-oracle evidence. **No migration,
no RPC, no deployment.**

`lib/expenseSearch.ts` is the behavioural oracle. It was not modified.

## 1. Accepted architecture direction

Recorded here so later steps do not re-litigate it:

1. **Approach C** — a server-side read-only PostgreSQL RPC with purchase-group
   keyset pagination (from the SEARCH-02A audit).
2. **Authoring** a new SQL migration is permitted in the next dedicated
   contribution (SEARCH-02B.2). **Applying** it to a deployed database needs
   separate owner approval and verification.
3. **Category names stay raw-only in both scopes.** Localized aliases are
   deferred until a provenance-safe BUG-5 solution can be applied to both
   scopes at once. No localized alias appears in the corpus.

Standing constraints for the future RPC: `SECURITY INVOKER`, explicit
authenticated-account filtering in addition to RLS, pinned `search_path`,
`REVOKE ALL … FROM PUBLIC` with execution granted only to `authenticated`, no
`SECURITY DEFINER`, and no new extension or index without measured evidence.

## 2. Correction to the SEARCH-02A report

SEARCH-02A asserted that PostgreSQL regular expressions lack lookbehind. **That
is wrong.** PostgreSQL ARE supports lookbehind constraints — `(?<=re)` and
`(?<!re)` — and they are not restricted to fixed-length subexpressions. The
candidate below uses lookbehind directly.

The real limitation is different, and narrower: PostgreSQL ARE has **no Unicode
property classes** (`\p{Script=Latin}`, `\p{M}`, `\p{P}`, `\p{S}`), and its
character classes such as `[[:alpha:]]` follow the database ctype rather than
the Unicode property the oracle uses. Equivalence of Unicode *character
properties* and of runtime case/normalization behaviour is the problem to solve,
not the absence of lookbehind.

## 3. The pipeline being reproduced

`normalizeSearchText` performs, in order: NFKC → JavaScript Unicode lowercase →
`ё`→`е` → explicit non-decomposing Latin mappings → NFD → remove combining
marks **only when the preceding non-mark character is Script=Latin** → NFC →
replace Unicode punctuation/symbol runs with a space → trim and collapse
ECMAScript whitespace.

Fields are normalized **individually**, empty results are dropped, and the
survivors are joined with a single space (`normalizedFields`). Because a token
never contains a space and the join always inserts one, a token can never span
a field boundary — but tokens may match different fields of the same record.
SEARCH-02B.2 must reproduce the join as
`concat_ws(' ', nullif(search_normalize(description), ''), …)`; normalizing the
concatenation instead would differ at field edges.

## 4. Parity strategy

**Derive, never hand-maintain.** `lib/__fixtures__/searchNormalizationSql.ts`
probes the *same* regex engine and Unicode tables the oracle uses to enumerate
the code-point ranges of `\p{Script=Latin}`, `\p{M}`, `[\p{P}\p{S}]`, `\s`,
`\p{Cased}` and `\p{Case_Ignorable}`, then emits them as PostgreSQL bracket
expressions. No language-specific character list exists anywhere in this
contribution, so nothing can drift out of step with the oracle for a given Node
build.

Two gaps in `lower()` are closed explicitly rather than assumed away:

- **`LATIN CAPITAL LETTER I WITH DOT ABOVE` (U+0130)** is the only code point in
  Unicode whose JavaScript lowercase form is more than one code point
  (`i` + U+0307). A sweep confirms it is the only one, so it is a single
  enumerated `replace()`, not a policy.
- **Greek `Final_Sigma`** is context-sensitive: JavaScript lowercases `Σ` to `ς`
  when it is preceded by a cased character and not followed by one, which a
  per-character `lower()` cannot do. The candidate applies the Unicode
  `Final_Sigma` condition *before* `lower()` using the derived `Cased` and
  `Case_Ignorable` classes. Applying it after `lower()` would be wrong, because
  an input that already ends in lowercase `σ` must keep `σ`.

The remaining single-character divergences are **derived by sweeping every
scalar code point** and keeping those the base pipeline fails to reproduce. The
sweep finds exactly eight, and finds them on its own:

| From | To | | From | To |
| --- | --- | --- | --- | --- |
| `æ` | `ae` | | `ł` | `l` |
| `ð` | `d` | | `œ` | `oe` |
| `ø` | `o` | | `đ` | `d` |
| `þ` | `th` | | `ё` | `е` |

That is the oracle's own non-decomposing Latin set plus Russian `ё` — recovered
from behaviour, not copied from the source.

## 5. Evidence

Produced by `node scripts/search-parity.mjs` on **Node v24.18.0, Unicode 17.0,
ICU 78.3** (CI pins Node 24):

| Measure | Result |
| --- | --- |
| Full code-point sweep (oracle vs candidate) | **1,112,064 checked, 0 mismatches** |
| Normalization fixtures | 48 |
| Matching fixtures | 30 |
| Derived single-character replacements | 8 |
| Derived ranges | 1,350 (latin 36, mark 327, punct/symbol 355, whitespace 10, cased 158, case-ignorable 464) |
| Candidate SQL artifact | 28,897 bytes |
| Automated tests | 149 in `lib/__tests__/searchNormalizationParity.test.ts` |
| Exact mismatches | **none** |

The corpus covers the groups the brief names: ASCII case; Serbian `č ć š ž đ`;
composed vs decomposed diacritics; the `æ ð đ ł ø œ þ` mappings; German `ß`
(preserved, no new transliteration); Turkish dotted/dotless I; consecutive
combining marks; `ё`/`е` equivalence and `й`/`и` distinction; composed and
decomposed Cyrillic; Greek contextual lowercase including final sigma;
mixed-script text; Arabic, Hebrew (with and without points), Devanagari, Thai,
CJK and Hangul; marks that must survive; full-width forms; compatibility
ligatures; superscripts and fractions; Roman numerals; emoji; variation
selectors; ZWJ sequences; ASCII and Unicode punctuation; non-breaking spaces;
ECMAScript whitespace including BOM; empty, whitespace-only and punctuation-only
input; SQL and regex metacharacters; and supplementary-plane cases (Deseret and
Adlam casing, mathematical alphanumerics, a supplementary combining mark, tag
characters).

Three behaviours the corpus pins down that were previously undocumented:

- **No token can contain a LIKE or regex metacharacter.** `%`, `_`, `\`, `*`,
  `.`, `?`, `[`, `]`, `(`, `)`, `{`, `}`, `+`, `|`, `^`, `$` are all in
  `\p{P}` or `\p{S}`, so normalization replaces every one with a space. A test
  asserts this over the whole corpus. Escaping is still advisable in
  SEARCH-02B.2 as defence in depth, but a wildcard cannot reach a pattern.
- **Blank and whitespace-only queries return every record** in the local
  matcher. That is the matcher's documented behaviour and is unchanged here; the
  future RPC must not ship such a query to the server. That is a
  transport/UI contract, not a matcher change.
- Format characters (ZWJ, variation selectors, tag characters) are neither
  marks nor punctuation and therefore **survive** normalization. Fixtures record
  the exact outputs so the server must reproduce them.

### Inputs PostgreSQL `text` cannot represent

Listed in `UNREPRESENTABLE_IN_POSTGRES` and excluded from parity fixtures by
design, not silently dropped: **NUL** (`\u0000`, rejected by PostgreSQL `text`)
and **lone surrogates** (not Unicode scalar values, not encodable as UTF-8).
JavaScript strings can hold both. A test asserts they are absent from the parity
set.

## 6. Cross-runtime verification status

**UNVERIFIED.** No PostgreSQL runtime is available in this environment —
`psql`, `pg_ctl`, `initdb`, `docker`, `podman` and the Supabase CLI are all
absent, and the brief forbids installing heavyweight infrastructure for this
step. Everything in §5 is JavaScript-side evidence.

A JavaScript model of the candidate is **not** evidence of PostgreSQL parity.
`candidateNormalize` exists only to pin down what the candidate claims to
compute so the corpus can be run against the claim; `simpleLower` deliberately
models `lower()` per code point instead of calling `String.prototype.toLowerCase`
on the whole string, precisely so the gap this report measures cannot hide.

### Procedure for SEARCH-02B.2

On a disposable PostgreSQL 13+ instance with `UTF8` server encoding:

```bash
node scripts/search-parity.mjs --sql > /tmp/candidate.sql   # reference artifact
psql "$URL" -f /tmp/candidate.sql
```

Then feed the corpus through both runtimes and diff:

1. `node scripts/search-parity.mjs --write` regenerates
   `lib/__fixtures__/searchParityExpected.generated.ts` (expectations from the
   oracle).
2. Export each `NORMALIZATION_FIXTURES` input and its expected output, and
   compare `select search_normalize($1)` against the expectation for every row.
3. Replay `MATCHING_FIXTURES` against the field-join expression from §3 and
   compare the returned ids with `MATCHING_EXPECTED`.
4. Re-run the full sweep on the server side in batches, not just the corpus.
5. Record mismatches here. Zero unexplained mismatches within the supported
   corpus is required before the production RPC can be accepted.

## 7. Remaining PostgreSQL compatibility risks

Ordered by how likely they are to bite:

1. **Large bracket expressions.** The `Case_Ignorable` class alone is 5,919
   characters and the `Final_Sigma` pattern embeds it twice (~14 KB of regex).
   PostgreSQL regex compilation limits and performance at this size are
   unverified. If it fails, the fallback is to fold `Final_Sigma` handling into
   a narrower class or to accept the gap explicitly.
2. **Character-entry escapes inside bracket expressions.** The emitted classes
   rely on `\uXXXX` / `\UXXXXXXXX` being honoured inside `[...]`, including as
   range endpoints. Documented as an assumption to verify.
3. **`lower()` and collation.** `lower()` follows the database ctype. A Turkish
   locale would map `I`→`ı` and break parity; a UTF-8, non-Turkish collation is
   assumed. An OS or ICU upgrade can change `lower()` results, which is also why
   the `IMMUTABLE` marking carries the usual PostgreSQL caveat if an expression
   index is ever built on it.
4. **Unicode version skew.** PostgreSQL's `normalize()` uses the Unicode tables
   of the server build; Node used Unicode 17.0 / ICU 78.3 here. NFKC/NFD results
   for characters added or changed between versions may differ. Regenerate and
   re-diff after either runtime is upgraded.
5. **`standard_conforming_strings`.** Regex patterns are emitted in plain
   single-quoted literals whose backslashes must reach the regex engine
   verbatim, which assumes the default `on`.
6. **`normalize()` requires PostgreSQL 13+.**

## 8. Maintenance and regeneration

- `node scripts/search-parity.mjs` — full-sweep compatibility report.
- `node scripts/search-parity.mjs --write` — regenerate the expected fixtures.
- `node scripts/search-parity.mjs --sql` — print the candidate SQL.

Node runs the TypeScript sources directly; `scripts/ts-extension-resolver.mjs`
is a small resolve hook so extensionless imports work under plain Node. No
dependency was added and there is no build step.

Expectations are **generated, not hand-written**, so a change in oracle
behaviour fails `searchNormalizationParity.test.ts` instead of being absorbed.
The derived ranges are re-derived on every test run and asserted to be
ascending, disjoint, non-adjacent, surrogate-free, deterministic, ASCII-only
when emitted, and to round-trip through a parser — so an emission or escaping
mistake surfaces as a test failure rather than as a silent matching difference.
Range counts are asserted against the generated record, which flags Unicode
table drift and prompts regeneration.

## 9. Readiness for SEARCH-02B.2

**Ready, with cross-runtime parity still to prove.** The parity foundation is
complete on the JavaScript side with zero mismatches over every scalar code
point, the candidate SQL exists as a reviewable artifact, and the corpus is
reusable as the acceptance gate. SEARCH-02B.2 should begin by executing §6
against a disposable instance; the production RPC must not be accepted until
that diff is clean.

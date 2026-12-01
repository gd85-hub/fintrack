/**
 * SEARCH-02B.1 — server-side normalization parity foundation.
 *
 * Test and tooling material only: nothing in the app imports this module, so it
 * is never bundled. It contains
 *
 *  1. deterministic derivation of the Unicode character sets the search
 *     normalizer depends on, probed from the SAME regex engine and Unicode
 *     tables the behavioural oracle (`lib/expenseSearch.ts`) uses, so the
 *     emitted character classes cannot drift from the oracle's own `\p{…}`
 *     semantics for a given Node build — no hand-maintained, language-specific
 *     character list exists anywhere here;
 *  2. a JavaScript model of a candidate PostgreSQL pipeline whose steps map 1:1
 *     onto SQL expressions; and
 *  3. an emitter for that candidate SQL.
 *
 * The JavaScript model is **not** evidence of PostgreSQL behaviour. It only
 * pins down what the candidate *claims* to compute, so the oracle corpus can be
 * run against the claim. Cross-runtime verification is a separate step; see
 * `docs/search-normalization-parity.md`.
 */

export type CodePointRange = readonly [start: number, end: number];

export const MAX_CODE_POINT = 0x10ffff;

/** First and last code point of the UTF-16 surrogate block. */
export const SURROGATE_RANGE: CodePointRange = [0xd800, 0xdfff];

/**
 * The Unicode properties the pipeline needs, spelled exactly as the oracle
 * spells them where the oracle uses them.
 *
 * `latin`, `mark`, `punctuationOrSymbol` and `whitespace` mirror
 * `lib/expenseSearch.ts`. `cased` and `caseIgnorable` are needed only to
 * reproduce JavaScript's context-sensitive lowercase of GREEK CAPITAL LETTER
 * SIGMA (the Unicode SpecialCasing `Final_Sigma` condition), which a
 * per-character SQL `lower()` cannot perform on its own.
 */
export const ORACLE_PATTERNS = {
  latin: /\p{Script=Latin}/u,
  mark: /\p{M}/u,
  punctuationOrSymbol: /[\p{P}\p{S}]/u,
  whitespace: /\s/u,
  cased: /\p{Cased}/u,
  caseIgnorable: /\p{Case_Ignorable}/u,
} as const;

export type OraclePropertyName = keyof typeof ORACLE_PATTERNS;

export const ORACLE_PROPERTY_NAMES = Object.keys(
  ORACLE_PATTERNS,
) as readonly OraclePropertyName[];

/**
 * Collapses the code points a predicate accepts into ascending, non-adjacent
 * ranges. Deterministic: the whole scalar range is scanned in order.
 */
export function deriveRanges(
  matches: (codePoint: number) => boolean,
): CodePointRange[] {
  const ranges: CodePointRange[] = [];
  let start = -1;

  for (let codePoint = 0; codePoint <= MAX_CODE_POINT; codePoint += 1) {
    if (matches(codePoint)) {
      if (start < 0) {
        start = codePoint;
      }
      continue;
    }
    if (start >= 0) {
      ranges.push([start, codePoint - 1]);
      start = -1;
    }
  }

  if (start >= 0) {
    ranges.push([start, MAX_CODE_POINT]);
  }

  return ranges;
}

const propertyRangeCache = new Map<OraclePropertyName, CodePointRange[]>();

/** Ranges of one oracle property, memoized (a full scan takes ~80 ms). */
export function derivePropertyRanges(
  name: OraclePropertyName,
): CodePointRange[] {
  const cached = propertyRangeCache.get(name);
  if (cached) {
    return cached;
  }

  const pattern = ORACLE_PATTERNS[name];
  const ranges = deriveRanges((codePoint) =>
    pattern.test(String.fromCodePoint(codePoint)),
  );
  propertyRangeCache.set(name, ranges);
  return ranges;
}

/**
 * A deterministic probe set for per-test use: dense over every block this
 * product realistically stores, every derived property boundary and its
 * neighbours (where an off-by-one in a range would hide), a fixed stride across
 * the remaining planes so none is unprobed, and named supplementary cases.
 *
 * The full 1,112,064-code-point sweep lives in `scripts/search-parity.mjs`,
 * which is too slow for a test run; this set covers the same failure modes in
 * about a second. Surrogates are excluded: they are not scalar values and
 * PostgreSQL `text` cannot hold them.
 */
export function parityProbeCodePoints(): number[] {
  const probes = new Set<number>();

  for (let codePoint = 0; codePoint <= 0x33ff; codePoint += 1) {
    probes.add(codePoint);
  }

  for (const name of ORACLE_PROPERTY_NAMES) {
    for (const [start, end] of derivePropertyRanges(name)) {
      for (const codePoint of [
        start - 1,
        start,
        start + 1,
        end - 1,
        end,
        end + 1,
      ]) {
        if (codePoint >= 0 && codePoint <= MAX_CODE_POINT) {
          probes.add(codePoint);
        }
      }
    }
  }

  for (let codePoint = 0x3400; codePoint <= MAX_CODE_POINT; codePoint += 97) {
    probes.add(codePoint);
  }

  for (const codePoint of [
    0x10400, 0x10428, 0x104b0, 0x104d8, 0x10c80, 0x10cc0, 0x118a0, 0x118c0,
    0x16e40, 0x16e60, 0x1d167, 0x1d400, 0x1e900, 0x1e922, 0x1f37c, 0xe0041,
    0xe01ef,
  ]) {
    probes.add(codePoint);
  }

  for (
    let codePoint = SURROGATE_RANGE[0];
    codePoint <= SURROGATE_RANGE[1];
    codePoint += 1
  ) {
    probes.delete(codePoint);
  }

  return [...probes].sort((left, right) => left - right);
}

/**
 * A code point as a PostgreSQL regular-expression character-entry escape.
 * Emitting every boundary this way keeps the generated SQL pure ASCII, so it is
 * immune to the client encoding and to editors rewriting literal characters.
 */
export function postgresCharacterEntry(codePoint: number): string {
  const hex = codePoint.toString(16).toUpperCase();
  return codePoint <= 0xffff
    ? `\\u${hex.padStart(4, '0')}`
    : `\\U${hex.padStart(8, '0')}`;
}

/** Ranges as a PostgreSQL bracket expression, e.g. `[A-Z]`. */
export function toPostgresBracketExpression(
  ranges: readonly CodePointRange[],
): string {
  const body = ranges
    .map(([start, end]) =>
      start === end
        ? postgresCharacterEntry(start)
        : `${postgresCharacterEntry(start)}-${postgresCharacterEntry(end)}`,
    )
    .join('');
  return `[${body}]`;
}

/** The same ranges as a JavaScript character class, for the candidate model. */
function toJavaScriptCharacterClass(
  ranges: readonly CodePointRange[],
): string {
  const body = ranges
    .map(([start, end]) =>
      start === end
        ? `\\u{${start.toString(16)}}`
        : `\\u{${start.toString(16)}}-\\u{${end.toString(16)}}`,
    )
    .join('');
  return `[${body}]`;
}

function classFor(name: OraclePropertyName): string {
  return toJavaScriptCharacterClass(derivePropertyRanges(name));
}

type CandidateExpressions = {
  caseIgnorableClass: string;
  casedClass: string;
  finalSigma: RegExp;
  latinClass: string;
  markClass: string;
  markAfterLatin: RegExp;
  punctuationOrSymbolRun: RegExp;
  whitespaceRun: RegExp;
};

let candidateExpressions: CandidateExpressions | null = null;

/**
 * Regexes built from the derived ranges rather than from `\p{…}`. Using the
 * ranges here is deliberate: it exercises the emitted character sets, so a
 * derivation or escaping mistake shows up as a parity failure.
 */
function expressions(): CandidateExpressions {
  if (candidateExpressions) {
    return candidateExpressions;
  }

  const latinClass = classFor('latin');
  const markClass = classFor('mark');
  const casedClass = classFor('cased');
  const caseIgnorableClass = classFor('caseIgnorable');

  candidateExpressions = {
    caseIgnorableClass,
    casedClass,
    finalSigma: new RegExp(
      `(?<=${casedClass}${caseIgnorableClass}*)\\u03A3(?!${caseIgnorableClass}*${casedClass})`,
      'gu',
    ),
    latinClass,
    markClass,
    markAfterLatin: new RegExp(`(?<=${latinClass})${markClass}+`, 'gu'),
    punctuationOrSymbolRun: new RegExp(`${classFor('punctuationOrSymbol')}+`, 'gu'),
    whitespaceRun: new RegExp(`${classFor('whitespace')}+`, 'gu'),
  };
  return candidateExpressions;
}

/** GREEK CAPITAL LETTER SIGMA → final sigma, per Unicode `Final_Sigma`. */
export function applyFinalSigma(value: string): string {
  return value.replace(expressions().finalSigma, 'ς');
}

/**
 * Per-code-point lowercase, modelling PostgreSQL's `lower()`, which has no
 * access to surrounding characters. Modelled honestly on purpose: using
 * JavaScript's whole-string `toLowerCase()` here would hide exactly the gap
 * this foundation exists to measure.
 */
export function simpleLower(value: string): string {
  return [...value].map((character) => character.toLowerCase()).join('');
}

/**
 * LATIN CAPITAL LETTER I WITH DOT ABOVE is the only code point in Unicode whose
 * JavaScript lowercase form is more than one code point, so reproducing it is a
 * single, enumerated replacement rather than a policy.
 */
export const DOTTED_CAPITAL_I = 'İ';
export const DOTTED_CAPITAL_I_LOWER = 'i̇';

/**
 * The candidate pipeline, before the single-character replacement table. Every
 * step has a direct SQL counterpart and they run in the oracle's order.
 */
function candidateBase(value: string): string {
  const { markAfterLatin, punctuationOrSymbolRun, whitespaceRun } =
    expressions();

  const lowered = simpleLower(
    applyFinalSigma(
      value.normalize('NFKC').split(DOTTED_CAPITAL_I).join(DOTTED_CAPITAL_I_LOWER),
    ),
  );

  return lowered
    .normalize('NFD')
    .replace(markAfterLatin, '')
    .normalize('NFC')
    .replace(punctuationOrSymbolRun, ' ')
    .replace(whitespaceRun, ' ')
    .trim();
}

/**
 * Single-character replacements the base pipeline cannot express, derived by
 * sweeping every scalar code point and keeping the ones whose oracle result the
 * base pipeline fails to reproduce. Derived, never hand-written, so the table
 * cannot drift from the oracle: it finds Russian `ё` and the oracle's
 * non-decomposing Latin letters on its own.
 *
 * Keyed by the character as it stands *after* lowercasing, because that is
 * where the oracle applies its own replacements.
 */
export function deriveReplacements(
  oracleNormalize: (value: string) => string,
): Map<string, string> {
  const replacements = new Map<string, string>();

  for (let codePoint = 0; codePoint <= MAX_CODE_POINT; codePoint += 1) {
    if (codePoint >= SURROGATE_RANGE[0] && codePoint <= SURROGATE_RANGE[1]) {
      continue;
    }
    const character = String.fromCodePoint(codePoint);
    const expected = oracleNormalize(character);
    if (candidateBase(character) === expected) {
      continue;
    }
    // Key on the lowercased form so one entry covers every case variant.
    const lowered = simpleLower(
      applyFinalSigma(
        character
          .normalize('NFKC')
          .split(DOTTED_CAPITAL_I)
          .join(DOTTED_CAPITAL_I_LOWER),
      ),
    );
    if ([...lowered].length === 1 && !replacements.has(lowered)) {
      replacements.set(lowered, expected);
    }
  }

  return replacements;
}

/** The candidate pipeline with its derived replacement table applied. */
export function candidateNormalize(
  value: string,
  replacements: ReadonlyMap<string, string>,
): string {
  const { markAfterLatin, punctuationOrSymbolRun, whitespaceRun } =
    expressions();

  let working = simpleLower(
    applyFinalSigma(
      value.normalize('NFKC').split(DOTTED_CAPITAL_I).join(DOTTED_CAPITAL_I_LOWER),
    ),
  );

  for (const [from, to] of replacements) {
    working = working.split(from).join(to);
  }

  return working
    .normalize('NFD')
    .replace(markAfterLatin, '')
    .normalize('NFC')
    .replace(punctuationOrSymbolRun, ' ')
    .replace(whitespaceRun, ' ')
    .trim();
}

function sqlStringLiteral(value: string): string {
  // An E'' literal keeps the generated SQL ASCII-only and independent of
  // standard_conforming_strings for the escapes it contains.
  const escaped = [...value]
    .map((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint < 0x80 && character !== "'" && character !== '\\'
        ? character
        : postgresCharacterEntry(codePoint);
    })
    .join('');
  return `E'${escaped}'`;
}

/**
 * A candidate `search_normalize(text)` for review in SEARCH-02B.2. This is a
 * reference artifact, not a migration: it creates nothing here and is not
 * placed under `supabase/migrations/`.
 */
export function buildCandidateNormalizationSql(
  replacements: ReadonlyMap<string, string>,
): string {
  const bracket = (name: OraclePropertyName) =>
    toPostgresBracketExpression(derivePropertyRanges(name));

  const replacementChain = [...replacements].reduce(
    (inner, [from, to]) =>
      `replace(${inner}, ${sqlStringLiteral(from)}, ${sqlStringLiteral(to)})`,
    'lowered.value',
  );

  return `-- CANDIDATE ONLY — generated by lib/__fixtures__/searchNormalizationSql.ts.
-- Not a migration: see docs/search-normalization-parity.md before applying.
-- Mirrors lib/expenseSearch.ts normalizeSearchText step for step, in order.
create or replace function search_normalize(value text)
returns text
language sql
immutable
strict
parallel safe
set search_path = pg_catalog, pg_temp
as $search_normalize$
  with nfkc as (
    -- 1. compatibility composition
    select normalize(value, NFKC) as value
  ), dotted_i as (
    -- 2. the one Unicode code point whose lowercase form is two code points
    select replace(value, ${sqlStringLiteral(DOTTED_CAPITAL_I)}, ${sqlStringLiteral(DOTTED_CAPITAL_I_LOWER)}) as value
    from nfkc
  ), final_sigma as (
    -- 3. context-sensitive lowercase of GREEK CAPITAL LETTER SIGMA, which
    --    lower() cannot do: Final_Sigma needs the surrounding characters
    select regexp_replace(
             value,
             '(?<=${bracket('cased')}${bracket('caseIgnorable')}*)\\u03A3(?!${bracket('caseIgnorable')}*${bracket('cased')})',
             ${sqlStringLiteral('ς')},
             'g'
           ) as value
    from dotted_i
  ), lowered as (
    -- 4. per-character lowercase
    select lower(value) as value from final_sigma
  ), replaced as (
    -- 5. derived single-character replacements (Russian yo and the
    --    non-decomposing Latin letters), applied after lowercasing
    select ${replacementChain} as value from lowered
  ), stripped as (
    -- 6-8. decompose, drop combining marks only where the preceding character
    --      is Latin, recompose
    select normalize(
             regexp_replace(
               normalize(value, NFD),
               '(?<=${bracket('latin')})${bracket('mark')}+',
               '',
               'g'
             ),
             NFC
           ) as value
    from replaced
  )
  -- 9-10. punctuation/symbol runs become a space; collapse and trim
  --       ECMAScript whitespace
  select btrim(
           regexp_replace(
             regexp_replace(value, '${bracket('punctuationOrSymbol')}+', ' ', 'g'),
             '${bracket('whitespace')}+',
             ' ',
             'g'
           ),
           ' '
         )
  from stripped
$search_normalize$;

revoke all on function search_normalize(text) from public;
`;
}

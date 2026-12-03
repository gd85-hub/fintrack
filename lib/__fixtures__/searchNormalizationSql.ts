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

/** A newline, as a constant: generated SQL is assembled from fragments. */
const LINE_BREAK = String.fromCharCode(10);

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

/**
 * The character sets the candidate emits, each a membership test composed from
 * `ORACLE_PATTERNS` alone.
 *
 * `casedNotCaseIgnorable` is the set the Unicode `Final_Sigma` condition
 * actually needs. 268 code points are **both** `Cased` and `Case_Ignorable`
 * (U+0345 COMBINING GREEK YPOGEGRAMMENI, the modifier letters U+02B0…, the
 * phonetic modifiers U+1D2C…, and others). The Unicode algorithm tests
 * `Case_Ignorable` *first* and skips such a character, so the character that
 * terminates the backward or forward scan must be cased and **not**
 * case-ignorable. Spelling the context as `Cased Case_Ignorable*` instead lets
 * a regex satisfy the cased half with an ignorable character and mis-cases
 * sigma in both directions (SEARCH-02B.2A).
 */
export const ORACLE_SET_TESTS = {
  latin: (character: string) => ORACLE_PATTERNS.latin.test(character),
  mark: (character: string) => ORACLE_PATTERNS.mark.test(character),
  punctuationOrSymbol: (character: string) =>
    ORACLE_PATTERNS.punctuationOrSymbol.test(character),
  whitespace: (character: string) =>
    ORACLE_PATTERNS.whitespace.test(character),
  cased: (character: string) => ORACLE_PATTERNS.cased.test(character),
  caseIgnorable: (character: string) =>
    ORACLE_PATTERNS.caseIgnorable.test(character),
  casedNotCaseIgnorable: (character: string) =>
    ORACLE_PATTERNS.cased.test(character) &&
    !ORACLE_PATTERNS.caseIgnorable.test(character),
} as const;

export type OracleSetName = keyof typeof ORACLE_SET_TESTS;

export const ORACLE_SET_NAMES = Object.keys(
  ORACLE_SET_TESTS,
) as readonly OracleSetName[];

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

const propertyRangeCache = new Map<OracleSetName, CodePointRange[]>();

/** Ranges of one derived character set, memoized (a full scan takes ~80 ms). */
export function derivePropertyRanges(name: OracleSetName): CodePointRange[] {
  const cached = propertyRangeCache.get(name);
  if (cached) {
    return cached;
  }

  const test = ORACLE_SET_TESTS[name];
  const ranges = deriveRanges((codePoint) =>
    test(String.fromCodePoint(codePoint)),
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

  for (const name of ORACLE_SET_NAMES) {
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
 * Code points that are **both** `Cased` and `Case_Ignorable`. These are the
 * only inputs for which the two readings of the `Final_Sigma` context differ,
 * so they are the trap the SEARCH-02B.1 candidate fell into. Derived, not
 * listed.
 */
export function casedAndCaseIgnorableCodePoints(): number[] {
  const codePoints: number[] = [];
  for (const [start, end] of derivePropertyRanges('caseIgnorable')) {
    for (let codePoint = start; codePoint <= end; codePoint += 1) {
      if (ORACLE_SET_TESTS.cased(String.fromCodePoint(codePoint))) {
        codePoints.push(codePoint);
      }
    }
  }
  return codePoints;
}

const GREEK_CAPITAL_SIGMA = 'Σ';

/**
 * Contexts in which a single probe character can change the result for its
 * neighbours. A single-code-point sweep cannot establish contextual
 * equivalence: `Final_Sigma` depends on both neighbours, and mark stripping
 * depends on whether the preceding base is Latin.
 */
export const CONTEXT_TEMPLATES: readonly Readonly<{
  label: string;
  build: (probe: string) => string;
}>[] = [
  { label: 'before-sigma', build: (probe) => `${probe}${GREEK_CAPITAL_SIGMA}` },
  { label: 'after-sigma', build: (probe) => `${GREEK_CAPITAL_SIGMA}${probe}` },
  {
    label: 'cased-then-probe-then-sigma',
    build: (probe) => `Α${probe}${GREEK_CAPITAL_SIGMA}`,
  },
  {
    label: 'sigma-then-probe-then-cased',
    build: (probe) => `${GREEK_CAPITAL_SIGMA}${probe}Β`,
  },
  { label: 'after-latin-base', build: (probe) => `a${probe}` },
  { label: 'before-latin-base', build: (probe) => `${probe}a` },
  { label: 'after-cyrillic-base', build: (probe) => `и${probe}` },
  { label: 'between-latin-bases', build: (probe) => `a${probe}b` },
];

/**
 * A deterministic multi-character probe set: every code point that is both
 * cased and case-ignorable, plus both endpoints of every derived range, placed
 * in each context above. Surrogates and NUL are excluded, so the whole set is
 * representable in PostgreSQL `text` and can be replayed cross-runtime.
 */
export function contextualProbeStrings(): readonly Readonly<{
  label: string;
  value: string;
}>[] {
  const focus = new Set<number>(casedAndCaseIgnorableCodePoints());

  for (const name of ORACLE_SET_NAMES) {
    for (const [start, end] of derivePropertyRanges(name)) {
      focus.add(start);
      focus.add(end);
    }
  }

  focus.delete(0);
  for (
    let codePoint = SURROGATE_RANGE[0];
    codePoint <= SURROGATE_RANGE[1];
    codePoint += 1
  ) {
    focus.delete(codePoint);
  }

  const probes: { label: string; value: string }[] = [];
  for (const codePoint of [...focus].sort((left, right) => left - right)) {
    const probe = String.fromCodePoint(codePoint);
    const hex = codePoint.toString(16).toUpperCase().padStart(4, '0');
    for (const template of CONTEXT_TEMPLATES) {
      probes.push({
        label: `${template.label}:U+${hex}`,
        value: template.build(probe),
      });
    }
  }
  return probes;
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

function classFor(name: OracleSetName): string {
  return toJavaScriptCharacterClass(derivePropertyRanges(name));
}

type CandidateExpressions = {
  caseIgnorableClass: string;
  casedNotCaseIgnorableClass: string;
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
  const casedNotCaseIgnorableClass = classFor('casedNotCaseIgnorable');
  const caseIgnorableClass = classFor('caseIgnorable');

  candidateExpressions = {
    caseIgnorableClass,
    casedNotCaseIgnorableClass,
    // Unicode Final_Sigma: the scan skips case-ignorable characters in both
    // directions and must then land on a character that is cased and not
    // itself case-ignorable.
    finalSigma: new RegExp(
      `(?<=${casedNotCaseIgnorableClass}${caseIgnorableClass}*)\\u03A3` +
        `(?!${caseIgnorableClass}*${casedNotCaseIgnorableClass})`,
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

/**
 * Every simple lowercase mapping, derived by sweeping the scalar range: the
 * pairs a PostgreSQL `translate()` can apply without consulting the server's
 * collation, ctype or ICU build at all.
 *
 * All of them are one code point to one code point. U+0130 is the single
 * exception in Unicode and is excluded here because the pipeline handles it as
 * an enumerated replacement before this step.
 */
export function deriveLowercasePairs(): Readonly<{
  from: string;
  to: string;
}> {
  let from = '';
  let to = '';

  for (let codePoint = 0; codePoint <= MAX_CODE_POINT; codePoint += 1) {
    if (codePoint >= SURROGATE_RANGE[0] && codePoint <= SURROGATE_RANGE[1]) {
      continue;
    }
    const character = String.fromCodePoint(codePoint);
    const lowered = character.toLowerCase();
    if (lowered === character || [...lowered].length !== 1) {
      continue;
    }
    from += character;
    to += lowered;
  }

  return { from, to };
}

/** The candidate pipeline with its derived replacement table applied. */
/**
 * The candidate pipeline split into its JavaScript-side composition steps and
 * its data-driven steps.
 *
 * The data-driven steps (`normalize()` and lowercase) are the ones whose
 * result depends on the runtime's Unicode tables; everything else is pure
 * composition built from the derived ranges. The cross-runtime harness runs
 * the composition steps here while taking each data-driven step from the
 * server, which proves that the SQL *composition* reproduces the intended one
 * even when the two runtimes disagree about the data. Without that split, an
 * unrelated primitive difference anywhere in a string could excuse a genuine
 * SQL regression elsewhere in it.
 */
export const CANDIDATE_COMPOSITION = {
  /** Before lowercasing: the two gaps a per-character lower() cannot close. */
  beforeLower(value: string): string {
    return applyFinalSigma(
      value.split(DOTTED_CAPITAL_I).join(DOTTED_CAPITAL_I_LOWER),
    );
  },
  /** After lowercasing: the derived single-character replacement table. */
  afterLower(
    value: string,
    replacements: ReadonlyMap<string, string>,
  ): string {
    let working = value;
    for (const [from, to] of replacements) {
      working = working.split(from).join(to);
    }
    return working;
  },
  /** Between NFD and NFC: drop marks only after a Latin base. */
  stripMarksAfterLatin(value: string): string {
    return value.replace(expressions().markAfterLatin, '');
  },
  /** After NFC: punctuation and whitespace runs collapse, then trim. */
  collapse(value: string): string {
    const { punctuationOrSymbolRun, whitespaceRun } = expressions();
    return value
      .replace(punctuationOrSymbolRun, ' ')
      .replace(whitespaceRun, ' ')
      .trim();
  },
} as const;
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

/**
 * A PostgreSQL string literal in pure ASCII. Every non-ASCII character, every
 * quote and every backslash is emitted as a character-entry escape, so the
 * literal survives any client encoding and nothing in a fixture can terminate
 * the literal early.
 */
export function postgresStringLiteral(value: string): string {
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
 * A double-quoted SQL identifier. Restricted to the shape collation and
 * function names take here, so nothing generated can smuggle SQL through a
 * name.
 */
function quoteIdentifier(name: string): string {
  if (!/^[A-Za-z0-9_-]+$/u.test(name)) {
    throw new Error(`Unsupported SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

/**
 * Which candidate variant to emit. Defaults reproduce the pipeline the parity
 * corpus is generated against; the other combinations exist so the
 * cross-runtime harness can measure what PostgreSQL's `lower()` does and does
 * not do for itself, instead of assuming it.
 */
export type CandidateSqlOptions = Readonly<{
  /** Function name, so variants can coexist in one disposable database. */
  functionName?: string;
  /**
   * How to lowercase.
   *
   * - `collation` — PostgreSQL `lower()`, whose result depends on the
   *   collation (and therefore on the server's ctype or ICU build).
   * - `derived-table` — a `translate()` over every simple lowercase mapping
   *   derived from the oracle's own Unicode tables, which removes the
   *   collation and the server's case data from the pipeline entirely.
   */
  lowerStrategy?: 'collation' | 'derived-table';
  /**
   * Collation pinned on the `lower()` argument. `null` uses the database
   * default, which makes the result depend on how the database was created.
   * Ignored by the `derived-table` strategy.
   */
  lowerCollation?: string | null;
  /**
   * Schema to qualify the function with. `null` emits an unqualified name,
   * which is right for a throwaway comparison variant and wrong for a
   * migration: the production artifact must name its schema so the stored
   * generated-column expressions cannot depend on a session `search_path`.
   */
  schema?: string | null;
  /**
   * `replace` emits `create or replace` (fine for a disposable variant).
   * `create` emits plain `create function`, so re-applying the migration
   * fails loudly instead of silently changing a versioned normalizer that
   * stored columns already depend on.
   */
  createMode?: 'replace' | 'create';
  /**
   * Roles that must be able to execute the function. A generated column is
   * evaluated as the writing role, so every legitimate writer needs EXECUTE
   * or its INSERT/UPDATE fails with a permission error.
   */
  grantExecuteTo?: readonly string[];
  /** Emit the `Final_Sigma` pre-pass a per-character `lower()` cannot do. */
  includeFinalSigma?: boolean;
  /** Emit the U+0130 replacement a per-character `lower()` cannot do. */
  includeDottedI?: boolean;
}>;

type ResolvedCandidateSqlOptions = Required<CandidateSqlOptions>;

export const CANDIDATE_SQL_DEFAULTS: ResolvedCandidateSqlOptions = {
  functionName: 'search_normalize',
  schema: null,
  createMode: 'replace',
  grantExecuteTo: [],
  lowerStrategy: 'collation',
  lowerCollation: null,
  includeFinalSigma: true,
  includeDottedI: true,
};

/**
 * The variant SEARCH-02B.2A recommends for the production migration, on the
 * evidence in `docs/search-normalization-parity.md`:
 *
 * - lowercase through the derived mapping table, so the result cannot depend
 *   on how the database was created (a Turkish collation demonstrably breaks
 *   parity, and a non-Turkish one is an assumption rather than a guarantee);
 * - keep both pre-passes, because the variant without them is the only one
 *   that produced differences PostgreSQL's own Unicode data does not explain.
 *
 * The derived table costs roughly seven times more per value than `lower()`
 * (`translate()` scans a 1,487-character mapping per character). That is
 * measured, recorded in the report, and a decision SEARCH-02B.2B must confirm
 * with the owner, because the retrieval design decides whether stored text is
 * normalized per request at all.
 */
export const RECOMMENDED_CANDIDATE_OPTIONS: CandidateSqlOptions = {
  lowerStrategy: 'derived-table',
  includeFinalSigma: true,
  includeDottedI: true,
};

type SqlStep = Readonly<{
  name: string;
  comment: string;
  expression: (previous: string) => string;
}>;

/**
 * A candidate normalizer for review in SEARCH-02B.2. This is a reference
 * artifact, not a migration: it creates nothing here and is not placed under
 * `supabase/migrations/`.
 */
export function buildCandidateNormalizationSql(
  replacements: ReadonlyMap<string, string>,
  options: CandidateSqlOptions = {},
): string {
  const {
    createMode,
    functionName,
    grantExecuteTo,
    includeDottedI,
    includeFinalSigma,
    lowerCollation,
    lowerStrategy,
    schema,
  } = {
    ...CANDIDATE_SQL_DEFAULTS,
    ...options,
  };

  if (!/^[a-z_][a-z0-9_]*$/u.test(functionName)) {
    throw new Error(`Unsupported function name: ${functionName}`);
  }
  if (schema !== null && !/^[a-z_][a-z0-9_]*$/u.test(schema)) {
    throw new Error(`Unsupported schema: ${schema}`);
  }
  for (const role of grantExecuteTo) {
    if (!/^[a-z_][a-z0-9_]*$/u.test(role)) {
      throw new Error(`Unsupported role: ${role}`);
    }
  }
  const qualifiedName = schema === null ? functionName : `${schema}.${functionName}`;

  const bracket = (name: OracleSetName) =>
    toPostgresBracketExpression(derivePropertyRanges(name));

  const collate =
    lowerCollation === null ? '' : ` collate ${quoteIdentifier(lowerCollation)}`;

  const steps: SqlStep[] = [
    {
      name: 'nfkc',
      comment: '1. compatibility composition',
      expression: (previous) => `normalize(${previous}, NFKC)`,
    },
  ];

  if (includeDottedI) {
    steps.push({
      name: 'dotted_i',
      comment:
        '2. the one Unicode code point whose lowercase form is two code points',
      expression: (previous) =>
        `replace(${previous}, ${postgresStringLiteral(DOTTED_CAPITAL_I)}, ${postgresStringLiteral(DOTTED_CAPITAL_I_LOWER)})`,
    });
  }

  if (includeFinalSigma) {
    steps.push({
      name: 'final_sigma',
      comment:
        '3. context-sensitive lowercase of GREEK CAPITAL LETTER SIGMA, which a\n' +
        '    --    per-character lower() cannot do. The scan skips case-ignorable\n' +
        '    --    characters and must land on a cased, non-case-ignorable one.',
      expression: (previous) => `regexp_replace(
             ${previous},
             '(?<=${bracket('casedNotCaseIgnorable')}${bracket('caseIgnorable')}*)\\u03A3(?!${bracket('caseIgnorable')}*${bracket('casedNotCaseIgnorable')})',
             ${postgresStringLiteral('ς')},
             'g'
           )`,
    });
  }

  if (lowerStrategy === 'derived-table') {
    const pairs = deriveLowercasePairs();
    steps.push({
      name: 'lowered',
      comment:
        '4. lowercase through every simple mapping derived from the oracle, so\n' +
        "    --    the server's collation, ctype and ICU case data are not consulted",
      expression: (previous) =>
        `translate(${previous}, ${postgresStringLiteral(pairs.from)}, ${postgresStringLiteral(pairs.to)})`,
    });
  } else {
    steps.push({
      name: 'lowered',
      comment:
        lowerCollation === null
          ? '4. lowercase in the database default collation'
          : '4. lowercase in a pinned collation, so the result does not depend on\n    --    how the database was created',
      expression: (previous) => `lower(${previous}${collate})`,
    });
  }

  steps.push({
    name: 'replaced',
    comment:
      '5. derived single-character replacements (Russian yo and the\n' +
      '    --    non-decomposing Latin letters), applied after lowercasing',
    expression: (previous) =>
      [...replacements].reduce(
        (inner, [from, to]) =>
          `replace(${inner}, ${postgresStringLiteral(from)}, ${postgresStringLiteral(to)})`,
        previous,
      ),
  });

  steps.push({
    name: 'stripped',
    comment:
      '6-8. decompose, drop combining marks only where the preceding character\n' +
      '    --      is Latin, recompose',
    expression: (previous) => `normalize(
             regexp_replace(
               normalize(${previous}, NFD),
               '(?<=${bracket('latin')})${bracket('mark')}+',
               '',
               'g'
             ),
             NFC
           )`,
  });

  const body = steps
    .map((step, index) => {
      const previous = index === 0 ? 'value' : `${steps[index - 1]?.name}.value`;
      const from = index === 0 ? '' : `\n    from ${steps[index - 1]?.name}`;
      const opening = index === 0 ? '  with ' : '  ), ';
      return `${opening}${step.name} as (\n    -- ${step.comment}\n    select ${step.expression(previous)} as value${from}`;
    })
    .join('\n');

  const last = steps[steps.length - 1]?.name ?? 'nfkc';
  const tag = `$${functionName}$`;

  const grantsSql = grantExecuteTo
    .map(
      (role) => `grant execute on function ${qualifiedName}(text) to ${role};`,
    )
    .join(LINE_BREAK)
    .concat(grantExecuteTo.length > 0 ? LINE_BREAK : '');

  const header =
    schema === null
      ? `-- CANDIDATE ONLY — generated by lib/__fixtures__/searchNormalizationSql.ts.
-- Not a migration: see docs/search-normalization-parity.md before applying.
-- Mirrors lib/expenseSearch.ts normalizeSearchText step for step, in order.`
      : `-- Generated by lib/__fixtures__/searchNormalizationSql.ts — do not edit by hand.
-- Mirrors lib/expenseSearch.ts normalizeSearchText step for step, in order.
-- security invoker (the default) and a pinned search_path: the function reads
-- nothing but its argument, so it needs no elevated rights.`;

  return `${header}
${createMode === 'create' ? 'create' : 'create or replace'} function ${qualifiedName}(value text)
returns text
language sql
immutable
strict
parallel safe
security invoker
set search_path = pg_catalog, pg_temp
as ${tag}
${body}
  )
  -- 9-10. punctuation/symbol runs become a space; collapse and trim
  --       ECMAScript whitespace
  select btrim(
           regexp_replace(
             regexp_replace(${last}.value, '${bracket('punctuationOrSymbol')}+', ' ', 'g'),
             '${bracket('whitespace')}+',
             ' ',
             'g'
           ),
           ' '
         )
  from ${last}
${tag};

revoke all on function ${qualifiedName}(text) from public;
${grantsSql}`;
}

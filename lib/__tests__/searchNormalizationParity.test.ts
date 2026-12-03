import { describe, expect, jest, test } from '@jest/globals';

import {
  MATCHING_EXPENSES,
  MATCHING_FIELDS,
  MATCHING_FIXTURES,
  NORMALIZATION_FIXTURES,
  UNICODE_VERSION_SENSITIVE,
  UNREPRESENTABLE_IN_POSTGRES,
  oracleMatchIds,
  oracleNormalize,
  oracleSearchableText,
} from '../__fixtures__/searchParityCorpus';
import {
  DERIVED_REPLACEMENTS,
  MATCHING_EXPECTED,
  NORMALIZATION_EXPECTED,
  PROBE_COUNTS,
  PROPERTY_RANGE_COUNTS,
  VERSION_SENSITIVE_EXPECTED,
} from '../__fixtures__/searchParityExpected.generated';
import {
  CONTEXT_TEMPLATES,
  DOTTED_CAPITAL_I,
  MAX_CODE_POINT,
  ORACLE_PATTERNS,
  ORACLE_SET_NAMES,
  ORACLE_SET_TESTS,
  RECOMMENDED_CANDIDATE_OPTIONS,
  SURROGATE_RANGE,
  CANDIDATE_COMPOSITION,
  buildCandidateNormalizationSql,
  candidateNormalize,
  casedAndCaseIgnorableCodePoints,
  contextualProbeStrings,
  deriveLowercasePairs,
  derivePropertyRanges,
  parityProbeCodePoints,
  postgresCharacterEntry,
  simpleLower,
  toPostgresBracketExpression,
  type CodePointRange,
} from '../__fixtures__/searchNormalizationSql';

jest.setTimeout(30_000);

const replacements = new Map(DERIVED_REPLACEMENTS);

/** Parses an emitted bracket expression back into ranges, to test the emitter. */
function parseBracketExpression(expression: string): CodePointRange[] {
  const body = expression.slice(1, -1);
  const entry = /\\u([0-9A-F]{4})|\\U([0-9A-F]{8})/gy;
  const ranges: CodePointRange[] = [];
  let index = 0;

  while (index < body.length) {
    entry.lastIndex = index;
    const start = entry.exec(body);
    if (!start) {
      throw new Error(`Unparsable entry at ${index}: ${body.slice(index, index + 12)}`);
    }
    const startCodePoint = parseInt(start[1] ?? start[2] ?? '', 16);
    index = entry.lastIndex;

    if (body[index] === '-') {
      entry.lastIndex = index + 1;
      const end = entry.exec(body);
      if (!end) {
        throw new Error(`Unparsable range end at ${index}`);
      }
      ranges.push([startCodePoint, parseInt(end[1] ?? end[2] ?? '', 16)]);
      index = entry.lastIndex;
      continue;
    }

    ranges.push([startCodePoint, startCodePoint]);
  }

  return ranges;
}

describe('derived Unicode character sets', () => {
  test.each(ORACLE_SET_NAMES)(
    '%s ranges are ascending, disjoint, non-adjacent and in range',
    (name) => {
      const ranges = derivePropertyRanges(name);

      expect(ranges.length).toBeGreaterThan(0);
      let previousEnd = -2;
      for (const [start, end] of ranges) {
        expect(start).toBeLessThanOrEqual(end);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(end).toBeLessThanOrEqual(MAX_CODE_POINT);
        // Non-adjacent: adjacent ranges would mean the collapse step is broken.
        expect(start).toBeGreaterThan(previousEnd + 1);
        previousEnd = end;
      }
    },
  );

  test('no derived range intersects the surrogate block', () => {
    for (const name of ORACLE_SET_NAMES) {
      for (const [start, end] of derivePropertyRanges(name)) {
        expect(end < SURROGATE_RANGE[0] || start > SURROGATE_RANGE[1]).toBe(
          true,
        );
      }
    }
  });

  test('derivation is deterministic and matches the recorded range counts', () => {
    for (const name of ORACLE_SET_NAMES) {
      const first = derivePropertyRanges(name);
      const second = derivePropertyRanges(name);
      expect(second).toEqual(first);
      expect(first.length).toBe(PROPERTY_RANGE_COUNTS[name]);
    }
  });

  test('emitted bracket expressions are ASCII-only and round-trip exactly', () => {
    for (const name of ORACLE_SET_NAMES) {
      const ranges = derivePropertyRanges(name);
      const expression = toPostgresBracketExpression(ranges);

      expect(expression.startsWith('[')).toBe(true);
      expect(expression.endsWith(']')).toBe(true);
      // Pure ASCII keeps the generated SQL independent of client encoding, and
      // no literal bracket-expression metacharacter can leak into it.
      expect(/^[\x20-\x7e]+$/u.test(expression)).toBe(true);
      expect(expression.slice(1, -1)).not.toMatch(/[[\]^]/u);
      expect(parseBracketExpression(expression)).toEqual(ranges);
    }
  });

  test('character-entry escapes use the documented widths', () => {
    expect(postgresCharacterEntry(0x41)).toBe('\\u0041');
    expect(postgresCharacterEntry(0xffff)).toBe('\\uFFFF');
    expect(postgresCharacterEntry(0x10000)).toBe('\\U00010000');
    expect(postgresCharacterEntry(MAX_CODE_POINT)).toBe('\\U0010FFFF');
  });

  test('derived ranges agree with the oracle patterns across the probe set', () => {
    const probes = parityProbeCodePoints();
    expect(probes.length).toBeGreaterThan(20_000);

    for (const name of ORACLE_SET_NAMES) {
      // Expanded once: every derived set is small (at most ~9.5k members), so
      // membership is O(1) and the probe loop stays fast.
      const members = new Set<number>();
      for (const [start, end] of derivePropertyRanges(name)) {
        for (let codePoint = start; codePoint <= end; codePoint += 1) {
          members.add(codePoint);
        }
      }

      const isMember = ORACLE_SET_TESTS[name];
      const mismatches: string[] = [];
      for (const codePoint of probes) {
        if (members.has(codePoint) !== isMember(String.fromCodePoint(codePoint))) {
          mismatches.push(
            `${name} U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`,
          );
        }
      }
      expect(mismatches).toEqual([]);
    }
  });

  test('casedNotCaseIgnorable is exactly cased minus case-ignorable', () => {
    const difference = derivePropertyRanges('casedNotCaseIgnorable');
    const members = new Set<number>();
    for (const [start, end] of difference) {
      for (let codePoint = start; codePoint <= end; codePoint += 1) {
        members.add(codePoint);
      }
    }

    const overlap = casedAndCaseIgnorableCodePoints();
    expect(overlap.length).toBe(PROBE_COUNTS.casedAndCaseIgnorable);
    expect(overlap.length).toBeGreaterThan(0);
    // U+0345 COMBINING GREEK YPOGEGRAMMENI is the counterexample from review.
    expect(overlap).toContain(0x0345);

    for (const codePoint of overlap) {
      expect(members.has(codePoint)).toBe(false);
    }
    for (const codePoint of parityProbeCodePoints()) {
      const character = String.fromCodePoint(codePoint);
      expect(members.has(codePoint)).toBe(
        ORACLE_PATTERNS.cased.test(character) &&
          !ORACLE_PATTERNS.caseIgnorable.test(character),
      );
    }
  });
});

describe('Final_Sigma context (SEARCH-02B.2A correction)', () => {
  /** The superseded context: `Cased Case_Ignorable*` on both sides. */
  const supersededPattern = (() => {
    const classOf = (name: 'cased' | 'caseIgnorable') =>
      derivePropertyRanges(name)
        .map(([start, end]) =>
          start === end
            ? `\\u{${start.toString(16)}}`
            : `\\u{${start.toString(16)}}-\\u{${end.toString(16)}}`,
        )
        .join('');
    const cased = `[${classOf('cased')}]`;
    const ignorable = `[${classOf('caseIgnorable')}]`;
    return new RegExp(
      `(?<=${cased}${ignorable}*)\\u03A3(?!${ignorable}*${cased})`,
      'gu',
    );
  })();

  function supersededSigma(value: string): string {
    return [...value.replace(supersededPattern, 'ς')]
      .map((character) => character.toLowerCase())
      .join('');
  }

  const counterexamples = [
    { label: 'ypogegrammeni before sigma', input: 'ͅΣ' },
    { label: 'ypogegrammeni after sigma', input: 'AΣͅ' },
  ] as const;

  test.each(counterexamples)(
    'the candidate reproduces the oracle for $label',
    ({ input }) => {
      expect(candidateNormalize(input, replacements)).toBe(
        oracleNormalize(input),
      );
    },
  );

  test.each(counterexamples)(
    'the superseded Cased-only context still mis-cases $label',
    ({ input }) => {
      // Pins the defect: a revert to the Cased-only context fails here instead
      // of silently changing search results.
      expect(supersededSigma(input)).not.toBe(oracleNormalize(input));
    },
  );

  test('the superseded context fails for every both-cased-and-ignorable character', () => {
    const failures: string[] = [];
    for (const codePoint of casedAndCaseIgnorableCodePoints()) {
      const input = `${String.fromCodePoint(codePoint)}Σ`;
      if (supersededSigma(input) !== oracleNormalize(input)) {
        failures.push(`U+${codePoint.toString(16).toUpperCase()}`);
      }
    }
    // Every one of them is a genuine counterexample for the before-context.
    expect(failures.length).toBe(PROBE_COUNTS.casedAndCaseIgnorable);
  });
});

describe('multi-character contextual parity', () => {
  test('the probe set is deterministic and covers every context', () => {
    const probes = contextualProbeStrings();
    expect(probes.length).toBe(PROBE_COUNTS.contextualProbes);
    expect(probes).toEqual(contextualProbeStrings());
    expect(new Set(probes.map(({ label }) => label)).size).toBe(probes.length);

    for (const template of CONTEXT_TEMPLATES) {
      expect(
        probes.some(({ label }) => label.startsWith(`${template.label}:`)),
      ).toBe(true);
    }
    // Representable in PostgreSQL text, so the same set replays cross-runtime.
    for (const { value } of probes) {
      expect(value).not.toContain('\u0000');
      // With the u flag a surrogate pair is one code point, so this matches
      // only an unpaired surrogate — which PostgreSQL text cannot hold.
      expect(value).not.toMatch(/[\ud800-\udfff]/u);
    }
  });

  test('candidate matches the oracle in every probed context', () => {
    const mismatches: string[] = [];
    for (const { label, value } of contextualProbeStrings()) {
      if (candidateNormalize(value, replacements) !== oracleNormalize(value)) {
        mismatches.push(label);
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe('candidate composition stages', () => {
  /** The staged pipeline, with the data-driven steps taken from JavaScript. */
  function viaStages(input: string): string {
    const beforeLower = CANDIDATE_COMPOSITION.beforeLower(
      input.normalize('NFKC'),
    );
    const replaced = CANDIDATE_COMPOSITION.afterLower(
      simpleLower(beforeLower),
      replacements,
    );
    const stripped = CANDIDATE_COMPOSITION.stripMarksAfterLatin(
      replaced.normalize('NFD'),
    );
    return CANDIDATE_COMPOSITION.collapse(stripped.normalize('NFC'));
  }

  test.each(NORMALIZATION_FIXTURES)(
    'the stages reproduce the whole pipeline for $label',
    ({ input }) => {
      expect(viaStages(input)).toBe(candidateNormalize(input, replacements));
    },
  );

  test('the stages reproduce the whole pipeline in every probed context', () => {
    // The cross-runtime harness runs these stages while taking NFKC, NFD, NFC
    // and the lowercase step from PostgreSQL, and concludes from a match that
    // the SQL composition is the intended one. That conclusion is only valid
    // while the stages and the whole pipeline agree here.
    const mismatches: string[] = [];
    for (const { label, value } of contextualProbeStrings()) {
      if (viaStages(value) !== candidateNormalize(value, replacements)) {
        mismatches.push(label);
      }
    }
    expect(mismatches).toEqual([]);
  });
});
describe('recent-Unicode canaries', () => {
  test('every canary has exactly one recorded expectation', () => {
    const labels = UNICODE_VERSION_SENSITIVE.map(({ label }) => label);
    expect(labels.length).toBeGreaterThan(0);
    expect(Object.keys(VERSION_SENSITIVE_EXPECTED).sort()).toEqual(
      [...labels].sort(),
    );
  });

  test.each(UNICODE_VERSION_SENSITIVE)(
    'oracle and candidate agree for $label',
    ({ label, input }) => {
      // Gated here, where both sides share one Unicode table; cross-runtime
      // these are informational, because an older server build differs
      // legitimately.
      expect(oracleNormalize(input)).toBe(VERSION_SENSITIVE_EXPECTED[label]);
      expect(candidateNormalize(input, replacements)).toBe(
        VERSION_SENSITIVE_EXPECTED[label],
      );
    },
  );
});

describe('derived replacement table', () => {
  test('is exactly the oracle-confirmed set and is not hand-written', () => {
    // Derived by sweeping every scalar code point (see scripts/search-parity.mjs).
    expect(DERIVED_REPLACEMENTS.map(([from]) => from)).toEqual([
      'æ',
      'ð',
      'ø',
      'þ',
      'đ',
      'ł',
      'œ',
      'ё',
    ]);

    for (const [from, to] of DERIVED_REPLACEMENTS) {
      expect(oracleNormalize(from)).toBe(to);
      // One code point in, so one entry covers every case variant.
      expect([...from]).toHaveLength(1);
    }
  });
});

describe('normalization parity', () => {
  test('every fixture has exactly one recorded expectation', () => {
    const labels = NORMALIZATION_FIXTURES.map(({ label }) => label);
    expect(new Set(labels).size).toBe(labels.length);
    expect(Object.keys(NORMALIZATION_EXPECTED).sort()).toEqual(
      [...labels].sort(),
    );
  });

  test.each(NORMALIZATION_FIXTURES)(
    'oracle output is unchanged for $label',
    ({ label, input }) => {
      expect(oracleNormalize(input)).toBe(NORMALIZATION_EXPECTED[label]);
    },
  );

  test.each(NORMALIZATION_FIXTURES)(
    'candidate pipeline reproduces the oracle for $label',
    ({ label, input }) => {
      expect(candidateNormalize(input, replacements)).toBe(
        NORMALIZATION_EXPECTED[label],
      );
    },
  );

  test('candidate matches the oracle across the whole probe set', () => {
    const mismatches: string[] = [];

    for (const codePoint of parityProbeCodePoints()) {
      const character = String.fromCodePoint(codePoint);
      const expected = oracleNormalize(character);
      if (candidateNormalize(character, replacements) !== expected) {
        mismatches.push(
          `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`,
        );
      }
    }

    expect(mismatches).toEqual([]);
  });

  test('normalized output never contains punctuation, symbols or wildcards', () => {
    // A token is a run of characters that survived the punctuation/symbol pass,
    // so no LIKE or regular-expression metacharacter can ever reach a pattern.
    for (const { input } of NORMALIZATION_FIXTURES) {
      const normalized = oracleNormalize(input);
      expect(normalized).not.toMatch(ORACLE_PATTERNS.punctuationOrSymbol);
      for (const metacharacter of ['%', '_', '\\', '[', ']', '*', '.', '?']) {
        expect(normalized).not.toContain(metacharacter);
      }
      expect(normalized).toBe(normalized.trim());
      expect(normalized).not.toMatch(/ {2}/u);
    }
  });

  test('inputs PostgreSQL text cannot hold are documented, not silently mixed in', () => {
    const parityInputs = new Set(
      NORMALIZATION_FIXTURES.map(({ input }) => input),
    );
    expect(UNREPRESENTABLE_IN_POSTGRES.length).toBeGreaterThan(0);
    for (const { input } of UNREPRESENTABLE_IN_POSTGRES) {
      expect(parityInputs.has(input)).toBe(false);
      // The oracle still accepts them; only PostgreSQL parity is out of scope.
      expect(typeof oracleNormalize(input)).toBe('string');
    }
  });
});

describe('matching parity', () => {
  test('every fixture has exactly one recorded expectation', () => {
    const labels = MATCHING_FIXTURES.map(({ label }) => label);
    expect(new Set(labels).size).toBe(labels.length);
    expect(Object.keys(MATCHING_EXPECTED).sort()).toEqual([...labels].sort());
  });

  test.each(MATCHING_FIXTURES)(
    'oracle matching ids are unchanged for $label',
    ({ label, query }) => {
      expect(oracleMatchIds(query)).toEqual(MATCHING_EXPECTED[label]);
    },
  );

  test('blank and whitespace-only queries still return every record', () => {
    // The local matcher's documented behaviour. The future RPC must NOT ship
    // this to the server: that is a transport contract, not a matcher change.
    expect(MATCHING_EXPECTED.blank).toHaveLength(MATCHING_EXPENSES.length);
    expect(MATCHING_EXPECTED['whitespace-only']).toEqual(
      MATCHING_EXPECTED.blank,
    );
  });

  test('a query that normalizes to empty matches nothing', () => {
    expect(MATCHING_EXPECTED['normalizes-to-empty']).toEqual([]);
  });

  test('the shared field list is exactly what the oracle normalizes and joins', () => {
    expect(MATCHING_FIELDS).toHaveLength(6);
    for (const { field } of MATCHING_FIELDS) {
      // Only this field carries the marker, so a field missing from the list
      // (or added to it) changes the result here.
      expect(oracleSearchableText({ id: 'field-probe', description: '', [field]: 'zzmarker' })).toBe(
        'zzmarker',
      );
    }
    // The join is one space between non-empty fields, so no token spans a
    // field boundary.
    expect(
      oracleSearchableText({
        id: 'join-probe',
        description: 'alfa',
        rawName: null,
        merchantName: '',
        note: 'beta',
      }),
    ).toBe('alfa beta');
  });

  test('tokens are never combined across different records', () => {
    expect(MATCHING_EXPECTED['and-tokens-across-records']).toEqual([]);
    expect(MATCHING_EXPECTED['and-tokens-different-fields']).toEqual([
      'm1-receipt-milk',
    ]);
  });
});

describe('candidate SQL artifact', () => {
  test('is deterministic', () => {
    expect(buildCandidateNormalizationSql(replacements)).toBe(
      buildCandidateNormalizationSql(replacements),
    );
  });

  test('keeps the accepted security and purity constraints', () => {
    const sql = buildCandidateNormalizationSql(replacements);

    expect(sql).toContain('create or replace function search_normalize(value text)');
    expect(sql).toContain('immutable');
    expect(sql).toContain('set search_path = pg_catalog, pg_temp');
    expect(sql).toContain('revoke all on function search_normalize(text) from public');
    expect(sql.toLowerCase()).not.toContain('security definer');
    // A candidate reference artifact, never a migration in this contribution.
    expect(sql).toContain('CANDIDATE ONLY');
    expect(sql).toContain('normalize(value, NFKC)');
    expect(sql).toContain('NFD');
    expect(sql).toContain('NFC');
  });

  test('is pure ASCII so no encoding assumption is needed to apply it', () => {
    expect(/^[\x09\x0a\x20-\x7e]+$/u.test(
      buildCandidateNormalizationSql(replacements).replace(/—/gu, '-'),
    )).toBe(true);
  });

  test('qualifies every column reference so none is ambiguous with the parameter', () => {
    // The function parameter is also called `value`; an unqualified `value` in
    // a select with a FROM clause is ambiguous and PostgreSQL refuses to
    // create the function. Only the first step may use the bare parameter.
    const sql = buildCandidateNormalizationSql(replacements);
    const selectsWithFrom = sql
      .split('\n')
      .filter((line) => /^\s+select /u.test(line) && !line.includes('normalize(value, NFKC)'));
    expect(selectsWithFrom.length).toBeGreaterThan(0);
    for (const line of selectsWithFrom) {
      expect(line).not.toMatch(/[^.\w]value[^.\w]/u);
    }
  });

  test('uses the Final_Sigma context that skips case-ignorable characters', () => {
    const sql = buildCandidateNormalizationSql(replacements);
    const sigma = sql
      .split('\n')
      .find((line) => line.includes('\\u03A3'));
    expect(sigma).toBeDefined();
    const casedNotIgnorable = toPostgresBracketExpression(
      derivePropertyRanges('casedNotCaseIgnorable'),
    );
    const caseIgnorable = toPostgresBracketExpression(
      derivePropertyRanges('caseIgnorable'),
    );
    expect(sigma).toContain(`(?<=${casedNotIgnorable}${caseIgnorable}*)`);
    expect(sigma).toContain(`(?!${caseIgnorable}*${casedNotIgnorable})`);
    // The superseded context used the full Cased set as the terminal class.
    const cased = toPostgresBracketExpression(derivePropertyRanges('cased'));
    expect(sigma).not.toContain(`(?<=${cased}${caseIgnorable}*)`);
  });

  test('emits the variants the cross-runtime harness compares', () => {
    const pinned = buildCandidateNormalizationSql(replacements, {
      functionName: 'search_normalize_icu',
      lowerCollation: 'und-x-icu',
    });
    expect(pinned).toContain(
      'create or replace function search_normalize_icu(value text)',
    );
    expect(pinned).toContain('lower(final_sigma.value collate "und-x-icu")');
    expect(pinned).toContain(
      'revoke all on function search_normalize_icu(text) from public',
    );

    const simpler = buildCandidateNormalizationSql(replacements, {
      functionName: 'search_normalize_plain',
      lowerCollation: 'und-x-icu',
      includeFinalSigma: false,
      includeDottedI: false,
    });
    expect(simpler).not.toContain('\\u03A3');
    expect(simpler).toContain('lower(nfkc.value collate "und-x-icu")');
    // Dropping the optional steps must not break the chain.
    expect(simpler).toContain('from stripped');
  });

  test('can lowercase through a derived mapping table instead of a collation', () => {
    const pairs = deriveLowercasePairs();
    const from = [...pairs.from];
    const to = [...pairs.to];

    expect(from.length).toBe(PROBE_COUNTS.simpleLowercaseMappings);
    expect(to.length).toBe(from.length);
    // translate() is one code point to one code point and takes the first
    // occurrence, so a duplicate source character would silently shadow.
    expect(new Set(from).size).toBe(from.length);
    for (let index = 0; index < from.length; index += 1) {
      expect(to[index]).toBe(from[index]?.toLowerCase());
    }
    // The one multi-code-point mapping stays an enumerated replacement.
    expect(pairs.from).not.toContain(DOTTED_CAPITAL_I);

    const sql = buildCandidateNormalizationSql(replacements, {
      functionName: 'search_normalize_derived_case',
      lowerStrategy: 'derived-table',
    });
    expect(sql).toContain('translate(final_sigma.value');
    // No collation, ctype or ICU case data is consulted by this variant.
    // Comments are excluded: they still describe what lower() cannot do.
    const executable = sql
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n');
    expect(executable).not.toContain('lower(');
    expect(executable).not.toContain('collate');
    expect(sql).toContain('from stripped');
  });

  test('the recommended options are the deterministic-lowercase variant with both pre-passes', () => {
    // The recommendation rests on the cross-runtime evidence: the variant
    // without the pre-passes was the only one to produce differences the
    // server's own Unicode data does not explain.
    expect(RECOMMENDED_CANDIDATE_OPTIONS.lowerStrategy).toBe('derived-table');
    expect(RECOMMENDED_CANDIDATE_OPTIONS.includeFinalSigma).toBe(true);
    expect(RECOMMENDED_CANDIDATE_OPTIONS.includeDottedI).toBe(true);

    const sql = buildCandidateNormalizationSql(
      replacements,
      RECOMMENDED_CANDIDATE_OPTIONS,
    );
    expect(sql).toContain('translate(final_sigma.value');
    expect(sql).toContain('\\u03A3');
    expect(sql).toContain('set search_path = pg_catalog, pg_temp');
  });

  test('refuses names that could smuggle SQL', () => {
    expect(() =>
      buildCandidateNormalizationSql(replacements, {
        functionName: 'bad name',
      }),
    ).toThrow(/function name/iu);
    expect(() =>
      buildCandidateNormalizationSql(replacements, {
        lowerCollation: 'und"; drop table t; --',
      }),
    ).toThrow(/identifier/iu);
  });
});

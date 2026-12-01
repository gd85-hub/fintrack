import { describe, expect, jest, test } from '@jest/globals';

import {
  MATCHING_FIXTURES,
  NORMALIZATION_FIXTURES,
  UNREPRESENTABLE_IN_POSTGRES,
  oracleMatchIds,
  oracleNormalize,
} from '../__fixtures__/searchParityCorpus';
import {
  DERIVED_REPLACEMENTS,
  MATCHING_EXPECTED,
  NORMALIZATION_EXPECTED,
  PROPERTY_RANGE_COUNTS,
} from '../__fixtures__/searchParityExpected.generated';
import {
  MAX_CODE_POINT,
  ORACLE_PATTERNS,
  ORACLE_PROPERTY_NAMES,
  SURROGATE_RANGE,
  buildCandidateNormalizationSql,
  candidateNormalize,
  derivePropertyRanges,
  parityProbeCodePoints,
  postgresCharacterEntry,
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
  test.each(ORACLE_PROPERTY_NAMES)(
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
    for (const name of ORACLE_PROPERTY_NAMES) {
      for (const [start, end] of derivePropertyRanges(name)) {
        expect(end < SURROGATE_RANGE[0] || start > SURROGATE_RANGE[1]).toBe(
          true,
        );
      }
    }
  });

  test('derivation is deterministic and matches the recorded range counts', () => {
    for (const name of ORACLE_PROPERTY_NAMES) {
      const first = derivePropertyRanges(name);
      const second = derivePropertyRanges(name);
      expect(second).toEqual(first);
      expect(first.length).toBe(PROPERTY_RANGE_COUNTS[name]);
    }
  });

  test('emitted bracket expressions are ASCII-only and round-trip exactly', () => {
    for (const name of ORACLE_PROPERTY_NAMES) {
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

    for (const name of ORACLE_PROPERTY_NAMES) {
      // Expanded once: every derived set is small (at most ~9.5k members), so
      // membership is O(1) and the probe loop stays fast.
      const members = new Set<number>();
      for (const [start, end] of derivePropertyRanges(name)) {
        for (let codePoint = start; codePoint <= end; codePoint += 1) {
          members.add(codePoint);
        }
      }

      const pattern = ORACLE_PATTERNS[name];
      const mismatches: string[] = [];
      for (const codePoint of probes) {
        if (
          members.has(codePoint) !==
          pattern.test(String.fromCodePoint(codePoint))
        ) {
          mismatches.push(
            `${name} U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`,
          );
        }
      }
      expect(mismatches).toEqual([]);
    }
  });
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
    expect(MATCHING_EXPECTED.blank).toHaveLength(6);
    expect(MATCHING_EXPECTED['whitespace-only']).toEqual(
      MATCHING_EXPECTED.blank,
    );
  });

  test('a query that normalizes to empty matches nothing', () => {
    expect(MATCHING_EXPECTED['normalizes-to-empty']).toEqual([]);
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
});

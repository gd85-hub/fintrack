/**
 * SEARCH-02B.2A — cross-runtime search-normalization parity.
 *
 *   node scripts/search-parity-postgres.mjs              # the gate
 *   node scripts/search-parity-postgres.mjs --full-sweep # + every scalar code point
 *   node scripts/search-parity-postgres.mjs --perf       # + performance measurements
 *   node scripts/search-parity-postgres.mjs --sql-only   # print the variants, run nothing
 *
 * This executes the generated candidate in a **real PostgreSQL server** and
 * compares its output with the behavioural oracle (lib/expenseSearch.ts). A
 * JavaScript model of PostgreSQL is not evidence of PostgreSQL behaviour, so
 * only this script's results may be cited as cross-runtime parity.
 *
 * Connection: `PARITY_DATABASE_URL`, e.g.
 * `postgresql://postgres:postgres@localhost:5432/postgres`. The target must be
 * a disposable database: the script refuses anything that is not a loopback or
 * CI service host, writes only temporary tables plus the candidate functions,
 * and never reads application data. It needs `psql` on PATH and nothing else —
 * no new dependency, no driver.
 *
 * Any mismatch, missing tool or refused connection exits non-zero.
 */

import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import {
  createSession,
  emit,
  insertRows,
  marked,
  psqlVersion,
} from './pg-harness.mjs';

register('./ts-extension-resolver.mjs', import.meta.url);

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const moduleUrl = (relative) =>
  pathToFileURL(path.join(repoRoot, relative)).href;

const corpus = await import(
  moduleUrl('lib/__fixtures__/searchParityCorpus.ts')
);
const sqlModule = await import(
  moduleUrl('lib/__fixtures__/searchNormalizationSql.ts')
);

const {
  MATCHING_EXPENSES,
  MATCHING_FIELDS,
  MATCHING_FIXTURES,
  NORMALIZATION_FIXTURES,
  UNICODE_VERSION_SENSITIVE,
  oracleMatchIds,
  oracleNormalize,
  oracleSearchableText,
} = corpus;
const {
  MAX_CODE_POINT,
  SURROGATE_RANGE,
  CANDIDATE_COMPOSITION,
  DOTTED_CAPITAL_I,
  DOTTED_CAPITAL_I_LOWER,
  applyFinalSigma,
  buildCandidateNormalizationSql,
  contextualProbeStrings,
  deriveLowercasePairs,
  derivePropertyRanges,
  deriveReplacements,
  postgresStringLiteral,
  toPostgresBracketExpression,
} = sqlModule;

const flags = new Set(process.argv.slice(2));
const wantFullSweep = flags.has('--full-sweep');
const wantPerf = flags.has('--perf') || flags.has('--full-sweep');
const sqlOnly = flags.has('--sql-only');
/**
 * `--existing public.search_normalize_v1` gates an already-installed
 * function instead of the comparison variants. SEARCH-02B.2C uses it to pin
 * this corpus to the function the committed migration actually creates,
 * rather than to a freshly generated lookalike.
 */
const existingIndex = process.argv.indexOf('--existing');
const existingFunction =
  existingIndex >= 0 ? process.argv[existingIndex + 1] : null;
if (existingFunction !== null && !/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/u.test(existingFunction)) {
  throw new Error(`Unsupported function name: ${existingFunction}`);
}

const replacements = deriveReplacements(oracleNormalize);
const WHITESPACE_CLASS = toPostgresBracketExpression(
  derivePropertyRanges('whitespace'),
);

/** Candidate variants. The first is the one the corpus is generated against. */
const COMPARISON_VARIANTS = [
  {
    name: 'search_normalize',
    description: 'database default collation; Final_Sigma and U+0130 pre-passes',
    options: {},
    needsIcu: false,
    gated: true,
  },
  {
    name: 'search_normalize_icu',
    description: 'collation pinned to und-x-icu; Final_Sigma and U+0130 pre-passes',
    options: { functionName: 'search_normalize_icu', lowerCollation: 'und-x-icu' },
    needsIcu: true,
    gated: true,
  },
  {
    name: 'search_normalize_icu_plain',
    description:
      'collation pinned to und-x-icu; no pre-passes, so it measures whether ICU does full case mapping by itself',
    options: {
      functionName: 'search_normalize_icu_plain',
      lowerCollation: 'und-x-icu',
      includeFinalSigma: false,
      includeDottedI: false,
    },
    needsIcu: true,
    gated: false,
  },
  {
    name: 'search_normalize_derived_case',
    description:
      'lowercase through a derived translate() table, so no collation, ctype or ICU case data is consulted',
    options: {
      ...sqlModule.RECOMMENDED_CANDIDATE_OPTIONS,
      functionName: 'search_normalize_derived_case',
    },
    needsIcu: false,
    gated: true,
  },
  {
    name: 'search_normalize_tr',
    description:
      'collation pinned to tr-TR-x-icu; expected to FAIL, demonstrating that an unpinned collation is not safe',
    options: {
      functionName: 'search_normalize_tr',
      lowerCollation: 'tr-TR-x-icu',
    },
    needsIcu: true,
    gated: false,
    expectFailure: true,
  },
];

const VARIANTS =
  existingFunction === null
    ? COMPARISON_VARIANTS
    : [
        {
          name: existingFunction,
          description: 'already installed by the committed migration',
          options: {
            ...sqlModule.RECOMMENDED_CANDIDATE_OPTIONS,
            functionName: existingFunction.split('.').pop(),
          },
          needsIcu: false,
          gated: true,
          install: false,
        },
      ];

function variantSql(variant) {
  return buildCandidateNormalizationSql(replacements, variant.options);
}

if (sqlOnly) {
  for (const variant of VARIANTS) {
    process.stdout.write(`-- variant: ${variant.name} — ${variant.description}\n`);
    process.stdout.write(variantSql(variant));
    process.stdout.write('\n');
  }
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Session against the disposable database
// ---------------------------------------------------------------------------

// The connection guard, the ON_ERROR_STOP plumbing and the MARK protocol live
// in scripts/pg-harness.mjs, shared with the retrieval benchmark. The session
// opens inside the run below, so a missing or refused connection string is
// reported as one line rather than a stack trace.
let session = null;
const runSql = (sql, options) => session.runSql(sql, options);

const literal = (value) => postgresStringLiteral(value);


// ---------------------------------------------------------------------------
// Report accumulation
// ---------------------------------------------------------------------------

const report = {
  environment: {},
  variants: [],
  failures: [],
  notes: [],
};

function fail(message, details = []) {
  report.failures.push({ message, details });
}

function heading(text) {
  console.log('');
  console.log(text);
  console.log('-'.repeat(text.length));
}

function describeCodePoints(value) {
  return [...value]
    .map(
      (character) =>
        `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`,
    )
    .join(' ');
}

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

function phaseEnvironment() {
  const payloads = marked(
    runSql(
      [
        emit(
          'database',
          `select jsonb_build_object(
             'version', version(),
             'server_version_num', current_setting('server_version_num'),
             'server_encoding', current_setting('server_encoding'),
             'client_encoding', current_setting('client_encoding'),
             'standard_conforming_strings', current_setting('standard_conforming_strings'),
             'database', to_jsonb(d),
             'icu_collation_available', exists(select 1 from pg_collation where collname = 'und-x-icu'),
             'icu_collation_version', (select collversion from pg_collation where collname = 'und-x-icu'),
             'turkish_collation_available', exists(select 1 from pg_collation where collname = 'tr-TR-x-icu')
           )
           from pg_database d where d.datname = current_database()`,
        ),
      ].join('\n'),
    ).lines,
  );

  const database = payloads.get('database');
  if (!database) {
    throw new Error('Could not read the server environment.');
  }

  // Best effort: icu_unicode_version() exists from PostgreSQL 16 on.
  const icuUnicode = runSql(emit('icu_unicode', 'select to_jsonb(icu_unicode_version())'), {
    allowFailure: true,
  });
  const icuVersion = marked(icuUnicode.lines).get('icu_unicode') ?? null;

  report.environment = {
    psql: psqlVersion(),
    node: process.version,
    nodeUnicode: process.versions.unicode,
    nodeIcu: process.versions.icu,
    ...database,
    icu_unicode_version: icuVersion,
  };

  heading('environment');
  console.log(`  server            ${database.version}`);
  console.log(`  server_encoding   ${database.server_encoding}`);
  console.log(
    `  collate / ctype   ${database.database.datcollate} / ${database.database.datctype}`,
  );
  console.log(
    `  locale provider   ${database.database.datlocprovider}` +
      `  locale=${database.database.datlocale ?? database.database.daticulocale ?? '(none)'}`,
  );
  console.log(
    `  icu collation     available=${database.icu_collation_available}` +
      ` version=${database.icu_collation_version ?? '(none)'}` +
      ` unicode=${icuVersion ?? '(unknown)'}`,
  );
  console.log(
    `  standard_conforming_strings ${database.standard_conforming_strings}`,
  );
  console.log(`  psql              ${report.environment.psql}`);
  console.log(
    `  node              ${process.version} unicode ${process.versions.unicode} icu ${process.versions.icu}`,
  );

  if (database.server_encoding !== 'UTF8') {
    fail(`Server encoding is ${database.server_encoding}; parity requires UTF8.`);
  }
  if (Number(database.server_version_num) < 130000) {
    fail('normalize() requires PostgreSQL 13 or newer.');
  }

  return database;
}

/**
 * The PostgreSQL primitives the candidate depends on, each tested on its own
 * so a failure names the primitive instead of appearing as a parity mismatch.
 * These are the SEARCH-02B.1 §7 risks, retired or confirmed empirically.
 */
function phasePrimitives() {
  const probes = [
    {
      name: 'bracket-escape-single',
      risk: 'character-entry escape inside a bracket expression',
      sql: `select 'A' ~ '[\\u0041]'`,
      expected: 'true',
    },
    {
      name: 'bracket-escape-not-terminating',
      risk: 'an escaped ] inside a bracket expression does not close it',
      sql: `select ']x' ~ '^[\\u005D]x$'`,
      expected: 'true',
    },
    {
      name: 'bracket-escape-range',
      risk: 'escaped range endpoints',
      sql: `select ('M' ~ '[\\u0041-\\u005A]') and not ('m' ~ '[\\u0041-\\u005A]')`,
      expected: 'true',
    },
    {
      name: 'bracket-escape-supplementary',
      risk: 'eight-digit escapes for supplementary-plane endpoints',
      sql: `select (chr(119808) ~ '[\\U0001D400-\\U0001D419]') and not (chr(119834) ~ '[\\U0001D400-\\U0001D419]')`,
      expected: 'true',
    },
    {
      name: 'lookbehind',
      risk: 'lookbehind constraints exist at all (SEARCH-02A claimed they do not)',
      sql: `select regexp_replace(E'a\\u03A3', '(?<=a)\\u03A3', 'X') = E'aX'`,
      expected: 'true',
    },
    {
      name: 'lookbehind-variable-length',
      risk: 'variable-length lookbehind, which the Final_Sigma context needs',
      sql: `select regexp_replace(E'abb\\u03A3', '(?<=ab*)\\u03A3', 'X') = 'abbX'`,
      expected: 'true',
    },
    {
      name: 'negative-lookahead-variable-length',
      risk: 'variable-length negative lookahead',
      sql: `select regexp_replace(E'\\u03A3bb', '\\u03A3(?!b*c)', 'X') = 'Xbb'`,
      expected: 'true',
    },
    {
      name: 'string-literal-escape',
      risk: 'E-string Unicode escapes reach the server as the intended code point',
      sql: `select ${literal('İ')} = chr(304) and ${literal("'")} = chr(39) and ${literal('\\')} = chr(92)`,
      expected: 'true',
    },
    {
      name: 'standard-conforming-strings',
      risk: 'regex backslashes in plain literals reach the regex engine verbatim',
      sql: `select length('\\u0041') = 6`,
      expected: 'true',
    },
    {
      name: 'normalize-available',
      risk: 'normalize() requires PostgreSQL 13+',
      sql: `select normalize(E'\\u0041\\u0301', NFC) = chr(193)`,
      expected: 'true',
    },
    {
      name: 'strpos-literal-substring',
      risk: 'a literal substring primitive with no wildcard interpretation',
      sql: `select strpos('100% _a_', '% _') = 4 and strpos('abc', '') = 1`,
      expected: 'true',
    },
  ];

  heading('PostgreSQL primitives');
  const payloads = marked(
    runSql(
      probes
        .map((probe) => emit(`probe.${probe.name}`, probe.sql))
        .join('\n'),
      { allowFailure: true },
    ).lines,
  );

  for (const probe of probes) {
    const actual = payloads.get(`probe.${probe.name}`);
    const ok = String(actual) === probe.expected;
    console.log(
      `  ${ok ? 'OK  ' : 'FAIL'} ${probe.name.padEnd(36)} ${probe.risk}`,
    );
    if (!ok) {
      fail(
        `primitive ${probe.name} is not available or behaves differently (got ${JSON.stringify(actual)}, expected ${probe.expected}): ${probe.risk}`,
        [probe.sql],
      );
    }
  }

  return probes.every(
    (probe) => String(payloads.get(`probe.${probe.name}`)) === probe.expected,
  );
}

function phaseInstall(database) {
  heading('candidate installation');
  const active = [];

  for (const variant of VARIANTS) {
    if (variant.needsIcu && !database.icu_collation_available) {
      console.log(`  ${variant.name.padEnd(28)} SKIPPED (no ICU collation on this server)`);
      report.notes.push(
        `${variant.name} skipped: the server has no und-x-icu collation.`,
      );
      if (variant.gated) {
        fail(`${variant.name} could not be installed, so its gate did not run.`);
      }
      continue;
    }
    if (
      variant.options.lowerCollation === 'tr-TR-x-icu' &&
      !database.turkish_collation_available
    ) {
      console.log(`  ${variant.name.padEnd(28)} SKIPPED (no tr-TR-x-icu collation)`);
      continue;
    }

    if (variant.install === false) {
      console.log(
        `  ${variant.name.padEnd(30)} already installed — gating the migration’s own function`,
      );
      report.variants.push({ name: variant.name, description: variant.description });
      active.push(variant);
      continue;
    }

    const generationStarted = process.hrtime.bigint();
    const sql = variantSql(variant);
    const generateMs = Number(process.hrtime.bigint() - generationStarted) / 1e6;
    const generatedBytes = Buffer.byteLength(sql, 'utf8');
    const run = runSql(sql);
    console.log(
      `  ${variant.name.padEnd(28)} created  sqlBytes=${generatedBytes}` +
        `  generate=${generateMs.toFixed(0)}ms` +
        `  create=${run.wallMs.toFixed(0)}ms wall (includes psql startup)`,
    );
    report.variants.push({
      name: variant.name,
      description: variant.description,
      generatedBytes,
      generateMs: Number(generateMs.toFixed(1)),
      createWallMs: Number(run.wallMs.toFixed(1)),
    });
    active.push(variant);
  }

  if (active.length === 0) {
    fail('No candidate variant could be installed.');
  }
  return active;
}

/** The SQL expression for one variant's lowercase step, applied to `expr`. */
function lowercaseSql(variant, expr) {
  if (variant.options.lowerStrategy === 'derived-table') {
    const pairs = deriveLowercasePairs();
    return `translate(${expr}, ${literal(pairs.from)}, ${literal(pairs.to)})`;
  }
  const collate =
    variant.options.lowerCollation == null
      ? ''
      : ` collate "${variant.options.lowerCollation}"`;
  return `lower(${expr}${collate})`;
}

/**
 * Runs one data-driven stage on the server for a whole set of intermediate
 * values at once, keyed by label.
 */
function serverStage(name, values, expression) {
  const rows = [...values].map(([label, value]) => [
    literal(label),
    literal(value),
  ]);
  const payloads = marked(
    runSql(
      [
        'drop table if exists parity_stage;',
        'create temporary table parity_stage(label text primary key, value text);',
        insertRows('parity_stage', ['label', 'value'], rows, 2000),
        emit(
          `stage.${name}`,
          `select coalesce(jsonb_object_agg(label, ${expression}), '{}'::jsonb) from parity_stage`,
        ),
      ].join('\n'),
    ).lines,
  );
  const result = payloads.get(`stage.${name}`) ?? {};
  return new Map(Object.entries(result));
}

/**
 * Proves (or disproves) that the SQL composition is the intended one for each
 * mismatching input, by running the composition steps in JavaScript while
 * taking every data-driven step from the server itself.
 *
 * If the reconstruction equals what the server's function returned, the SQL
 * pipeline demonstrably does what the candidate intends, and the difference
 * from the oracle can only come from the server's Unicode data. If it does
 * not, the candidate is at fault — whatever unrelated primitive differences
 * the same string may also contain. This is what stops a known-divergent code
 * point from excusing a regression elsewhere in the same input.
 */
function verifyComposition(variant, mismatches) {
  const inputs = new Map(
    mismatches.map((mismatch, index) => [`m${index}`, mismatch.input ?? '']),
  );

  const afterNfkc = serverStage('nfkc', inputs, 'normalize(value, NFKC)');

  const beforeLower = new Map();
  for (const [label] of inputs) {
    const value = afterNfkc.get(label) ?? '';
    beforeLower.set(
      label,
      variant.options.includeFinalSigma === false &&
        variant.options.includeDottedI === false
        ? value
        : compositionBeforeLower(variant, value),
    );
  }

  const lowered = serverStage(
    'lower',
    beforeLower,
    lowercaseSql(variant, 'value'),
  );

  const replaced = new Map();
  for (const [label] of inputs) {
    replaced.set(
      label,
      CANDIDATE_COMPOSITION.afterLower(lowered.get(label) ?? '', replacements),
    );
  }

  const decomposed = serverStage('nfd', replaced, 'normalize(value, NFD)');

  const stripped = new Map();
  for (const [label] of inputs) {
    stripped.set(
      label,
      CANDIDATE_COMPOSITION.stripMarksAfterLatin(decomposed.get(label) ?? ''),
    );
  }

  const recomposed = serverStage('nfc', stripped, 'normalize(value, NFC)');

  const verdicts = new Map();
  mismatches.forEach((mismatch, index) => {
    const label = `m${index}`;
    const reconstructed = CANDIDATE_COMPOSITION.collapse(
      recomposed.get(label) ?? '',
    );
    verdicts.set(index, {
      reconstructed,
      compositionVerified: reconstructed === (mismatch.actual ?? ''),
    });
  });
  return verdicts;
}

/** The pre-lower composition, honouring the variant's enabled pre-passes. */
function compositionBeforeLower(variant, value) {
  if (
    variant.options.includeFinalSigma !== false &&
    variant.options.includeDottedI !== false
  ) {
    return CANDIDATE_COMPOSITION.beforeLower(value);
  }
  // Only the full combination is a gated variant; the reduced ones are
  // informational, so the closest honest reconstruction is used.
  let working = value;
  if (variant.options.includeDottedI !== false) {
    working = working.split(DOTTED_CAPITAL_I).join(DOTTED_CAPITAL_I_LOWER);
  }
  if (variant.options.includeFinalSigma !== false) {
    working = applyFinalSigma(working);
  }
  return working;
}
/**
 * Decides, from the server's own primitives, whether each mismatch is a
 * difference in the server's Unicode data or a defect in the candidate.
 *
 * The candidate's contract is to compose PostgreSQL primitives so that they
 * reproduce the oracle **given the same Unicode data**. Where the server's data
 * itself differs — a code point the server's build does not know is cased, or
 * decomposes differently — no composition can fix it, and the difference is a
 * runtime fact to record. Everything else is the candidate's fault.
 *
 * Nothing here is asserted: every verdict is computed by asking the server for
 * the primitive and comparing it with Node. A mismatch that no primitive
 * explains is reported as `candidate` and fails the gate.
 */
function attribute(variant, mismatches) {
  if (mismatches.length === 0) {
    return { attributed: [], ledger: [] };
  }

  const collate =
    variant.options.lowerCollation == null
      ? ''
      : ` collate "${variant.options.lowerCollation}"`;

  const codePoints = new Set();
  for (const mismatch of mismatches) {
    for (const character of mismatch.input ?? '') {
      codePoints.add(character.codePointAt(0) ?? 0);
    }
    // Compatibility composition can introduce code points the input never
    // contained, and those carry the properties the later steps see.
    for (const character of (mismatch.input ?? '').normalize('NFKC')) {
      codePoints.add(character.codePointAt(0) ?? 0);
    }
  }

  const rows = [...codePoints]
    .filter((codePoint) => codePoint !== 0)
    .sort((left, right) => left - right)
    .map((codePoint) => [String(codePoint)]);

  const payloads = marked(
    runSql(
      [
        'drop table if exists parity_probe;',
        'create temporary table parity_probe(cp int primary key);',
        insertRows('parity_probe', ['cp'], rows, 4000),
        emit(
          'primitives',
          `select coalesce(jsonb_agg(jsonb_build_object(
             'codePoint', cp,
             'nfkc', normalize(chr(cp), NFKC),
             'nfd', normalize(chr(cp), NFD),
             'lower', lower(chr(cp)${collate}),
             'lowerAfterCased', lower(chr(cp) || chr(931)${collate}),
             'lowerBeforeCased', lower(chr(931) || chr(cp)${collate})
           ) order by cp), '[]'::jsonb)
           from parity_probe`,
        ),
      ].join('\n'),
    ).lines,
  );

  const sigma = 'Σ';
  const ledger = new Map();
  const server = new Map(
    (payloads.get('primitives') ?? []).map((row) => [row.codePoint, row]),
  );

  // A variant that lowercases through the derived table never consults the
  // server's case data, so a difference there cannot excuse its mismatches.
  const usesServerLower = variant.options.lowerStrategy !== 'derived-table';
  // Only a context-sensitive lower() can disagree with Node about the Cased
  // and Case_Ignorable data; a per-character lower() never looks at its
  // neighbours, so comparing a pair there would excuse real defects.
  const contextAware = usesServerLower && detectContextAwareLower(collate);

  function differingPrimitive(codePoint) {
    const row = server.get(codePoint);
    if (!row) {
      return null;
    }
    const character = String.fromCodePoint(codePoint);
    if (row.nfkc !== character.normalize('NFKC')) {
      return 'nfkc';
    }
    if (row.nfd !== character.normalize('NFD')) {
      return 'nfd';
    }
    if (usesServerLower && row.lower !== character.toLowerCase()) {
      return 'lower';
    }
    if (contextAware) {
      if (row.lowerAfterCased !== `${character}${sigma}`.toLowerCase()) {
        return 'lower-context';
      }
      if (row.lowerBeforeCased !== `${sigma}${character}`.toLowerCase()) {
        return 'lower-context';
      }
    }
    return null;
  }

  // Two independent conditions must both hold before a difference may be
  // blamed on the runtime rather than on the candidate.
  const compositions = verifyComposition(variant, mismatches);

  const attributed = mismatches.map((mismatch, index) => {
    const involved = new Set([
      ...(mismatch.input ?? ''),
      ...(mismatch.input ?? '').normalize('NFKC'),
    ]);
    let primitive = null;
    let codePoint = null;
    for (const character of involved) {
      const candidatePoint = character.codePointAt(0) ?? 0;
      const differing = differingPrimitive(candidatePoint);
      if (differing) {
        primitive = differing;
        codePoint = candidatePoint;
        break;
      }
    }

    const composition = compositions.get(index);
    const compositionVerified = composition?.compositionVerified === true;

    if (primitive && compositionVerified) {
      const key = `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')} ${primitive}`;
      ledger.set(key, (ledger.get(key) ?? 0) + 1);
      return {
        ...mismatch,
        cause: 'server-unicode-data',
        codePoint,
        primitive,
        reconstructed: composition?.reconstructed,
      };
    }

    return {
      ...mismatch,
      cause: 'candidate',
      primitive,
      codePoint,
      compositionVerified,
      reconstructed: composition?.reconstructed,
    };
  });

  return {
    attributed,
    ledger: [...ledger].map(([key, count]) => ({ key, count })),
    contextAware,
  };
}

/** Does this collation's lower() apply the context-sensitive Final_Sigma? */
const contextAwareCache = new Map();
function detectContextAwareLower(collate) {
  if (contextAwareCache.has(collate)) {
    return contextAwareCache.get(collate);
  }
  const payloads = marked(
    runSql(
      emit('context', `select lower(chr(913) || chr(931)${collate}) = chr(945) || chr(962)`),
    ).lines,
  );
  const aware = payloads.get('context') === true;
  contextAwareCache.set(collate, aware);
  return aware;
}

/** Loads a (label, input, expected) corpus and compares it per variant. */
function compareNormalization(label, fixtures, variants, { gate }) {
  const rows = fixtures.map(({ label: fixtureLabel, input }) => [
    literal(fixtureLabel),
    literal(input),
    literal(oracleNormalize(input)),
  ]);

  const load = [
    'drop table if exists parity_case;',
    'create temporary table parity_case(label text primary key, input text, expected text);',
    insertRows('parity_case', ['label', 'input', 'expected'], rows),
    'analyze parity_case;',
  ].join('\n');

  heading(`${label} (${fixtures.length} fixtures)`);
  for (const variant of variants) {
    // One psql session per variant, so a variant that cannot execute at all
    // (for example a regex the server refuses to compile) is reported as that
    // variant's failure instead of aborting the other variants' evidence.
    const run = runSql(
      [
        load,
        emit(
          `mismatch.${variant.name}`,
          `select coalesce(jsonb_agg(jsonb_build_object(
             'label', label, 'input', input, 'expected', expected, 'actual', actual
           ) order by label), '[]'::jsonb)
           from (
             select label, input, expected, ${variant.name}(input) as actual
             from parity_case
           ) compared
           where actual is distinct from expected`,
        ),
      ].join('\n'),
      { allowFailure: true },
    );

    const payloads = marked(run.lines);
    if (run.status !== 0 || !payloads.has(`mismatch.${variant.name}`)) {
      const message = run.stderr.trim().split('\n').slice(0, 4).join(' | ');
      console.log(`  ${variant.name.padEnd(28)} EXECUTION ERROR: ${message}`);
      if (variant.gated) {
        fail(`${variant.name} could not execute the ${label}.`, [message]);
      } else {
        report.notes.push(
          `${variant.name} could not execute the ${label}: ${message}`,
        );
      }
      continue;
    }

    const mismatches = payloads.get(`mismatch.${variant.name}`) ?? [];

    if (mismatches.length === 0) {
      console.log(`  ${variant.name.padEnd(30)} MATCHES the oracle`);
      if (variant.expectFailure) {
        report.notes.push(
          `${variant.name} matched the oracle on ${label}; the collation demonstration found no difference here.`,
        );
      }
      continue;
    }

    const { attributed, ledger } = attribute(variant, mismatches);
    const candidateFaults = attributed.filter(
      (entry) => entry.cause === 'candidate',
    );
    const dataDifferences = attributed.length - candidateFaults.length;

    console.log(
      `  ${variant.name.padEnd(30)} ${attributed.length} difference(s):` +
        ` ${candidateFaults.length} candidate, ${dataDifferences} server Unicode data`,
    );
    for (const entry of (candidateFaults.length > 0
      ? candidateFaults
      : attributed
    ).slice(0, 8)) {
      console.log(
        `      ${entry.cause === 'candidate' ? 'CANDIDATE' : entry.primitive.padEnd(9)}` +
          ` ${entry.label}: input=[${describeCodePoints(entry.input)}]` +
          ` oracle=[${describeCodePoints(entry.expected)}]` +
          ` postgres=[${describeCodePoints(entry.actual ?? '')}]` +
          (entry.cause === 'candidate'
            ? ` composition=${entry.compositionVerified ? 'verified' : 'DIFFERS'}` +
              ` reconstructed=[${describeCodePoints(entry.reconstructed ?? '')}]`
            : ''),
      );
    }
    if (ledger.length > 0) {
      console.log(
        `      server Unicode data differs for: ${ledger
          .map(({ key, count }) => `${key}(×${count})`)
          .join(' ')}`,
      );
    }

    if (variant.expectFailure) {
      report.notes.push(
        `${variant.name} differs on ${label} in ${attributed.length} fixture(s)` +
          ` (${candidateFaults.length} not explained by server Unicode data), as expected for a Turkish collation.`,
      );
      continue;
    }

    if (dataDifferences > 0) {
      report.notes.push(
        `${variant.name} / ${label}: ${dataDifferences} difference(s) explained by the server's own Unicode data (${ledger
          .map(({ key }) => key)
          .join(', ')}).`,
      );
    }

    if (!variant.gated || gate === 'informational') {
      report.notes.push(
        `${variant.name} / ${label}: ${attributed.length} informational difference(s), ${candidateFaults.length} not explained by server Unicode data.`,
      );
      continue;
    }

    const unacceptable = gate === 'strict' ? attributed : candidateFaults;
    if (unacceptable.length > 0) {
      fail(
        `${variant.name}: ${unacceptable.length} ${label} mismatch(es) the candidate is responsible for.`,
        unacceptable.slice(0, 20).map(
          (entry) =>
            `${entry.label}: input=[${describeCodePoints(entry.input)}] oracle=[${describeCodePoints(entry.expected)}] postgres=[${describeCodePoints(entry.actual ?? '')}] cause=${entry.cause}${entry.primitive ? `/${entry.primitive}` : ''} composition=${entry.compositionVerified === false ? 'DIFFERS' : 'verified'}`,
        ),
      );
    }
  }
}

function phaseMatching(variants) {
  const expenseRows = MATCHING_EXPENSES.map((row, index) => [
    String(index),
    literal(row.id),
    ...MATCHING_FIELDS.map(({ field }) => {
      const value = row[field];
      return value === null || value === undefined ? 'null' : literal(value);
    }),
    literal(oracleSearchableText(row)),
  ]);

  const queryRows = MATCHING_FIXTURES.map(({ label, query }, index) => [
    String(index),
    literal(label),
    literal(query),
    literal(JSON.stringify(oracleMatchIds(query))),
  ]);

  const columns = ['ord', 'id', ...MATCHING_FIELDS.map(({ column }) => column), 'expected_text'];

  for (const variant of variants.filter((candidate) => !candidate.expectFailure)) {
    const join = MATCHING_FIELDS.map(
      ({ column }) => `nullif(${variant.name}(${column}), '')`,
    ).join(',\n               ');

    const statements = [
      'drop table if exists parity_expense;',
      `create temporary table parity_expense(${columns
        .map((column) => (column === 'ord' ? 'ord int' : `${column} text`))
        .join(', ')});`,
      insertRows('parity_expense', columns, expenseRows),
      'drop table if exists parity_query;',
      'create temporary table parity_query(ord int, label text, query text, expected jsonb);',
      insertRows('parity_query', ['ord', 'label', 'query', 'expected'], queryRows),
      'drop table if exists parity_doc;',
      `create temporary table parity_doc as
         select ord, id, expected_text,
                concat_ws(' ',
               ${join}
                ) as searchable
         from parity_expense;`,
      'analyze parity_doc;',
      // 1. the field join itself
      emit(
        'join',
        `select coalesce(jsonb_agg(jsonb_build_object(
             'id', id, 'expected', expected_text, 'actual', searchable
           ) order by ord), '[]'::jsonb)
           from parity_doc where searchable is distinct from expected_text`,
      ),
      // 2. AND-token matching with a literal substring primitive (strpos),
      //    plus the two transport guards the client contract requires.
      emit(
        'match',
        `select coalesce(jsonb_agg(jsonb_build_object(
             'label', label, 'query', query, 'expected', expected, 'actual', actual
           ) order by ord), '[]'::jsonb)
           from (
             select q.ord, q.label, q.query, q.expected,
                    case
                      when regexp_replace(q.query, '${WHITESPACE_CLASS}+', '', 'g') = ''
                        then (select coalesce(jsonb_agg(d.id order by d.ord), '[]'::jsonb) from parity_doc d)
                      when ${variant.name}(q.query) = '' then '[]'::jsonb
                      else (
                        select coalesce(jsonb_agg(d.id order by d.ord), '[]'::jsonb)
                        from parity_doc d
                        where (
                          select bool_and(strpos(d.searchable, token) > 0)
                          from unnest(string_to_array(${variant.name}(q.query), ' ')) as token
                        )
                      )
                    end as actual
             from parity_query q
           ) compared
           where actual is distinct from expected`,
      ),
    ];

    const payloads = marked(runSql(statements.join('\n')).lines);
    const joinMismatches = payloads.get('join') ?? [];
    const matchMismatches = payloads.get('match') ?? [];

    heading(`matching in SQL — ${variant.name}`);
    console.log(
      `  field join (concat_ws of ${MATCHING_FIELDS.length} normalized fields):` +
        ` ${joinMismatches.length === 0 ? `all ${MATCHING_EXPENSES.length} records match` : `${joinMismatches.length} mismatch(es)`}`,
    );
    console.log(
      `  AND-token matching via strpos (${MATCHING_FIXTURES.length} queries):` +
        ` ${matchMismatches.length === 0 ? 'all queries return the oracle ids' : `${matchMismatches.length} mismatch(es)`}`,
    );

    for (const mismatch of joinMismatches.slice(0, 5)) {
      console.log(
        `      ${mismatch.id}: oracle=${JSON.stringify(mismatch.expected)} postgres=${JSON.stringify(mismatch.actual)}`,
      );
    }
    for (const mismatch of matchMismatches.slice(0, 8)) {
      console.log(
        `      ${mismatch.label}: query=${JSON.stringify(mismatch.query)}` +
          ` oracle=${JSON.stringify(mismatch.expected)} postgres=${JSON.stringify(mismatch.actual)}`,
      );
    }

    if (variant.gated) {
      if (joinMismatches.length > 0) {
        fail(
          `${variant.name}: ${joinMismatches.length} field-join mismatch(es).`,
          joinMismatches.map(
            (mismatch) =>
              `${mismatch.id}: oracle=${JSON.stringify(mismatch.expected)} postgres=${JSON.stringify(mismatch.actual)}`,
          ),
        );
      }
      if (matchMismatches.length > 0) {
        fail(
          `${variant.name}: ${matchMismatches.length} matching mismatch(es).`,
          matchMismatches.map(
            (mismatch) =>
              `${mismatch.label}: query=${JSON.stringify(mismatch.query)} oracle=${JSON.stringify(mismatch.expected)} postgres=${JSON.stringify(mismatch.actual)}`,
          ),
        );
      }
    }
  }
}

/** Every PostgreSQL-representable scalar code point, in bounded batches. */
function phaseFullSweep(variants) {
  const BATCH = 8192;
  const gatedVariants = variants.filter((variant) => variant.gated);
  heading('full scalar sweep (PostgreSQL-representable code points)');
  console.log(
    `  NUL and the surrogate block are excluded: PostgreSQL text cannot hold them.`,
  );

  // Oracle digests are variant-independent, so they are computed once. A
  // digest per batch keeps the comparison exact while sending a few hundred
  // bytes per batch instead of a megabyte of expectations.
  const oracleStarted = process.hrtime.bigint();
  const expected = [];
  for (let from = 1; from <= MAX_CODE_POINT; from += BATCH) {
    const to = Math.min(from + BATCH - 1, MAX_CODE_POINT);
    const codePoints = [];
    for (let codePoint = from; codePoint <= to; codePoint += 1) {
      if (codePoint >= SURROGATE_RANGE[0] && codePoint <= SURROGATE_RANGE[1]) {
        continue;
      }
      codePoints.push(codePoint);
    }
    if (codePoints.length === 0) {
      continue;
    }
    expected.push({
      from,
      to,
      count: codePoints.length,
      digest: createHash('md5')
        .update(
          codePoints
            .map((codePoint) => oracleNormalize(String.fromCodePoint(codePoint)))
            .join('\n'),
          'utf8',
        )
        .digest('hex'),
    });
  }
  const oracleMs = Number(process.hrtime.bigint() - oracleStarted) / 1e6;
  console.log(
    `  oracle digests for ${expected.length} batches computed in ${(oracleMs / 1000).toFixed(1)}s`,
  );

  for (const variant of gatedVariants) {
    let checked = 0;
    const suspectBatches = [];
    const started = process.hrtime.bigint();

    for (const batch of expected) {
      const payloads = marked(
        runSql(
          emit(
            'digest',
            `select to_jsonb(md5(string_agg(${variant.name}(chr(cp)), E'\\n' order by cp)))
               from generate_series(${batch.from}, ${batch.to}) cp
               where cp <> 0 and (cp < ${SURROGATE_RANGE[0]} or cp > ${SURROGATE_RANGE[1]})`,
          ),
        ).lines,
      );

      checked += batch.count;
      if (payloads.get('digest') !== batch.digest) {
        suspectBatches.push([batch.from, batch.to]);
      }
    }

    const batches = expected.length;
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    console.log(
      `  ${variant.name}: checked=${checked} batches=${batches}` +
        ` suspect=${suspectBatches.length} wall=${(elapsedMs / 1000).toFixed(1)}s`,
    );

    const mismatches = [];
    for (const [from, to] of suspectBatches) {
      mismatches.push(...drillBatch(variant, from, to));
    }

    if (mismatches.length === 0) {
      console.log('    no mismatch');
      continue;
    }

    const { attributed, ledger } = attribute(
      variant,
      mismatches.map((mismatch) => ({
        ...mismatch,
        label: `U+${mismatch.codePoint.toString(16).toUpperCase().padStart(4, '0')}`,
        input: String.fromCodePoint(mismatch.codePoint),
      })),
    );
    const candidateFaults = attributed.filter(
      (entry) => entry.cause === 'candidate',
    );

    console.log(
      `    ${attributed.length} differing code point(s):` +
        ` ${candidateFaults.length} candidate,` +
        ` ${attributed.length - candidateFaults.length} server Unicode data`,
    );
    for (const entry of (candidateFaults.length > 0
      ? candidateFaults
      : attributed
    ).slice(0, 25)) {
      console.log(
        `      ${entry.cause === 'candidate' ? 'CANDIDATE' : entry.primitive.padEnd(9)}` +
          ` ${entry.label} oracle=[${describeCodePoints(entry.expected)}]` +
          ` postgres=[${describeCodePoints(entry.actual ?? '')}]`,
      );
    }
    console.log(
      `      server Unicode data differs for ${ledger.length} code point/primitive pair(s)`,
    );

    report.notes.push(
      `${variant.name} full sweep: ${attributed.length} of ${checked} code points differ;` +
        ` ${attributed.length - candidateFaults.length} are explained by the server's own Unicode data.`,
    );

    if (candidateFaults.length > 0) {
      fail(
        `${variant.name}: ${candidateFaults.length} scalar code point(s) differ for reasons the server's Unicode data does not explain.`,
        candidateFaults
          .slice(0, 40)
          .map(
            (entry) =>
              `${entry.label} oracle=[${describeCodePoints(entry.expected)}] postgres=[${describeCodePoints(entry.actual ?? '')}]`,
          ),
      );
    }
  }
}

/** Row-level comparison inside one suspect batch. */
function drillBatch(variant, from, to) {
  const rows = [];
  for (let codePoint = from; codePoint <= to; codePoint += 1) {
    if (
      codePoint === 0 ||
      (codePoint >= SURROGATE_RANGE[0] && codePoint <= SURROGATE_RANGE[1])
    ) {
      continue;
    }
    rows.push([
      String(codePoint),
      literal(oracleNormalize(String.fromCodePoint(codePoint))),
    ]);
  }

  const payloads = marked(
    runSql(
      [
        'drop table if exists parity_sweep;',
        'create temporary table parity_sweep(cp int primary key, expected text);',
        insertRows('parity_sweep', ['cp', 'expected'], rows, 4000),
        emit(
          'rows',
          `select coalesce(jsonb_agg(jsonb_build_object(
             'codePoint', cp, 'expected', expected, 'actual', actual
           ) order by cp), '[]'::jsonb)
           from (select cp, expected, ${variant.name}(chr(cp)) as actual from parity_sweep) compared
           where actual is distinct from expected`,
        ),
      ].join('\n'),
    ).lines,
  );

  return payloads.get('rows') ?? [];
}

function phasePerformance(variants) {
  heading('performance in PostgreSQL');
  console.log(
    '  Server-side milliseconds from clock_timestamp() inside one DO block;',
  );
  console.log(
    '  process startup and transport are reported separately as wall time.',
  );

  const SHORT = [
    'Mlijeko 2,8% masti',
    'MLIJEKO 2.8% 1L',
    'Čokolada Milka 100g',
    'Taxi ride',
    'Café latte',
    '100% juice',
  ];
  const MIXED = [
    'Молоко 3,2% ДОБРОЕ',
    'ΓΑΛΑ ΦΡΕΣΚΟ 1Λ',
    'Kafić «Идея» — café crème',
    'İstanbul ıspanak böreği',
    'ŽITO đevrek ćevapi šunka',
  ];
  const LONG = [
    `${'Račun br. 1369800 — kupovina u marketu, '.repeat(8)}hvala na poseti!`,
    `${'Заметка: оплата картой, чек сохранён, позиции проверены. '.repeat(6)}итого`,
  ];

  const seed = (name, values) =>
    `insert into perf_seed(kind, value) values ${values
      .map((value) => `(${literal(name)}, ${literal(value)})`)
      .join(', ')};`;

  for (const variant of variants.filter((candidate) => candidate.gated)) {
    const statements = [
      'drop table if exists perf_seed;',
      'create temporary table perf_seed(kind text, value text);',
      seed('short', SHORT),
      seed('mixed', MIXED),
      seed('long', LONG),
      'drop table if exists perf_input;',
      `create temporary table perf_input as
         select 'short'::text as kind, (select value from perf_seed where kind='short' offset (g % ${SHORT.length}) limit 1) as value
         from generate_series(1, 10000) g
         union all
         select 'mixed', (select value from perf_seed where kind='mixed' offset (g % ${MIXED.length}) limit 1)
         from generate_series(1, 1000) g
         union all
         select 'long', (select value from perf_seed where kind='long' offset (g % ${LONG.length}) limit 1)
         from generate_series(1, 1000) g;`,
      'analyze perf_input;',
      'drop table if exists perf_result;',
      'create temporary table perf_result(label text, rows int, server_ms double precision);',
      `do $perf$
       declare
         t0 timestamptz;
         sample text;
       begin
         select value into sample from perf_input where kind = 'short' limit 1;

         -- First call in this session: includes regex compilation.
         t0 := clock_timestamp();
         perform ${variant.name}(sample);
         insert into perf_result values ('first-call-cold-regex', 1, extract(epoch from clock_timestamp() - t0) * 1000);

         t0 := clock_timestamp();
         perform ${variant.name}(sample) from generate_series(1, 1000);
         insert into perf_result values ('warm-1000-calls-one-value', 1000, extract(epoch from clock_timestamp() - t0) * 1000);

         t0 := clock_timestamp();
         perform ${variant.name}(value) from perf_input where kind = 'short' limit 1000;
         insert into perf_result values ('short-descriptions-1000', 1000, extract(epoch from clock_timestamp() - t0) * 1000);

         t0 := clock_timestamp();
         perform ${variant.name}(value) from perf_input where kind = 'short';
         insert into perf_result values ('short-descriptions-10000', 10000, extract(epoch from clock_timestamp() - t0) * 1000);

         t0 := clock_timestamp();
         perform ${variant.name}(value) from perf_input where kind = 'mixed';
         insert into perf_result values ('mixed-multilingual-1000', 1000, extract(epoch from clock_timestamp() - t0) * 1000);

         t0 := clock_timestamp();
         perform ${variant.name}(value) from perf_input where kind = 'long';
         insert into perf_result values ('long-notes-1000', 1000, extract(epoch from clock_timestamp() - t0) * 1000);
       end
       $perf$;`,
      emit(
        'perf',
        `select coalesce(jsonb_agg(jsonb_build_object(
           'label', label, 'rows', rows, 'serverMs', round(server_ms::numeric, 2)
         ) order by label), '[]'::jsonb) from perf_result`,
      ),
    ];

    const run = runSql(statements.join('\n'));
    const rows = marked(run.lines).get('perf') ?? [];

    console.log(`  ${variant.name}:`);
    for (const row of rows) {
      const perRow = Number(row.serverMs) / Math.max(row.rows, 1);
      console.log(
        `    ${String(row.label).padEnd(28)} rows=${String(row.rows).padStart(5)}` +
          ` server=${String(row.serverMs).padStart(9)}ms` +
          ` per-row=${perRow.toFixed(3)}ms`,
      );
    }
    report.variants
      .filter((entry) => entry.name === variant.name)
      .forEach((entry) => {
        entry.performance = rows;
      });
  }

  const baseline = runSql(emit('ping', `select 1`));
  console.log(
    `  psql round trip for 'select 1': ${baseline.wallMs.toFixed(0)}ms wall (process startup + connect + query)`,
  );
  report.notes.push(
    `psql invocation overhead measured at ${baseline.wallMs.toFixed(0)} ms for a trivial query.`,
  );
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

try {
  session = createSession({
    url: process.env.PARITY_DATABASE_URL,
    envName: 'PARITY_DATABASE_URL',
    prefix: 'search-parity-',
  });
  psqlVersion();

  const database = phaseEnvironment();
  phasePrimitives();
  const variants = phaseInstall(database);

  // The corpus is real-world text: it must match exactly, with no appeal to
  // runtime differences.
  compareNormalization('normalization corpus', NORMALIZATION_FIXTURES, variants, {
    gate: 'strict',
  });
  // The derived probe set deliberately reaches the newest Unicode blocks, so a
  // difference there is allowed only when the server's own primitives explain
  // it.
  compareNormalization(
    'multi-character contextual probes',
    contextualProbeStrings().map(({ label, value }) => ({ label, input: value })),
    variants,
    { gate: 'attributed' },
  );
  compareNormalization(
    'recent-Unicode canaries',
    UNICODE_VERSION_SENSITIVE,
    variants,
    { gate: 'informational' },
  );
  phaseMatching(variants);

  if (wantFullSweep) {
    phaseFullSweep(variants);
  } else {
    report.notes.push(
      'Full scalar sweep skipped: pass --full-sweep to run it against the disposable database.',
    );
  }

  if (wantPerf) {
    phasePerformance(variants);
  }

  heading('verdict');
  for (const note of report.notes) {
    console.log(`  note: ${note}`);
  }
  if (report.failures.length === 0) {
    console.log('  PASS: PostgreSQL reproduces the oracle for every gated comparison.');
  } else {
    console.log(`  FAIL: ${report.failures.length} gate(s) did not pass.`);
    for (const failure of report.failures) {
      console.log(`    - ${failure.message}`);
      for (const detail of failure.details.slice(0, 20)) {
        console.log(`        ${detail}`);
      }
    }
    process.exitCode = 1;
  }
} catch (error) {
  console.error('');
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  session?.dispose();
}

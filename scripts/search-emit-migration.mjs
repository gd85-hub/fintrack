/**
 * SEARCH-02B.2C — emit the versioned search-normalization migration.
 *
 *   node scripts/search-emit-migration.mjs            # print it
 *   node scripts/search-emit-migration.mjs --write    # write/refresh the file
 *   node scripts/search-emit-migration.mjs --checksum # print the artifact digest
 *
 * The migration is a **frozen artifact**: it is generated once, committed, and
 * applied verbatim. Nothing generates normalizer behaviour at application
 * startup or at deploy time, and `lib/__tests__/searchMigration.test.ts`
 * re-derives this file and fails if the committed bytes differ — which is also
 * how a Unicode-data change in the generator's runtime is detected.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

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

const { oracleNormalize } = corpus;
const {
  RECOMMENDED_CANDIDATE_OPTIONS,
  buildCandidateNormalizationSql,
  deriveReplacements,
} = sqlModule;

export const MIGRATION_PATH =
  'supabase/migrations/20261203000000_search_normalization_v1.sql';

/** Roles that write rows whose generated columns must be computed. */
const WRITER_ROLES = ['authenticated', 'service_role'];

export const NORMALIZER_OPTIONS = {
  ...RECOMMENDED_CANDIDATE_OPTIONS,
  functionName: 'search_normalize_v1',
  schema: 'public',
  createMode: 'create',
  grantExecuteTo: WRITER_ROLES,
};

/** The six stored columns, in the oracle's field order. */
export const STORED_COLUMNS = [
  { table: 'expenses', column: 'description_norm', source: 'description' },
  { table: 'expenses', column: 'raw_name_norm', source: 'raw_name' },
  { table: 'expenses', column: 'note_norm', source: 'note' },
  { table: 'merchants', column: 'name_norm', source: 'name' },
  { table: 'categories', column: 'name_norm', source: 'name' },
  { table: 'receipts', column: 'merchant_label_norm', source: 'merchant_label' },
];

/** The function artifact on its own, so its digest is stable and citable. */
export function buildNormalizerSql() {
  return buildCandidateNormalizationSql(
    deriveReplacements(oracleNormalize),
    NORMALIZER_OPTIONS,
  );
}

export function checksum(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function generatedColumn({ column, source }) {
  return `  add column ${column} text generated always as (public.search_normalize_v1(${source})) stored`;
}

export function buildMigrationSql() {
  const normalizer = buildNormalizerSql();
  const digest = checksum(normalizer);
  const expenseColumns = STORED_COLUMNS.filter(
    (entry) => entry.table === 'expenses',
  );

  const singleColumn = (table) => {
    const entry = STORED_COLUMNS.find((candidate) => candidate.table === table);
    return `alter table public.${table}\n${generatedColumn(entry)};`;
  };

  return `-- SEARCH-02B.2C — versioned search normalization and stored columns.
--
-- Authored and verified in disposable PostgreSQL 15 and 17 only. Committing
-- this file does NOT apply it: see docs/search-normalization-migration.md for
-- the owner-facing runbook, preflight queries and rollback procedure.
--
-- GENERATED ARTIFACT — do not edit by hand. Regenerate with
--   node scripts/search-emit-migration.mjs --write
-- lib/__tests__/searchMigration.test.ts re-derives this file and fails if the
-- committed bytes differ, which is also how a Unicode-data change in the
-- generator's runtime is detected.
--
--   generator      lib/__fixtures__/searchNormalizationSql.ts
--   oracle         lib/expenseSearch.ts (unchanged by this migration)
--   unicode data   Unicode ${process.versions.unicode}, ICU ${process.versions.icu}
--                  (the artifact's content depends on these tables, not on
--                   the Node build; the generating Node version is recorded
--                   in HANDOFF.md and docs/search-normalization-migration.md)
--   normalizer     public.search_normalize_v1(text)
--   artifact bytes ${Buffer.byteLength(normalizer, 'utf8')}
--   artifact sha256 ${digest}
--
-- Session policy for this migration. Plain SET rather than SET LOCAL on
-- purpose: SET LOCAL is silently ineffective outside a transaction block, and
-- a safety policy that can silently not apply is worse than none. Apply the
-- whole file in one transaction so a failure rolls everything back.
--
-- standard_conforming_strings: the regex patterns below are plain
-- single-quoted literals whose backslashes must reach the regex engine
-- verbatim.
set standard_conforming_strings = on;
-- lock_timeout: each ALTER TABLE needs ACCESS EXCLUSIVE. Without a bound the
-- migration would queue behind application traffic and block every reader
-- behind it; with one it fails fast and can be retried in a quiet window.
set lock_timeout = '5s';
-- statement_timeout: adding three stored generated columns rewrites the table,
-- proportional to row count (~0.4 ms per expense row for three columns in the
-- SEARCH-02B.2B benchmark, so ~40 s per 100k rows on that hardware). Fifteen
-- minutes bounds a deployed table an order of magnitude larger while still
-- guaranteeing the migration cannot hang indefinitely.
set statement_timeout = '15min';

${normalizer}
comment on function public.search_normalize_v1(text) is
  'Search normalization v1. Mirrors lib/expenseSearch.ts normalizeSearchText. Never change this function in place: stored generated columns depend on it and PostgreSQL does not recompute them. Add v2 and migrate instead.';

-- The three expense columns are added in ONE statement, so the table is
-- rewritten once instead of three times.
alter table public.expenses
${expenseColumns.map(generatedColumn).join(',\n')};

${singleColumn('merchants')}

${singleColumn('categories')}

${singleColumn('receipts')}

${STORED_COLUMNS.map(
  ({ table, column, source }) =>
    `comment on column public.${table}.${column} is\n  'Generated from ${source} by public.search_normalize_v1. Not writable; rebuild explicitly if the normalizer version changes.';`,
).join('\n')}

reset statement_timeout;
reset lock_timeout;
`;
}

const mode = process.argv[2] ?? '--print';
const target = path.join(repoRoot, MIGRATION_PATH);

if (mode === '--write') {
  const sql = buildMigrationSql();
  writeFileSync(target, sql, 'utf8');
  console.log(
    `wrote ${MIGRATION_PATH} (${Buffer.byteLength(sql, 'utf8')} bytes, sha256 ${checksum(sql).slice(0, 16)}…)`,
  );
} else if (mode === '--checksum') {
  const normalizer = buildNormalizerSql();
  const committed = readFileSync(target, 'utf8');
  console.log(`normalizer sha256 ${checksum(normalizer)}`);
  console.log(`migration  sha256 ${checksum(committed)}`);
  console.log(
    `committed file matches generator: ${committed.split('\r\n').join('\n') === buildMigrationSql()}`,
  );
} else {
  process.stdout.write(buildMigrationSql());
}

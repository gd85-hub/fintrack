import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from '@jest/globals';

import {
  MATCHING_FIELDS,
  oracleNormalize,
} from '../__fixtures__/searchParityCorpus';
import {
  RECOMMENDED_CANDIDATE_OPTIONS,
  buildCandidateNormalizationSql,
  deriveReplacements,
} from '../__fixtures__/searchNormalizationSql';

/**
 * SEARCH-02B.2C — the committed migration is a frozen artifact.
 *
 * These tests re-derive it from the generator and compare bytes. A failure
 * means one of two things, and the distinction matters:
 *
 *  1. somebody edited the migration by hand — revert and regenerate with
 *     `node scripts/search-emit-migration.mjs --write`; or
 *  2. the generator's runtime moved (a Node/ICU upgrade changed the Unicode
 *     tables the derived ranges and lowercase table come from). The migration
 *     must NOT simply be regenerated in that case: stored columns in a
 *     deployed database were computed by the old artifact and PostgreSQL does
 *     not recompute them, so the rebuild procedure in
 *     docs/search-normalization-migration.md applies and a v2 function is the
 *     correct answer.
 */

const MIGRATION_PATH = path.join(
  __dirname,
  '../../supabase/migrations/20261203000000_search_normalization_v1.sql',
);

const STORED_COLUMNS = [
  { table: 'expenses', column: 'description_norm', source: 'description' },
  { table: 'expenses', column: 'raw_name_norm', source: 'raw_name' },
  { table: 'expenses', column: 'note_norm', source: 'note' },
  { table: 'merchants', column: 'name_norm', source: 'name' },
  { table: 'categories', column: 'name_norm', source: 'name' },
  { table: 'receipts', column: 'merchant_label_norm', source: 'merchant_label' },
] as const;

function migrationSql(): string {
  return readFileSync(MIGRATION_PATH, 'utf8').split('\r\n').join('\n');
}

describe('committed search-normalization migration', () => {
  test('contains the normalizer the generator produces, byte for byte', () => {
    const normalizer = buildCandidateNormalizationSql(
      deriveReplacements(oracleNormalize),
      {
        ...RECOMMENDED_CANDIDATE_OPTIONS,
        functionName: 'search_normalize_v1',
        schema: 'public',
        createMode: 'create',
        grantExecuteTo: ['authenticated', 'service_role'],
      },
    );
    expect(migrationSql()).toContain(normalizer);
  });

  test('records the generator environment and the artifact digest', () => {
    const sql = migrationSql();
    // The Unicode and ICU versions decide the artifact's content, so they are
    // recorded in it. The Node build does not, and recording it would make the
    // artifact irreproducible across Node patch releases.
    expect(sql).toMatch(/--\s+unicode data\s+Unicode \d+\.\d+, ICU \d+/u);
    expect(sql).not.toMatch(/--\s+environment\s+Node/u);
    expect(sql).toMatch(/--\s+artifact sha256 [0-9a-f]{64}/u);
    expect(sql).toMatch(/--\s+artifact bytes \d+/u);
  });

  test('creates the function without replacing an existing one', () => {
    const sql = migrationSql();
    expect(sql).toContain('create function public.search_normalize_v1(value text)');
    // A versioned normalizer must never be changed in place: stored columns
    // depend on it and PostgreSQL does not recompute them.
    expect(sql).not.toContain('create or replace function public.search_normalize_v1');
  });

  test('keeps the accepted security properties', () => {
    const sql = migrationSql();
    expect(sql).toContain('immutable');
    expect(sql).toContain('strict');
    expect(sql).toContain('security invoker');
    expect(sql).toContain('set search_path = pg_catalog, pg_temp');
    expect(sql).toContain(
      'revoke all on function public.search_normalize_v1(text) from public;',
    );
    // A generated column is evaluated as the writing role, so every writer
    // needs EXECUTE or its INSERT fails.
    expect(sql).toContain(
      'grant execute on function public.search_normalize_v1(text) to authenticated;',
    );
    expect(sql).toContain(
      'grant execute on function public.search_normalize_v1(text) to service_role;',
    );
    expect(sql.toLowerCase()).not.toContain('security definer');
  });

  test('bounds locks and statements, and pins literal semantics', () => {
    const sql = migrationSql();
    expect(sql).toContain("set standard_conforming_strings = on;");
    expect(sql).toMatch(/set lock_timeout = '\d+s';/u);
    expect(sql).toMatch(/set statement_timeout = '\d+min';/u);
    // SET LOCAL would be silently ineffective outside a transaction block.
    expect(sql).not.toContain('set local');
  });

  test('adds exactly the six stored columns, with the expense ones in one statement', () => {
    const sql = migrationSql();

    for (const { table, column, source } of STORED_COLUMNS) {
      expect(sql).toContain(
        `add column ${column} text generated always as (public.search_normalize_v1(${source})) stored`,
      );
      expect(sql).toContain(`comment on column public.${table}.${column} is`);
    }

    const alterStatements = sql.match(/alter table public\.\w+/gu) ?? [];
    expect(alterStatements).toEqual([
      'alter table public.expenses',
      'alter table public.merchants',
      'alter table public.categories',
      'alter table public.receipts',
    ]);

    const addColumns = sql.match(/add column \w+_norm/gu) ?? [];
    expect(addColumns).toHaveLength(STORED_COLUMNS.length);
  });

  test('covers every searchable field the oracle joins, and nothing else', () => {
    // The oracle's field names, mapped onto the real schema. MATCHING_FIELDS
    // uses the flat column names of the benchmark's synthetic table, so the
    // mapping is explicit here — but it is still driven by the oracle's list,
    // so adding or removing a searchable field fails this test.
    const fieldToSource: Readonly<
      Record<string, Readonly<{ table: string; source: string }>>
    > = {
      description: { table: 'expenses', source: 'description' },
      rawName: { table: 'expenses', source: 'raw_name' },
      merchantName: { table: 'merchants', source: 'name' },
      merchantLabel: { table: 'receipts', source: 'merchant_label' },
      categoryName: { table: 'categories', source: 'name' },
      note: { table: 'expenses', source: 'note' },
    };

    expect(Object.keys(fieldToSource).sort()).toEqual(
      MATCHING_FIELDS.map(({ field }) => field).sort(),
    );

    const stored = STORED_COLUMNS.map(
      ({ table, source }) => `${table}.${source}`,
    ).sort();
    const required = MATCHING_FIELDS.map(({ field }) => {
      const entry = fieldToSource[field];
      return `${entry?.table}.${entry?.source}`;
    }).sort();
    expect(stored).toEqual(required);
  });

  test('adds no trigger, projection table, index or extension', () => {
    const sql = migrationSql().toLowerCase();
    for (const forbidden of [
      'create trigger',
      'create index',
      'create extension',
      'create table',
      'create materialized view',
    ]) {
      expect(sql).not.toContain(forbidden);
    }
  });

  test('touches no financial field, policy or ownership', () => {
    const sql = migrationSql().toLowerCase();
    for (const forbidden of [
      'drop policy',
      'create policy',
      'alter policy',
      'disable row level security',
      'amount_eur',
      'amount_rsd',
      'amount_usd',
      'original_amount',
      'occurred_on',
      'user_id',
      'drop column',
      'alter column',
    ]) {
      expect(sql).not.toContain(forbidden);
    }
  });
});

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from '@jest/globals';

const MIGRATION_PATH = path.join(
  __dirname,
  '../../supabase/migrations/20261203010000_search_purchases_v1.sql',
);

function migrationSql(): string {
  return readFileSync(MIGRATION_PATH, 'utf8').split('\r\n').join('\n');
}

describe('committed historical purchase-search RPC migration', () => {
  test('defines the explicit bounded JSON contract', () => {
    const sql = migrationSql();
    expect(sql).toContain('create function public.search_purchases_v1(');
    expect(sql).toContain('p_query text');
    expect(sql).toContain('p_page_size integer default 20');
    expect(sql).toContain('p_cursor jsonb default null');
    expect(sql).toContain('returns jsonb');
    expect(sql).toContain('p_page_size > 50');
    expect(sql).toContain('char_length(p_query) > 512');
    expect(sql).toContain('cardinality(v_tokens) > 16');
    expect(sql).toContain('v_foundation_column_count <> 6');
    expect(sql).toContain("to_regprocedure('public.search_normalize_v1(text)') is null");
    expect(sql).toContain('v_expense_count > 5000');
    expect(sql).toContain("octet_length(convert_to(v_result::text, 'UTF8')) > 8 * 1024 * 1024");
  });

  test('keeps the read API invoker-scoped and authenticated-only', () => {
    const sql = migrationSql().toLowerCase();
    expect(sql).toContain('stable');
    expect(sql).toContain('security invoker');
    expect(sql).toContain('set search_path = pg_catalog, pg_temp');
    expect(sql).not.toContain('security definer');
    expect(sql).toContain('v_user_id uuid := auth.uid()');
    expect(sql).toContain('where e.user_id = v_user_id');
    expect(sql).toContain('revoke all on function public.search_purchases_v1(text, integer, jsonb)\n  from public;');
    expect(sql).toContain('revoke all on function public.search_purchases_v1(text, integer, jsonb)\n  from anon;');
    expect(sql).toContain('revoke all on function public.search_purchases_v1(text, integer, jsonb)\n  from service_role;');
    expect(sql).toContain('grant execute on function public.search_purchases_v1(text, integer, jsonb)\n  to authenticated;');
  });

  test('joins the six stored fields in oracle order with literal AND matching', () => {
    const sql = migrationSql();
    const fields = [
      "nullif(e.description_norm, '')",
      "nullif(e.raw_name_norm, '')",
      "nullif(m.name_norm, '')",
      "nullif(r.merchant_label_norm, '')",
      "nullif(c.name_norm, '')",
      "nullif(e.note_norm, '')",
    ];
    let previous = -1;
    for (const field of fields) {
      const position = sql.indexOf(field);
      expect(position).toBeGreaterThan(previous);
      previous = position;
    }
    expect(sql).toContain('from unnest(v_tokens) as query_token(token)');
    expect(sql).toContain('where strpos(');
    expect(sql).not.toMatch(/\bilike\b/iu);
    expect(sql).not.toMatch(/to_tsvector|websearch_to_tsquery|similarity\s*\(/iu);
  });

  test('uses complete day-qualified groups and deterministic keyset pagination', () => {
    const sql = migrationSql();
    expect(sql).toContain("when matched.receipt_id is null then 'expense'");
    expect(sql).toContain("else 'receipt'");
    expect(sql).toContain('coalesce(matched.receipt_id, matched.id) as group_id');
    expect(sql).toContain('ranked_groups.representative_created_at');
    expect(sql).toContain('ranked_groups.representative_expense_id');
    expect(sql).toContain('limit p_page_size + 1');
    expect(sql).not.toMatch(/\boffset\s+\d|\boffset\s+p_/iu);
    expect(sql).toContain("'matchingExpenseIds'");
    expect(sql).toContain("'expenses', purchase_payloads.expenses");
    expect(sql).toContain("'nextCursor'");
    expect(sql).toContain("'hasMore'");
  });

  test('hydrates ExpenseQueryRow fields without exposing normalized/account data', () => {
    const sql = migrationSql();
    for (const field of [
      'id', 'receipt_id', 'occurred_on', 'description', 'raw_name',
      'category_id', 'merchant_id', 'original_amount', 'original_currency',
      'amount_rsd', 'amount_usd', 'amount_eur', 'fx_rate_date', 'note',
      'created_at', 'category', 'merchant', 'receipt',
    ]) {
      expect(sql).toContain(`'${field}'`);
    }
    const payloadStart = sql.indexOf('hydrated_expenses as (');
    const payloadEnd = sql.indexOf('purchase_payloads as (');
    const payload = sql.slice(payloadStart, payloadEnd);
    expect(payload).not.toContain("'user_id'");
    expect(payload).not.toContain("'description_norm'");
    expect(payload).not.toContain("'raw_name_norm'");
    expect(payload).not.toContain("'note_norm'");
  });

  test('adds no index, extension, table, policy or dynamic SQL', () => {
    const sql = migrationSql().toLowerCase();
    for (const forbidden of [
      'create index',
      'create extension',
      'create table',
      'create materialized view',
      'create policy',
      'alter policy',
      'disable row level security',
      'execute format(',
    ]) {
      expect(sql).not.toContain(forbidden);
    }
  });
});

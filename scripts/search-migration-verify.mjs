/**
 * SEARCH-02B.2C — verify the committed migration in a disposable database.
 *
 *   node scripts/search-migration-verify.mjs
 *
 * This applies the repository's **actual migration chain**, in filename order,
 * to an empty disposable database, seeds synthetic rows through real
 * non-superuser roles with RLS active, applies the committed
 * search-normalization migration, and then checks what it did. It executes the
 * committed SQL file itself — not a freshly generated lookalike — so the
 * evidence is about the artifact that would be deployed.
 *
 * Supabase-specific bootstrap stubs (documented, and NOT a Supabase
 * integration test):
 *
 *   - roles `anon`, `authenticated`, `service_role`;
 *   - schema `auth` with a minimal `auth.users(id)` table, because the
 *     migrations' foreign keys and the category-seeding trigger reference it;
 *   - `auth.uid()` reading `request.jwt.claims`, exactly as Supabase defines
 *     it, so RLS can be exercised per account;
 *   - table privileges for `anon`/`authenticated`/`service_role`, which the
 *     hosted platform grants by default and the repository's migrations
 *     therefore never grant themselves.
 *
 * Nothing here touches a real database: the connection guard in
 * scripts/pg-harness.mjs refuses any host that is not loopback or the CI
 * service container.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { register } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import { createSession, emit, marked, psqlVersion } from './pg-harness.mjs';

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
const emitter = await import(moduleUrl('scripts/search-emit-migration.mjs'));

const {
  MATCHING_EXPENSES,
  MATCHING_FIELDS,
  MATCHING_FIXTURES,
  oracleMatchIds,
  oracleNormalize,
  oracleSearchableText,
} = corpus;
const { postgresStringLiteral, derivePropertyRanges, toPostgresBracketExpression } =
  sqlModule;
const { MIGRATION_PATH, STORED_COLUMNS, buildMigrationSql, checksum } = emitter;

const literal = (value) => postgresStringLiteral(value);
const WHITESPACE_CLASS = toPostgresBracketExpression(
  derivePropertyRanges('whitespace'),
);

let session = null;
const runSql = (sql, options) => session.runSql(sql, options);

/**
 * The rollback phase drops the function, so CI runs the parity gate
 * between the checks and the rollback:
 *
 *   node scripts/search-migration-verify.mjs --skip-rollback
 *   node scripts/search-parity-postgres.mjs --existing public.search_normalize_v1
 *   node scripts/search-migration-verify.mjs --rollback-only
 */
const SKIP_ROLLBACK = process.argv.includes('--skip-rollback');
const ROLLBACK_ONLY = process.argv.includes('--rollback-only');

const failures = [];
const notes = [];
let checksRun = 0;

function fail(message, details = []) {
  failures.push({ message, details });
}

function check(name, condition, detail = '') {
  checksRun += 1;
  if (condition) {
    console.log(`  OK   ${name}`);
  } else {
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    fail(`${name}${detail ? `: ${detail}` : ''}`);
  }
}

function heading(text) {
  console.log('');
  console.log(text);
  console.log('-'.repeat(text.length));
}

/** Two synthetic accounts: the owner under test, and a non-owner. */
const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';

/** Runs SQL as a real non-superuser role with an account's claims set. */
function asAuthenticated(accountId, sql, options) {
  return runSql(
    [
      `set role authenticated;`,
      `select set_config('request.jwt.claims', ${literal(JSON.stringify({ sub: accountId, role: 'authenticated' }))}, false);`,
      sql,
    ].join('\n'),
    options,
  );
}

// ---------------------------------------------------------------------------
// Bootstrap and migration chain
// ---------------------------------------------------------------------------

function bootstrapSql() {
  return `
-- Test bootstrap stubs. The hosted platform provides these; the repository's
-- migrations assume them and never create them.
do $bootstrap$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end
$bootstrap$;

create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key,
  email text
);

-- Exactly Supabase's definition: the account id comes from the request claims.
create or replace function auth.uid()
returns uuid
language sql
stable
as $auth_uid$
  select nullif(
    coalesce(
      current_setting('request.jwt.claims', true)::jsonb ->> 'sub',
      ''
    ),
    ''
  )::uuid
$auth_uid$;

grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on sequences to anon, authenticated, service_role;
-- Supabase also installs explicit default EXECUTE grants for functions. The
-- RPC migration must revoke anon/service_role directly; revoking PUBLIC alone
-- does not remove grants that name those roles.
alter default privileges in schema public
  grant execute on functions to anon, authenticated, service_role;
`;
}

function migrationFiles() {
  return readdirSync(path.join(repoRoot, 'supabase/migrations'))
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

function applyMigration(name) {
  const file = path.join(repoRoot, 'supabase/migrations', name);
  const sql = readFileSync(file, 'utf8');
  // Each file in one transaction, exactly as the runbook prescribes.
  const run = runSql(['begin;', sql, 'commit;'].join('\n'));
  return run.wallMs;
}

function phaseChain() {
  heading('bootstrap and migration chain');
  runSql(bootstrapSql());
  console.log('  stubs created: roles, auth schema, auth.users, auth.uid(), default privileges');

  const files = migrationFiles();
  const target = path.basename(MIGRATION_PATH);
  const targetIndex = files.indexOf(target);
  if (targetIndex < 0) {
    throw new Error(`Normalization migration is missing from the chain: ${target}`);
  }
  const before = files.slice(0, targetIndex);
  const after = files.slice(targetIndex + 1);

  for (const name of before) {
    const ms = applyMigration(name);
    console.log(`  applied ${name.padEnd(48)} ${ms.toFixed(0)} ms`);
  }
  // Supabase grants privileges on existing tables too; default privileges only
  // cover tables created afterwards.
  runSql(
    'grant all on all tables in schema public to anon, authenticated, service_role;',
  );
  return { files, target, before, after };
}

/** Rows from the parity corpus, owned by account A, plus a non-owner's rows. */
function seedSql() {
  const merchantId = (index) =>
    `'33333333-3333-4333-8333-00000000000${index}'::uuid`;
  const receiptId = (index) =>
    `'44444444-4444-4444-8444-00000000000${index}'::uuid`;

  const rows = MATCHING_EXPENSES.map((row, index) => ({
    row,
    index,
    merchant: row.merchantName === null ? null : merchantId(index),
    receipt: row.merchantLabel === null ? null : receiptId(index),
  }));

  const merchants = rows
    .filter((entry) => entry.merchant !== null)
    .map(
      (entry) =>
        `(${entry.merchant}, '${ACCOUNT_A}'::uuid, ${literal(entry.row.merchantName)})`,
    );
  const receipts = rows
    .filter((entry) => entry.receipt !== null)
    .map(
      (entry) =>
        `(${entry.receipt}, '${ACCOUNT_A}'::uuid, 'fiscal_qr', ${literal(entry.row.merchantLabel)})`,
    );

  // One category per corpus row, so category names reach the join unchanged.
  const categories = rows.map(
    (entry) =>
      `('55555555-5555-4555-8555-00000000000${entry.index}'::uuid, '${ACCOUNT_A}'::uuid, ${literal(entry.row.categoryName ?? '')}, 'Прочее', 'variable')`,
  );

  const expenses = rows.map(
    (entry) =>
      `('66666666-6666-4666-8666-00000000000${entry.index}'::uuid, '${ACCOUNT_A}'::uuid, '2026-11-0${entry.index + 1}'::date,` +
      ` ${literal(entry.row.description)},` +
      ` ${entry.row.rawName === null ? 'null' : literal(entry.row.rawName)},` +
      ` ${entry.row.note ? literal(entry.row.note) : 'null'},` +
      ` '55555555-5555-4555-8555-00000000000${entry.index}'::uuid,` +
      ` ${entry.merchant ?? 'null'}, ${entry.receipt ?? 'null'}, 10.00, 'EUR', 'manual')`,
  );

  return {
    owner: [
      `insert into public.merchants (id, user_id, name) values\n  ${merchants.join(',\n  ')};`,
      `insert into public.receipts (id, user_id, source, merchant_label) values\n  ${receipts.join(',\n  ')};`,
      `insert into public.categories (id, user_id, name, "group", type) values\n  ${categories.join(',\n  ')};`,
      `insert into public.expenses (id, user_id, occurred_on, description, raw_name, note, category_id, merchant_id, receipt_id, original_amount, original_currency, source) values\n  ${expenses.join(',\n  ')};`,
    ].join('\n'),
    nonOwner: [
      `insert into public.merchants (id, user_id, name) values ('33333333-3333-4333-8333-0000000000b1'::uuid, '${ACCOUNT_B}'::uuid, 'Konzum');`,
      `insert into public.categories (id, user_id, name, "group", type) values ('55555555-5555-4555-8555-0000000000b1'::uuid, '${ACCOUNT_B}'::uuid, 'Groceries', 'Прочее', 'variable');`,
      `insert into public.expenses (id, user_id, occurred_on, description, raw_name, note, category_id, merchant_id, original_amount, original_currency, source) values ('66666666-6666-4666-8666-0000000000b1'::uuid, '${ACCOUNT_B}'::uuid, '2026-11-09'::date, 'Mlijeko tajno', null, null, '55555555-5555-4555-8555-0000000000b1'::uuid, '33333333-3333-4333-8333-0000000000b1'::uuid, 5.00, 'EUR', 'manual');`,
    ].join('\n'),
    ids: rows.map((entry) => ({
      id: entry.row.id,
      uuid: `66666666-6666-4666-8666-00000000000${entry.index}`,
      row: entry.row,
    })),
  };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** The searchable join a future RPC will use, in the oracle's field order. */
const STORED_JOIN = `concat_ws(' ',
         nullif(e.description_norm, ''),
         nullif(e.raw_name_norm, ''),
         nullif(m.name_norm, ''),
         nullif(r.merchant_label_norm, ''),
         nullif(c.name_norm, ''),
         nullif(e.note_norm, '')
       )`;

const JOIN_FROM = `from public.expenses e
       join public.categories c on c.id = e.category_id
       left join public.merchants m on m.id = e.merchant_id
       left join public.receipts r on r.id = e.receipt_id`;

function phaseStructure() {
  heading('column definitions');
  const payloads = marked(
    runSql(
      emit(
        'columns',
        `select coalesce(jsonb_object_agg(
           format('%s.%s.%s', n.nspname, c.relname, attname),
           jsonb_build_object('expr', pg_get_expr(adbin, adrelid), 'generated', attgenerated, 'notnull', attnotnull)
         ), '{}'::jsonb)
         from pg_attribute
         join pg_attrdef on adrelid = attrelid and adnum = attnum
         join pg_class c on c.oid = attrelid
         join pg_namespace n on n.oid = c.relnamespace
         where attgenerated <> '' and not attisdropped and attrelid in (
           'public.expenses'::regclass, 'public.merchants'::regclass,
           'public.categories'::regclass, 'public.receipts'::regclass
         )`,
      ),
    ).lines,
  );
  const columns = payloads.get('columns') ?? {};

  for (const { table, column, source } of STORED_COLUMNS) {
    const key = `public.${table}.${column}`;
    const entry = columns[key];
    check(
      `${key} is a stored generated column from ${source}`,
      entry?.generated === 's' &&
        [
          `search_normalize_v1(${source})`,
          `public.search_normalize_v1(${source})`,
        ].includes(entry?.expr),
      entry ? `expr=${entry.expr} generated=${entry.generated}` : 'missing',
    );
  }
  check(
    'no other generated column was added',
    Object.keys(columns).length === STORED_COLUMNS.length,
    Object.keys(columns).join(', '),
  );

  const meta = marked(
    runSql(
      emit(
        'function',
        `select jsonb_build_object(
           'volatility', provolatile,
           'strict', proisstrict,
           'secdef', prosecdef,
           'parallel', proparallel,
           'config', proconfig,
           'owner', pg_get_userbyid(proowner),
           'acl', coalesce(array_to_string(proacl, ' '), '(default)')
         )
         from pg_proc where oid = 'public.search_normalize_v1(text)'::regprocedure`,
      ),
    ).lines,
  ).get('function');

  check('normalizer is immutable', meta?.volatility === 'i', String(meta?.volatility));
  check('normalizer is strict', meta?.strict === true);
  check('normalizer is security invoker', meta?.secdef === false);
  check('normalizer is parallel safe', meta?.parallel === 's', String(meta?.parallel));
  check(
    'normalizer has a pinned search_path',
    Array.isArray(meta?.config) &&
      meta.config.some((entry) => entry.startsWith('search_path=')),
    JSON.stringify(meta?.config),
  );
  check(
    'PUBLIC execute was revoked and both required writer roles were granted',
    typeof meta?.acl === 'string' &&
      !/(^| )=X\//u.test(meta.acl) &&
      meta.acl.includes('authenticated=X/') &&
      meta.acl.includes('service_role=X/'),
    String(meta?.acl),
  );
  notes.push(`normalizer ACL: ${meta?.acl}`);
  notes.push(
    'The bootstrap intentionally models explicit default function grants; the later RPC migration removes anon from the normalizer without changing its authenticated/service_role writer grants.',
  );
}

function phaseStoredValues(seed) {
  heading('stored values on pre-existing rows');

  const expected = seed.ids.map(({ uuid, row }) => [
    `('${uuid}'::uuid`,
    literal(oracleNormalize(row.description)),
    row.rawName === null ? 'null' : literal(oracleNormalize(row.rawName)),
    row.note ? literal(oracleNormalize(row.note)) : 'null',
    literal(oracleSearchableText(row)),
  ]);

  const rows = expected
    .map((parts) => `${parts[0]}, ${parts[1]}, ${parts[2]}, ${parts[3]}, ${parts[4]})`)
    .join(',\n    ');

  const payloads = marked(
    runSql(
      [
        'drop table if exists verify_expected;',
        'create temporary table verify_expected(id uuid primary key, description_norm text, raw_name_norm text, note_norm text, searchable text);',
        `insert into verify_expected values\n    ${rows};`,
        emit(
          'stored',
          `select coalesce(jsonb_agg(jsonb_build_object(
             'id', id, 'field', field, 'expected', expected, 'actual', actual
           )), '[]'::jsonb)
           from (
             select e.id,
                    unnest(array['description_norm','raw_name_norm','note_norm','join']) as field,
                    unnest(array[x.description_norm, x.raw_name_norm, x.note_norm, x.searchable]) as expected,
                    unnest(array[e.description_norm, e.raw_name_norm, e.note_norm, ${STORED_JOIN}]) as actual
             ${JOIN_FROM}
             join verify_expected x on x.id = e.id
           ) compared
           where actual is distinct from expected`,
        ),
        emit(
          'nulls',
          `select jsonb_build_object(
             'nullRawName', (select count(*) from public.expenses where raw_name is null and raw_name_norm is not null),
             'nullNote', (select count(*) from public.expenses where note is null and note_norm is not null),
             'emptyDescription', (select count(*) from public.expenses where description = '' and description_norm <> ''),
             'nullLabel', (select count(*) from public.receipts where merchant_label is null and merchant_label_norm is not null)
           )`,
        ),
      ].join('\n'),
    ).lines,
  );

  const mismatches = payloads.get('stored') ?? [];
  check(
    `all ${seed.ids.length} pre-existing rows match the oracle field by field and in the join`,
    mismatches.length === 0,
    mismatches
      .slice(0, 4)
      .map((entry) => `${entry.id} ${entry.field}: expected ${JSON.stringify(entry.expected)} got ${JSON.stringify(entry.actual)}`)
      .join(' | '),
  );

  const nulls = payloads.get('nulls') ?? {};
  check(
    'null and empty sources keep their accepted semantics',
    Number(nulls.nullRawName) === 0 &&
      Number(nulls.nullNote) === 0 &&
      Number(nulls.emptyDescription) === 0 &&
      Number(nulls.nullLabel) === 0,
    JSON.stringify(nulls),
  );
}

function phaseMatching() {
  heading('matching through the real tables, as the owner');

  const queries = MATCHING_FIXTURES.map(({ label, query }, index) => ({
    label,
    query,
    index,
    expected: oracleMatchIds(query),
  }));

  const rows = queries
    .map(
      ({ index, label, query, expected }) =>
        `(${index}, ${literal(label)}, ${literal(query)}, ${literal(JSON.stringify(expected))})`,
    )
    .join(',\n    ');

  // The corpus ids are stable labels; map them onto the seeded uuids.
  const idMap = seedState.ids
    .map(({ id, uuid }) => `(${literal(id)}, '${uuid}'::uuid)`)
    .join(', ');

  const payloads = marked(
    asAuthenticated(
      ACCOUNT_A,
      [
        'drop table if exists verify_query;',
        'create temporary table verify_query(ord int, label text, query text, expected jsonb);',
        `insert into verify_query values\n    ${rows};`,
        'drop table if exists verify_ids;',
        'create temporary table verify_ids(label text primary key, id uuid);',
        `insert into verify_ids values ${idMap};`,
        emit(
          'matching',
          `select coalesce(jsonb_agg(jsonb_build_object(
             'label', label, 'query', query, 'expected', expected, 'actual', actual
           ) order by ord), '[]'::jsonb)
           from (
             select q.ord, q.label, q.query,
                    (select coalesce(jsonb_agg(i.label order by i.label), '[]'::jsonb)
                       from verify_ids i
                       where i.id = any (
                         select x.id from jsonb_array_elements_text(q.expected) t
                         join verify_ids x on x.label = t.value
                       )) as expected_labels,
                    q.expected,
                    (
                      select coalesce(jsonb_agg(i.label order by i.label), '[]'::jsonb)
                      from (
                        select e.id
                        ${JOIN_FROM}
                        where e.user_id = auth.uid()
                          and case
                                when regexp_replace(q.query, '${WHITESPACE_CLASS}+', '', 'g') = '' then true
                                when public.search_normalize_v1(q.query) = '' then false
                                else (
                                  select bool_and(strpos(${STORED_JOIN}, token) > 0)
                                  from unnest(string_to_array(public.search_normalize_v1(q.query), ' ')) as token
                                )
                              end
                      ) matched
                      join verify_ids i on i.id = matched.id
                    ) as actual
             from verify_query q
           ) compared
           where (select coalesce(jsonb_agg(value order by value), '[]'::jsonb) from jsonb_array_elements_text(expected) value)
                 is distinct from actual`,
        ),
      ].join('\n'),
    ).lines,
  );

  const mismatches = payloads.get('matching') ?? [];
  check(
    `all ${queries.length} matching queries return exactly the oracle's ids`,
    mismatches.length === 0,
    mismatches
      .slice(0, 4)
      .map((entry) => `${entry.label}: expected ${JSON.stringify(entry.expected)} got ${JSON.stringify(entry.actual)}`)
      .join(' | '),
  );
}

function phaseWriteBehaviour() {
  heading('write behaviour under the authenticated role');

  const newExpense = '66666666-6666-4666-8666-0000000000a1';
  const payloads = marked(
    asAuthenticated(
      ACCOUNT_A,
      [
        `insert into public.expenses (id, user_id, occurred_on, description, raw_name, note, category_id, original_amount, original_currency, source)
         values ('${newExpense}'::uuid, auth.uid(), '2026-11-20'::date, 'ČOKOLADA Nova', 'COKOLADA NOVA 100G', null,
                 '55555555-5555-4555-8555-000000000000'::uuid, 3.50, 'EUR', 'manual');`,
        emit(
          'inserted',
          `select jsonb_build_object(
             'description_norm', description_norm,
             'raw_name_norm', raw_name_norm,
             'note_norm', note_norm
           ) from public.expenses where id = '${newExpense}'::uuid`,
        ),
        // A source update must refresh the generated value.
        `update public.expenses set description = 'Mlijeko svježe' where id = '${newExpense}'::uuid;`,
        emit(
          'updated',
          `select to_jsonb(description_norm) from public.expenses where id = '${newExpense}'::uuid`,
        ),
        // An unrelated update must not disturb the source or its normalization.
        `update public.expenses set note = 'bez promjene' where id = '${newExpense}'::uuid;`,
        emit(
          'unrelated',
          `select jsonb_build_object('description', description, 'description_norm', description_norm, 'note_norm', note_norm)
           from public.expenses where id = '${newExpense}'::uuid`,
        ),
      ].join('\n'),
    ).lines,
  );

  const inserted = payloads.get('inserted') ?? {};
  check(
    'a new authenticated insert computes every generated value',
    inserted.description_norm === oracleNormalize('ČOKOLADA Nova') &&
      inserted.raw_name_norm === oracleNormalize('COKOLADA NOVA 100G') &&
      inserted.note_norm === null,
    JSON.stringify(inserted),
  );
  check(
    'updating the source refreshes the generated value',
    payloads.get('updated') === oracleNormalize('Mlijeko svježe'),
    JSON.stringify(payloads.get('updated')),
  );
  const unrelated = payloads.get('unrelated') ?? {};
  check(
    'an unrelated update leaves the source and its normalization intact',
    unrelated.description === 'Mlijeko svježe' &&
      unrelated.description_norm === oracleNormalize('Mlijeko svježe') &&
      unrelated.note_norm === oracleNormalize('bez promjene'),
    JSON.stringify(unrelated),
  );

  // Generated columns must reject direct writes.
  const directUpdate = asAuthenticated(
    ACCOUNT_A,
    `update public.expenses set description_norm = 'injected' where id = '${newExpense}'::uuid;`,
    { allowFailure: true },
  );
  check(
    'a direct UPDATE of a generated column is rejected',
    directUpdate.status !== 0 && /generated column/iu.test(directUpdate.stderr),
    directUpdate.stderr.trim().split('\n')[0] ?? '',
  );

  const directInsert = asAuthenticated(
    ACCOUNT_A,
    `insert into public.expenses (id, user_id, occurred_on, description, description_norm, category_id, original_amount, original_currency, source)
     values (gen_random_uuid(), auth.uid(), '2026-11-21'::date, 'x', 'injected', '55555555-5555-4555-8555-000000000000'::uuid, 1.00, 'EUR', 'manual');`,
    { allowFailure: true },
  );
  check(
    'a direct INSERT into a generated column is rejected',
    directInsert.status !== 0 && /generated column/iu.test(directInsert.stderr),
    directInsert.stderr.trim().split('\n')[0] ?? '',
  );

  // The EXECUTE grant is not decoration: without it the write fails.
  runSql(
    'revoke execute on function public.search_normalize_v1(text) from authenticated;',
  );
  const withoutGrant = asAuthenticated(
    ACCOUNT_A,
    `insert into public.expenses (id, user_id, occurred_on, description, category_id, original_amount, original_currency, source)
     values (gen_random_uuid(), auth.uid(), '2026-11-22'::date, 'bez prava', '55555555-5555-4555-8555-000000000000'::uuid, 1.00, 'EUR', 'manual');`,
    { allowFailure: true },
  );
  runSql(
    'grant execute on function public.search_normalize_v1(text) to authenticated;',
  );
  const withGrant = asAuthenticated(
    ACCOUNT_A,
    `insert into public.expenses (id, user_id, occurred_on, description, category_id, original_amount, original_currency, source)
     values (gen_random_uuid(), auth.uid(), '2026-11-22'::date, 'sa pravima', '55555555-5555-4555-8555-000000000000'::uuid, 1.00, 'EUR', 'manual');`,
    { allowFailure: true },
  );
  check(
    'the EXECUTE grant is required for a write and sufficient for it',
    withoutGrant.status !== 0 &&
      /permission denied for function/iu.test(withoutGrant.stderr) &&
      withGrant.status === 0,
    `withoutGrant=${withoutGrant.status} withGrant=${withGrant.status}`,
  );
  notes.push(
    'Without EXECUTE on the normalizer an authenticated INSERT fails with "permission denied for function search_normalize_v1" — the grant in the migration is what keeps writes working.',
  );
}

function phaseRelatedRecords() {
  heading('related records, joins and ownership');

  const payloads = marked(
    runSql(
      [
        // Renaming a reference must not rewrite expense rows: compare xmin.
        emit(
          'xminBefore',
          `select to_jsonb(array_agg(xmin::text order by id)) from public.expenses where user_id = '${ACCOUNT_A}'::uuid`,
        ),
        `update public.merchants set name = 'Lidl Hrvatska' where id = '33333333-3333-4333-8333-000000000000'::uuid;`,
        `update public.categories set name = 'Namirnice' where id = '55555555-5555-4555-8555-000000000000'::uuid;`,
        `update public.receipts set merchant_label = 'LIDL HR 999' where id = '44444444-4444-4444-8444-000000000000'::uuid;`,
        emit(
          'xminAfter',
          `select to_jsonb(array_agg(xmin::text order by id)) from public.expenses where user_id = '${ACCOUNT_A}'::uuid`,
        ),
        emit(
          'joined',
          `select to_jsonb(${STORED_JOIN})
           ${JOIN_FROM}
           where e.id = '66666666-6666-4666-8666-000000000000'::uuid`,
        ),
        // Deleting a merchant nulls the pointer; the field leaves the join.
        `delete from public.merchants where id = '33333333-3333-4333-8333-000000000001'::uuid;`,
        emit(
          'afterDelete',
          `select jsonb_build_object(
             'merchantId', (select merchant_id from public.expenses where id = '66666666-6666-4666-8666-000000000001'::uuid),
             'joined', (select ${STORED_JOIN} ${JOIN_FROM} where e.id = '66666666-6666-4666-8666-000000000001'::uuid)
           )`,
        ),
        // Re-pointing a category (the delete flow's compensating step).
        `update public.expenses set category_id = '55555555-5555-4555-8555-000000000002'::uuid where id = '66666666-6666-4666-8666-000000000001'::uuid;`,
        emit(
          'afterRepoint',
          `select to_jsonb(${STORED_JOIN}) ${JOIN_FROM} where e.id = '66666666-6666-4666-8666-000000000001'::uuid`,
        ),
      ].join('\n'),
    ).lines,
  );

  const before = payloads.get('xminBefore') ?? [];
  const after = payloads.get('xminAfter') ?? [];
  check(
    'renaming a merchant, category or receipt label rewrites no expense row',
    JSON.stringify(before) === JSON.stringify(after),
    `${before.length} rows compared`,
  );

  const joined = payloads.get('joined') ?? '';
  check(
    'the rename is visible through the join immediately',
    joined.includes(oracleNormalize('Lidl Hrvatska')) &&
      joined.includes(oracleNormalize('Namirnice')) &&
      joined.includes(oracleNormalize('LIDL HR 999')),
    joined,
  );

  const afterDelete = payloads.get('afterDelete') ?? {};
  check(
    'deleting a merchant nulls the pointer and drops the field from the join',
    afterDelete.merchantId === null &&
      !String(afterDelete.joined).includes('maxi'),
    JSON.stringify(afterDelete),
  );

  const afterRepoint = payloads.get('afterRepoint') ?? '';
  check(
    're-pointing a category swaps the old name for the new one in the join',
    afterRepoint.includes(oracleNormalize('Продукты')) &&
      !afterRepoint.includes(oracleNormalize('Sweets')),
    afterRepoint,
  );
  notes.push(`join after re-pointing: ${JSON.stringify(afterRepoint)}`);
}

function phaseRls() {
  heading('RLS and account isolation under real roles');

  const ownerView = marked(
    asAuthenticated(
      ACCOUNT_A,
      emit(
        'owner',
        `select jsonb_build_object(
           'ownExpenses', (select count(*) from public.expenses),
           'ownCategories', (select count(*) from public.categories where user_id = auth.uid()),
           'templateCategories', (select count(*) from public.categories where user_id is null),
           'visibleCategories', (select count(*) from public.categories)
         )`,
      ),
    ).lines,
  ).get('owner');

  const nonOwnerView = marked(
    asAuthenticated(
      ACCOUNT_B,
      emit(
        'nonOwner',
        `select jsonb_build_object(
           'visibleExpenses', (select count(*) from public.expenses),
           'otherAccountExpenses', (select count(*) from public.expenses where user_id = '${ACCOUNT_A}'::uuid),
           'otherAccountNormalized', (select count(*) from public.expenses where description_norm is not null and user_id = '${ACCOUNT_A}'::uuid),
           'otherAccountMerchants', (select count(*) from public.merchants where user_id = '${ACCOUNT_A}'::uuid),
           'otherAccountReceipts', (select count(*) from public.receipts where user_id = '${ACCOUNT_A}'::uuid),
           'otherAccountAmount', coalesce((select sum(original_amount) from public.expenses where user_id = '${ACCOUNT_A}'::uuid), 0)
         )`,
      ),
    ).lines,
  ).get('nonOwner');

  const tamper = asAuthenticated(
    ACCOUNT_B,
    [
      `update public.expenses set description = 'tampered' where user_id = '${ACCOUNT_A}'::uuid;`,
      emit(
        'tampered',
        `select count(*) from public.expenses where description = 'tampered'`,
      ),
    ].join('\n'),
    { allowFailure: true },
  );
  const tampered = marked(tamper.lines).get('tampered');

  check(
    'the owner still sees their own rows',
    Number(ownerView?.ownExpenses) > 0 && Number(ownerView?.ownCategories) > 0,
    JSON.stringify(ownerView),
  );
  check(
    'seeded template categories and the account\'s own categories stay visible',
    Number(ownerView?.templateCategories) > 0 &&
      Number(ownerView?.visibleCategories) ===
        Number(ownerView?.ownCategories) + Number(ownerView?.templateCategories),
    JSON.stringify(ownerView),
  );
  check(
    'a non-owner sees none of the other account\'s records, normalized or not',
    Number(nonOwnerView?.otherAccountExpenses) === 0 &&
      Number(nonOwnerView?.otherAccountNormalized) === 0 &&
      Number(nonOwnerView?.otherAccountMerchants) === 0 &&
      Number(nonOwnerView?.otherAccountReceipts) === 0 &&
      Number(nonOwnerView?.otherAccountAmount) === 0,
    JSON.stringify(nonOwnerView),
  );
  check(
    'a non-owner cannot modify the other account\'s rows',
    Number(tampered) === 0,
    `tampered=${tampered}`,
  );
}

function phaseLockPolicy() {
  heading('bounded lock acquisition and failure behaviour');

  // A second session holds a conflicting lock while the migration's ALTER is
  // attempted, so the lock_timeout policy is exercised rather than assumed.
  const blocker = spawn(
    'psql',
    ['-X', '-q', '--no-psqlrc', '-c', 'begin; lock table public.receipts in share mode; select pg_sleep(8); commit;'],
    { env: { ...process.env, ...session.pgEnvironment }, stdio: 'ignore' },
  );

  let attempt = { status: 0, stderr: '' };
  try {
    // Give the blocker time to take its lock.
    runSql('select pg_sleep(1);');
    attempt = runSql(
      [
        "set lock_timeout = '1s';",
        'begin;',
        'alter table public.receipts add column lock_probe text generated always as (public.search_normalize_v1(merchant_label)) stored;',
        'commit;',
      ].join('\n'),
      { allowFailure: true },
    );
  } finally {
    blocker.kill();
  }

  const probe = marked(
    runSql(
      emit(
        'probe',
        `select count(*) from pg_attribute
         where attrelid = 'public.receipts'::regclass and attname = 'lock_probe' and not attisdropped`,
      ),
    ).lines,
  ).get('probe');

  check(
    'a conflicting lock makes the ALTER fail fast instead of queueing',
    attempt.status !== 0 && /lock timeout|canceling statement/iu.test(attempt.stderr),
    attempt.stderr.trim().split('\n')[0] ?? `status=${attempt.status}`,
  );
  check(
    'the failed attempt left no partial column behind',
    Number(probe) === 0,
    `lock_probe columns=${probe}`,
  );
  notes.push(
    `lock_timeout behaviour: ${(attempt.stderr.trim().split('\n')[0] ?? '').slice(0, 160)}`,
  );
}

function phaseRollback() {
  heading('rollback, with dependency protection');

  // Counts are read live: earlier phases insert rows, and this phase also runs
  // standalone after the parity gate.
  const live = marked(
    runSql(
      emit(
        'live',
        `select jsonb_build_object(
           'expenses', (select count(*) from public.expenses),
           'amountTotal', coalesce((select sum(original_amount) from public.expenses), 0)
         )`,
      ),
    ).lines,
  ).get('live');
  seedState.expectedExpenseCount = Number(live.expenses);
  seedState.expectedAmountTotal = Number(live.amountTotal);

  // The function cannot be dropped while the generated columns depend on it,
  // which is why rollback drops the columns first and never uses CASCADE.
  const guarded = runSql('drop function public.search_normalize_v1(text);', {
    allowFailure: true,
  });
  check(
    'the normalizer cannot be dropped while stored columns depend on it',
    guarded.status !== 0 && /depend|cannot drop/iu.test(guarded.stderr),
    guarded.stderr.trim().split('\n')[0] ?? '',
  );

  const dependencies = marked(
    runSql(
      emit(
        'dependencies',
        `select coalesce(jsonb_agg(format('%s.%s', a.attrelid::regclass::text, a.attname) order by a.attrelid::regclass::text, a.attname), '[]'::jsonb)
         from pg_depend d
         join pg_attrdef ad on ad.oid = d.objid
         join pg_attribute a on a.attrelid = ad.adrelid and a.attnum = ad.adnum
         where d.refobjid = 'public.search_normalize_v1(text)'::regprocedure
           and d.classid = 'pg_attrdef'::regclass
           and not a.attisdropped`,
      ),
    ).lines,
  ).get('dependencies');
  check(
    'the dependency check lists exactly the six derived columns',
    Array.isArray(dependencies) && dependencies.length === STORED_COLUMNS.length,
    JSON.stringify(dependencies),
  );
  notes.push(`dependency check lists: ${JSON.stringify(dependencies)}`);

  const rollback = [
    '-- Rollback: dependent RPC, derived columns, then the normalizer. No CASCADE.',
    'drop function public.search_purchases_v1(text, integer, jsonb);',
    'alter table public.expenses',
    '  drop column description_norm,',
    '  drop column raw_name_norm,',
    '  drop column note_norm;',
    'alter table public.merchants drop column name_norm;',
    'alter table public.categories drop column name_norm;',
    'alter table public.receipts drop column merchant_label_norm;',
    'drop function public.search_normalize_v1(text);',
  ].join('\n');

  const run = runSql(['begin;', rollback, 'commit;'].join('\n'));

  const after = marked(
    runSql(
      emit(
        'after',
        `select jsonb_build_object(
           'generatedColumns', (select count(*) from pg_attribute
              where attgenerated <> '' and not attisdropped
                and attrelid in ('public.expenses'::regclass, 'public.merchants'::regclass,
                                 'public.categories'::regclass, 'public.receipts'::regclass)),
           'normalizerPresent', (select count(*) from pg_proc where proname = 'search_normalize_v1'),
           'expenses', (select count(*) from public.expenses),
           'amountTotal', coalesce((select sum(original_amount) from public.expenses), 0),
           'descriptions', (select count(*) from public.expenses where description is not null),
           'merchants', (select count(*) from public.merchants),
           'receipts', (select count(*) from public.receipts),
           'categories', (select count(*) from public.categories)
         )`,
      ),
    ).lines,
  ).get('after');

  check(
    'rollback removed exactly the six derived columns and the normalizer',
    Number(after?.generatedColumns) === 0 && Number(after?.normalizerPresent) === 0,
    JSON.stringify(after),
  );
  check(
    'rollback preserved every financial row and source value',
    Number(after?.expenses) === seedState.expectedExpenseCount &&
      Number(after?.amountTotal) === seedState.expectedAmountTotal &&
      Number(after?.descriptions) === seedState.expectedExpenseCount,
    `${JSON.stringify(after)} expected=${seedState.expectedExpenseCount}/${seedState.expectedAmountTotal}`,
  );
  console.log(`  rollback executed in ${run.wallMs.toFixed(0)} ms (wall, includes psql startup)`);
  notes.push(
    'Rollback is a catalog operation for the columns plus one DROP FUNCTION; it preserves all source data and needs no CASCADE.',
  );
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const seedState = { ids: [], expectedExpenseCount: 0, expectedAmountTotal: 0 };

try {
  session = createSession({
    url: process.env.PARITY_DATABASE_URL,
    envName: 'PARITY_DATABASE_URL',
    prefix: 'search-migration-',
  });
  psqlVersion();

  heading('environment');
  const database = marked(
    runSql(
      emit(
        'database',
        `select jsonb_build_object(
           'version', version(),
           'server_version_num', current_setting('server_version_num'),
           'server_encoding', current_setting('server_encoding'),
           'current_user', current_user,
           'is_superuser', current_setting('is_superuser')
         )`,
      ),
    ).lines,
  ).get('database');
  console.log(`  server   ${database.version}`);
  console.log(`  psql     ${psqlVersion()}`);
  console.log(`  node     ${process.version} unicode ${process.versions.unicode}`);
  console.log(`  session  ${database.current_user} (superuser=${database.is_superuser})`);

  const committed = readFileSync(path.join(repoRoot, MIGRATION_PATH), 'utf8');
  const regenerated = buildMigrationSql();
  const normalized = committed.split('\r\n').join('\n');
  check(
    'the committed migration is exactly what the generator produces',
    normalized === regenerated,
    `committed sha256 ${checksum(normalized).slice(0, 16)} vs generated ${checksum(regenerated).slice(0, 16)}`,
  );
  console.log(`  migration ${MIGRATION_PATH}`);
  console.log(`  sha256    ${checksum(normalized)}`);

  if (ROLLBACK_ONLY) {
    phaseRollback();
  } else {
    const chain = phaseChain();

    // Seed BEFORE the new migration, so the backfill of existing rows is what
    // gets verified rather than values computed on insert.
    const seed = seedSql();
    seedState.ids = seed.ids;
    runSql(
      `insert into auth.users (id, email) values ('${ACCOUNT_A}'::uuid, 'a@example.test'), ('${ACCOUNT_B}'::uuid, 'b@example.test');`,
    );
    asAuthenticated(ACCOUNT_A, seed.owner);
    asAuthenticated(ACCOUNT_B, seed.nonOwner);
    seedState.expectedExpenseCount = MATCHING_EXPENSES.length + 1;
    seedState.expectedAmountTotal = MATCHING_EXPENSES.length * 10 + 5;
    console.log(
      `  seeded ${MATCHING_EXPENSES.length} owner expenses from the parity corpus + 1 non-owner expense`,
    );

    heading(`applying ${path.basename(MIGRATION_PATH)}`);
    const applied = applyMigration(path.basename(MIGRATION_PATH));
    console.log(`  applied in ${applied.toFixed(0)} ms (wall, includes psql startup)`);
    console.log(`  chain: ${chain.files.length} migrations, this one last`);

    phaseStructure();
    phaseStoredValues(seed);
    phaseMatching();
    phaseWriteBehaviour();
    phaseRelatedRecords();
    phaseRls();
    phaseLockPolicy();

    if (chain.after.length > 0) {
      heading('applying migrations that depend on the normalization foundation');
      for (const name of chain.after) {
        const ms = applyMigration(name);
        console.log(`  applied ${name.padEnd(48)} ${ms.toFixed(0)} ms`);
      }
    }

    if (!SKIP_ROLLBACK) {
      phaseRollback();
    } else {
      notes.push(
        'Rollback was skipped (--skip-rollback), so the parity gate can run against the migration’s own function; CI runs --rollback-only afterwards.',
      );
    }
  }

  heading('verdict');
  for (const note of notes) {
    console.log(`  note: ${note}`);
  }
  console.log(`  checks run: ${checksRun}`);
  if (failures.length === 0) {
    console.log('  PASS: the committed migration behaves as documented on this server.');
  } else {
    console.log(`  FAIL: ${failures.length} check(s) did not pass.`);
    for (const failure of failures) {
      console.log(`    - ${failure.message}`);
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

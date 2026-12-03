/**
 * SEARCH-02C — exercise the committed historical-search RPC against the
 * disposable database prepared by search-migration-verify.mjs.
 *
 * The connection guard in pg-harness.mjs refuses hosted/production hosts.
 * Every application assertion runs as anon, authenticated or service_role;
 * the superuser is used only for fixture setup and catalog inspection.
 */

import { register } from 'node:module';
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

const { MATCHING_FIXTURES, oracleMatchIds, oracleNormalize } = corpus;
const { postgresStringLiteral } = sqlModule;
const literal = (value) => postgresStringLiteral(value);

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ORACLE = '12121212-1212-4121-8121-121212121212';
const ACCOUNT_C = '77777777-7777-4777-8777-777777777777';
const ACCOUNT_D = '88888888-8888-4888-8888-888888888888';
const ACCOUNT_PERF = '99999999-9999-4999-8999-999999999999';
const CATEGORY_C = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const CATEGORY_D = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const CATEGORY_PERF = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const MERCHANT_C = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const MERCHANT_D = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const RECEIPT_MAIN = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const RECEIPT_SPLIT = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const RECEIPT_BULK = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const RECEIPT_D = 'cccccccc-cccc-4ccc-8ccc-cccccccccccd';

let session = null;
const failures = [];
const notes = [];
let checksRun = 0;

function check(name, condition, detail = '') {
  checksRun += 1;
  if (condition) {
    console.log(`  OK   ${name}`);
  } else {
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
  }
}

function heading(text) {
  console.log('');
  console.log(text);
  console.log('-'.repeat(text.length));
}

function runSql(sql, options) {
  return session.runSql(sql, options);
}

function roleSql(role, accountId, sql, options) {
  const claims = accountId
    ? JSON.stringify({ sub: accountId, role })
    : JSON.stringify({ role });
  return runSql(
    [
      `set role ${role};`,
      `select set_config('request.jwt.claims', ${literal(claims)}, false);`,
      sql,
    ].join('\n'),
    options,
  );
}

function asAuthenticated(accountId, sql, options) {
  return roleSql('authenticated', accountId, sql, options);
}

function rpcExpression(query, pageSize = 20, cursor = null) {
  return `public.search_purchases_v1(
    ${query === null ? 'null' : literal(query)},
    ${pageSize === null ? 'null' : String(pageSize)},
    ${cursor === null ? 'null' : `${literal(JSON.stringify(cursor))}::jsonb`}
  )`;
}

function callRpc(accountId, query, pageSize = 20, cursor = null) {
  const payload = marked(
    asAuthenticated(
      accountId,
      emit('rpc', `select ${rpcExpression(query, pageSize, cursor)}`),
    ).lines,
  ).get('rpc');
  if (!payload || !Array.isArray(payload.purchases)) {
    throw new Error(`RPC returned an invalid envelope: ${JSON.stringify(payload)}`);
  }
  return payload;
}

function expenseIds(response) {
  return response.purchases.flatMap((purchase) =>
    purchase.expenses.map((expense) => expense.id),
  );
}

function matchingIds(response) {
  return response.purchases.flatMap(
    (purchase) => purchase.matchingExpenseIds,
  );
}

function purchaseIdentities(response) {
  return response.purchases.map(
    (purchase) => `${purchase.occurredOn}:${purchase.kind}:${purchase.groupId}`,
  );
}

function expectRpcFailure(name, accountId, query, pageSize, cursor, pattern) {
  const attempt = asAuthenticated(
    accountId,
    `select ${rpcExpression(query, pageSize, cursor)};`,
    { allowFailure: true },
  );
  check(
    name,
    attempt.status !== 0 && pattern.test(attempt.stderr),
    attempt.stderr.trim().split('\n')[0] ?? '',
  );
}

function seedFunctionalFixtures() {
  heading('functional fixtures through authenticated roles');
  runSql(
    `insert into auth.users (id, email) values
      ('${ACCOUNT_ORACLE}'::uuid, 'oracle@example.test'),
      ('${ACCOUNT_C}'::uuid, 'c@example.test'),
      ('${ACCOUNT_D}'::uuid, 'd@example.test'),
      ('${ACCOUNT_PERF}'::uuid, 'perf@example.test');`,
  );

  const oracleRows = corpus.MATCHING_EXPENSES.map((row, index) => {
    const categoryId = `57575757-5757-4575-8575-00000000000${index}`;
    const merchantId = row.merchantName === null
      ? null
      : `37373737-3737-4373-8373-00000000000${index}`;
    const receiptId = row.merchantLabel === null
      ? null
      : `47474747-4747-4474-8474-00000000000${index}`;
    return { row, index, categoryId, merchantId, receiptId };
  });
  const oracleMerchants = oracleRows
    .filter((entry) => entry.merchantId !== null)
    .map((entry) => `(
      '${entry.merchantId}'::uuid, '${ACCOUNT_ORACLE}'::uuid,
      ${literal(entry.row.merchantName)}
    )`);
  const oracleReceipts = oracleRows
    .filter((entry) => entry.receiptId !== null)
    .map((entry) => `(
      '${entry.receiptId}'::uuid, '${ACCOUNT_ORACLE}'::uuid, 'fiscal_qr',
      ${literal(entry.row.merchantLabel)}
    )`);
  const oracleCategories = oracleRows.map((entry) => `(
    '${entry.categoryId}'::uuid, '${ACCOUNT_ORACLE}'::uuid,
    ${literal(entry.row.categoryName ?? '')}, 'Parity', 'variable'
  )`);
  const oracleExpenses = oracleRows.map((entry) => `(
    '67676767-6767-4676-8676-00000000000${entry.index}'::uuid,
    '${ACCOUNT_ORACLE}'::uuid, '2026-10-0${entry.index + 1}'::date,
    ${literal(entry.row.description)},
    ${entry.row.rawName == null ? 'null' : literal(entry.row.rawName)},
    ${entry.row.note ? literal(entry.row.note) : 'null'},
    '${entry.categoryId}'::uuid,
    ${entry.merchantId === null ? 'null' : `'${entry.merchantId}'::uuid`},
    ${entry.receiptId === null ? 'null' : `'${entry.receiptId}'::uuid`},
    10.00, 'EUR', 10.00,
    '${entry.receiptId === null ? 'manual' : 'fiscal_qr'}',
    '2026-10-0${entry.index + 1}T10:00:00Z'::timestamptz
  )`);

  asAuthenticated(
    ACCOUNT_ORACLE,
    `insert into public.merchants (id, user_id, name)
       values ${oracleMerchants.join(',\n')};
     insert into public.receipts (id, user_id, source, merchant_label)
       values ${oracleReceipts.join(',\n')};
     insert into public.categories (id, user_id, name, "group", type)
       values ${oracleCategories.join(',\n')};
     insert into public.expenses (
       id, user_id, occurred_on, description, raw_name, note, category_id,
       merchant_id, receipt_id, original_amount, original_currency, amount_eur,
       source, created_at
     ) values ${oracleExpenses.join(',\n')};`,
  );

  asAuthenticated(
    ACCOUNT_C,
    `insert into public.categories (id, user_id, name, "group", type)
       values ('${CATEGORY_C}'::uuid, '${ACCOUNT_C}'::uuid, 'Groceries', 'Food', 'variable');
     insert into public.merchants (id, user_id, name)
       values ('${MERCHANT_C}'::uuid, '${ACCOUNT_C}'::uuid, 'Konzum');
     insert into public.receipts (id, user_id, source, merchant_id, merchant_label)
       values
       ('${RECEIPT_MAIN}'::uuid, '${ACCOUNT_C}'::uuid, 'fiscal_qr', '${MERCHANT_C}'::uuid, 'RECEIPT ALPHA'),
       ('${RECEIPT_SPLIT}'::uuid, '${ACCOUNT_C}'::uuid, 'fiscal_qr', '${MERCHANT_C}'::uuid, 'SPLIT RECEIPT'),
       ('${RECEIPT_BULK}'::uuid, '${ACCOUNT_C}'::uuid, 'fiscal_qr', '${MERCHANT_C}'::uuid, 'LARGE PURCHASE');`,
  );

  asAuthenticated(
    ACCOUNT_D,
    `insert into public.categories (id, user_id, name, "group", type)
       values ('${CATEGORY_D}'::uuid, '${ACCOUNT_D}'::uuid, 'Secret Category', 'Private', 'variable');
     insert into public.merchants (id, user_id, name)
       values ('${MERCHANT_D}'::uuid, '${ACCOUNT_D}'::uuid, 'Private Merchant');
     insert into public.receipts (id, user_id, source, merchant_id, merchant_label)
       values ('${RECEIPT_D}'::uuid, '${ACCOUNT_D}'::uuid, 'fiscal_qr', '${MERCHANT_D}'::uuid, 'PRIVATE RECEIPT');
     insert into public.expenses (
       id, user_id, occurred_on, description, category_id, merchant_id,
       original_amount, original_currency, amount_eur, source, receipt_id, created_at
     ) values (
       'dddddddd-dddd-4ddd-8ddd-dddddddddddd'::uuid,
       '${ACCOUNT_D}'::uuid, '2026-12-05', 'needle private account',
       '${CATEGORY_D}'::uuid, '${MERCHANT_D}'::uuid,
       999.00, 'EUR', 999.00, 'fiscal_qr', '${RECEIPT_D}'::uuid,
       '2026-12-05T12:00:00Z'
     );`,
  );

  const mainRows = [
    ['dddddddd-dddd-4ddd-8ddd-000000000001', '2026-12-02', 'Needle item', 'NEEDLE RAW', 'first note', RECEIPT_MAIN, '2026-12-02T10:00:00Z', '10.00'],
    ['dddddddd-dddd-4ddd-8ddd-000000000002', '2026-12-02', 'Bread representative', null, null, RECEIPT_MAIN, '2026-12-02T12:00:00Z', '20.00'],
    ['dddddddd-dddd-4ddd-8ddd-000000000003', '2026-12-02', 'Needle item', null, 'second note', RECEIPT_MAIN, '2026-12-02T11:00:00Z', '30.00'],
    ['dddddddd-dddd-4ddd-8ddd-000000000010', '2026-12-03', 'needle manual', null, null, null, '2026-12-03T09:00:00Z', '40.00'],
    ['dddddddd-dddd-4ddd-8ddd-000000000020', '2026-12-04', 'needle split december', null, null, RECEIPT_SPLIT, '2026-12-04T09:00:00Z', '50.00'],
    ['dddddddd-dddd-4ddd-8ddd-000000000021', '2026-11-30', 'needle split november', null, null, RECEIPT_SPLIT, '2026-11-30T09:00:00Z', '60.00'],
    ['dddddddd-dddd-4ddd-8ddd-000000000060', '2026-11-29', 'alpha only', null, null, null, '2026-11-29T09:00:00Z', '1.00'],
    ['dddddddd-dddd-4ddd-8ddd-000000000061', '2026-11-28', 'beta only', null, null, null, '2026-11-28T09:00:00Z', '2.00'],
    ['dddddddd-dddd-4ddd-8ddd-000000000070', '2026-12-06', 'needle tie one', null, null, null, '2026-12-06T10:00:00Z', '3.00'],
    ['dddddddd-dddd-4ddd-8ddd-000000000071', '2026-12-06', 'needle tie two', null, null, null, '2026-12-06T10:00:00Z', '4.00'],
  ];

  const values = mainRows.map((row) => {
    const [id, date, description, rawName, note, receiptId, createdAt, amount] = row;
    return `(
      '${id}'::uuid, '${ACCOUNT_C}'::uuid, '${date}'::date,
      ${literal(description)}, ${rawName === null ? 'null' : literal(rawName)},
      ${note === null ? 'null' : literal(note)}, '${CATEGORY_C}'::uuid,
      '${MERCHANT_C}'::uuid, ${amount}, 'EUR', ${amount},
      '${receiptId === null ? 'manual' : 'fiscal_qr'}',
      ${receiptId === null ? 'null' : `'${receiptId}'::uuid`}, '${createdAt}'::timestamptz
    )`;
  });

  asAuthenticated(
    ACCOUNT_C,
    `insert into public.expenses (
       id, user_id, occurred_on, description, raw_name, note, category_id,
       merchant_id, original_amount, original_currency, amount_eur, source,
       receipt_id, created_at
     ) values ${values.join(',\n')};

     insert into public.expenses (
       id, user_id, occurred_on, description, category_id, merchant_id,
       original_amount, original_currency, amount_eur, source, receipt_id, created_at
     )
     select
       md5('bulk-expense-' || g)::uuid,
       '${ACCOUNT_C}'::uuid,
       '2026-12-01'::date,
       case when g = 30 then 'bulkmatch' else 'bulk filler ' || g end,
       '${CATEGORY_C}'::uuid,
       '${MERCHANT_C}'::uuid,
       g::numeric, 'EUR', g::numeric, 'fiscal_qr', '${RECEIPT_BULK}'::uuid,
       '2026-12-01T08:00:00Z'::timestamptz + (g || ' seconds')::interval
     from generate_series(30, 37) g;

     -- All three related ids belong to D. The expense itself belongs to C,
     -- so it must remain visible while the private relation payloads remain null.
     insert into public.expenses (
       id, user_id, occurred_on, description, category_id, merchant_id,
       original_amount, original_currency, amount_eur, source, receipt_id, created_at
     ) values (
       'dddddddd-dddd-4ddd-8ddd-000000000040'::uuid,
       '${ACCOUNT_C}'::uuid, '2026-12-05', 'missingrel owned visible',
       '${CATEGORY_D}'::uuid, '${MERCHANT_D}'::uuid,
       70.00, 'EUR', 70.00, 'fiscal_qr', '${RECEIPT_D}'::uuid,
       '2026-12-05T10:00:00Z'
     );

     insert into public.expenses (
       id, user_id, occurred_on, description, category_id,
       original_amount, original_currency, amount_eur, source, created_at
     )
     select
       'dddddddd-dddd-4ddd-8ddd-000000000050'::uuid,
       '${ACCOUNT_C}'::uuid, '2026-12-05', 'systemdefault visible', id,
       80.00, 'EUR', 80.00, 'manual', '2026-12-05T11:00:00Z'
     from public.categories
     where user_id is null
     order by sort, id
     limit 1;`,
  );
  console.log('  seeded account-scoped hydration, pagination and security fixtures');
}

function phaseRunbookPreflight() {
  heading('runbook preflight SQL');
  const rows = marked(
    runSql(
      emit(
        'rowsHint',
        `select coalesce(jsonb_agg(jsonb_build_object(
          'table', c.relname,
          'rows', case c.relname
            when 'expenses' then (select count(*) from public.expenses)
            when 'merchants' then (select count(*) from public.merchants)
            when 'categories' then (select count(*) from public.categories)
            when 'receipts' then (select count(*) from public.receipts)
          end
        ) order by c.relname), '[]'::jsonb)
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname in ('expenses', 'merchants', 'categories', 'receipts')`,
      ),
    ).lines,
  ).get('rowsHint');
  check(
    'corrected rows_hint preflight executes for all rewritten tables',
    Array.isArray(rows) &&
      rows.length === 4 &&
      rows.every((entry) => Number.isFinite(Number(entry.rows))),
    JSON.stringify(rows),
  );
}

function phaseContractAndAcl() {
  heading('function contract, effective ACL and RLS');
  const catalog = marked(
    runSql(
      emit(
        'catalog',
        `select jsonb_build_object(
          'volatility', p.provolatile,
          'secdef', p.prosecdef,
          'config', p.proconfig,
          'returnType', pg_get_function_result(p.oid),
          'args', pg_get_function_arguments(p.oid),
          'acl', coalesce(array_to_string(p.proacl, ' '), '(default)'),
          'anon', has_function_privilege('anon', p.oid, 'EXECUTE'),
          'authenticated', has_function_privilege('authenticated', p.oid, 'EXECUTE'),
          'serviceRole', has_function_privilege('service_role', p.oid, 'EXECUTE'),
          'normalizerAnon', has_function_privilege('anon', 'public.search_normalize_v1(text)', 'EXECUTE'),
          'normalizerAuthenticated', has_function_privilege('authenticated', 'public.search_normalize_v1(text)', 'EXECUTE'),
          'normalizerServiceRole', has_function_privilege('service_role', 'public.search_normalize_v1(text)', 'EXECUTE'),
          'rls', (select bool_and(relrowsecurity) from pg_class where oid in (
            'public.expenses'::regclass, 'public.merchants'::regclass,
            'public.categories'::regclass, 'public.receipts'::regclass
          ))
        )
        from pg_proc p
        where p.oid = 'public.search_purchases_v1(text,integer,jsonb)'::regprocedure`,
      ),
    ).lines,
  ).get('catalog');

  check('RPC is STABLE and SECURITY INVOKER', catalog?.volatility === 's' && catalog?.secdef === false, JSON.stringify(catalog));
  check('RPC returns one jsonb envelope with bounded optional arguments', catalog?.returnType === 'jsonb' && /p_page_size integer DEFAULT 20/iu.test(catalog?.args ?? '') && /p_cursor jsonb DEFAULT NULL/iu.test(catalog?.args ?? ''), String(catalog?.args));
  check('RPC pins search_path', Array.isArray(catalog?.config) && catalog.config.some((value) => value.startsWith('search_path=')), JSON.stringify(catalog?.config));
  check('only authenticated has application EXECUTE', typeof catalog?.acl === 'string' && !/(^| )=X\//u.test(catalog.acl) && catalog?.anon === false && catalog?.authenticated === true && catalog?.serviceRole === false, JSON.stringify(catalog));
  check('normalizer retains only required writer grants', catalog?.normalizerAnon === false && catalog?.normalizerAuthenticated === true && catalog?.normalizerServiceRole === true, JSON.stringify(catalog));
  check('RLS remains enabled on all four source tables', catalog?.rls === true);

  const anon = roleSql('anon', null, `select ${rpcExpression('needle')};`, { allowFailure: true });
  const service = roleSql('service_role', ACCOUNT_C, `select ${rpcExpression('needle')};`, { allowFailure: true });
  const noIdentity = roleSql('authenticated', null, `select ${rpcExpression('needle')};`, { allowFailure: true });
  check('anonymous invocation is denied by ACL', anon.status !== 0 && /permission denied/iu.test(anon.stderr), anon.stderr.trim().split('\n')[0] ?? '');
  check('service_role invocation is denied by explicit ACL', service.status !== 0 && /permission denied/iu.test(service.stderr), service.stderr.trim().split('\n')[0] ?? '');
  check('authenticated invocation without auth.uid() is rejected', noIdentity.status !== 0 && /Authenticated account required/iu.test(noIdentity.stderr), noIdentity.stderr.trim().split('\n')[0] ?? '');
}

function phaseOracleMatching() {
  heading('matching parity through the committed RPC');
  const uuidByLabel = new Map(
    corpus.MATCHING_EXPENSES.map((row, index) => [
      row.id,
      `67676767-6767-4676-8676-00000000000${index}`,
    ]),
  );
  let compared = 0;
  for (const fixture of MATCHING_FIXTURES) {
    const normalized = oracleNormalize(fixture.query);
    const response = callRpc(ACCOUNT_ORACLE, fixture.query, 50);
    const actual = [...matchingIds(response)].sort();
    if (!normalized) {
      check(`${fixture.label}: normalized-empty query returns no groups`, response.purchaseCount === 0 && actual.length === 0, JSON.stringify(response));
      continue;
    }
    const expected = oracleMatchIds(fixture.query)
      .map((label) => uuidByLabel.get(label))
      .filter(Boolean)
      .sort();
    check(`${fixture.label}: exact matching expense ids`, JSON.stringify(actual) === JSON.stringify(expected), `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
    compared += 1;
  }
  notes.push(`RPC compared ${compared} nonempty corpus queries with the JavaScript oracle; normalized-empty transport queries were asserted separately.`);
}

function phaseHydration() {
  heading('complete purchase hydration');
  const main = callRpc(ACCOUNT_C, 'needle item', 20);
  const purchase = main.purchases.find((entry) => entry.groupId === RECEIPT_MAIN);
  check('one matching item selects the complete receipt purchase', purchase?.expenses.length === 3 && purchase?.matchingExpenseIds.length === 2, JSON.stringify(purchase));
  check('identical-looking persisted items retain separate ids', new Set(purchase?.matchingExpenseIds ?? []).size === 2);
  check('complete receipt total uses every persisted position', purchase?.expenses.reduce((sum, expense) => sum + Number(expense.original_amount), 0) === 60, JSON.stringify(purchase?.expenses));
  check('group representative comes from the complete group, not matches', purchase?.representativeExpenseId === 'dddddddd-dddd-4ddd-8ddd-000000000002', String(purchase?.representativeExpenseId));
  check('within-group expenses preserve created_at/id descending order', JSON.stringify(purchase?.expenses.map((expense) => expense.id)) === JSON.stringify([
    'dddddddd-dddd-4ddd-8ddd-000000000002',
    'dddddddd-dddd-4ddd-8ddd-000000000003',
    'dddddddd-dddd-4ddd-8ddd-000000000001',
  ]), JSON.stringify(purchase?.expenses.map((expense) => expense.id)));

  const bulk = callRpc(ACCOUNT_C, 'bulkmatch', 2);
  check('a purchase larger than page size is returned whole', bulk.purchaseCount === 1 && bulk.expenseCount === 8 && bulk.purchases[0]?.expenses.length === 8, JSON.stringify(bulk));

  const split = callRpc(ACCOUNT_C, 'needle split', 20);
  check('one receipt spanning dates is two day-qualified groups', split.purchaseCount === 2 && new Set(split.purchases.map((entry) => entry.occurredOn)).size === 2 && split.purchases.every((entry) => entry.groupId === RECEIPT_SPLIT), JSON.stringify(split.purchases));

  const manual = callRpc(ACCOUNT_C, 'needle manual', 20);
  check('manual expense has explicit expense identity', manual.purchaseCount === 1 && manual.purchases[0]?.kind === 'expense' && manual.purchases[0]?.groupId === 'dddddddd-dddd-4ddd-8ddd-000000000010');

  const missing = callRpc(ACCOUNT_C, 'missingrel owned visible', 20);
  const missingExpense = missing.purchases[0]?.expenses[0];
  check('missing/RLS-invisible relations do not drop the owned expense', missing.purchaseCount === 1 && missingExpense?.id === 'dddddddd-dddd-4ddd-8ddd-000000000040');
  check('foreign relation payloads are not exposed', missingExpense?.merchant === null && missingExpense?.receipt === null && missingExpense?.category === null, JSON.stringify(missingExpense));
  check('foreign relation text cannot create a match', callRpc(ACCOUNT_C, 'private merchant', 20).purchaseCount === 0 && callRpc(ACCOUNT_C, 'secret category', 20).purchaseCount === 0);

  const system = callRpc(ACCOUNT_C, 'systemdefault visible', 20);
  check('system-default category relation remains visible', system.purchases[0]?.expenses[0]?.category !== null, JSON.stringify(system));
  check('AND tokens never combine across expense records', callRpc(ACCOUNT_C, 'alpha beta', 20).purchaseCount === 0);
}

function phasePaginationAndValidation() {
  heading('deterministic keyset pagination and validation');
  const oneShot = callRpc(ACCOUNT_C, 'needle', 50);
  const paged = [];
  let cursor = null;
  let guard = 0;
  do {
    const page = callRpc(ACCOUNT_C, 'needle', 2, cursor);
    paged.push(...purchaseIdentities(page));
    cursor = page.nextCursor;
    guard += 1;
    if (!page.hasMore) {
      check('end of results has hasMore=false and nextCursor=null', page.nextCursor === null);
      break;
    }
    check('non-final page supplies a complete five-field cursor', page.nextCursor !== null && Object.keys(page.nextCursor).sort().join(',') === ['groupId', 'kind', 'occurredOn', 'representativeCreatedAt', 'representativeExpenseId'].sort().join(','), JSON.stringify(page.nextCursor));
  } while (guard < 20);

  const expected = purchaseIdentities(oneShot);
  check('multi-page traversal equals one-shot deterministic order', JSON.stringify(paged) === JSON.stringify(expected), `expected=${JSON.stringify(expected)} actual=${JSON.stringify(paged)}`);
  check('stable traversal has no duplicate or omitted groups', new Set(paged).size === paged.length && paged.length === expected.length);
  check('same-date/same-created_at ties use representative expense id', expected.indexOf('2026-12-06:expense:dddddddd-dddd-4ddd-8ddd-000000000071') < expected.indexOf('2026-12-06:expense:dddddddd-dddd-4ddd-8ddd-000000000070'), JSON.stringify(expected));

  const empty = callRpc(ACCOUNT_C, 'no-such-history-token', 20);
  check('empty history result is explicit and bounded', empty.purchaseCount === 0 && empty.expenseCount === 0 && empty.matchingExpenseCount === 0 && empty.hasMore === false && empty.nextCursor === null && empty.purchases.length === 0, JSON.stringify(empty));

  expectRpcFailure('page size 0 is rejected', ACCOUNT_C, 'needle', 0, null, /Page size must be between 1 and 50/iu);
  expectRpcFailure('page size above 50 is rejected', ACCOUNT_C, 'needle', 51, null, /Page size must be between 1 and 50/iu);
  expectRpcFailure('null page size is rejected', ACCOUNT_C, 'needle', null, null, /Page size must be between 1 and 50/iu);
  expectRpcFailure('incomplete cursor is rejected', ACCOUNT_C, 'needle', 20, { occurredOn: '2026-12-01' }, /incomplete or malformed/iu);
  expectRpcFailure('invalid cursor values are rejected', ACCOUNT_C, 'needle', 20, {
    occurredOn: 'not-a-date', representativeCreatedAt: 'not-a-time', representativeExpenseId: 'not-a-uuid', kind: 'receipt', groupId: 'not-a-uuid',
  }, /invalid values/iu);
  expectRpcFailure('null query is rejected', ACCOUNT_C, null, 20, null, /Search query is required/iu);
  expectRpcFailure('query over 512 characters is rejected', ACCOUNT_C, 'x'.repeat(513), 20, null, /exceeds 512 characters/iu);
  expectRpcFailure('query over 16 normalized tokens is rejected', ACCOUNT_C, Array.from({ length: 17 }, (_, index) => `t${index}`).join(' '), 20, null, /exceeds 16 normalized tokens/iu);

  const forgedCursor = {
    occurredOn: '9999-12-31',
    representativeCreatedAt: '9999-12-31T23:59:59Z',
    representativeExpenseId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    kind: 'receipt',
    groupId: RECEIPT_D,
  };
  const forged = callRpc(ACCOUNT_C, 'needle', 50, forgedCursor);
  check('cursor values cannot bypass account ownership', !expenseIds(forged).includes('dddddddd-dddd-4ddd-8ddd-dddddddddddd') && expenseIds(forged).every((id) => id !== 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'));
}

function phaseSecurityIsolation() {
  heading('account isolation under real non-superuser roles');
  const owner = callRpc(ACCOUNT_C, 'needle', 50);
  const other = callRpc(ACCOUNT_D, 'needle', 50);
  check('account C never receives account D matching rows', !expenseIds(owner).includes('dddddddd-dddd-4ddd-8ddd-dddddddddddd'));
  check('account D receives only its own matching purchase', other.purchaseCount === 1 && expenseIds(other).length === 1 && expenseIds(other)[0] === 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', JSON.stringify(other));
}

function seedPerformanceDataset() {
  heading('representative synthetic performance dataset');
  asAuthenticated(
    ACCOUNT_PERF,
    `insert into public.categories (id, user_id, name, "group", type)
       values ('${CATEGORY_PERF}'::uuid, '${ACCOUNT_PERF}'::uuid, 'Performance category', 'Test', 'variable');
     insert into public.receipts (id, user_id, source, merchant_label, created_at)
     select md5('perf-receipt-' || g)::uuid, '${ACCOUNT_PERF}'::uuid,
            'fiscal_qr', 'Performance merchant ' || g,
            '2026-01-01T00:00:00Z'::timestamptz + (g || ' seconds')::interval
       from generate_series(1, 1000) g;
     insert into public.expenses (
       id, user_id, occurred_on, description, raw_name, note, category_id,
       original_amount, original_currency, amount_eur, source, receipt_id, created_at
     )
     select md5('perf-expense-' || g)::uuid, '${ACCOUNT_PERF}'::uuid,
            ('2024-01-01'::date + (g % 730)),
            case when g % 7 = 0 then 'common synthetic item' else 'ordinary synthetic item' end,
            case when g % 11 = 0 then 'COMMON RAW' else null end,
            case when g % 13 = 0 then 'common note' else null end,
            '${CATEGORY_PERF}'::uuid,
            (g % 10000 + 1)::numeric, 'EUR', (g % 10000 + 1)::numeric,
            'fiscal_qr', md5('perf-receipt-' || ceil(g / 5.0))::uuid,
            '2026-01-01T00:00:00Z'::timestamptz + (g || ' seconds')::interval
       from generate_series(1, 5000) g;`,
  );

  const measurements = marked(
    asAuthenticated(
      ACCOUNT_PERF,
      [
        emit('dataset', `select jsonb_build_object(
          'expenses', (select count(*) from public.expenses where user_id = auth.uid()),
          'receipts', (select count(*) from public.receipts where user_id = auth.uid())
        )`),
        emit('common', `select jsonb_build_object(
          'bytes', octet_length(convert_to(payload::text, 'UTF8')),
          'purchases', payload ->> 'purchaseCount',
          'expenses', payload ->> 'expenseCount',
          'matches', payload ->> 'matchingExpenseCount'
        ) from (select ${rpcExpression('common', 20)} as payload) measured`),
        emit('none', `select jsonb_build_object(
          'bytes', octet_length(convert_to(payload::text, 'UTF8')),
          'purchases', payload ->> 'purchaseCount',
          'expenses', payload ->> 'expenseCount'
        ) from (select ${rpcExpression('definitely-no-match', 20)} as payload) measured`),
      ].join('\n'),
    ).lines,
  );

  // EXPLAIN cannot be embedded as a subquery on every supported PostgreSQL
  // version. Collect its real function-call plan in a separate psql roundtrip.
  const commonPlan = asAuthenticated(
    ACCOUNT_PERF,
    `explain (analyze, buffers, format json)
       select public.search_purchases_v1('common', 20, null);`,
  );
  const noMatchPlan = asAuthenticated(
    ACCOUNT_PERF,
    `explain (analyze, buffers, format json)
       select public.search_purchases_v1('definitely-no-match', 20, null);`,
  );

  const dataset = measurements.get('dataset');
  const common = measurements.get('common');
  const none = measurements.get('none');
  check('performance dataset contains 5,000 expenses / 1,000 receipts', Number(dataset?.expenses) === 5000 && Number(dataset?.receipts) === 1000, JSON.stringify(dataset));
  check('real common-match RPC returns bounded complete payloads', Number(common?.purchases) === 20 && Number(common?.expenses) >= 20 && Number(common?.bytes) > 0, JSON.stringify(common));
  check('real no-match RPC returns the empty envelope', Number(none?.purchases) === 0 && Number(none?.expenses) === 0 && Number(none?.bytes) > 0, JSON.stringify(none));
  notes.push(`performance dataset: ${JSON.stringify(dataset)}; common response: ${JSON.stringify(common)}; no-match response: ${JSON.stringify(none)}`);
  notes.push(`common EXPLAIN ANALYZE: ${commonPlan.lines.join(' ').slice(0, 1200)}`);
  notes.push(`no-match EXPLAIN ANALYZE: ${noMatchPlan.lines.join(' ').slice(0, 1200)}`);
}

try {
  session = createSession({
    url: process.env.PARITY_DATABASE_URL,
    envName: 'PARITY_DATABASE_URL',
    prefix: 'search-rpc-',
  });
  heading('environment');
  console.log(`  ${psqlVersion()}`);
  seedFunctionalFixtures();
  phaseRunbookPreflight();
  phaseContractAndAcl();
  phaseOracleMatching();
  phaseHydration();
  phasePaginationAndValidation();
  phaseSecurityIsolation();
  seedPerformanceDataset();

  heading('verdict');
  for (const note of notes) {
    console.log(`  note: ${note}`);
  }
  console.log(`  checks run: ${checksRun}`);
  if (failures.length === 0) {
    console.log('  PASS: the committed RPC is complete, deterministic and account-scoped.');
  } else {
    console.log(`  FAIL: ${failures.length} check(s) did not pass.`);
    for (const failure of failures) {
      console.log(`    - ${failure}`);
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

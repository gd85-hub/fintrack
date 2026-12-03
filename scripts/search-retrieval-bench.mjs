/**
 * SEARCH-02B.2B — scalable lexical retrieval benchmark.
 *
 *   node scripts/search-retrieval-bench.mjs
 *   node scripts/search-retrieval-bench.mjs --sizes 1000,10000 --repeats 3
 *   node scripts/search-retrieval-bench.mjs --read-max 10000   # cap read-mode size
 *   node scripts/search-retrieval-bench.mjs --explain-only
 *
 * SEARCH-02B.2A measured that normalizing the searchable text on every request
 * costs 0.007-0.085 ms per value, which is seconds of server time for a large
 * history. This harness answers the architecture question that follows with
 * measurements instead of argument, comparing three storage shapes on the same
 * synthetic data in one PostgreSQL job:
 *
 *   read        normalization on every read (the SEARCH-02B.2A baseline)
 *   stored      STORED generated columns on the four source tables (approach A)
 *   projection  one denormalized row per expense (approach B)
 *
 * Everything is synthetic and lives in a disposable database: a `bench` schema
 * that is dropped and recreated on every run. The connection guard in
 * scripts/pg-harness.mjs refuses anything that is not a loopback or CI host.
 * No production data, no credentials, no extensions, and no production index.
 *
 * Timings are server-side milliseconds from clock_timestamp(), repeated inside
 * the same job. Absolute numbers from different CI runners are not comparable
 * and no PostgreSQL version comparison is drawn from them.
 */

import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import {
  createSession,
  emit,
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

const { MATCHING_FIELDS, oracleNormalize } = corpus;
const {
  RECOMMENDED_CANDIDATE_OPTIONS,
  buildCandidateNormalizationSql,
  deriveReplacements,
} = sqlModule;

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

function optionValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const SIZES = optionValue('sizes', '1000,10000,50000,100000')
  .split(',')
  .map((value) => Number.parseInt(value, 10))
  .filter((value) => Number.isFinite(value) && value > 0);
const REPEATS = Number.parseInt(optionValue('repeats', '3'), 10);
const READ_MAX = Number.parseInt(optionValue('read-max', '100000'), 10);
// Read-mode normalizes six values per row, so its cost is linear and large:
// about 0.05 ms per row per query on the runners measured so far.
const EXPLAIN_ONLY = process.argv.includes('--explain-only');

/** The account whose history is searched; the others only add isolation noise. */
const MAIN_ACCOUNT = "md5('acct-1')::uuid";

/**
 * Planted tokens with known selectivity. Normalized through the oracle so the
 * benchmark searches exactly what a client would send.
 */
const QUERIES = [
  { label: 'no-match', tokens: ['zzqq'] },
  { label: 'rare-match', tokens: ['kvinoa'] },
  { label: 'common-match', tokens: ['mlijeko'] },
  { label: 'two-token', tokens: ['mlijeko', 'maxi'] },
];

const MODES = ['read', 'stored', 'projection'];

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

let session = null;
const runSql = (sql, options) => session.runSql(sql, options);

const failures = [];
const notes = [];
const results = { queries: [], writes: [], storage: [], plans: [] };

function fail(message) {
  failures.push(message);
}

function heading(text) {
  console.log('');
  console.log(text);
  console.log('-'.repeat(text.length));
}

/** A normalized token as a SQL literal, normalized by the oracle itself. */
function token(raw) {
  const normalized = oracleNormalize(raw);
  if (!normalized || normalized.includes("'")) {
    throw new Error(`Unusable benchmark token: ${raw}`);
  }
  return `'${normalized}'`;
}

// ---------------------------------------------------------------------------
// Synthetic schema and data
// ---------------------------------------------------------------------------

/** Searchable fields in the oracle's own order, per storage mode. */
function searchableExpression(mode, suffix) {
  const raw = {
    description: 'e.description',
    rawName: 'e.raw_name',
    merchantName: 'm.name',
    merchantLabel: 'r.merchant_label',
    categoryName: 'c.name',
    note: 'e.note',
  };
  const stored = {
    description: 'e.description_norm',
    rawName: 'e.raw_name_norm',
    merchantName: 'm.name_norm',
    merchantLabel: 'r.merchant_label_norm',
    categoryName: 'c.name_norm',
    note: 'e.note_norm',
  };

  if (mode === 'projection') {
    return 'p.searchable';
  }

  const parts = MATCHING_FIELDS.map(({ field }) =>
    mode === 'read'
      ? `nullif(search_normalize(${raw[field]}), '')`
      : `nullif(${stored[field]}, '')`,
  );
  return `concat_ws(' ',\n           ${parts.join(',\n           ')}\n         )`;
}

/** The FROM clause each mode needs. `suffix` names the dataset size. */
function fromClause(mode, suffix) {
  if (mode === 'projection') {
    return `from bench.p_${suffix} p
         join bench.e_${suffix} e on e.id = p.expense_id`;
  }
  return `from bench.e_${suffix} e
         join bench.c_${suffix} c on c.id = e.category_id
         left join bench.m_${suffix} m on m.id = e.merchant_id
         left join bench.r_${suffix} r on r.id = e.receipt_id`;
}

function createDatasetSql(size) {
  const suffix = String(size);
  const receipts = Math.max(1, Math.ceil(size / 7) + 1);

  return `
drop table if exists bench.p_${suffix};
drop table if exists bench.e_${suffix};
drop table if exists bench.r_${suffix};
drop table if exists bench.m_${suffix};
drop table if exists bench.c_${suffix};

-- Reference tables carry both the source value and its stored normalization,
-- so a rename touches exactly one row in approach A.
create table bench.c_${suffix} (
  id uuid primary key,
  user_id uuid not null,
  name text not null,
  name_norm text generated always as (search_normalize(name)) stored
);
create table bench.m_${suffix} (
  id uuid primary key,
  user_id uuid not null,
  name text not null,
  name_norm text generated always as (search_normalize(name)) stored
);
create table bench.r_${suffix} (
  id uuid primary key,
  user_id uuid not null,
  merchant_label text,
  merchant_label_norm text generated always as (search_normalize(merchant_label)) stored
);
create table bench.e_${suffix} (
  id uuid primary key,
  user_id uuid not null,
  occurred_on date not null,
  description text not null default '',
  raw_name text,
  note text,
  original_currency text not null,
  category_id uuid not null,
  merchant_id uuid,
  receipt_id uuid,
  description_norm text generated always as (search_normalize(description)) stored,
  raw_name_norm text generated always as (search_normalize(raw_name)) stored,
  note_norm text generated always as (search_normalize(note)) stored
);

insert into bench.c_${suffix} (id, user_id, name)
select md5('cat-' || a || '-' || i)::uuid,
       md5('acct-' || a)::uuid,
       (array['Продукты','Кафе и рестораны','Кофе','Транспорт','Аренда','Коммуналка','Интернет','Здоровье','Аптека','Развлечения','Путешествия','Одежда','Подарки','Животные','Гигиена','Мобильная связь','Подписки','Образование','Работа','Налоги','Ремонт','Быт','Техника','Прочее','Бензин','Не распознано'])[1 + i]
from generate_series(1, 4) a, generate_series(0, 25) i;

insert into bench.m_${suffix} (id, user_id, name)
select md5('merch-' || a || '-' || i)::uuid,
       md5('acct-' || a)::uuid,
       (array['Lidl','Maxi','Idea','DIS','Univerexport','Kafić Promenada','Pekara Trpković','Apoteka Janković','Shell','NIS Petrol','Telekom Srbija','Wolt','Glovo','IKEA','Sport Vision'])[1 + (i % 15)]
         || ' ' || (i / 15 + 1)
from generate_series(1, 4) a, generate_series(0, 149) i;

-- Receipts: a tenth carry no printed merchant label at all.
insert into bench.r_${suffix} (id, user_id, merchant_label)
select md5('rcpt-' || g)::uuid,
       md5('acct-' || (case when g % 5 = 0 then 2 + (g % 3) else 1 end))::uuid,
       case when g % 10 = 3 then null
            else upper((array['Lidl','Maxi','Idea','DIS','Univerexport','Kafić Promenada','Pekara Trpković','Apoteka Janković','Shell','NIS Petrol','Telekom Srbija','Wolt','Glovo','IKEA','Sport Vision'])[1 + (g % 15)])
                 || ' ' || (1000000 + g * 7)
       end
from generate_series(1, ${receipts}) g;

insert into bench.e_${suffix} (
  id, user_id, occurred_on, description, raw_name, note,
  original_currency, category_id, merchant_id, receipt_id
)
select
  md5('exp-' || g)::uuid,
  md5('acct-' || (case when g % 5 = 0 then 2 + (g % 3) else 1 end))::uuid,
  -- Dates span three years; every 50th receipt is deliberately split over two
  -- days, which is the day-qualified purchase-group case.
  (date '2024-01-01' + (((g / 7) % 1095) || ' days')::interval
    + (case when (g / 7) % 50 = 0 and g % 2 = 1 then interval '1 day' else interval '0 day' end))::date,
  case
    when g % 37 = 0 then ''
    else (array['Mlijeko 2,8% masti','Hleb Pšenični','Jaja 10 kom','Čokolada Milka','Kafa Grand 200g','Pivo Jelen 0,5','Voda Rosa 1,5l','Jogurt Prirodni','Sir Feta 200g','Pileća prsa','Jabuke crvene','Banane','Paradajz','Krastavac','Šampon Nivea','Pasta za zube','Deterdžent Ariel','Papirne salvete','Benzin 95','Taksi vožnja','Mesečna karta','Bioskop karta','Knjiga za decu','Majica pamučna','Čarape 3 para','Hrana za mačke','Lekovi protiv bolova','Vitamin C','Internet mesečno','Mobilni paket','Pretplata na muziku','Kurs engleskog','Poklon za rođendan','Cveće','Sijalica LED','Baterije AA','Slušalice','Kabl USB','Torta','Sladoled'])[1 + (g % 40)]
         || case when g % 10 = 1 then ' mlijeko' else '' end
         || case when g % 5000 = 1 then ' kvinoa' else '' end
         || ' ' || (g % 97)
  end,
  case when g % 5 = 0 then null
       else upper((array['MLIJEKO 2.8% 1L','HLEB PSENICNI 500G','JAJA 10KOM','COKOLADA MILKA 100G','KAFA GRAND 200G','PIVO JELEN 0.5L','VODA ROSA 1.5L','JOGURT 180G','SIR FETA 200G','PILECA PRSA 1KG'])[1 + (g % 10)]) || ' ' || (g % 53)
  end,
  case
    when g % 10 < 7 then null
    when g % 10 < 9 then 'za kafu'
    else repeat('Zabeleška: račun proveren, pozicije odgovaraju, plaćeno karticom. ', 5) || (g % 11)
  end,
  (array['RSD','EUR','USD','CHF'])[1 + (g % 4)],
  md5('cat-' || (case when g % 5 = 0 then 2 + (g % 3) else 1 end) || '-' || (g % 26))::uuid,
  case when g % 7 = 3 then null
       else md5('merch-' || (case when g % 5 = 0 then 2 + (g % 3) else 1 end) || '-' || (g % 150))::uuid
  end,
  -- A fifth of expenses are manual (no receipt); the rest group into receipts
  -- of about seven line items.
  case when g % 5 = 2 then null else md5('rcpt-' || (1 + g / 7))::uuid end
from generate_series(1, ${size}) g;

create index e_${suffix}_user_date_idx on bench.e_${suffix} (user_id, occurred_on);
create index e_${suffix}_receipt_idx on bench.e_${suffix} (receipt_id);

-- Approach B: one denormalized searchable row per expense.
create table bench.p_${suffix} (
  expense_id uuid primary key,
  user_id uuid not null,
  searchable text not null
);
insert into bench.p_${suffix} (expense_id, user_id, searchable)
select e.id, e.user_id,
       ${searchableExpression('stored', suffix)}
${fromClause('stored', suffix)};

analyze bench.c_${suffix};
analyze bench.m_${suffix};
analyze bench.r_${suffix};
analyze bench.e_${suffix};
analyze bench.p_${suffix};
`;
}

// ---------------------------------------------------------------------------
// Measurement helpers
// ---------------------------------------------------------------------------

/**
 * Times one statement inside a DO block, `repeats` times, and records every
 * run. Server-side only: psql startup and transport are excluded, and the
 * caller reports min/median rather than a single sample.
 */
function timedBlock(label, statement, repeats) {
  return `do $bench$
declare
  t0 timestamptz;
begin
  for i in 1..${repeats} loop
    t0 := clock_timestamp();
    ${statement}
    insert into bench.timings(label, run, ms)
    values (${label}, i, extract(epoch from clock_timestamp() - t0) * 1000);
  end loop;
end
$bench$;`;
}

function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  return {
    runs: sorted.length,
    min: sorted[0] ?? 0,
    median,
    max: sorted[sorted.length - 1] ?? 0,
  };
}

function collectTimings() {
  const payloads = marked(
    runSql(
      emit(
        'timings',
        `select coalesce(jsonb_object_agg(label, samples), '{}'::jsonb)
           from (select label, jsonb_agg(ms order by run) as samples
                   from bench.timings group by label) grouped`,
      ),
    ).lines,
  );
  const raw = payloads.get('timings') ?? {};
  const timings = new Map();
  for (const [label, samples] of Object.entries(raw)) {
    timings.set(label, summarize(samples.map(Number)));
  }
  return timings;
}

function resetTimings() {
  runSql('truncate bench.timings;');
}

/** The AND-token predicate: a literal substring test per token, no wildcards. */
function predicate(searchable, tokens) {
  return tokens
    .map((raw) => `strpos(${searchable}, ${token(raw)}) > 0`)
    .join('\n           and ');
}

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

function phaseSetup() {
  heading('environment');
  const payloads = marked(
    runSql(
      emit(
        'database',
        `select jsonb_build_object(
           'version', version(),
           'server_version_num', current_setting('server_version_num'),
           'server_encoding', current_setting('server_encoding'),
           'shared_buffers', current_setting('shared_buffers'),
           'work_mem', current_setting('work_mem'),
           'max_parallel_workers_per_gather', current_setting('max_parallel_workers_per_gather')
         )`,
      ),
    ).lines,
  );
  const database = payloads.get('database');
  console.log(`  server            ${database.version}`);
  console.log(
    `  shared_buffers=${database.shared_buffers} work_mem=${database.work_mem}` +
      ` parallel_workers_per_gather=${database.max_parallel_workers_per_gather}`,
  );
  console.log(`  psql              ${psqlVersion()}`);
  console.log(`  node              ${process.version}`);
  console.log(`  sizes             ${SIZES.join(', ')}  repeats=${REPEATS}  read-max=${READ_MAX}`);

  const replacements = deriveReplacements(oracleNormalize);
  const normalizer = buildCandidateNormalizationSql(
    replacements,
    RECOMMENDED_CANDIDATE_OPTIONS,
  );

  runSql(
    [
      'drop schema if exists bench cascade;',
      'create schema bench;',
      'create table bench.timings(label text not null, run int not null, ms double precision not null);',
      normalizer,
    ].join('\n'),
  );
  console.log(
    `  normalizer        ${RECOMMENDED_CANDIDATE_OPTIONS.lowerStrategy} lowercase, ${Buffer.byteLength(normalizer, 'utf8')} bytes of SQL`,
  );
  return database;
}

function phaseDataset(size) {
  const suffix = String(size);
  const build = runSql(createDatasetSql(size));

  const payloads = marked(
    runSql(
      [
        emit(
          `facts.${suffix}`,
          `select jsonb_build_object(
             'expenses', (select count(*) from bench.e_${suffix}),
             'mainAccountExpenses', (select count(*) from bench.e_${suffix} where user_id = ${MAIN_ACCOUNT}),
             'receipts', (select count(*) from bench.r_${suffix}),
             'merchants', (select count(*) from bench.m_${suffix}),
             'categories', (select count(*) from bench.c_${suffix}),
             'manualExpenses', (select count(*) from bench.e_${suffix} where receipt_id is null),
             'nullMerchant', (select count(*) from bench.e_${suffix} where merchant_id is null),
             'nullNote', (select count(*) from bench.e_${suffix} where note is null),
             'emptyDescription', (select count(*) from bench.e_${suffix} where description = ''),
             'nullLabel', (select count(*) from bench.r_${suffix} where merchant_label is null),
             'currencies', (select count(distinct original_currency) from bench.e_${suffix}),
             'accounts', (select count(distinct user_id) from bench.e_${suffix}),
             'splitReceipts', (select count(*) from (
                 select receipt_id from bench.e_${suffix}
                 where receipt_id is not null
                 group by receipt_id having count(distinct occurred_on) > 1
               ) split)
           )`,
        ),
      ].join('\n'),
    ).lines,
  );

  const facts = payloads.get(`facts.${suffix}`);
  console.log(
    `  ${String(size).padStart(7)} expenses built in ${(build.wallMs / 1000).toFixed(1)}s` +
      `  main-account=${facts.mainAccountExpenses} receipts=${facts.receipts}` +
      ` split-receipts=${facts.splitReceipts} manual=${facts.manualExpenses}`,
  );
  console.log(
    `          nulls: merchant=${facts.nullMerchant} note=${facts.nullNote}` +
      ` label=${facts.nullLabel} empty-description=${facts.emptyDescription}` +
      `  currencies=${facts.currencies} accounts=${facts.accounts}`,
  );
  return facts;
}

function phaseQueries(size) {
  const suffix = String(size);
  resetTimings();

  const statements = [];
  const matchCounts = [];

  for (const mode of MODES) {
    if (mode === 'read' && size > READ_MAX) {
      continue;
    }
    const repeats = mode === 'read' && size > 10000 ? 1 : REPEATS;
    const searchable = searchableExpression(mode, suffix);
    const from = fromClause(mode, suffix);

    for (const query of QUERIES) {
      const label = `q.${mode}.${query.label}`;
      statements.push(
        timedBlock(
          `'${label}'`,
          `perform count(*) from (
           select e.id
           ${from}
           where e.user_id = ${MAIN_ACCOUNT}
             and ${predicate(searchable, query.tokens)}
         ) matched;`,
          repeats,
        ),
      );
      matchCounts.push({ mode, query: query.label, label });
    }

    // Purchase-group selection plus full hydration, so the measurement is not
    // limited to an isolated predicate.
    statements.push(
      timedBlock(
        `'g.${mode}'`,
        `perform count(*) from (
           with matched as (
             select e.occurred_on, coalesce(e.receipt_id, e.id) as group_key
             ${from}
             where e.user_id = ${MAIN_ACCOUNT}
               and ${predicate(searchable, ['mlijeko'])}
           ), groups as (
             select distinct occurred_on, group_key from matched
           )
           select h.id
           from bench.e_${suffix} h
           join groups g
             on g.occurred_on = h.occurred_on
            and g.group_key = coalesce(h.receipt_id, h.id)
           where h.user_id = ${MAIN_ACCOUNT}
         ) hydrated;`,
        repeats,
      ),
    );
  }

  runSql(statements.join('\n'));
  const timings = collectTimings();

  // Match counts once per mode/query, so selectivity is reported, not assumed.
  const countStatements = [];
  for (const entry of matchCounts) {
    const searchable = searchableExpression(entry.mode, suffix);
    const from = fromClause(entry.mode, suffix);
    const query = QUERIES.find((candidate) => candidate.label === entry.query);
    countStatements.push(
      emit(
        `count.${entry.label}`,
        `select count(*) from (
           select e.id
           ${from}
           where e.user_id = ${MAIN_ACCOUNT}
             and ${predicate(searchable, query.tokens)}
         ) matched`,
      ),
    );
  }
  const counts = marked(runSql(countStatements.join('\n')).lines);

  heading(`queries at ${size} expenses (server ms, median of ${REPEATS})`);
  const baseline = new Map();
  for (const mode of MODES) {
    for (const query of QUERIES) {
      const label = `q.${mode}.${query.label}`;
      const timing = timings.get(label);
      if (!timing) {
        continue;
      }
      const matched = counts.get(`count.${label}`) ?? '?';
      if (mode === 'read') {
        baseline.set(query.label, timing.median);
      }
      const reference = baseline.get(query.label);
      const speedup =
        mode !== 'read' && reference
          ? `  ${(reference / Math.max(timing.median, 0.001)).toFixed(0)}x faster than read`
          : '';
      console.log(
        `  ${mode.padEnd(10)} ${query.label.padEnd(13)}` +
          ` median=${timing.median.toFixed(1).padStart(9)}ms` +
          ` min=${timing.min.toFixed(1).padStart(9)}ms` +
          ` rows=${String(matched).padStart(6)}${speedup}`,
      );
      results.queries.push({
        size,
        mode,
        query: query.label,
        matched: Number(matched),
        ...timing,
      });
    }
  }
  for (const mode of MODES) {
    const timing = timings.get(`g.${mode}`);
    if (!timing) {
      continue;
    }
    const reference = timings.get('g.read')?.median;
    const speedup =
      mode !== 'read' && reference
        ? `  ${(reference / Math.max(timing.median, 0.001)).toFixed(0)}x faster than read`
        : '';
    console.log(
      `  ${mode.padEnd(10)} ${'group+hydrate'.padEnd(13)}` +
        ` median=${timing.median.toFixed(1).padStart(9)}ms` +
        ` min=${timing.min.toFixed(1).padStart(9)}ms${speedup}`,
    );
    results.queries.push({ size, mode, query: 'group+hydrate', ...timing });
  }

  if (size > READ_MAX) {
    notes.push(
      `Read-mode queries were skipped at ${size} expenses (--read-max ${READ_MAX}); the ratio at the largest measured size is reported instead of an extrapolation.`,
    );
  }
}

function phaseStorage(size) {
  const suffix = String(size);
  const payloads = marked(
    runSql(
      emit(
        `storage.${suffix}`,
        `select jsonb_build_object(
           'expensesTotal', pg_total_relation_size('bench.e_${suffix}'),
           'expensesTable', pg_table_size('bench.e_${suffix}'),
           'projectionTotal', pg_total_relation_size('bench.p_${suffix}'),
           'normalizedPayload', (
             select coalesce(sum(
               coalesce(pg_column_size(description_norm), 0)
               + coalesce(pg_column_size(raw_name_norm), 0)
               + coalesce(pg_column_size(note_norm), 0)
             ), 0) from bench.e_${suffix}
           ),
           'sourcePayload', (
             select coalesce(sum(
               coalesce(pg_column_size(description), 0)
               + coalesce(pg_column_size(raw_name), 0)
               + coalesce(pg_column_size(note), 0)
             ), 0) from bench.e_${suffix}
           ),
           'projectionPayload', (
             select coalesce(sum(pg_column_size(searchable)), 0) from bench.p_${suffix}
           ),
           'referenceNormalized', (
             select coalesce(sum(coalesce(pg_column_size(name_norm), 0)), 0) from bench.m_${suffix}
           ) + (
             select coalesce(sum(coalesce(pg_column_size(name_norm), 0)), 0) from bench.c_${suffix}
           ) + (
             select coalesce(sum(coalesce(pg_column_size(merchant_label_norm), 0)), 0) from bench.r_${suffix}
           )
         )`,
      ),
    ).lines,
  );

  const storage = payloads.get(`storage.${suffix}`);
  const mb = (bytes) => (Number(bytes) / 1024 / 1024).toFixed(2);
  console.log(
    `  ${String(size).padStart(7)} expenses:` +
      ` table=${mb(storage.expensesTotal)}MB` +
      `  stored-normalization payload=${mb(storage.normalizedPayload)}MB` +
      ` (source text ${mb(storage.sourcePayload)}MB,` +
      ` +${((Number(storage.normalizedPayload) / Math.max(Number(storage.sourcePayload), 1)) * 100).toFixed(0)}%)`,
  );
  console.log(
    `          reference tables add ${mb(storage.referenceNormalized)}MB;` +
      ` projection table=${mb(storage.projectionTotal)}MB` +
      ` (payload ${mb(storage.projectionPayload)}MB)`,
  );
  results.storage.push({ size, ...storage });
}

function phaseWrites(size) {
  const suffix = String(size);
  resetTimings();

  // A raw-only copy, so the generated-column migration can be timed as the
  // table rewrite it actually is.
  runSql(`
drop table if exists bench.alter_${suffix};
create table bench.alter_${suffix} as
select id, user_id, occurred_on, description, raw_name, note,
       original_currency, category_id, merchant_id, receipt_id
from bench.e_${suffix};
alter table bench.alter_${suffix} add primary key (id);
analyze bench.alter_${suffix};
`);

  const statements = [
    // Migration: adding three stored generated columns rewrites the table.
    timedBlock(
      `'w.alter-add-generated'`,
      `alter table bench.alter_${suffix}
       add column description_norm text generated always as (search_normalize(description)) stored,
       add column raw_name_norm text generated always as (search_normalize(raw_name)) stored,
       add column note_norm text generated always as (search_normalize(note)) stored;`,
      1,
    ),
    // Approach B backfill: one pass over the join.
    timedBlock(
      `'w.projection-backfill'`,
      `create temporary table projection_backfill as
       select e.id as expense_id, e.user_id,
              ${searchableExpression('stored', suffix)} as searchable
       ${fromClause('stored', suffix)};
       drop table projection_backfill;`,
      1,
    ),
    // Inserting new expenses, with and without the stored columns.
    timedBlock(
      `'w.insert-1000-plain'`,
      `insert into bench.alter_plain (id, user_id, occurred_on, description, raw_name, note, original_currency, category_id, merchant_id, receipt_id)
       select md5('ins-plain-' || i || '-' || e.id::text)::uuid, e.user_id, e.occurred_on, e.description, e.raw_name, e.note, e.original_currency, e.category_id, e.merchant_id, e.receipt_id
       from bench.e_${suffix} e order by e.id limit 1000;`,
      REPEATS,
    ),
    timedBlock(
      `'w.insert-1000-stored'`,
      `insert into bench.e_${suffix} (id, user_id, occurred_on, description, raw_name, note, original_currency, category_id, merchant_id, receipt_id)
       select md5('ins-stored-' || i || '-' || e.id::text)::uuid, e.user_id, e.occurred_on, e.description, e.raw_name, e.note, e.original_currency, e.category_id, e.merchant_id, e.receipt_id
       from bench.e_${suffix} e order by e.id limit 1000;`,
      REPEATS,
    ),
    // Updating descriptions: the generated columns are recomputed by the server.
    timedBlock(
      `'w.update-1000-stored'`,
      `update bench.e_${suffix} set description = description || ' x'
       where id in (select id from bench.e_${suffix} order by id limit 1000);`,
      REPEATS,
    ),
    timedBlock(
      `'w.update-1000-plain'`,
      `update bench.alter_plain set description = description || ' x'
       where id in (select id from bench.alter_plain order by id limit 1000);`,
      REPEATS,
    ),
    // A rename is one row in approach A ...
    timedBlock(
      `'w.rename-merchant-stored'`,
      `update bench.m_${suffix} set name = name || ' Plus'
       where id = md5('merch-1-7')::uuid;`,
      REPEATS,
    ),
    timedBlock(
      `'w.rename-category-stored'`,
      `update bench.c_${suffix} set name = name || ' Plus'
       where id = md5('cat-1-3')::uuid;`,
      REPEATS,
    ),
    timedBlock(
      `'w.rename-receipt-label-stored'`,
      `update bench.r_${suffix} set merchant_label = coalesce(merchant_label, 'X') || ' Plus'
       where id = md5('rcpt-5')::uuid;`,
      REPEATS,
    ),
    // ... and a fan-out in approach B.
    timedBlock(
      `'w.rename-merchant-projection'`,
      `update bench.p_${suffix} p
       set searchable = ${searchableExpression('stored', suffix)}
       from bench.e_${suffix} e
       join bench.c_${suffix} c on c.id = e.category_id
       left join bench.m_${suffix} m on m.id = e.merchant_id
       left join bench.r_${suffix} r on r.id = e.receipt_id
       where p.expense_id = e.id and e.merchant_id = md5('merch-1-7')::uuid;`,
      REPEATS,
    ),
    timedBlock(
      `'w.rename-category-projection'`,
      `update bench.p_${suffix} p
       set searchable = ${searchableExpression('stored', suffix)}
       from bench.e_${suffix} e
       join bench.c_${suffix} c on c.id = e.category_id
       left join bench.m_${suffix} m on m.id = e.merchant_id
       left join bench.r_${suffix} r on r.id = e.receipt_id
       where p.expense_id = e.id and e.category_id = md5('cat-1-3')::uuid;`,
      REPEATS,
    ),
  ];

  runSql(`
drop table if exists bench.alter_plain;
create table bench.alter_plain as
select id, user_id, occurred_on, description, raw_name, note,
       original_currency, category_id, merchant_id, receipt_id
from bench.e_${suffix};
alter table bench.alter_plain add primary key (id);
analyze bench.alter_plain;
`);

  runSql(statements.join('\n'));
  const timings = collectTimings();

  const fanout = marked(
    runSql(
      [
        emit(
          'fanout.merchant',
          `select count(*) from bench.e_${suffix} where merchant_id = md5('merch-1-7')::uuid`,
        ),
        emit(
          'fanout.category',
          `select count(*) from bench.e_${suffix} where category_id = md5('cat-1-3')::uuid`,
        ),
        emit(
          'fanout.receipt',
          `select count(*) from bench.e_${suffix} where receipt_id = md5('rcpt-5')::uuid`,
        ),
      ].join('\n'),
    ).lines,
  );

  heading(`write and migration costs at ${size} expenses (server ms)`);
  for (const [label, timing] of [...timings].sort()) {
    console.log(
      `  ${label.replace(/^w\./u, '').padEnd(30)}` +
        ` median=${timing.median.toFixed(1).padStart(10)}ms` +
        ` min=${timing.min.toFixed(1).padStart(10)}ms runs=${timing.runs}`,
    );
    results.writes.push({ size, label, ...timing });
  }
  console.log(
    `  fan-out: merchant rename touches ${fanout.get('fanout.merchant')} expenses,` +
      ` category rename ${fanout.get('fanout.category')},` +
      ` receipt label ${fanout.get('fanout.receipt')}` +
      ` (approach A rewrites none of them; approach B rewrites all)`,
  );
  results.writes.push({
    size,
    label: 'fanout',
    merchant: Number(fanout.get('fanout.merchant')),
    category: Number(fanout.get('fanout.category')),
    receipt: Number(fanout.get('fanout.receipt')),
  });
}

/**
 * What happens to stored generated columns when the normalizer's behaviour
 * changes. This is the maintenance requirement the architecture stands or
 * falls on, so it is demonstrated rather than asserted: PostgreSQL trusts the
 * IMMUTABLE declaration and does not recompute anything when the function body
 * is replaced.
 */
function phaseVersioning() {
  heading('normalizer versioning and rebuild');

  const payloads = marked(
    runSql(
      [
        'drop table if exists bench.versioning;',
        `create or replace function bench.demo_norm(value text)
           returns text language sql immutable strict parallel safe
           set search_path = pg_catalog, pg_temp
           as 'select lower(value)';`,
        `create table bench.versioning (
           id int primary key,
           source text not null,
           source_norm text generated always as (bench.demo_norm(source)) stored
         );`,
        "insert into bench.versioning (id, source) values (1, 'ABC'), (2, 'DEF');",
        emit(
          'before',
          "select to_jsonb(array_agg(source_norm order by id)) from bench.versioning",
        ),
        // The behaviour change a Unicode or policy update would bring.
        `create or replace function bench.demo_norm(value text)
           returns text language sql immutable strict parallel safe
           set search_path = pg_catalog, pg_temp
           as 'select lower(value) || ''!''';`,
        emit(
          'after-replace',
          "select to_jsonb(array_agg(source_norm order by id)) from bench.versioning",
        ),
        emit(
          'recomputed-on-read',
          "select to_jsonb(array_agg(bench.demo_norm(source) order by id)) from bench.versioning",
        ),
        // A no-op UPDATE recomputes the generated column for the touched rows,
        // which is the cheap rebuild path (no table rewrite, no DDL lock).
        'update bench.versioning set source = source where id = 1;',
        emit(
          'after-touch',
          "select to_jsonb(array_agg(source_norm order by id)) from bench.versioning",
        ),
        // Dropping and re-adding the expression rewrites the whole table.
        `alter table bench.versioning alter column source_norm drop expression;`,
        emit(
          'after-drop-expression',
          "select to_jsonb(array_agg(source_norm order by id)) from bench.versioning",
        ),
      ].join('\n'),
    ).lines,
  );

  const before = payloads.get('before');
  const afterReplace = payloads.get('after-replace');
  const recomputedOnRead = payloads.get('recomputed-on-read');
  const afterTouch = payloads.get('after-touch');

  console.log(`  stored values before the function changed: ${JSON.stringify(before)}`);
  console.log(
    `  after create or replace function:          ${JSON.stringify(afterReplace)}` +
      ` (recomputing on read would give ${JSON.stringify(recomputedOnRead)})`,
  );
  console.log(
    `  after a no-op UPDATE of row 1:             ${JSON.stringify(afterTouch)}`,
  );

  // A missing measurement must never become a confident claim.
  if (
    before === undefined ||
    afterReplace === undefined ||
    afterTouch === undefined
  ) {
    fail(
      'The versioning demonstration did not return all of its measurements, so no conclusion about generated-column staleness is recorded.',
    );
    return;
  }

  const staleAfterReplace =
    JSON.stringify(afterReplace) === JSON.stringify(before);
  const refreshedByTouch =
    Array.isArray(afterTouch) && afterTouch[0] !== before?.[0];

  if (!staleAfterReplace) {
    fail(
      'This server recomputed stored generated columns after the function was replaced; the documented maintenance requirement needs re-checking.',
    );
  } else {
    notes.push(
      'Confirmed: replacing the normalizer does NOT refresh stored generated columns. A versioned function name plus an explicit rebuild is mandatory.',
    );
  }
  if (refreshedByTouch) {
    notes.push(
      'Confirmed: a no-op UPDATE recomputes the generated column for the touched rows, so a batched rebuild needs no DDL lock.',
    );
  } else {
    fail('A no-op UPDATE did not recompute the generated column.');
  }
}

function phasePlans(size) {
  const suffix = String(size);
  heading(`query plans at ${size} expenses (EXPLAIN ANALYZE, common-match)`);

  for (const mode of MODES) {
    if (mode === 'read' && size > READ_MAX) {
      continue;
    }
    const searchable = searchableExpression(mode, suffix);
    const from = fromClause(mode, suffix);
    const plan = runSql(
      `explain (analyze, buffers, costs off, timing off, summary on, format text)
       select e.id
       ${from}
       where e.user_id = ${MAIN_ACCOUNT}
         and ${predicate(searchable, ['mlijeko'])};`,
    );
    const lines = plan.lines
      .filter((line) => !/^MARK:/u.test(line))
      .map((line) => line.trim());
    console.log(`  ${mode}:`);
    // Head plus tail: the tail carries the summary and any JIT report.
    const shown = lines.length > 15
      ? [...lines.slice(0, 12), '...', ...lines.slice(-3)]
      : lines;
    for (const line of shown) {
      console.log(`    ${line}`);
    }
    results.plans.push({ size, mode, plan: lines });
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

try {
  session = createSession({
    url: process.env.PARITY_DATABASE_URL,
    envName: 'PARITY_DATABASE_URL',
    prefix: 'search-bench-',
  });
  psqlVersion();

  phaseSetup();

  heading('synthetic datasets');
  for (const size of SIZES) {
    phaseDataset(size);
  }

  if (!EXPLAIN_ONLY) {
    for (const size of SIZES) {
      phaseQueries(size);
    }

    heading('storage');
    for (const size of SIZES) {
      phaseStorage(size);
    }

    phaseWrites(SIZES[SIZES.length - 1]);
  }

  phaseVersioning();
  phasePlans(SIZES[SIZES.length - 1]);

  heading('verdict');
  for (const note of notes) {
    console.log(`  note: ${note}`);
  }
  if (failures.length === 0) {
    console.log('  OK: benchmark completed; see the report for the recommendation.');
    console.log(
      '  Absolute timings are specific to this runner. Only ratios within one run are comparable.',
    );
  } else {
    for (const failure of failures) {
      console.log(`  FAIL: ${failure}`);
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

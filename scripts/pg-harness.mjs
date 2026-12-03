/**
 * Shared psql plumbing for the disposable-PostgreSQL harnesses
 * (scripts/search-parity-postgres.mjs, scripts/search-retrieval-bench.mjs).
 *
 * There is no driver and no new dependency: every statement goes through the
 * `psql` client with ON_ERROR_STOP, so the first SQL error fails the run
 * instead of leaving a partial result that could be read as a pass.
 *
 * The connection guard is the important part. These harnesses create and drop
 * objects, generate synthetic rows and measure write costs, so they must never
 * reach a real database: only a loopback or CI service host is accepted, a
 * connection string that looks hosted is refused, and the password travels
 * through the environment rather than argv so it never appears in a process
 * listing.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ALLOWED_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  'postgres', // the GitHub Actions service container
]);

/**
 * Validates a disposable-database URL and returns the psql environment for it.
 * Throws — never returns a partially trusted connection.
 */
export function connectionEnvironment(rawUrl, envName) {
  if (!rawUrl) {
    throw new Error(
      `${envName} is not set. Point it at a disposable PostgreSQL 13+ database.`,
    );
  }

  const url = new URL(rawUrl);
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`Unsupported connection scheme: ${url.protocol}`);
  }
  if (!ALLOWED_HOSTS.has(url.hostname)) {
    throw new Error(
      `Refusing to connect to ${url.hostname}: this harness only runs against a disposable local or CI database.`,
    );
  }
  if (/supabase|prod/iu.test(rawUrl)) {
    throw new Error(
      'Refusing a connection string that looks like a hosted or production database.',
    );
  }

  return {
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username) || 'postgres',
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: url.pathname.replace(/^\//u, '') || 'postgres',
    PGCLIENTENCODING: 'UTF8',
    PGOPTIONS: '-c client_min_messages=warning',
  };
}

/** The psql client version, or a thrown error if psql is not on PATH. */
export function psqlVersion() {
  const result = spawnSync('psql', ['--version'], { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error(
      'psql is not available on PATH. Install the PostgreSQL client or run the dedicated CI job.',
    );
  }
  return result.stdout.trim();
}

/**
 * A psql session against one disposable database: scripts are written to a
 * temporary directory and run with ON_ERROR_STOP.
 */
export function createSession({ url, envName, prefix }) {
  const pgEnvironment = connectionEnvironment(url, envName);
  const workDir = mkdtempSync(path.join(tmpdir(), prefix));
  let scriptCounter = 0;

  /** Runs one SQL script and returns `{ lines, wallMs, status, stderr }`. */
  function runSql(sql, { allowFailure = false } = {}) {
    scriptCounter += 1;
    const file = path.join(workDir, `step-${scriptCounter}.sql`);
    writeFileSync(file, sql, 'utf8');

    const started = process.hrtime.bigint();
    const result = spawnSync(
      'psql',
      [
        '-X',
        '-q',
        '--no-psqlrc',
        '-v',
        'ON_ERROR_STOP=1',
        '--tuples-only',
        '--no-align',
        '--file',
        file,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, ...pgEnvironment },
        maxBuffer: 256 * 1024 * 1024,
      },
    );
    const wallMs = Number(process.hrtime.bigint() - started) / 1e6;

    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0 && !allowFailure) {
      throw new Error(
        `psql failed (exit ${result.status}):\n${result.stderr}\n--- script head ---\n${sql.slice(0, 2000)}`,
      );
    }

    return {
      wallMs,
      status: result.status,
      stderr: result.stderr,
      lines: result.stdout.split('\n').filter((line) => line.length > 0),
    };
  }

  function dispose() {
    rmSync(workDir, { recursive: true, force: true });
  }

  return { pgEnvironment, runSql, dispose };
}

/** Parses `MARK:name:payload` lines into a map of parsed JSON payloads. */
export function marked(lines) {
  const payloads = new Map();
  for (const line of lines) {
    // Case-insensitive on purpose: a mark name with a capital letter used to
    // be dropped here, which surfaced as a missing measurement rather than an
    // error (SEARCH-02B.2B).
    const match = /^MARK:([A-Za-z0-9_.-]+):(.*)$/u.exec(line);
    if (!match) {
      continue;
    }
    payloads.set(match[1], JSON.parse(match[2] === '' ? 'null' : match[2]));
  }
  return payloads;
}

/**
 * A `select` that emits exactly one self-identifying line. Wrap anything whose
 * text form is not valid JSON in `to_jsonb(...)`.
 */
export function emit(name, expression) {
  return `select 'MARK:${name}:' || coalesce((${expression})::text, 'null');`;
}

/** Values as `insert … values` statements, batched so no statement is huge. */
export function insertRows(table, columns, rows, batchSize = 2000) {
  const statements = [];
  for (let index = 0; index < rows.length; index += batchSize) {
    const batch = rows.slice(index, index + batchSize);
    statements.push(
      `insert into ${table} (${columns.join(', ')}) values\n` +
        batch.map((row) => `  (${row.join(', ')})`).join(',\n') +
        ';',
    );
  }
  return statements.join('\n');
}

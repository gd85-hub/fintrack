import { searchQueryTokens } from '../expenseSearch';
import { parseLocalISO } from '../dates';
import type { PurchaseUnit } from '../homePurchaseGrouping';
import { normalizeCurrencyCode } from '../money';
import { supabase } from '../supabase';
import {
  authenticatedUserId,
  mapExpense,
  type ExpenseQueryRow,
} from './internal';
import type { Expense } from './types';

/**
 * SEARCH-02D.1 — typed data-access boundary for the historical purchase-search
 * RPC (`supabase/migrations/20261203010000_search_purchases_v1.sql`).
 *
 * This module only talks to the server and validates what comes back. It owns
 * no request lifecycle: debounce, cancellation, request ownership, page
 * accumulation, retry and invalidation belong to SEARCH-02D.2, and historical
 * FX to SEARCH-02D.3. Nothing here touches Home.
 *
 * Three properties are deliberate:
 *
 *  - **The response is untrusted.** It is validated as a whole before any of it
 *    reaches application code, and a single invalid detail fails the entire
 *    page. A partial page would look like a successful short history.
 *  - **Failures are distinguishable.** An absent RPC or an absent
 *    normalization foundation means the all-history scope is unavailable and
 *    month search must keep working; that is not the same as an authorization
 *    error, a timeout or an honest empty result.
 *  - **The cursor is server-issued continuation data.** It is passed back
 *    verbatim, never recomputed from displayed values and never round-tripped
 *    through `Date`, because PostgreSQL timestamps carry microseconds.
 */

export const HISTORICAL_SEARCH_DEFAULT_PAGE_SIZE = 20;
export const HISTORICAL_SEARCH_MAX_PAGE_SIZE = 50;
export const HISTORICAL_SEARCH_MAX_QUERY_LENGTH = 512;
export const HISTORICAL_SEARCH_MAX_QUERY_TOKENS = 16;

const RPC_NAME = 'search_purchases_v1';

export type HistoricalPurchaseKind = 'receipt' | 'expense';

/** Server-issued keyset continuation. All five fields travel unchanged. */
export type HistoricalSearchCursor = Readonly<{
  occurredOn: string;
  representativeCreatedAt: string;
  representativeExpenseId: string;
  kind: HistoricalPurchaseKind;
  groupId: string;
}>;

export type HistoricalSearchRequest = Readonly<{
  query: string;
  /** 1…50 complete purchases; 20 when omitted. */
  pageSize?: number;
  cursor?: HistoricalSearchCursor | null;
  /**
   * The account that initiated the request. A mismatch with the authenticated
   * account is rejected before the request, and again before the response is
   * returned.
   */
  expectedUserId?: string;
}>;

/**
 * One complete day-qualified purchase. `matchingExpenses` is a subset of
 * `purchase.expenses` **by object identity**, so a consumer can compare with
 * `===` and never has two copies of one expense.
 */
export type HistoricalPurchaseGroup = Readonly<{
  kind: HistoricalPurchaseKind;
  groupId: string;
  occurredOn: string;
  representativeCreatedAt: string;
  representativeExpenseId: string;
  purchase: PurchaseUnit;
  matchingExpenses: readonly Expense[];
}>;

/**
 * Where a page came from. `local-empty-query` is the accepted short circuit
 * for a blank or normalization-empty query: it never reached the server, so it
 * is **not** evidence that the backend is available.
 */
export type HistoricalSearchPageSource = 'server' | 'local-empty-query';

export type HistoricalSearchPage = Readonly<{
  groups: readonly HistoricalPurchaseGroup[];
  purchaseCount: number;
  expenseCount: number;
  matchingExpenseCount: number;
  hasMore: boolean;
  nextCursor: HistoricalSearchCursor | null;
  source: HistoricalSearchPageSource;
}>;

export type HistoricalSearchFailureKind =
  /** The RPC itself is missing: the migration is not deployed. */
  | 'rpc-unavailable'
  /** The RPC exists but its normalization foundation does not. */
  | 'foundation-unavailable'
  /** No session, or the account changed: never show the previous account's rows. */
  | 'account'
  /** A bound was exceeded or a cursor was malformed. */
  | 'invalid-argument'
  /** The server refused to build a response this large. */
  | 'response-too-large'
  /** Transport or server failure, including timeouts. */
  | 'network'
  /** The response reached us but does not satisfy the contract. */
  | 'invalid-response';

export class HistoricalSearchError extends Error {
  readonly kind: HistoricalSearchFailureKind;
  readonly code: string | null;

  constructor(
    kind: HistoricalSearchFailureKind,
    message: string,
    options: Readonly<{ code?: string | null; cause?: unknown }> = {},
  ) {
    super(message);
    this.name = 'HistoricalSearchError';
    this.kind = kind;
    this.code = options.code ?? null;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

/** Whether the all-history scope can be offered at all. */
export type HistoricalSearchAvailability = Readonly<{
  available: boolean;
  reason: HistoricalSearchFailureKind | null;
  message: string | null;
}>;

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

type PostgrestLikeError = Readonly<{
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
}>;

/**
 * SQLSTATEs raised by the RPC itself, plus the PostgREST codes that mean the
 * function is not in the schema cache. Anything unrecognized is a server
 * failure, not an unavailable feature: a timeout must never disable the scope.
 */
function classifyPostgrestError(
  error: PostgrestLikeError,
): HistoricalSearchError {
  const code = error.code ?? null;
  const message = error.message ?? 'Historical search request failed.';

  // PGRST202: function not found in the schema cache. 42883: undefined
  // function, which a direct SQL path can surface instead.
  if (code === 'PGRST202' || code === '42883') {
    return new HistoricalSearchError('rpc-unavailable', message, { code });
  }
  // The RPC's own catalog check: normalizer or stored columns missing.
  if (code === '55000') {
    return new HistoricalSearchError('foundation-unavailable', message, {
      code,
    });
  }
  // 28000: the RPC rejected a missing identity. 42501: RLS/ACL refusal.
  // PGRST301: expired or missing JWT.
  if (code === '28000' || code === '42501' || code === 'PGRST301') {
    return new HistoricalSearchError('account', message, { code });
  }
  // 22004 null query, 22023 bound or cursor violation.
  if (code === '22004' || code === '22023') {
    return new HistoricalSearchError('invalid-argument', message, { code });
  }
  // 54000: more than 5000 expenses or 8 MiB in one page.
  if (code === '54000') {
    return new HistoricalSearchError('response-too-large', message, { code });
  }
  return new HistoricalSearchError('network', message, { code });
}

function classifyThrown(error: unknown): HistoricalSearchError {
  if (error instanceof HistoricalSearchError) {
    return error;
  }
  const message =
    error instanceof Error ? error.message : 'Historical search request failed.';
  // authenticatedUserId() throws when there is no session.
  if (error instanceof Error && /вход в аккаунт/u.test(error.message)) {
    return new HistoricalSearchError('account', message, { cause: error });
  }
  return new HistoricalSearchError('network', message, { cause: error });
}

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

function invalid(message: string): HistoricalSearchError {
  return new HistoricalSearchError('invalid-argument', message);
}

function resolvePageSize(pageSize: number | undefined): number {
  if (pageSize === undefined) {
    return HISTORICAL_SEARCH_DEFAULT_PAGE_SIZE;
  }
  if (
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > HISTORICAL_SEARCH_MAX_PAGE_SIZE
  ) {
    throw invalid(
      `Page size must be an integer between 1 and ${HISTORICAL_SEARCH_MAX_PAGE_SIZE}.`,
    );
  }
  return pageSize;
}

/** Validates the cursor's shape without copying or mutating it. */
function validateCursor(
  cursor: HistoricalSearchCursor | null | undefined,
): HistoricalSearchCursor | null {
  if (cursor === undefined || cursor === null) {
    return null;
  }
  const fields: readonly (keyof HistoricalSearchCursor)[] = [
    'occurredOn',
    'representativeCreatedAt',
    'representativeExpenseId',
    'kind',
    'groupId',
  ];
  for (const field of fields) {
    if (typeof cursor[field] !== 'string' || cursor[field].length === 0) {
      throw invalid(`Search cursor is missing ${field}.`);
    }
  }
  if (cursor.kind !== 'receipt' && cursor.kind !== 'expense') {
    throw invalid('Search cursor has an unknown purchase kind.');
  }
  if (parseLocalISO(cursor.occurredOn) === null) {
    throw invalid('Search cursor has an invalid date.');
  }
  if (!isUuid(cursor.representativeExpenseId) || !isUuid(cursor.groupId)) {
    throw invalid('Search cursor has an invalid identifier.');
  }
  return cursor;
}

const EMPTY_PAGE: HistoricalSearchPage = {
  groups: [],
  purchaseCount: 0,
  expenseCount: 0,
  matchingExpenseCount: 0,
  hasMore: false,
  nextCursor: null,
  source: 'local-empty-query',
};

// ---------------------------------------------------------------------------
// Response validation
// ---------------------------------------------------------------------------

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function isLocalDate(value: unknown): value is string {
  return typeof value === 'string' && parseLocalISO(value) !== null;
}

/** A timestamp is only read, never re-serialized: precision must survive. */
function isTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !Number.isNaN(Date.parse(value))
  );
}

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function malformed(message: string): never {
  throw new HistoricalSearchError('invalid-response', message);
}

/**
 * A monetary column: a finite number or numeric string, or null where the
 * schema allows it. Validated before mapping, so a malformed amount fails the
 * page instead of becoming a silent zero. A legitimate 0 and a legitimate
 * null EUR anchor both pass.
 */
function validateMoney(
  value: unknown,
  field: string,
  nullable: boolean,
): void {
  if (value === null) {
    if (!nullable) {
      malformed(`Expense ${field} must not be null.`);
    }
    return;
  }
  if (typeof value !== 'number' && typeof value !== 'string') {
    malformed(`Expense ${field} has an unsupported type.`);
  }
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) {
    malformed(`Expense ${field} is not a finite amount.`);
  }
}

function validateRelation(
  value: unknown,
  field: string,
  shape: readonly (readonly [string, 'string' | 'string-or-null'])[],
): void {
  // A missing or RLS-invisible relation is a legitimate null, not an error:
  // the owned expense must still be returned.
  if (value === null) {
    return;
  }
  if (!isRecord(value)) {
    malformed(`Expense ${field} must be an object or null.`);
  }
  for (const [key, kind] of shape) {
    const property = value[key];
    if (kind === 'string' && typeof property !== 'string') {
      malformed(`Expense ${field}.${key} must be a string.`);
    }
    if (
      kind === 'string-or-null' &&
      property !== null &&
      typeof property !== 'string'
    ) {
      malformed(`Expense ${field}.${key} must be a string or null.`);
    }
  }
}

/** Validates one hydrated expense row against `ExpenseQueryRow`. */
function validateExpenseRow(value: unknown): ExpenseQueryRow {
  if (!isRecord(value)) {
    malformed('Expense row must be an object.');
  }
  if (!isUuid(value.id)) {
    malformed('Expense id must be a uuid.');
  }
  if (value.receipt_id !== null && !isUuid(value.receipt_id)) {
    malformed('Expense receipt_id must be a uuid or null.');
  }
  if (!isLocalDate(value.occurred_on)) {
    malformed('Expense occurred_on must be a calendar date.');
  }
  if (typeof value.description !== 'string') {
    malformed('Expense description must be a string.');
  }
  if (value.raw_name !== null && typeof value.raw_name !== 'string') {
    malformed('Expense raw_name must be a string or null.');
  }
  if (!isUuid(value.category_id)) {
    malformed('Expense category_id must be a uuid.');
  }
  if (value.merchant_id !== null && !isUuid(value.merchant_id)) {
    malformed('Expense merchant_id must be a uuid or null.');
  }
  validateMoney(value.original_amount, 'original_amount', false);
  if (
    typeof value.original_currency !== 'string' ||
    normalizeCurrencyCode(value.original_currency) === null
  ) {
    // Any valid ISO-shaped code is accepted: custom display currencies are
    // supported and must not be rejected here.
    malformed('Expense original_currency must be a three-letter code.');
  }
  validateMoney(value.amount_rsd, 'amount_rsd', true);
  validateMoney(value.amount_usd, 'amount_usd', true);
  validateMoney(value.amount_eur, 'amount_eur', true);
  if (value.fx_rate_date !== null && !isLocalDate(value.fx_rate_date)) {
    malformed('Expense fx_rate_date must be a calendar date or null.');
  }
  if (value.note !== null && typeof value.note !== 'string') {
    malformed('Expense note must be a string or null.');
  }
  if (!isTimestamp(value.created_at)) {
    malformed('Expense created_at must be a timestamp.');
  }
  validateRelation(value.category, 'category', [
    ['emoji', 'string'],
    ['name', 'string'],
    ['slug', 'string-or-null'],
  ]);
  validateRelation(value.merchant, 'merchant', [['name', 'string']]);
  validateRelation(value.receipt, 'receipt', [
    ['merchant_label', 'string-or-null'],
  ]);
  return value as unknown as ExpenseQueryRow;
}

function validateCursorPayload(value: unknown): HistoricalSearchCursor {
  if (!isRecord(value)) {
    malformed('Next cursor must be an object.');
  }
  if (!isLocalDate(value.occurredOn)) {
    malformed('Next cursor occurredOn must be a calendar date.');
  }
  if (!isTimestamp(value.representativeCreatedAt)) {
    malformed('Next cursor representativeCreatedAt must be a timestamp.');
  }
  if (!isUuid(value.representativeExpenseId)) {
    malformed('Next cursor representativeExpenseId must be a uuid.');
  }
  if (value.kind !== 'receipt' && value.kind !== 'expense') {
    malformed('Next cursor kind must be receipt or expense.');
  }
  if (!isUuid(value.groupId)) {
    malformed('Next cursor groupId must be a uuid.');
  }
  return {
    occurredOn: value.occurredOn,
    // The timestamp string is carried through untouched.
    representativeCreatedAt: value.representativeCreatedAt,
    representativeExpenseId: value.representativeExpenseId,
    kind: value.kind,
    groupId: value.groupId,
  };
}

/** `true` when `left` sorts at or before `right` under the group keyset. */
function groupOrderHolds(
  left: Readonly<{ occurredOn: string; createdAt: string; expenseId: string }>,
  right: Readonly<{ occurredOn: string; createdAt: string; expenseId: string }>,
): boolean {
  if (left.occurredOn !== right.occurredOn) {
    return left.occurredOn > right.occurredOn;
  }
  const leftTime = Date.parse(left.createdAt);
  const rightTime = Date.parse(right.createdAt);
  if (leftTime !== rightTime) {
    return leftTime > rightTime;
  }
  if (left.createdAt !== right.createdAt) {
    // Equal to the millisecond but textually different: sub-millisecond
    // precision decides, and string order is the only thing available.
    return left.createdAt > right.createdAt;
  }
  return left.expenseId >= right.expenseId;
}

function validateGroup(
  value: unknown,
  pageIndex: number,
): HistoricalPurchaseGroup {
  if (!isRecord(value)) {
    malformed(`Purchase ${pageIndex} must be an object.`);
  }
  const { kind, groupId, occurredOn } = value;
  if (kind !== 'receipt' && kind !== 'expense') {
    malformed(`Purchase ${pageIndex} has an unknown kind.`);
  }
  if (!isUuid(groupId)) {
    malformed(`Purchase ${pageIndex} groupId must be a uuid.`);
  }
  if (!isLocalDate(occurredOn)) {
    malformed(`Purchase ${pageIndex} occurredOn must be a calendar date.`);
  }
  if (!isTimestamp(value.representativeCreatedAt)) {
    malformed(
      `Purchase ${pageIndex} representativeCreatedAt must be a timestamp.`,
    );
  }
  if (!isUuid(value.representativeExpenseId)) {
    malformed(
      `Purchase ${pageIndex} representativeExpenseId must be a uuid.`,
    );
  }
  if (!Array.isArray(value.expenses) || value.expenses.length === 0) {
    malformed(`Purchase ${pageIndex} must hydrate at least one expense.`);
  }
  if (
    !Array.isArray(value.matchingExpenseIds) ||
    value.matchingExpenseIds.length === 0
  ) {
    malformed(`Purchase ${pageIndex} must report at least one match.`);
  }

  const rows = value.expenses.map((row) => validateExpenseRow(row));
  const expenses = rows.map((row) => mapExpense(row));

  const byId = new Map<string, Expense>();
  for (const expense of expenses) {
    if (byId.has(expense.id)) {
      malformed(`Purchase ${pageIndex} repeats expense ${expense.id}.`);
    }
    byId.set(expense.id, expense);
    if (expense.occurredOn !== occurredOn) {
      malformed(
        `Purchase ${pageIndex} contains an expense from another date.`,
      );
    }
  }

  // Server ordering inside a purchase: created_at desc, id desc. Checked, not
  // re-sorted, so the representative below is simply the first row.
  for (let index = 1; index < expenses.length; index += 1) {
    const previous = expenses[index - 1];
    const current = expenses[index];
    if (
      !previous ||
      !current ||
      !groupOrderHolds(
        { occurredOn, createdAt: previous.createdAt, expenseId: previous.id },
        { occurredOn, createdAt: current.createdAt, expenseId: current.id },
      )
    ) {
      malformed(`Purchase ${pageIndex} expenses are out of contract order.`);
    }
  }

  const representative = expenses[0];
  if (!representative || representative.id !== value.representativeExpenseId) {
    malformed(
      `Purchase ${pageIndex} representative does not lead its own purchase.`,
    );
  }
  if (representative.createdAt !== value.representativeCreatedAt) {
    malformed(
      `Purchase ${pageIndex} representativeCreatedAt does not match its expense.`,
    );
  }

  if (kind === 'expense') {
    if (expenses.length !== 1) {
      malformed(`Manual purchase ${pageIndex} must hold exactly one expense.`);
    }
    if (representative.id !== groupId || representative.receiptId !== null) {
      malformed(
        `Manual purchase ${pageIndex} does not correspond to its own expense.`,
      );
    }
  } else {
    for (const expense of expenses) {
      if (expense.receiptId !== groupId) {
        malformed(
          `Receipt purchase ${pageIndex} contains an expense of another receipt.`,
        );
      }
    }
  }

  const seenMatches = new Set<string>();
  for (const id of value.matchingExpenseIds) {
    if (typeof id !== 'string' || !isUuid(id)) {
      malformed(`Purchase ${pageIndex} has a malformed matching id.`);
    }
    if (seenMatches.has(id)) {
      malformed(`Purchase ${pageIndex} repeats matching id ${id}.`);
    }
    if (!byId.has(id)) {
      malformed(
        `Purchase ${pageIndex} reports a match outside its own expenses.`,
      );
    }
    seenMatches.add(id);
  }
  // Filtering the purchase's own array keeps both its order and the very same
  // objects, so a consumer can compare matches with === against the purchase.
  const matchingExpenses = expenses.filter((expense) =>
    seenMatches.has(expense.id),
  );

  const purchase: PurchaseUnit = {
    expenses,
    key: kind === 'receipt' ? `receipt:${groupId}` : `expense:${groupId}`,
    receiptId: kind === 'receipt' ? groupId : null,
  };

  return {
    kind,
    groupId,
    occurredOn,
    representativeCreatedAt: value.representativeCreatedAt,
    representativeExpenseId: value.representativeExpenseId,
    purchase,
    matchingExpenses,
  };
}

/**
 * Validates the whole envelope. Every failure rejects the page: a page that
 * quietly dropped a group would be indistinguishable from a short history.
 */
export function validateHistoricalSearchPayload(
  payload: unknown,
  requestedPageSize: number,
): HistoricalSearchPage {
  if (!isRecord(payload)) {
    malformed('Search response must be an object.');
  }
  if (!Array.isArray(payload.purchases)) {
    malformed('Search response purchases must be an array.');
  }
  if (
    !isCount(payload.purchaseCount) ||
    !isCount(payload.expenseCount) ||
    !isCount(payload.matchingExpenseCount)
  ) {
    malformed('Search response counts must be non-negative integers.');
  }
  if (typeof payload.hasMore !== 'boolean') {
    malformed('Search response hasMore must be a boolean.');
  }
  if (payload.purchases.length > requestedPageSize) {
    malformed('Search response returned more purchases than requested.');
  }
  if (payload.purchases.length !== payload.purchaseCount) {
    malformed('Search response purchaseCount disagrees with its payload.');
  }

  const groups = payload.purchases.map((group, index) =>
    validateGroup(group, index),
  );

  const identities = new Set<string>();
  const expenseIds = new Set<string>();
  let expenseCount = 0;
  let matchingExpenseCount = 0;
  for (const group of groups) {
    const identity = `${group.occurredOn}|${group.kind}:${group.groupId}`;
    if (identities.has(identity)) {
      malformed('Search response repeats a day-qualified purchase.');
    }
    identities.add(identity);
    for (const expense of group.purchase.expenses) {
      if (expenseIds.has(expense.id)) {
        malformed('Search response repeats an expense across purchases.');
      }
      expenseIds.add(expense.id);
    }
    expenseCount += group.purchase.expenses.length;
    matchingExpenseCount += group.matchingExpenses.length;
  }

  if (expenseCount !== payload.expenseCount) {
    malformed('Search response expenseCount disagrees with its payload.');
  }
  if (matchingExpenseCount !== payload.matchingExpenseCount) {
    malformed(
      'Search response matchingExpenseCount disagrees with its payload.',
    );
  }

  // Page ordering: occurredOn desc, representativeCreatedAt desc, id desc.
  for (let index = 1; index < groups.length; index += 1) {
    const previous = groups[index - 1];
    const current = groups[index];
    if (
      !previous ||
      !current ||
      !groupOrderHolds(
        {
          occurredOn: previous.occurredOn,
          createdAt: previous.representativeCreatedAt,
          expenseId: previous.representativeExpenseId,
        },
        {
          occurredOn: current.occurredOn,
          createdAt: current.representativeCreatedAt,
          expenseId: current.representativeExpenseId,
        },
      )
    ) {
      malformed('Search response purchases are out of contract order.');
    }
  }

  let nextCursor: HistoricalSearchCursor | null = null;
  if (payload.hasMore) {
    if (payload.nextCursor === null || payload.nextCursor === undefined) {
      malformed('Search response claims more pages without a cursor.');
    }
    nextCursor = validateCursorPayload(payload.nextCursor);
    const last = groups[groups.length - 1];
    if (!last) {
      malformed('Search response claims more pages for an empty page.');
    }
    if (
      nextCursor.occurredOn !== last.occurredOn ||
      nextCursor.representativeCreatedAt !== last.representativeCreatedAt ||
      nextCursor.representativeExpenseId !== last.representativeExpenseId ||
      nextCursor.kind !== last.kind ||
      nextCursor.groupId !== last.groupId
    ) {
      malformed(
        'Search response cursor does not continue from its final purchase.',
      );
    }
  } else if (payload.nextCursor !== null && payload.nextCursor !== undefined) {
    malformed('Search response carries a cursor without more pages.');
  }

  return {
    groups,
    purchaseCount: payload.purchaseCount,
    expenseCount: payload.expenseCount,
    matchingExpenseCount: payload.matchingExpenseCount,
    hasMore: payload.hasMore,
    nextCursor,
    source: 'server',
  };
}

// ---------------------------------------------------------------------------
// Public data access
// ---------------------------------------------------------------------------

/**
 * The authenticated account id, classified at its source: a missing session is
 * an account failure, not a network one, and must not be inferred later from a
 * message.
 */
async function currentAccount(): Promise<string> {
  try {
    return await authenticatedUserId();
  } catch (error: unknown) {
    throw new HistoricalSearchError(
      'account',
      error instanceof Error ? error.message : 'Требуется вход в аккаунт.',
      { cause: error },
    );
  }
}

/**
 * Account binding for one call. The id is read from the session rather than
 * supplied by the caller: an account id in the payload would not be an
 * authorization mechanism, because `auth.uid()` is what the RPC trusts.
 */
async function requireAccount(expectedUserId: string | undefined): Promise<string> {
  const userId = await currentAccount();
  if (expectedUserId != null && expectedUserId !== userId) {
    throw new HistoricalSearchError(
      'account',
      'Историю поиска запросил другой аккаунт.',
    );
  }
  return userId;
}

/**
 * Rejects a response that resolved after the account changed. This closes the
 * window inside one call; a consumer that holds results across calls still
 * needs the request-ownership layer (SEARCH-02D.2), because no session check
 * can retroactively invalidate data already handed over.
 */
async function assertSameAccount(userId: string): Promise<void> {
  const current = await currentAccount();
  if (current !== userId) {
    throw new HistoricalSearchError(
      'account',
      'Аккаунт сменился, пока выполнялся запрос истории.',
    );
  }
}

async function callRpc(
  args: Readonly<{
    p_query: string;
    p_page_size: number;
    p_cursor: HistoricalSearchCursor | null;
  }>,
): Promise<unknown> {
  const { data, error } = await supabase.rpc(RPC_NAME, args);
  if (error) {
    throw classifyPostgrestError(error as PostgrestLikeError);
  }
  return data;
}

/**
 * One page of historical purchase search.
 *
 * Blank, whitespace-only and normalization-empty queries return the accepted
 * empty page **without** a request; that page is marked `local-empty-query`
 * and must not be read as proof that the backend is available. Every other
 * query goes to the server unchanged — the client never sends a separately
 * transformed search expression, and never truncates.
 */
export async function searchPurchaseHistory(
  request: HistoricalSearchRequest,
): Promise<HistoricalSearchPage> {
  try {
    const { query } = request;
    if (typeof query !== 'string') {
      throw invalid('Search query must be a string.');
    }
    const pageSize = resolvePageSize(request.pageSize);
    const cursor = validateCursor(request.cursor);

    if (query.length > HISTORICAL_SEARCH_MAX_QUERY_LENGTH) {
      throw invalid(
        `Search query exceeds ${HISTORICAL_SEARCH_MAX_QUERY_LENGTH} characters.`,
      );
    }

    // SEARCH-01's contract: a blank query does not retrieve history at all.
    if (query.trim().length === 0) {
      return EMPTY_PAGE;
    }

    const tokens = searchQueryTokens(query);
    if (tokens.length === 0) {
      // Punctuation-only: the server would return the same empty envelope, so
      // the request is skipped rather than spent.
      return EMPTY_PAGE;
    }
    if (tokens.length > HISTORICAL_SEARCH_MAX_QUERY_TOKENS) {
      throw invalid(
        `Search query exceeds ${HISTORICAL_SEARCH_MAX_QUERY_TOKENS} normalized tokens.`,
      );
    }

    const userId = await requireAccount(request.expectedUserId);
    const data = await callRpc({
      p_query: query,
      p_page_size: pageSize,
      p_cursor: cursor,
    });
    await assertSameAccount(userId);

    return validateHistoricalSearchPayload(data, pageSize);
  } catch (error: unknown) {
    throw classifyThrown(error);
  }
}

/**
 * Whether the backend can serve historical search right now.
 *
 * This is a real round trip: an empty query passes the RPC's identity and
 * foundation checks and returns the empty envelope without scanning history,
 * so the answer reflects the deployed database rather than a local decision.
 * There is no cache and no polling — the caller decides when to ask, and a
 * negative answer means the all-history scope must be switched off while month
 * search keeps working.
 */
export async function probeHistoricalSearch(
  expectedUserId?: string,
): Promise<HistoricalSearchAvailability> {
  try {
    const userId = await requireAccount(expectedUserId);
    const data = await callRpc({
      p_query: '',
      p_page_size: 1,
      p_cursor: null,
    });
    // A capability answer that arrives after an account switch is stale and
    // must not be attributed to the new account.
    await assertSameAccount(userId);
    validateHistoricalSearchPayload(data, 1);
    return { available: true, reason: null, message: null };
  } catch (error: unknown) {
    const failure = classifyThrown(error);
    return {
      available: false,
      reason: failure.kind,
      message: failure.message,
    };
  }
}

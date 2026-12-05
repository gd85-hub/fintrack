import { beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
  HISTORICAL_SEARCH_DEFAULT_PAGE_SIZE,
  HISTORICAL_SEARCH_MAX_PAGE_SIZE,
  HistoricalSearchError,
  probeHistoricalSearch,
  searchPurchaseHistory,
  type HistoricalSearchCursor,
} from '../db/historicalSearch';
import { supabase } from '../supabase';

jest.mock('../supabase', () => ({
  supabase: {
    auth: { getSession: jest.fn() },
    rpc: jest.fn(),
  },
}));

type AsyncMock = jest.Mock<(...args: unknown[]) => Promise<unknown>>;

const getSessionMock = supabase.auth.getSession as unknown as AsyncMock;
const rpcMock = supabase.rpc as unknown as AsyncMock;

const ACCOUNT_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ACCOUNT_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

/** Timestamps with microsecond precision, exactly as PostgreSQL returns them. */
const CREATED_LATE = '2026-12-03T10:00:00.123456+00:00';
const CREATED_EARLY = '2026-12-03T09:00:00.654321+00:00';

const RECEIPT_ID = '11111111-1111-4111-8111-111111111111';
const EXPENSE_ONE = '22222222-2222-4222-8222-222222222221';
const EXPENSE_TWO = '22222222-2222-4222-8222-222222222222';
const MANUAL_ID = '33333333-3333-4333-8333-333333333333';
const CATEGORY_ID = '44444444-4444-4444-8444-444444444444';
const MERCHANT_ID = '55555555-5555-4555-8555-555555555555';

function session(userId: string) {
  return { data: { session: { user: { id: userId } } }, error: null };
}

function expenseRow(overrides: Record<string, unknown> = {}) {
  return {
    id: EXPENSE_ONE,
    receipt_id: RECEIPT_ID,
    occurred_on: '2026-12-03',
    description: 'Mlijeko 2,8%',
    raw_name: 'MLIJEKO 2.8% 1L',
    category_id: CATEGORY_ID,
    merchant_id: MERCHANT_ID,
    original_amount: '129.99',
    original_currency: 'RSD',
    amount_rsd: '129.99',
    amount_usd: '1.20',
    amount_eur: '1.11',
    fx_rate_date: '2026-12-03',
    note: 'za kafu',
    created_at: CREATED_LATE,
    category: { emoji: '🛒', name: 'Продукты', slug: null },
    merchant: { name: 'Lidl' },
    receipt: { merchant_label: 'LIDL 1369800' },
    ...overrides,
  };
}

/** A two-item receipt purchase in contract order (created_at desc, id desc). */
function receiptGroup(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'receipt',
    groupId: RECEIPT_ID,
    occurredOn: '2026-12-03',
    representativeCreatedAt: CREATED_LATE,
    representativeExpenseId: EXPENSE_ONE,
    matchingExpenseIds: [EXPENSE_ONE],
    expenses: [
      expenseRow(),
      expenseRow({
        id: EXPENSE_TWO,
        description: 'Hleb',
        raw_name: null,
        created_at: CREATED_EARLY,
        amount_eur: null,
        note: null,
      }),
    ],
    ...overrides,
  };
}

function manualGroup(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'expense',
    groupId: MANUAL_ID,
    occurredOn: '2026-12-02',
    representativeCreatedAt: CREATED_EARLY,
    representativeExpenseId: MANUAL_ID,
    matchingExpenseIds: [MANUAL_ID],
    expenses: [
      expenseRow({
        id: MANUAL_ID,
        receipt_id: null,
        occurred_on: '2026-12-02',
        description: 'Taxi',
        raw_name: null,
        merchant_id: null,
        merchant: null,
        receipt: null,
        created_at: CREATED_EARLY,
      }),
    ],
    ...overrides,
  };
}

function envelope(
  purchases: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
) {
  const expenseCount = purchases.reduce(
    (total, group) => total + (group.expenses as unknown[]).length,
    0,
  );
  const matchingExpenseCount = purchases.reduce(
    (total, group) => total + (group.matchingExpenseIds as unknown[]).length,
    0,
  );
  return {
    purchases,
    purchaseCount: purchases.length,
    expenseCount,
    matchingExpenseCount,
    hasMore: false,
    nextCursor: null,
    ...overrides,
  };
}

const EMPTY_ENVELOPE = envelope([]);

/** Answers successive session reads with different accounts. */
function queueSessions(...accounts: readonly string[]): void {
  let call = 0;
  getSessionMock.mockImplementation(async () => {
    const account = accounts[Math.min(call, accounts.length - 1)];
    call += 1;
    return session(account ?? accounts[0] ?? "");
  });
}

function resolveWith(payload: unknown) {
  rpcMock.mockImplementation(async () => ({ data: payload, error: null }));
}

function failWith(error: Record<string, unknown>) {
  rpcMock.mockImplementation(async () => ({ data: null, error }));
}

async function expectFailure(
  promise: Promise<unknown>,
  kind: string,
): Promise<HistoricalSearchError> {
  await expect(promise).rejects.toBeInstanceOf(HistoricalSearchError);
  try {
    await promise;
  } catch (error: unknown) {
    const failure = error as HistoricalSearchError;
    expect(failure.kind).toBe(kind);
    return failure;
  }
  throw new Error('expected a failure');
}

beforeEach(() => {
  jest.clearAllMocks();
  getSessionMock.mockImplementation(async () => session(ACCOUNT_A));
});

describe('request contract', () => {
  test('calls the RPC with the exact server argument names and defaults', async () => {
    resolveWith(EMPTY_ENVELOPE);

    await searchPurchaseHistory({ query: 'mlijeko' });

    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith('search_purchases_v1', {
      p_query: 'mlijeko',
      p_page_size: HISTORICAL_SEARCH_DEFAULT_PAGE_SIZE,
      p_cursor: null,
    });
  });

  test('sends the original query, not a normalized or truncated one', async () => {
    resolveWith(EMPTY_ENVELOPE);

    await searchPurchaseHistory({ query: '  ČOKOLADA  Milka!  ' });

    expect(rpcMock.mock.calls[0]?.[1]).toMatchObject({
      p_query: '  ČOKOLADA  Milka!  ',
    });
  });

  test('accepts an explicit page size inside the accepted bounds', async () => {
    resolveWith(EMPTY_ENVELOPE);

    await searchPurchaseHistory({ query: 'mlijeko', pageSize: 50 });

    expect(rpcMock.mock.calls[0]?.[1]).toMatchObject({ p_page_size: 50 });
  });

  test('passes an optional AbortSignal to the Supabase RPC builder', async () => {
    const abortSignal = jest.fn(async () => ({
      data: EMPTY_ENVELOPE,
      error: null,
    }));
    rpcMock.mockReturnValue({ abortSignal } as unknown as Promise<unknown>);
    const controller = new AbortController();

    await searchPurchaseHistory({
      query: 'mlijeko',
      signal: controller.signal,
    });

    expect(abortSignal).toHaveBeenCalledWith(controller.signal);
  });

  test.each([0, -1, 51, 2.5, Number.NaN])(
    'rejects page size %p locally, without a request',
    async (pageSize) => {
      await expectFailure(
        searchPurchaseHistory({ query: 'mlijeko', pageSize }),
        'invalid-argument',
      );
      expect(rpcMock).not.toHaveBeenCalled();
    },
  );

  test('rejects a query longer than 512 characters instead of truncating it', async () => {
    const failure = await expectFailure(
      searchPurchaseHistory({ query: 'm'.repeat(513) }),
      'invalid-argument',
    );
    expect(failure.message).toContain('512');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test('rejects a query with more than 16 normalized tokens', async () => {
    const query = Array.from({ length: 17 }, (_, index) => `t${index}`).join(' ');

    const failure = await expectFailure(
      searchPurchaseHistory({ query }),
      'invalid-argument',
    );
    expect(failure.message).toContain('16');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test('passes a 16-token query through', async () => {
    resolveWith(EMPTY_ENVELOPE);
    const query = Array.from({ length: 16 }, (_, index) => `t${index}`).join(' ');

    await searchPurchaseHistory({ query });

    expect(rpcMock).toHaveBeenCalledTimes(1);
  });
});

describe('cursor handling', () => {
  const cursor: HistoricalSearchCursor = {
    occurredOn: '2026-12-03',
    representativeCreatedAt: CREATED_LATE,
    representativeExpenseId: EXPENSE_ONE,
    kind: 'receipt',
    groupId: RECEIPT_ID,
  };

  test('passes the five-field cursor through unchanged, microseconds included', async () => {
    resolveWith(EMPTY_ENVELOPE);

    await searchPurchaseHistory({ query: 'mlijeko', cursor });

    const sent = rpcMock.mock.calls[0]?.[1] as { p_cursor: unknown };
    expect(sent.p_cursor).toEqual(cursor);
    expect(
      (sent.p_cursor as HistoricalSearchCursor).representativeCreatedAt,
    ).toBe('2026-12-03T10:00:00.123456+00:00');
  });

  test('does not mutate the caller\'s cursor', async () => {
    resolveWith(EMPTY_ENVELOPE);
    const original = { ...cursor };

    await searchPurchaseHistory({ query: 'mlijeko', cursor });

    expect(cursor).toEqual(original);
  });

  test.each([
    ['missing field', { ...cursor, groupId: undefined }],
    ['empty string', { ...cursor, representativeCreatedAt: '' }],
    ['unknown kind', { ...cursor, kind: 'other' }],
    ['invalid date', { ...cursor, occurredOn: '2026-13-40' }],
    ['invalid uuid', { ...cursor, representativeExpenseId: 'not-a-uuid' }],
  ])('rejects a cursor with an %s before requesting', async (_label, broken) => {
    await expectFailure(
      searchPurchaseHistory({
        query: 'mlijeko',
        cursor: broken as unknown as HistoricalSearchCursor,
      }),
      'invalid-argument',
    );
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

describe('local empty-query short circuit', () => {
  test.each(['', '   ', '\t\n'])(
    'a blank query (%p) retrieves no history',
    async (query) => {
      const page = await searchPurchaseHistory({ query });

      expect(rpcMock).not.toHaveBeenCalled();
      expect(page.groups).toEqual([]);
      expect(page.purchaseCount).toBe(0);
      expect(page.hasMore).toBe(false);
      expect(page.nextCursor).toBeNull();
      expect(page.source).toBe('local-empty-query');
    },
  );

  test('a query that normalizes to empty short circuits too', async () => {
    const page = await searchPurchaseHistory({ query: '!!! --- ,,,' });

    expect(rpcMock).not.toHaveBeenCalled();
    expect(page.source).toBe('local-empty-query');
  });

  test('the short circuit is distinguishable from a server empty page', async () => {
    resolveWith(EMPTY_ENVELOPE);

    const server = await searchPurchaseHistory({ query: 'qqqq' });

    expect(server.source).toBe('server');
    expect(server.groups).toEqual([]);
    expect(server.purchaseCount).toBe(0);
  });
});

describe('capability probe', () => {
  test('reaches the server with a bounded empty-query call', async () => {
    resolveWith(EMPTY_ENVELOPE);

    const availability = await probeHistoricalSearch();

    expect(rpcMock).toHaveBeenCalledWith('search_purchases_v1', {
      p_query: '',
      p_page_size: 1,
      p_cursor: null,
    });
    expect(availability).toEqual({
      available: true,
      reason: null,
      message: null,
    });
  });

  test('reports a missing RPC as an unavailable scope', async () => {
    failWith({
      code: 'PGRST202',
      message:
        'Could not find the function public.search_purchases_v1(p_cursor, p_page_size, p_query) in the schema cache',
    });

    const availability = await probeHistoricalSearch();

    expect(availability.available).toBe(false);
    expect(availability.reason).toBe('rpc-unavailable');
  });

  test('reports a missing normalization foundation separately', async () => {
    failWith({
      code: '55000',
      message: 'Historical search foundation is unavailable.',
    });

    const availability = await probeHistoricalSearch();

    expect(availability.available).toBe(false);
    expect(availability.reason).toBe('foundation-unavailable');
  });

  test('does not report a timeout as an unavailable feature', async () => {
    failWith({ code: '57014', message: 'canceling statement due to timeout' });

    const availability = await probeHistoricalSearch();

    expect(availability.reason).toBe('network');
  });
});

describe('failure classification', () => {
  test.each([
    {
      label: 'PGRST202 (not in the schema cache)',
      code: 'PGRST202',
      message:
        'Could not find the function public.search_purchases_v1(p_cursor, p_page_size, p_query) in the schema cache',
      kind: 'rpc-unavailable',
    },
    {
      label: '42883 naming this RPC',
      code: '42883',
      message: 'function public.search_purchases_v1(text, integer, jsonb) does not exist',
      kind: 'rpc-unavailable',
    },
    {
      label: '42883 naming something else',
      code: '42883',
      message: 'function public.some_other_helper(text) does not exist',
      // An unrelated undefined function is a server failure, not proof that
      // search is not deployed.
      kind: 'network',
    },
    {
      label: '55000 with the documented foundation message',
      code: '55000',
      message: 'Historical search foundation is unavailable.',
      kind: 'foundation-unavailable',
    },
    {
      label: '55000 for an unrelated object state',
      code: '55000',
      message: 'cannot execute this command while the table is being rewritten',
      kind: 'network',
    },
    { label: '28000', code: '28000', message: 'Authenticated account required.', kind: 'account' },
    { label: '42501', code: '42501', message: 'permission denied for function', kind: 'account' },
    { label: 'PGRST301', code: 'PGRST301', message: 'JWT expired', kind: 'account' },
    { label: '22004', code: '22004', message: 'Search query is required.', kind: 'invalid-argument' },
    {
      label: '22023',
      code: '22023',
      message: 'Search query exceeds 16 normalized tokens.',
      kind: 'invalid-argument',
    },
    {
      label: '54000',
      code: '54000',
      message: 'Search response exceeds 5000 complete expense rows.',
      kind: 'response-too-large',
    },
    {
      label: '57014 (statement timeout)',
      code: '57014',
      message: 'canceling statement due to statement timeout',
      kind: 'network',
    },
    { label: 'XX000', code: 'XX000', message: 'internal error', kind: 'network' },
  ])('maps $label to $kind', async ({ code, message, kind }) => {
    failWith({ code, message });

    await expectFailure(searchPurchaseHistory({ query: 'mlijeko' }), kind);
  });
  test('classifies a thrown transport failure as network', async () => {
    rpcMock.mockImplementation(async () => {
      throw new TypeError('Network request failed');
    });

    const failure = await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'network',
    );
    expect(failure.message).toContain('Network request failed');
  });

  test('classifies a missing session as an account failure', async () => {
    getSessionMock.mockImplementation(async () => ({
      data: { session: null },
      error: null,
    }));

    await expectFailure(searchPurchaseHistory({ query: 'mlijeko' }), 'account');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test('never turns a failure into an empty successful page', async () => {
    failWith({ code: '54000', message: 'Search response exceeds 8 MiB.' });

    await expect(
      searchPurchaseHistory({ query: 'mlijeko' }),
    ).rejects.toBeInstanceOf(HistoricalSearchError);
  });
});

describe('account ownership', () => {
  test('rejects a known account mismatch before the request', async () => {
    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko', expectedUserId: ACCOUNT_B }),
      'account',
    );
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test('rejects a page that resolved after the account changed', async () => {
    resolveWith(envelope([receiptGroup()]));
    queueSessions(ACCOUNT_A, ACCOUNT_B);

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko', expectedUserId: ACCOUNT_A }),
      'account',
    );
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });

  test('rejects a stale capability answer after an account switch', async () => {
    resolveWith(EMPTY_ENVELOPE);
    queueSessions(ACCOUNT_A, ACCOUNT_B);

    const availability = await probeHistoricalSearch(ACCOUNT_A);

    expect(availability.available).toBe(false);
    expect(availability.reason).toBe('account');
  });

  test('does not send an account id to the server', async () => {
    resolveWith(EMPTY_ENVELOPE);

    await searchPurchaseHistory({
      query: 'mlijeko',
      expectedUserId: ACCOUNT_A,
    });

    expect(JSON.stringify(rpcMock.mock.calls[0]?.[1])).not.toContain(ACCOUNT_A);
  });
});

describe('successful pages', () => {
  test('maps a complete multi-item receipt purchase', async () => {
    resolveWith(envelope([receiptGroup()]));

    const page = await searchPurchaseHistory({ query: 'mlijeko' });

    expect(page.source).toBe('server');
    expect(page.groups).toHaveLength(1);
    const group = page.groups[0]!;
    expect(group.kind).toBe('receipt');
    expect(group.purchase.key).toBe(`receipt:${RECEIPT_ID}`);
    expect(group.purchase.receiptId).toBe(RECEIPT_ID);
    expect(group.purchase.expenses).toHaveLength(2);
    expect(group.purchase.expenses.map((expense) => expense.id)).toEqual([
      EXPENSE_ONE,
      EXPENSE_TWO,
    ]);
    expect(page.purchaseCount).toBe(1);
    expect(page.expenseCount).toBe(2);
    expect(page.matchingExpenseCount).toBe(1);
  });

  test('maps financial fields through mapExpense, preserving cents and anchors', async () => {
    resolveWith(envelope([receiptGroup()]));

    const page = await searchPurchaseHistory({ query: 'mlijeko' });
    const [first, second] = page.groups[0]!.purchase.expenses;

    expect(first).toMatchObject({
      originalAmountCents: 12999,
      originalCurrency: 'RSD',
      amountRsdCents: 12999,
      amountUsdCents: 120,
      amountEurCents: 111,
      fxRateDate: '2026-12-03',
      categoryName: 'Продукты',
      merchantName: 'Lidl',
      merchantLabel: 'LIDL 1369800',
      note: 'za kafu',
    });
    // A null EUR anchor stays null rather than collapsing to zero.
    expect(second?.amountEurCents).toBeNull();
    expect(second?.note).toBe('');
  });

  test('matching expenses are the same objects as in the complete purchase', async () => {
    resolveWith(
      envelope([
        receiptGroup({ matchingExpenseIds: [EXPENSE_TWO] }),
      ]),
    );

    const page = await searchPurchaseHistory({ query: 'hleb' });
    const group = page.groups[0]!;

    expect(group.matchingExpenses).toHaveLength(1);
    expect(group.matchingExpenses[0]).toBe(group.purchase.expenses[1]);
    expect(group.purchase.expenses).toHaveLength(2);
  });

  test('keeps matching expenses in the purchase\'s own order', async () => {
    resolveWith(
      envelope([
        receiptGroup({ matchingExpenseIds: [EXPENSE_TWO, EXPENSE_ONE] }),
      ]),
    );

    const page = await searchPurchaseHistory({ query: 'mlijeko' });

    expect(
      page.groups[0]!.matchingExpenses.map((expense) => expense.id),
    ).toEqual([EXPENSE_ONE, EXPENSE_TWO]);
  });

  test('maps a manual purchase as its own single expense', async () => {
    resolveWith(envelope([manualGroup()]));

    const group = (await searchPurchaseHistory({ query: 'taxi' })).groups[0]!;

    expect(group.kind).toBe('expense');
    expect(group.purchase.key).toBe(`expense:${MANUAL_ID}`);
    expect(group.purchase.receiptId).toBeNull();
    expect(group.purchase.expenses).toHaveLength(1);
    expect(group.matchingExpenses[0]).toBe(group.purchase.expenses[0]);
  });

  test('keeps one receipt on two dates as two day-qualified purchases', async () => {
    const earlierDay = {
      ...receiptGroup(),
      occurredOn: '2026-12-02',
      representativeCreatedAt: CREATED_EARLY,
      representativeExpenseId: EXPENSE_TWO,
      matchingExpenseIds: [EXPENSE_TWO],
      expenses: [
        expenseRow({
          id: EXPENSE_TWO,
          occurred_on: '2026-12-02',
          created_at: CREATED_EARLY,
        }),
      ],
    };
    const laterDay = {
      ...receiptGroup(),
      expenses: [expenseRow()],
      matchingExpenseIds: [EXPENSE_ONE],
    };
    resolveWith(envelope([laterDay, earlierDay]));

    const page = await searchPurchaseHistory({ query: 'mlijeko' });

    expect(page.groups).toHaveLength(2);
    expect(page.groups.map((group) => group.occurredOn)).toEqual([
      '2026-12-03',
      '2026-12-02',
    ]);
    // Same receipt, same purchase key, different presentation dates.
    expect(new Set(page.groups.map((group) => group.purchase.key)).size).toBe(1);
    expect(page.purchaseCount).toBe(2);
  });

  test('preserves server ordering and page-local counts', async () => {
    resolveWith(envelope([receiptGroup(), manualGroup()]));

    const page = await searchPurchaseHistory({ query: 'mlijeko' });

    expect(page.groups.map((group) => group.groupId)).toEqual([
      RECEIPT_ID,
      MANUAL_ID,
    ]);
    expect(page.purchaseCount).toBe(2);
    expect(page.expenseCount).toBe(3);
    expect(page.matchingExpenseCount).toBe(2);
  });

  test('accepts nullable relations without dropping the owned expense', async () => {
    resolveWith(
      envelope([
        manualGroup({
          expenses: [
            expenseRow({
              id: MANUAL_ID,
              receipt_id: null,
              occurred_on: '2026-12-02',
              merchant_id: null,
              category: null,
              merchant: null,
              receipt: null,
              created_at: CREATED_EARLY,
            }),
          ],
        }),
      ]),
    );

    const expense = (await searchPurchaseHistory({ query: 'taxi' })).groups[0]!
      .purchase.expenses[0]!;

    expect(expense.categoryName).toBe('');
    expect(expense.categoryEmoji).toBe('');
    expect(expense.merchantName).toBeNull();
    expect(expense.merchantLabel).toBeNull();
  });

  test('accepts a valid custom currency and a zero amount', async () => {
    resolveWith(
      envelope([
        manualGroup({
          expenses: [
            expenseRow({
              id: MANUAL_ID,
              receipt_id: null,
              occurred_on: '2026-12-02',
              created_at: CREATED_EARLY,
              original_amount: '0.00',
              original_currency: 'CHF',
              amount_rsd: null,
              amount_usd: null,
              amount_eur: '0.00',
            }),
          ],
        }),
      ]),
    );

    const expense = (await searchPurchaseHistory({ query: 'taxi' })).groups[0]!
      .purchase.expenses[0]!;

    expect(expense.originalCurrency).toBe('CHF');
    expect(expense.originalAmountCents).toBe(0);
    expect(expense.amountEurCents).toBe(0);
    expect(expense.amountRsdCents).toBe(0);
  });

  test('returns hasMore with the cursor of the final returned group', async () => {
    const cursor = {
      occurredOn: '2026-12-02',
      representativeCreatedAt: CREATED_EARLY,
      representativeExpenseId: MANUAL_ID,
      kind: 'expense',
      groupId: MANUAL_ID,
    };
    resolveWith(
      envelope([receiptGroup(), manualGroup()], {
        hasMore: true,
        nextCursor: cursor,
      }),
    );

    const page = await searchPurchaseHistory({ query: 'mlijeko', pageSize: 2 });

    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toEqual(cursor);
    expect(page.nextCursor?.representativeCreatedAt).toBe(CREATED_EARLY);
  });
});

describe('invalid responses fail the whole page', () => {
  test.each([
    ['a non-object envelope', 'nope'],
    ['a missing purchases array', { ...EMPTY_ENVELOPE, purchases: null }],
    ['a non-boolean hasMore', { ...EMPTY_ENVELOPE, hasMore: 'yes' }],
    ['a negative count', { ...EMPTY_ENVELOPE, expenseCount: -1 }],
    ['a fractional count', { ...EMPTY_ENVELOPE, purchaseCount: 0.5 }],
  ])('rejects %s', async (_label, payload) => {
    resolveWith(payload);

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects more purchases than the page requested', async () => {
    resolveWith(envelope([receiptGroup(), manualGroup()]));

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko', pageSize: 1 }),
      'invalid-response',
    );
  });

  test.each([
    ['an unknown group kind', { kind: 'other' }],
    ['a non-uuid groupId', { groupId: 'nope' }],
    ['an invalid date', { occurredOn: '2026-02-31' }],
    ['a non-timestamp representative', { representativeCreatedAt: 'later' }],
    ['no expenses', { expenses: [] }],
    ['no matching ids', { matchingExpenseIds: [] }],
  ])('rejects a purchase with %s', async (_label, overrides) => {
    resolveWith(envelope([receiptGroup(overrides)]));

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test.each([
    ['a missing id', { id: undefined }],
    ['a non-uuid id', { id: 'nope' }],
    ['a missing description', { description: undefined }],
    ['a non-string note', { note: 7 }],
    ['an invalid occurred_on', { occurred_on: 'yesterday' }],
    ['a non-timestamp created_at', { created_at: 'soon' }],
    ['a malformed category relation', { category: { emoji: 1, name: 'x', slug: null } }],
    ['a malformed merchant relation', { merchant: { name: null } }],
    ['a two-letter currency', { original_currency: 'RS' }],
  ])('rejects an expense row with %s', async (_label, overrides) => {
    resolveWith(
      envelope([receiptGroup({ expenses: [expenseRow(overrides)] })]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test.each([
    ['a non-numeric string', 'abc'],
    ['an infinite number', Number.POSITIVE_INFINITY],
    ['NaN', Number.NaN],
    ['null where the column is not nullable', null],
    ['an object', {}],
  ])('rejects %s as original_amount instead of silently zeroing it', async (
    _label,
    original_amount,
  ) => {
    resolveWith(
      envelope([
        receiptGroup({ expenses: [expenseRow({ original_amount })] }),
      ]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects a malformed nullable amount too', async () => {
    resolveWith(
      envelope([receiptGroup({ expenses: [expenseRow({ amount_eur: 'abc' })] })]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects a matching id outside the purchase', async () => {
    resolveWith(envelope([receiptGroup({ matchingExpenseIds: [MANUAL_ID] })]));

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects duplicate matching ids', async () => {
    resolveWith(
      envelope([
        receiptGroup({ matchingExpenseIds: [EXPENSE_ONE, EXPENSE_ONE] }),
      ]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects a repeated expense inside one purchase', async () => {
    resolveWith(
      envelope([receiptGroup({ expenses: [expenseRow(), expenseRow()] })]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects the same day-qualified purchase twice in a page', async () => {
    resolveWith(envelope([receiptGroup(), receiptGroup()]));

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects an expense dated outside its purchase', async () => {
    resolveWith(
      envelope([
        receiptGroup({
          expenses: [expenseRow(), expenseRow({ id: EXPENSE_TWO, occurred_on: '2026-12-01', created_at: CREATED_EARLY })],
        }),
      ]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects a receipt purchase holding another receipt\'s expense', async () => {
    resolveWith(
      envelope([
        receiptGroup({
          expenses: [
            expenseRow(),
            expenseRow({
              id: EXPENSE_TWO,
              receipt_id: MANUAL_ID,
              created_at: CREATED_EARLY,
            }),
          ],
        }),
      ]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects a manual purchase with more than one expense', async () => {
    resolveWith(
      envelope([
        manualGroup({
          expenses: [
            expenseRow({ id: MANUAL_ID, receipt_id: null, occurred_on: '2026-12-02', created_at: CREATED_LATE }),
            expenseRow({ id: EXPENSE_TWO, receipt_id: null, occurred_on: '2026-12-02', created_at: CREATED_EARLY }),
          ],
          matchingExpenseIds: [MANUAL_ID],
          representativeCreatedAt: CREATED_LATE,
        }),
      ]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'taxi' }),
      'invalid-response',
    );
  });

  test('rejects a manual purchase whose expense is not its group', async () => {
    resolveWith(
      envelope([
        manualGroup({
          expenses: [
            expenseRow({
              id: EXPENSE_TWO,
              receipt_id: null,
              occurred_on: '2026-12-02',
              created_at: CREATED_EARLY,
            }),
          ],
          matchingExpenseIds: [EXPENSE_TWO],
          representativeExpenseId: EXPENSE_TWO,
        }),
      ]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'taxi' }),
      'invalid-response',
    );
  });

  test.each([
    ['purchaseCount', { purchaseCount: 5 }],
    ['expenseCount', { expenseCount: 9 }],
    ['matchingExpenseCount', { matchingExpenseCount: 9 }],
  ])('rejects an inconsistent %s', async (_label, overrides) => {
    resolveWith(envelope([receiptGroup()], overrides));

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects a representative that does not lead its purchase', async () => {
    resolveWith(
      envelope([receiptGroup({ representativeExpenseId: EXPENSE_TWO })]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects a representative timestamp that disagrees with its expense', async () => {
    resolveWith(
      envelope([receiptGroup({ representativeCreatedAt: CREATED_EARLY })]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects expenses returned out of contract order', async () => {
    resolveWith(
      envelope([
        receiptGroup({
          representativeExpenseId: EXPENSE_TWO,
          representativeCreatedAt: CREATED_EARLY,
          expenses: [
            expenseRow({ id: EXPENSE_TWO, created_at: CREATED_EARLY }),
            expenseRow({ id: EXPENSE_ONE, created_at: CREATED_LATE }),
          ],
        }),
      ]),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects purchases returned out of contract order', async () => {
    resolveWith(envelope([manualGroup(), receiptGroup()]));

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects hasMore without a cursor', async () => {
    resolveWith(envelope([receiptGroup()], { hasMore: true, nextCursor: null }));

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects a cursor without hasMore', async () => {
    resolveWith(
      envelope([receiptGroup()], {
        hasMore: false,
        nextCursor: {
          occurredOn: '2026-12-03',
          representativeCreatedAt: CREATED_LATE,
          representativeExpenseId: EXPENSE_ONE,
          kind: 'receipt',
          groupId: RECEIPT_ID,
        },
      }),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects a continuation cursor that is not the final group', async () => {
    resolveWith(
      envelope([receiptGroup()], {
        hasMore: true,
        nextCursor: {
          occurredOn: '2026-12-03',
          representativeCreatedAt: CREATED_LATE,
          representativeExpenseId: EXPENSE_ONE,
          kind: 'expense',
          groupId: MANUAL_ID,
        },
      }),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });

  test('rejects a malformed continuation cursor', async () => {
    resolveWith(
      envelope([receiptGroup()], {
        hasMore: true,
        nextCursor: { occurredOn: '2026-12-03' },
      }),
    );

    await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko' }),
      'invalid-response',
    );
  });
});

describe('rejections cite the rule that fired', () => {
  // Without this, a test could pass because some unrelated check rejected the
  // payload first, and the rule it was written for would be untested.
  test.each([
    {
      label: 'match outside the purchase',
      payload: envelope([receiptGroup({ matchingExpenseIds: [MANUAL_ID] })]),
      fragment: 'match outside its own expenses',
    },
    {
      label: 'duplicate day-qualified purchase',
      payload: envelope([receiptGroup(), receiptGroup()]),
      fragment: 'repeats a day-qualified purchase',
    },
    {
      label: 'expense from another date',
      payload: envelope([
        receiptGroup({
          expenses: [
            expenseRow(),
            expenseRow({
              id: EXPENSE_TWO,
              occurred_on: '2026-12-01',
              created_at: CREATED_EARLY,
            }),
          ],
        }),
      ]),
      fragment: 'expense from another date',
    },
    {
      label: 'manual purchase with two expenses',
      payload: envelope([
        manualGroup({
          expenses: [
            expenseRow({
              id: MANUAL_ID,
              receipt_id: null,
              occurred_on: '2026-12-02',
              created_at: CREATED_LATE,
            }),
            expenseRow({
              id: EXPENSE_TWO,
              receipt_id: null,
              occurred_on: '2026-12-02',
              created_at: CREATED_EARLY,
            }),
          ],
          representativeCreatedAt: CREATED_LATE,
        }),
      ]),
      fragment: 'exactly one expense',
    },
    {
      label: 'foreign receipt member',
      payload: envelope([
        receiptGroup({
          expenses: [
            expenseRow(),
            expenseRow({
              id: EXPENSE_TWO,
              receipt_id: MANUAL_ID,
              created_at: CREATED_EARLY,
            }),
          ],
        }),
      ]),
      fragment: 'another receipt',
    },
    {
      label: 'cursor that is not the final group',
      payload: envelope([receiptGroup()], {
        hasMore: true,
        nextCursor: {
          occurredOn: '2026-12-03',
          representativeCreatedAt: CREATED_LATE,
          representativeExpenseId: EXPENSE_ONE,
          kind: 'expense',
          groupId: MANUAL_ID,
        },
      }),
      fragment: 'does not continue from its final purchase',
      // A full page, so the partial-page rule cannot fire first.
      pageSize: 1,
    },
    {
      label: 'count disagreement',
      payload: envelope([receiptGroup()], { expenseCount: 9 }),
      fragment: 'expenseCount disagrees',
    },
    {
      label: 'malformed amount',
      payload: envelope([
        receiptGroup({ expenses: [expenseRow({ original_amount: 'abc' })] }),
      ]),
      fragment: 'not a numeric(18,2) decimal value',
    },
    {
      label: 'oversized hydrated page',
      payload: envelope([receiptGroup()], { expenseCount: 5001 }),
      fragment: 'exceeds 5000 hydrated expense rows',
    },
    {
      label: 'partial page claiming more',
      payload: envelope([receiptGroup()], {
        hasMore: true,
        nextCursor: {
          occurredOn: '2026-12-03',
          representativeCreatedAt: CREATED_LATE,
          representativeExpenseId: EXPENSE_ONE,
          kind: 'receipt',
          groupId: RECEIPT_ID,
        },
      }),
      fragment: 'more pages for a partial page',
    },
    {
      label: 'missing nextCursor field',
      payload: (() => {
        const page = envelope([receiptGroup()]) as Record<string, unknown>;
        delete page.nextCursor;
        return page;
      })(),
      fragment: 'missing nextCursor',
    },
  ])('$label', async ({ payload, fragment, pageSize }) => {
    resolveWith(payload);

    const failure = await expectFailure(
      searchPurchaseHistory({ query: 'mlijeko', pageSize }),
      'invalid-response',
    );
    expect(failure.message).toContain(fragment);
  });
});

describe('SEARCH-02D.1.1 — closed validation gaps', () => {
  // Each case below passed the previous validator and now fails the page.
  describe('monetary values', () => {
    test.each([
      { label: 'an empty string', amount: '' },
      { label: 'a whitespace-only string', amount: '   ' },
      { label: 'a hexadecimal string', amount: '0x10' },
      { label: 'an exponent string', amount: '1e3' },
      { label: 'a leading-plus string', amount: '+1.00' },
      { label: 'a thousands separator', amount: '1,00' },
      { label: 'three fraction digits', amount: '1.005' },
      { label: 'a value too large for safe cents', amount: '99999999999999999.99' },
      { label: 'a number too large for safe cents', amount: 1e17 },
      { label: 'a negative original amount', amount: '-1.00' },
    ])('rejects $label as original_amount', async ({ amount }) => {
      resolveWith(
        envelope([
          receiptGroup({ expenses: [expenseRow({ original_amount: amount })] }),
        ]),
      );

      await expectFailure(
        searchPurchaseHistory({ query: 'mlijeko' }),
        'invalid-response',
      );
    });

    test('rejects a converted column with an unsafe magnitude', async () => {
      resolveWith(
        envelope([
          receiptGroup({
            expenses: [expenseRow({ amount_rsd: '99999999999999999.99' })],
          }),
        ]),
      );

      await expectFailure(
        searchPurchaseHistory({ query: 'mlijeko' }),
        'invalid-response',
      );
    });

    test.each([
      ['original_amount', { original_amount: '70368744177664.01' }],
      ['amount_rsd', { amount_rsd: '-70368744177664.01' }],
    ])(
      'rejects a safe-integer but inexact %s cent conversion',
      async (_field, overrides) => {
        resolveWith(
          envelope([
            receiptGroup({ expenses: [expenseRow(overrides)] }),
          ]),
        );

        const failure = await expectFailure(
          searchPurchaseHistory({ query: 'mlijeko' }),
          'invalid-response',
        );
        expect(failure.message).toContain('exact integer cents');
      },
    );

    test('accepts a negative converted column, which the schema allows', async () => {
      resolveWith(
        envelope([
          receiptGroup({
            expenses: [
              expenseRow({ amount_rsd: '-12.00' }),
              expenseRow({ id: EXPENSE_TWO, created_at: CREATED_EARLY }),
            ],
          }),
        ]),
      );

      const page = await searchPurchaseHistory({ query: 'mlijeko' });

      expect(page.groups[0]?.purchase.expenses[0]?.amountRsdCents).toBe(-1200);
    });

    test.each([
      { label: 'a plain decimal string', amount: '129.99', cents: 12999 },
      { label: 'a JSON number', amount: 129.99, cents: 12999 },
      { label: 'an integer string', amount: '130', cents: 13000 },
      { label: 'one fraction digit', amount: '0.5', cents: 50 },
      { label: 'zero', amount: '0.00', cents: 0 },
      { label: 'a large but safe amount', amount: '12345678901.23', cents: 1234567890123 },
    ])('still accepts $label', async ({ amount, cents }) => {
      resolveWith(
        envelope([
          receiptGroup({ expenses: [expenseRow({ original_amount: amount })] }),
        ]),
      );

      const page = await searchPurchaseHistory({ query: 'mlijeko' });

      expect(page.groups[0]?.purchase.expenses[0]?.originalAmountCents).toBe(
        cents,
      );
    });
  });

  describe('query length in Unicode characters', () => {
    test('accepts 512 BMP characters', async () => {
      resolveWith(EMPTY_ENVELOPE);

      await searchPurchaseHistory({ query: 'é'.repeat(512) });

      expect(rpcMock).toHaveBeenCalledTimes(1);
    });

    test('rejects 513 BMP characters', async () => {
      await expectFailure(
        searchPurchaseHistory({ query: 'é'.repeat(513) }),
        'invalid-argument',
      );
      expect(rpcMock).not.toHaveBeenCalled();
    });

    test('accepts 512 supplementary-plane characters (1024 UTF-16 units)', async () => {
      resolveWith(EMPTY_ENVELOPE);
      // Deseret capital letters normalize to lowercase letters, so the query
      // still reaches the length check with non-empty tokens.
      const query = '𐐃'.repeat(512);
      expect(query.length).toBe(1024);

      await searchPurchaseHistory({ query });

      expect(rpcMock).toHaveBeenCalledTimes(1);
      expect(rpcMock.mock.calls[0]?.[1]).toMatchObject({ p_query: query });
    });

    test('rejects 513 supplementary-plane characters', async () => {
      await expectFailure(
        searchPurchaseHistory({ query: '𐐃'.repeat(513) }),
        'invalid-argument',
      );
      expect(rpcMock).not.toHaveBeenCalled();
    });

    test('counts mixed BMP and supplementary input by character', async () => {
      resolveWith(EMPTY_ENVELOPE);
      const mixed = `${'𐐃'.repeat(256)}${'é'.repeat(256)}`;
      expect([...mixed].length).toBe(512);
      expect(mixed.length).toBe(768);

      await searchPurchaseHistory({ query: mixed });

      expect(rpcMock).toHaveBeenCalledTimes(1);
    });

    test('rejects a NUL character, which PostgreSQL text cannot hold', async () => {
      const failure = await expectFailure(
        searchPurchaseHistory({ query: 'mlijeko\u0000' }),
        'invalid-argument',
      );
      expect(failure.message).toContain('NUL');
      expect(rpcMock).not.toHaveBeenCalled();
    });

    test('rejects an unpaired surrogate', async () => {
      const failure = await expectFailure(
        searchPurchaseHistory({ query: 'mlijeko\ud800' }),
        'invalid-argument',
      );
      expect(failure.message).toContain('surrogate');
      expect(rpcMock).not.toHaveBeenCalled();
    });

    test('a valid surrogate pair is not mistaken for an unpaired one', async () => {
      resolveWith(EMPTY_ENVELOPE);

      await searchPurchaseHistory({ query: 'mlijeko 🥛' });

      expect(rpcMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('cursor validation', () => {
    const base: HistoricalSearchCursor = {
      occurredOn: '2026-12-03',
      representativeCreatedAt: CREATED_LATE,
      representativeExpenseId: EXPENSE_ONE,
      kind: 'receipt',
      groupId: RECEIPT_ID,
    };

    test.each([
      { label: 'a timestamp without a zone', cursor: { ...base, representativeCreatedAt: '2026-12-03T10:00:00' } },
      { label: 'a date instead of a timestamp', cursor: { ...base, representativeCreatedAt: '2026-12-03' } },
      { label: 'free text', cursor: { ...base, representativeCreatedAt: 'later today' } },
      { label: 'an extra field', cursor: { ...base, extra: 'x' } },
      {
        label: 'an inconsistent manual identity',
        cursor: { ...base, kind: 'expense', groupId: MANUAL_ID },
      },
    ])('rejects $label before requesting', async ({ cursor }) => {
      await expectFailure(
        searchPurchaseHistory({
          query: 'mlijeko',
          cursor: cursor as unknown as HistoricalSearchCursor,
        }),
        'invalid-argument',
      );
      expect(rpcMock).not.toHaveBeenCalled();
    });

    test.each([
      ['Z', '2026-12-03T10:00:00.123456Z'],
      ['an offset', '2026-12-03T10:00:00.123456+01:00'],
      ['no fraction', '2026-12-03T10:00:00+00:00'],
      ['a space separator', '2026-12-03 10:00:00.123456+00:00'],
    ])('accepts a valid timestamp with %s and passes it unchanged', async (
      _label,
      representativeCreatedAt,
    ) => {
      resolveWith(EMPTY_ENVELOPE);
      const cursor = { ...base, representativeCreatedAt };

      await searchPurchaseHistory({ query: 'mlijeko', cursor });

      expect(
        (rpcMock.mock.calls[0]?.[1] as { p_cursor: HistoricalSearchCursor })
          .p_cursor.representativeCreatedAt,
      ).toBe(representativeCreatedAt);
    });

    test('accepts a consistent manual cursor', async () => {
      resolveWith(EMPTY_ENVELOPE);

      await searchPurchaseHistory({
        query: 'mlijeko',
        cursor: { ...base, kind: 'expense', groupId: MANUAL_ID, representativeExpenseId: MANUAL_ID },
      });

      expect(rpcMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('timestamp ordering', () => {
    test('treats the same instant in different zones as equal', async () => {
      // 10:00:00.123456+00:00 and 11:00:00.123456+01:00 are one instant, so
      // the id tie-breaker decides. A raw string comparison got this wrong.
      resolveWith(
        envelope([
          receiptGroup({
            expenses: [
              expenseRow({ id: EXPENSE_TWO, created_at: '2026-12-03T10:00:00.123456+00:00' }),
              expenseRow({ id: EXPENSE_ONE, created_at: '2026-12-03T11:00:00.123456+01:00' }),
            ],
            representativeExpenseId: EXPENSE_TWO,
            representativeCreatedAt: '2026-12-03T10:00:00.123456+00:00',
            matchingExpenseIds: [EXPENSE_TWO],
          }),
        ]),
      );

      const page = await searchPurchaseHistory({ query: 'mlijeko' });

      expect(page.groups[0]?.purchase.expenses.map((item) => item.id)).toEqual([
        EXPENSE_TWO,
        EXPENSE_ONE,
      ]);
    });

    test('still rejects an out-of-order pair across zones', async () => {
      resolveWith(
        envelope([
          receiptGroup({
            expenses: [
              expenseRow({ id: EXPENSE_ONE, created_at: '2026-12-03T09:00:00.000000+00:00' }),
              expenseRow({ id: EXPENSE_TWO, created_at: '2026-12-03T11:00:00.000000+01:00' }),
            ],
            representativeCreatedAt: '2026-12-03T09:00:00.000000+00:00',
          }),
        ]),
      );

      await expectFailure(
        searchPurchaseHistory({ query: 'mlijeko' }),
        'invalid-response',
      );
    });

    test('orders by microseconds within the same millisecond', async () => {
      resolveWith(
        envelope([
          receiptGroup({
            expenses: [
              expenseRow({ id: EXPENSE_ONE, created_at: '2026-12-03T10:00:00.123999+00:00' }),
              expenseRow({ id: EXPENSE_TWO, created_at: '2026-12-03T10:00:00.123001+00:00' }),
            ],
            representativeCreatedAt: '2026-12-03T10:00:00.123999+00:00',
          }),
        ]),
      );

      const page = await searchPurchaseHistory({ query: 'mlijeko' });

      expect(page.groups[0]?.purchase.expenses).toHaveLength(2);
    });

    test('rejects a response timestamp without an explicit zone', async () => {
      resolveWith(
        envelope([
          receiptGroup({
            expenses: [expenseRow({ created_at: '2026-12-03T10:00:00.123456' })],
            representativeCreatedAt: '2026-12-03T10:00:00.123456',
          }),
        ]),
      );

      await expectFailure(
        searchPurchaseHistory({ query: 'mlijeko' }),
        'invalid-response',
      );
    });
  });

  describe('capability probe', () => {
    test('refuses a non-empty probe response as proof of capability', async () => {
      resolveWith(envelope([receiptGroup()]));

      const availability = await probeHistoricalSearch();

      expect(availability.available).toBe(false);
      expect(availability.reason).toBe('invalid-response');
    });

    test('refuses a probe response claiming more pages', async () => {
      resolveWith({
        ...EMPTY_ENVELOPE,
        hasMore: true,
        nextCursor: {
          occurredOn: '2026-12-03',
          representativeCreatedAt: CREATED_LATE,
          representativeExpenseId: EXPENSE_ONE,
          kind: 'receipt',
          groupId: RECEIPT_ID,
        },
      });

      const availability = await probeHistoricalSearch();

      expect(availability.available).toBe(false);
      expect(availability.reason).toBe('invalid-response');
    });

    test('refuses a malformed probe response', async () => {
      resolveWith({ purchases: 'none' });

      const availability = await probeHistoricalSearch();

      expect(availability.available).toBe(false);
      expect(availability.reason).toBe('invalid-response');
    });
  });
});

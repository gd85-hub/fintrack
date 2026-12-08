import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
  HistoricalSearchError,
  type HistoricalPurchaseGroup,
  type HistoricalSearchAvailability,
  type HistoricalSearchCursor,
  type HistoricalSearchPage,
  type HistoricalSearchRequest,
} from '../db/historicalSearch';
import {
  createHistoricalSearchLifecycle,
  HISTORICAL_SEARCH_DEBOUNCE_MS,
  type HistoricalSearchLifecycle,
  type HistoricalSearchLifecycleInput,
} from '../historicalSearchLifecycle';
import type { Expense } from '../db/types';

jest.mock('../supabase', () => ({
  supabase: {
    auth: { getSession: jest.fn() },
    rpc: jest.fn(),
  },
}));

type Deferred<T> = Readonly<{
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}>;

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const ACCOUNT_A = 'account-a';
const ACCOUNT_B = 'account-b';
const RECEIPT_ONE = '11111111-1111-4111-8111-111111111111';
const RECEIPT_TWO = '22222222-2222-4222-8222-222222222222';
const EXPENSE_ONE = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1';
const EXPENSE_TWO = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa2';
const EXPENSE_THREE = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa3';
const CATEGORY_ID = 'cccccccc-1111-4111-8111-cccccccccccc';

function expense(
  id: string,
  receiptId: string | null,
  occurredOn: string,
  createdAt: string,
  description = id,
): Expense {
  return {
    id,
    receiptId,
    occurredOn,
    description,
    rawName: description,
    categoryId: CATEGORY_ID,
    categoryEmoji: '🛒',
    categoryName: 'Продукты',
    categorySlug: null,
    merchantId: null,
    merchantName: null,
    merchantLabel: null,
    originalAmountCents: 100,
    originalCurrency: 'EUR',
    amountRsdCents: 11700,
    amountUsdCents: 110,
    amountEurCents: 100,
    fxRateDate: occurredOn,
    note: '',
    createdAt,
  };
}

function receiptGroup(
  options: Readonly<{
    receiptId: string;
    expenseId: string;
    occurredOn: string;
    createdAt: string;
    description?: string;
  }>,
): HistoricalPurchaseGroup {
  const item = expense(
    options.expenseId,
    options.receiptId,
    options.occurredOn,
    options.createdAt,
    options.description,
  );
  return {
    kind: 'receipt',
    groupId: options.receiptId,
    occurredOn: options.occurredOn,
    representativeCreatedAt: options.createdAt,
    representativeExpenseId: options.expenseId,
    purchase: {
      key: `receipt:${options.receiptId}`,
      receiptId: options.receiptId,
      expenses: [item],
    },
    matchingExpenses: [item],
  };
}

const GROUP_ONE = receiptGroup({
  receiptId: RECEIPT_ONE,
  expenseId: EXPENSE_ONE,
  occurredOn: '2026-12-03',
  createdAt: '2026-12-03T10:00:00.123456+00:00',
});
const GROUP_TWO = receiptGroup({
  receiptId: RECEIPT_TWO,
  expenseId: EXPENSE_TWO,
  occurredOn: '2026-12-02',
  createdAt: '2026-12-02T10:00:00.123455+00:00',
});

function cursor(group: HistoricalPurchaseGroup): HistoricalSearchCursor {
  return {
    occurredOn: group.occurredOn,
    representativeCreatedAt: group.representativeCreatedAt,
    representativeExpenseId: group.representativeExpenseId,
    kind: group.kind,
    groupId: group.groupId,
  };
}

function page(
  groups: readonly HistoricalPurchaseGroup[],
  options: Readonly<{
    hasMore?: boolean;
    nextCursor?: HistoricalSearchCursor | null;
  }> = {},
): HistoricalSearchPage {
  return {
    groups,
    purchaseCount: groups.length,
    expenseCount: groups.reduce(
      (total, group) => total + group.purchase.expenses.length,
      0,
    ),
    matchingExpenseCount: groups.reduce(
      (total, group) => total + group.matchingExpenses.length,
      0,
    ),
    hasMore: options.hasMore ?? false,
    nextCursor: options.nextCursor ?? null,
    source: 'server',
  };
}

const AVAILABLE: HistoricalSearchAvailability = {
  available: true,
  reason: null,
  message: null,
};

type SearchMock = jest.Mock<
  (request: HistoricalSearchRequest) => Promise<HistoricalSearchPage>
>;
type ProbeMock = jest.Mock<
  (
    expectedUserId?: string,
    signal?: AbortSignal,
  ) => Promise<HistoricalSearchAvailability>
>;

let search: SearchMock;
let probe: ProbeMock;
let lifecycle: HistoricalSearchLifecycle;

function input(
  query: string,
  overrides: Partial<HistoricalSearchLifecycleInput> = {},
): HistoricalSearchLifecycleInput {
  return {
    accountId: ACCOUNT_A,
    accountGeneration: 0,
    active: true,
    query,
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function activate(query = 'milk'): Promise<void> {
  lifecycle.setInput(input(query));
  await flush();
}

async function finishDebounce(): Promise<void> {
  jest.advanceTimersByTime(HISTORICAL_SEARCH_DEBOUNCE_MS);
  await flush();
}

beforeEach(() => {
  jest.useFakeTimers();
  search = jest.fn(async () => page([]));
  probe = jest.fn(async () => AVAILABLE);
  lifecycle = createHistoricalSearchLifecycle({ search, probe });
});

afterEach(() => {
  lifecycle.dispose();
  jest.useRealTimers();
});

describe('debounce and initial ownership', () => {
  test('rapid typing issues one request with the original settled query', async () => {
    await activate('m');
    lifecycle.setInput(input('mi'));
    lifecycle.setInput(input('milk  '));

    jest.advanceTimersByTime(HISTORICAL_SEARCH_DEBOUNCE_MS - 1);
    expect(search).not.toHaveBeenCalled();
    await finishDebounce();

    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]?.[0]).toMatchObject({ query: 'milk  ' });
  });

  test('clearing before debounce cancels the request immediately', async () => {
    await activate('milk');
    lifecycle.setInput(input(''));
    await finishDebounce();

    expect(search).not.toHaveBeenCalled();
    expect(lifecycle.getState().search.status).toBe('idle');
  });

  test('normalization-empty input never requests history', async () => {
    await activate('!!! —');
    await finishDebounce();

    expect(search).not.toHaveBeenCalled();
    expect(lifecycle.getState().search.status).toBe('idle');
  });

  test('an old-query success cannot replace the newer query', async () => {
    const oldRequest = deferred<HistoricalSearchPage>();
    const newRequest = deferred<HistoricalSearchPage>();
    search
      .mockImplementationOnce(() => oldRequest.promise)
      .mockImplementationOnce(() => newRequest.promise);

    await activate('old');
    await finishDebounce();
    lifecycle.setInput(input('new'));
    await finishDebounce();

    oldRequest.resolve(page([GROUP_ONE]));
    await flush();
    expect(lifecycle.getState().search.status).toBe('initial-loading');

    newRequest.resolve(page([GROUP_TWO]));
    await flush();
    expect(lifecycle.getState().search).toMatchObject({
      status: 'success',
      query: 'new',
      result: { groups: [GROUP_TWO] },
    });
  });

  test('stale errors and finalization cannot disturb a newer success', async () => {
    const oldRequest = deferred<HistoricalSearchPage>();
    search
      .mockImplementationOnce(() => oldRequest.promise)
      .mockResolvedValueOnce(page([GROUP_TWO]));

    await activate('old');
    await finishDebounce();
    lifecycle.setInput(input('new'));
    await finishDebounce();
    await flush();
    oldRequest.reject(new Error('late failure'));
    await flush();

    expect(lifecycle.getState().search).toMatchObject({
      status: 'success',
      query: 'new',
      result: { groups: [GROUP_TWO] },
    });
  });

  test('distinguishes an honest empty success and retries initial failure immediately', async () => {
    search
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page([]));

    await activate('milk');
    await finishDebounce();
    expect(lifecycle.getState().search.status).toBe('initial-failure');

    lifecycle.retry();
    await flush();

    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[1]?.[0].cursor).toBeNull();
    expect(lifecycle.getState().search.status).toBe('success-empty');
  });
});

describe('capability lifecycle', () => {
  test('a pending probe owns capability across a query change and searches the latest query', async () => {
    const pending = deferred<HistoricalSearchAvailability>();
    probe.mockImplementationOnce(() => pending.promise);

    lifecycle.setInput(input('milk'));
    lifecycle.setInput(input('bread'));
    pending.resolve(AVAILABLE);
    await flush();

    expect(probe).toHaveBeenCalledTimes(1);
    expect(lifecycle.getState()).toMatchObject({
      capability: { status: 'available' },
      search: { status: 'debouncing', query: 'bread' },
    });

    await finishDebounce();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]?.[0].query).toBe('bread');
  });

  test('multiple query changes share one pending probe and debounce only the latest input', async () => {
    const pending = deferred<HistoricalSearchAvailability>();
    probe.mockImplementationOnce(() => pending.promise);

    lifecycle.setInput(input('m'));
    lifecycle.setInput(input('mi'));
    lifecycle.setInput(input('milk'));
    pending.resolve(AVAILABLE);
    await flush();
    await finishDebounce();

    expect(probe).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]?.[0].query).toBe('milk');
  });

  test('blank activation can receive a query before the pending probe completes', async () => {
    const pending = deferred<HistoricalSearchAvailability>();
    probe.mockImplementationOnce(() => pending.promise);

    lifecycle.setInput(input(''));
    lifecycle.setInput(input('milk'));
    pending.resolve(AVAILABLE);
    await flush();
    await finishDebounce();

    expect(probe).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]?.[0].query).toBe('milk');
  });

  test('clearing the query while a probe is pending leaves available capability idle', async () => {
    const pending = deferred<HistoricalSearchAvailability>();
    probe.mockImplementationOnce(() => pending.promise);

    lifecycle.setInput(input('milk'));
    lifecycle.setInput(input(''));
    pending.resolve(AVAILABLE);
    await flush();

    expect(lifecycle.getState()).toMatchObject({
      capability: { status: 'available' },
      search: { status: 'idle', query: '' },
    });
    expect(search).not.toHaveBeenCalled();
  });

  test('a normalization-empty latest query remains idle when the probe completes', async () => {
    const pending = deferred<HistoricalSearchAvailability>();
    probe.mockImplementationOnce(() => pending.promise);

    lifecycle.setInput(input('milk'));
    lifecycle.setInput(input('---'));
    pending.resolve(AVAILABLE);
    await flush();

    expect(lifecycle.getState()).toMatchObject({
      capability: { status: 'available' },
      search: { status: 'idle', query: '---' },
    });
    expect(search).not.toHaveBeenCalled();
  });

  test('a probe failure still applies after a query change', async () => {
    const pending = deferred<HistoricalSearchAvailability>();
    probe.mockImplementationOnce(() => pending.promise);

    lifecycle.setInput(input('milk'));
    lifecycle.setInput(input('bread'));
    pending.resolve({
      available: false,
      reason: 'network',
      message: 'offline',
    });
    await flush();

    expect(lifecycle.getState()).toMatchObject({
      capability: { status: 'failure', error: { kind: 'network' } },
      search: { status: 'waiting-capability', query: 'bread' },
    });
    expect(search).not.toHaveBeenCalled();
  });

  test('reset during a pending probe does not orphan capability checking', async () => {
    const pending = deferred<HistoricalSearchAvailability>();
    probe.mockImplementationOnce(() => pending.promise);

    lifecycle.setInput(input('milk'));
    lifecycle.reset();
    pending.resolve(AVAILABLE);
    await flush();
    await finishDebounce();

    expect(probe).toHaveBeenCalledTimes(1);
    expect(lifecycle.getState().capability.status).toBe('available');
    expect(search).toHaveBeenCalledTimes(1);
  });

  test('blank refresh during a pending probe keeps that probe owned', async () => {
    const pending = deferred<HistoricalSearchAvailability>();
    probe.mockImplementationOnce(() => pending.promise);

    lifecycle.setInput(input(''));
    lifecycle.refresh();
    pending.resolve(AVAILABLE);
    await flush();

    expect(probe).toHaveBeenCalledTimes(1);
    expect(lifecycle.getState()).toMatchObject({
      capability: { status: 'available' },
      search: { status: 'idle', query: '' },
    });
    expect(search).not.toHaveBeenCalled();
  });

  test('explicit capability retry supersedes an earlier pending probe', async () => {
    const stale = deferred<HistoricalSearchAvailability>();
    const current = deferred<HistoricalSearchAvailability>();
    probe
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => current.promise);

    lifecycle.setInput(input('milk'));
    const staleSignal = probe.mock.calls[0]?.[1];
    lifecycle.retryCapability();
    stale.resolve({
      available: false,
      reason: 'rpc-unavailable',
      message: 'stale',
    });
    await flush();

    expect(staleSignal?.aborted).toBe(true);
    expect(lifecycle.getState().capability.status).toBe('checking');

    current.resolve(AVAILABLE);
    await flush();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(search).toHaveBeenCalledTimes(1);
    expect(lifecycle.getState().search.status).toBe('success-empty');
  });

  test('owns a probe across account changes and ignores its stale answer', async () => {
    const first = deferred<HistoricalSearchAvailability>();
    const second = deferred<HistoricalSearchAvailability>();
    probe
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    lifecycle.setInput(input('milk'));
    lifecycle.setInput(
      input('milk', { accountId: ACCOUNT_B, accountGeneration: 1 }),
    );
    first.resolve({
      available: false,
      reason: 'rpc-unavailable',
      message: 'old account',
    });
    second.resolve(AVAILABLE);
    await flush();

    expect(lifecycle.getState().capability.status).toBe('available');
    expect(probe).toHaveBeenCalledTimes(2);
  });

  test('a network probe failure is retryable and does not disable the feature', async () => {
    probe
      .mockResolvedValueOnce({
        available: false,
        reason: 'network',
        message: 'offline',
      })
      .mockResolvedValueOnce(AVAILABLE);

    await activate('milk');
    expect(lifecycle.getState().capability.status).toBe('failure');

    lifecycle.retryCapability();
    await flush();
    expect(lifecycle.getState().capability.status).toBe('available');
    expect(search).toHaveBeenCalledTimes(1);
  });

  test.each(['rpc-unavailable', 'foundation-unavailable'] as const)(
    '%s confirms unavailable infrastructure without a history fallback',
    async (reason) => {
      probe.mockResolvedValueOnce({ available: false, reason, message: reason });

      await activate('milk');
      await finishDebounce();

      expect(lifecycle.getState().capability).toMatchObject({
        status: 'unavailable',
        reason,
      });
      expect(search).not.toHaveBeenCalled();
    },
  );
});

describe('pagination, retry and conflicts', () => {
  async function loadFirstPage(
    firstPage = page([GROUP_ONE], {
      hasMore: true,
      nextCursor: cursor(GROUP_ONE),
    }),
  ): Promise<void> {
    search.mockResolvedValueOnce(firstPage);
    await activate();
    await finishDebounce();
    await flush();
  }

  test('accumulates multiple pages and keeps page object references', async () => {
    await loadFirstPage();
    search.mockResolvedValueOnce(page([GROUP_TWO]));

    lifecycle.loadMore();
    await flush();

    const state = lifecycle.getState().search;
    expect(state).toMatchObject({
      status: 'success',
      result: {
        purchaseCount: 2,
        expenseCount: 2,
        matchingExpenseCount: 2,
        hasMore: false,
      },
    });
    if (state.status === 'success') {
      expect(state.result.groups[0]).toBe(GROUP_ONE);
      expect(state.result.groups[1]).toBe(GROUP_TWO);
    }
  });

  test('repeated load-more events issue only one request', async () => {
    await loadFirstPage();
    const continuation = deferred<HistoricalSearchPage>();
    search.mockImplementationOnce(() => continuation.promise);

    lifecycle.loadMore();
    lifecycle.loadMore();
    lifecycle.loadMore();

    expect(search).toHaveBeenCalledTimes(2);
    continuation.resolve(page([GROUP_TWO]));
    await flush();
  });

  test('pagination failure retains pages and retries the exact cursor', async () => {
    await loadFirstPage();
    search
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page([GROUP_TWO]));

    lifecycle.loadMore();
    await flush();
    const failed = lifecycle.getState().search;
    expect(failed).toMatchObject({
      status: 'pagination-failure',
      result: { groups: [GROUP_ONE] },
      failedCursor: cursor(GROUP_ONE),
    });
    expect(lifecycle.getState().capability.status).toBe('available');

    lifecycle.retry();
    await flush();
    expect(search.mock.calls[2]?.[0].cursor).toEqual(cursor(GROUP_ONE));
    expect(lifecycle.getState().search.status).toBe('success');
  });

  test.each(['rpc-unavailable', 'foundation-unavailable'] as const)(
    'pagination %s marks capability unavailable and requires explicit capability retry',
    async (kind) => {
      await loadFirstPage();
      search.mockRejectedValueOnce(
        new HistoricalSearchError(kind, `${kind} during pagination`),
      );

      lifecycle.loadMore();
      await flush();

      expect(lifecycle.getState()).toMatchObject({
        capability: { status: 'unavailable', reason: kind },
        search: {
          status: 'pagination-failure',
          result: { groups: [GROUP_ONE] },
          error: { kind },
        },
      });

      lifecycle.retry();
      await flush();
      expect(search).toHaveBeenCalledTimes(2);

      lifecycle.retryCapability();
      await flush();
      expect(probe).toHaveBeenCalledTimes(2);
      expect(search).toHaveBeenCalledTimes(3);
      expect(lifecycle.getState().search.status).toBe('success-empty');
    },
  );

  test('deduplicates an identical group and counts retained data', async () => {
    await loadFirstPage();
    search.mockResolvedValueOnce(page([GROUP_ONE, GROUP_TWO]));

    lifecycle.loadMore();
    await flush();

    expect(lifecycle.getState().search).toMatchObject({
      status: 'success',
      result: {
        groups: [GROUP_ONE, GROUP_TWO],
        purchaseCount: 2,
        expenseCount: 2,
      },
    });
  });

  test('rejects a conflicting duplicate group without merging it', async () => {
    await loadFirstPage();
    const changed = receiptGroup({
      receiptId: RECEIPT_ONE,
      expenseId: EXPENSE_ONE,
      occurredOn: '2026-12-03',
      createdAt: '2026-12-03T10:00:00.123456+00:00',
      description: 'changed while paging',
    });
    search.mockResolvedValueOnce(page([changed]));

    lifecycle.loadMore();
    await flush();

    expect(lifecycle.getState().search).toMatchObject({
      status: 'pagination-failure',
      result: { groups: [GROUP_ONE] },
    });
  });

  test('rejects one expense id reused by another purchase', async () => {
    await loadFirstPage();
    const conflicting = receiptGroup({
      receiptId: RECEIPT_TWO,
      expenseId: EXPENSE_ONE,
      occurredOn: '2026-12-02',
      createdAt: '2026-12-02T10:00:00.123455+00:00',
    });
    search.mockResolvedValueOnce(page([conflicting]));

    lifecycle.loadMore();
    await flush();

    expect(lifecycle.getState().search.status).toBe('pagination-failure');
  });

  test('keeps the same receipt on different dates as separate groups', async () => {
    await loadFirstPage();
    const anotherDay = receiptGroup({
      receiptId: RECEIPT_ONE,
      expenseId: EXPENSE_THREE,
      occurredOn: '2026-12-01',
      createdAt: '2026-12-01T09:00:00.000001+00:00',
    });
    search.mockResolvedValueOnce(page([anotherDay]));

    lifecycle.loadMore();
    await flush();

    expect(lifecycle.getState().search).toMatchObject({
      status: 'success',
      result: { purchaseCount: 2, groups: [GROUP_ONE, anotherDay] },
    });
  });

  test('rejects a repeated continuation cursor to prevent an infinite loop', async () => {
    await loadFirstPage();
    search.mockResolvedValueOnce(
      page([GROUP_TWO], {
        hasMore: true,
        nextCursor: cursor(GROUP_ONE),
      }),
    );

    lifecycle.loadMore();
    await flush();

    expect(lifecycle.getState().search).toMatchObject({
      status: 'pagination-failure',
      error: { kind: 'invalid-response' },
    });
  });

  test('validates forward progress at microsecond precision', async () => {
    const sameDayFirst = receiptGroup({
      receiptId: RECEIPT_ONE,
      expenseId: EXPENSE_ONE,
      occurredOn: '2026-12-03',
      createdAt: '2026-12-03T10:00:00.123456+00:00',
    });
    const sameDayNext = receiptGroup({
      receiptId: RECEIPT_TWO,
      expenseId: EXPENSE_TWO,
      occurredOn: '2026-12-03',
      createdAt: '2026-12-03T10:00:00.123455+00:00',
    });
    await loadFirstPage(
      page([sameDayFirst], {
        hasMore: true,
        nextCursor: cursor(sameDayFirst),
      }),
    );
    search.mockResolvedValueOnce(page([sameDayNext]));

    lifecycle.loadMore();
    await flush();

    expect(lifecycle.getState().search.status).toBe('success');
  });
});

describe('refresh, deactivation and account isolation', () => {
  test('refresh during initial loading owns the replacement request', async () => {
    const stale = deferred<HistoricalSearchPage>();
    search
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce(page([GROUP_TWO]));
    await activate();
    await finishDebounce();

    lifecycle.refresh();
    await flush();
    stale.resolve(page([GROUP_ONE]));
    await flush();

    expect(lifecycle.getState().search).toMatchObject({
      status: 'success',
      result: { groups: [GROUP_TWO] },
    });
  });

  test('refresh during pagination discards the continuation response', async () => {
    search.mockResolvedValueOnce(
      page([GROUP_ONE], { hasMore: true, nextCursor: cursor(GROUP_ONE) }),
    );
    await activate();
    await finishDebounce();
    const stalePage = deferred<HistoricalSearchPage>();
    search
      .mockImplementationOnce(() => stalePage.promise)
      .mockResolvedValueOnce(page([GROUP_TWO]));

    lifecycle.loadMore();
    lifecycle.refresh();
    await flush();
    stalePage.resolve(page([GROUP_ONE]));
    await flush();

    expect(lifecycle.getState().search).toMatchObject({
      status: 'success',
      result: { groups: [GROUP_TWO] },
    });
  });

  test('scope deactivation aborts work and drops retained results', async () => {
    const pending = deferred<HistoricalSearchPage>();
    search.mockImplementationOnce(() => pending.promise);
    await activate();
    await finishDebounce();
    const signal = search.mock.calls[0]?.[0].signal;

    lifecycle.setInput(input('milk', { active: false }));
    pending.resolve(page([GROUP_ONE]));
    await flush();

    expect(signal?.aborted).toBe(true);
    expect(lifecycle.getState().search.status).toBe('inactive');
  });

  test('A → B invalidates stale search and binds the next request to B', async () => {
    const stale = deferred<HistoricalSearchPage>();
    search
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce(page([GROUP_TWO]));
    await activate();
    await finishDebounce();

    lifecycle.setInput(
      input('milk', { accountId: ACCOUNT_B, accountGeneration: 1 }),
    );
    await flush();
    await finishDebounce();
    stale.resolve(page([GROUP_ONE]));
    await flush();

    expect(search.mock.calls[1]?.[0].expectedUserId).toBe(ACCOUNT_B);
    expect(lifecycle.getState().search).toMatchObject({
      status: 'success',
      result: { groups: [GROUP_TWO] },
    });
  });

  test('a pagination response is stale after an account transition', async () => {
    search.mockResolvedValueOnce(
      page([GROUP_ONE], { hasMore: true, nextCursor: cursor(GROUP_ONE) }),
    );
    await activate();
    await finishDebounce();
    const stalePage = deferred<HistoricalSearchPage>();
    search
      .mockImplementationOnce(() => stalePage.promise)
      .mockResolvedValueOnce(page([GROUP_TWO]));

    lifecycle.loadMore();
    lifecycle.setInput(
      input('milk', { accountId: ACCOUNT_B, accountGeneration: 1 }),
    );
    await flush();
    await finishDebounce();
    stalePage.resolve(page([GROUP_ONE]));
    await flush();

    expect(lifecycle.getState().search).toMatchObject({
      status: 'success',
      result: { groups: [GROUP_TWO] },
    });
  });

  test('A → B → A is detected even though the final account id is unchanged', async () => {
    const staleA = deferred<HistoricalSearchPage>();
    search
      .mockImplementationOnce(() => staleA.promise)
      .mockResolvedValueOnce(page([GROUP_TWO]));
    await activate();
    await finishDebounce();

    lifecycle.setInput(
      input('milk', { accountId: ACCOUNT_B, accountGeneration: 1 }),
    );
    lifecycle.setInput(input('milk', { accountGeneration: 2 }));
    await flush();
    await finishDebounce();
    staleA.resolve(page([GROUP_ONE]));
    await flush();

    expect(search.mock.calls[1]?.[0].expectedUserId).toBe(ACCOUNT_A);
    expect(lifecycle.getState().search).toMatchObject({
      status: 'success',
      result: { groups: [GROUP_TWO] },
    });
  });

  test('sign-out and reauthentication invalidate the old generation', async () => {
    await activate();
    lifecycle.setInput(
      input('milk', { accountId: null, accountGeneration: 1 }),
    );
    expect(lifecycle.getState().search.status).toBe('inactive');

    lifecycle.setInput(input('milk', { accountGeneration: 2 }));
    await flush();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  test('same-account token refresh does not reset search', async () => {
    search.mockResolvedValueOnce(page([GROUP_ONE]));
    await activate();
    await finishDebounce();
    const before = lifecycle.getState();

    lifecycle.setInput(input('milk'));

    expect(lifecycle.getState()).toBe(before);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(1);
  });

  test('dispose is Strict-Mode-safe and ignores a transport that will not cancel', async () => {
    const pending = deferred<HistoricalSearchPage>();
    search.mockImplementationOnce(() => pending.promise);
    await activate();
    await finishDebounce();
    const signal = search.mock.calls[0]?.[0].signal;
    const listener = jest.fn();
    lifecycle.subscribe(listener);

    lifecycle.dispose();
    lifecycle.dispose();
    pending.resolve(page([GROUP_ONE]));
    await flush();

    expect(signal?.aborted).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    const replacement = createHistoricalSearchLifecycle({ search, probe });
    replacement.dispose();
    replacement.dispose();
  });
});

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

jest.mock('../supabase', () => ({
  supabase: {
    auth: { getUser: jest.fn() },
    from: jest.fn(),
    functions: { invoke: jest.fn() },
    rpc: jest.fn(),
  },
}));

import type { Expense } from '../db';
import type {
  HistoricalPurchaseGroup,
  HistoricalSearchPage,
} from '../db/historicalSearch';
import { createHistoricalSearchDisplayLifecycle } from '../historicalSearchDisplay';
import {
  createHistoricalSearchHomeLifecycle,
  historicalHomeSnapshotOwnedBy,
} from '../historicalSearchHome';
import { createHistoricalSearchLifecycle } from '../historicalSearchLifecycle';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';

function expense(overrides: Partial<Expense> = {}): Expense {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    receiptId: null,
    occurredOn: '2026-11-20',
    description: 'Milk',
    rawName: null,
    categoryId: '33333333-3333-4333-8333-333333333333',
    categoryEmoji: '🛒',
    categoryName: 'Groceries',
    categorySlug: 'groceries',
    merchantId: null,
    merchantName: 'Market',
    merchantLabel: null,
    originalAmountCents: 100,
    originalCurrency: 'EUR',
    amountRsdCents: 11_700,
    amountUsdCents: 108,
    amountEurCents: 100,
    fxRateDate: '2026-11-20',
    note: '',
    createdAt: '2026-11-20T12:00:00+01:00',
    ...overrides,
  };
}

function group(row = expense()): HistoricalPurchaseGroup {
  return {
    kind: 'expense',
    groupId: row.id,
    occurredOn: row.occurredOn,
    representativeCreatedAt: row.createdAt,
    representativeExpenseId: row.id,
    purchase: {
      key: `expense:${row.id}`,
      receiptId: null,
      expenses: [row],
    },
    matchingExpenses: [row],
  };
}

function page(groups: readonly HistoricalPurchaseGroup[]): HistoricalSearchPage {
  return {
    groups,
    purchaseCount: groups.length,
    expenseCount: groups.reduce(
      (sum, item) => sum + item.purchase.expenses.length,
      0,
    ),
    matchingExpenseCount: groups.reduce(
      (sum, item) => sum + item.matchingExpenses.length,
      0,
    ),
    hasMore: false,
    nextCursor: null,
    source: 'server',
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  jest.runOnlyPendingTimers();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('historical Home lifecycle composition', () => {
  test('publishes owned complete-purchase display data', async () => {
    const row = expense();
    const search = jest.fn(async () => page([group(row)]));
    const home = createHistoricalSearchHomeLifecycle({
      retrieval: createHistoricalSearchLifecycle({
        debounceMs: 0,
        probe: async () => ({ available: true, reason: null, message: null }),
        search,
      }),
      display: createHistoricalSearchDisplayLifecycle({
        ensureRates: async () => [],
      }),
    });
    const input = {
      accountId: ACCOUNT,
      accountGeneration: 1,
      active: true,
      query: 'milk',
      displayCurrency: 'EUR',
    } as const;

    home.setInput(input);
    await flush();

    const state = home.getState();
    expect(historicalHomeSnapshotOwnedBy(state, input)).toBe(true);
    expect(state.retrieval.search).toMatchObject({
      status: 'success',
      result: { purchaseCount: 1 },
    });
    expect(state.display).toMatchObject({
      status: 'ready',
      result: {
        groups: [{ group: expect.objectContaining({ groupId: row.id }) }],
      },
    });
    home.dispose();
  });

  test('changes display currency without repeating lexical retrieval', async () => {
    const row = expense();
    const search = jest.fn(async () => page([group(row)]));
    const ensureRates = jest.fn(async () => [
      { date: '2026-11-20', quote: 'RSD', ratePerEur: 117 },
    ]);
    const home = createHistoricalSearchHomeLifecycle({
      retrieval: createHistoricalSearchLifecycle({
        debounceMs: 0,
        probe: async () => ({ available: true, reason: null, message: null }),
        search,
      }),
      display: createHistoricalSearchDisplayLifecycle({ ensureRates }),
    });
    const base = {
      accountId: ACCOUNT,
      accountGeneration: 1,
      active: true,
      query: 'milk',
    } as const;

    home.setInput({ ...base, displayCurrency: 'EUR' });
    await flush();
    home.setInput({ ...base, displayCurrency: 'RSD' });
    await flush();

    expect(search).toHaveBeenCalledTimes(1);
    expect(ensureRates).toHaveBeenCalledWith('RSD', ['2026-11-20']);
    expect(home.getState().display).toMatchObject({
      status: 'ready',
      result: {
        currency: 'RSD',
        groups: [{ amount: { status: 'complete', amountCents: 11_700 } }],
      },
    });
    home.dispose();
  });

  test('refresh owns a new result generation while append does not', async () => {
    const search = jest.fn(async () => page([group()]));
    const home = createHistoricalSearchHomeLifecycle({
      retrieval: createHistoricalSearchLifecycle({
        debounceMs: 0,
        probe: async () => ({ available: true, reason: null, message: null }),
        search,
      }),
      display: createHistoricalSearchDisplayLifecycle({
        ensureRates: async () => [],
      }),
    });
    home.setInput({
      accountId: ACCOUNT,
      accountGeneration: 1,
      active: true,
      query: 'milk',
      displayCurrency: 'EUR',
    });
    await flush();
    const before = home.getState().owner.resultGeneration;

    home.loadMore();
    expect(home.getState().owner.resultGeneration).toBe(before);
    home.refresh();
    await flush();

    expect(home.getState().owner.resultGeneration).toBe(before + 1);
    expect(search).toHaveBeenCalledTimes(2);
    home.dispose();
  });

  test('account, query and scope transitions invalidate snapshot ownership', () => {
    const home = createHistoricalSearchHomeLifecycle({
      retrieval: createHistoricalSearchLifecycle({
        debounceMs: 0,
        probe: async () => ({ available: true, reason: null, message: null }),
        search: async () => page([]),
      }),
      display: createHistoricalSearchDisplayLifecycle({
        ensureRates: async () => [],
      }),
    });
    const first = {
      accountId: ACCOUNT,
      accountGeneration: 1,
      active: true,
      query: 'milk',
      displayCurrency: 'EUR',
    } as const;
    home.setInput(first);
    const stale = home.getState();

    expect(
      historicalHomeSnapshotOwnedBy(stale, { ...first, query: 'bread' }),
    ).toBe(false);
    expect(
      historicalHomeSnapshotOwnedBy(stale, {
        ...first,
        accountGeneration: 2,
      }),
    ).toBe(false);
    expect(
      historicalHomeSnapshotOwnedBy(stale, { ...first, active: false }),
    ).toBe(false);
    home.dispose();
  });
});

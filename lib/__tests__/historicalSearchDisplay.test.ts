import { beforeEach, describe, expect, jest, test } from '@jest/globals';

import type { AnchorRate } from '../anchorRates';
import type { Expense } from '../db';
import type { HistoricalPurchaseGroup } from '../db/historicalSearch';
import {
  createHistoricalSearchDisplayLifecycle,
  type HistoricalSearchDisplayInput,
  type HistoricalSearchDisplayLifecycle,
  type HistoricalSearchDisplayResult,
} from '../historicalSearchDisplay';

jest.mock('../supabase', () => ({
  supabase: {
    from: jest.fn(),
    functions: { invoke: jest.fn() },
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
const CATEGORY_ID = 'cccccccc-1111-4111-8111-cccccccccccc';

function expense(
  id: string,
  overrides: Partial<Expense> = {},
): Expense {
  return {
    id,
    receiptId: null,
    occurredOn: '2026-01-05',
    description: id,
    rawName: id,
    categoryId: CATEGORY_ID,
    categoryEmoji: '🛒',
    categoryName: 'Groceries',
    categorySlug: 'groceries',
    merchantId: null,
    merchantName: null,
    merchantLabel: null,
    originalAmountCents: 100,
    originalCurrency: 'EUR',
    amountRsdCents: 11_700,
    amountUsdCents: 110,
    amountEurCents: 100,
    fxRateDate: '2026-01-05',
    note: '',
    createdAt: '2026-01-05T10:00:00.000000+00:00',
    ...overrides,
  };
}

function group(
  id: string,
  expenses: readonly Expense[],
  matchingExpenses: readonly Expense[] = expenses,
): HistoricalPurchaseGroup {
  const first = expenses[0];
  if (!first) {
    throw new Error('A purchase fixture needs at least one expense.');
  }
  return {
    kind: first.receiptId ? 'receipt' : 'expense',
    groupId: id,
    occurredOn: first.occurredOn,
    representativeCreatedAt: first.createdAt,
    representativeExpenseId: first.id,
    purchase: {
      key: first.receiptId ? `receipt:${id}` : `expense:${id}`,
      receiptId: first.receiptId,
      expenses: [...expenses],
    },
    matchingExpenses,
  };
}

function rate(date: string, quote: string, ratePerEur: number): AnchorRate {
  return { date, quote, ratePerEur };
}

type EnsureMock = jest.Mock<
  (currency: string, dates: readonly string[]) => Promise<AnchorRate[]>
>;

let ensureRates: EnsureMock;
let lifecycle: HistoricalSearchDisplayLifecycle;

function input(
  groups: readonly HistoricalPurchaseGroup[],
  displayCurrency: string,
  overrides: Partial<HistoricalSearchDisplayInput> = {},
): HistoricalSearchDisplayInput {
  return {
    accountId: ACCOUNT_A,
    accountGeneration: 0,
    active: true,
    resultGeneration: 0,
    displayCurrency,
    groups,
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function result(): HistoricalSearchDisplayResult {
  const state = lifecycle.getState();
  if (state.status === 'inactive') {
    throw new Error('Expected an active historical display state.');
  }
  return state.result;
}

beforeEach(() => {
  ensureRates = jest.fn(async () => []);
  lifecycle = createHistoricalSearchDisplayLifecycle({ ensureRates });
});

describe('historical search display amounts', () => {
  test('an empty result is ready without retrieving rates', () => {
    lifecycle.setInput(input([], 'RSD'));

    expect(lifecycle.getState()).toMatchObject({
      status: 'ready',
      result: { groups: [], requiredDates: [] },
    });
    expect(ensureRates).not.toHaveBeenCalled();
  });

  test('uses original-currency cents directly without rates', () => {
    const item = expense('original', {
      originalCurrency: 'CHF',
      originalAmountCents: 12_345,
      amountEurCents: null,
    });
    const purchase = group('original', [item]);

    lifecycle.setInput(input([purchase], ' chf '));

    expect(result().groups[0]?.amount).toEqual({
      status: 'complete',
      amountCents: 12_345,
      currency: 'CHF',
    });
    expect(ensureRates).not.toHaveBeenCalled();
  });

  test('uses frozen EUR anchors without retrieving rates', () => {
    const item = expense('eur', {
      originalCurrency: 'USD',
      originalAmountCents: 250,
      amountEurCents: 200,
    });

    lifecycle.setInput(input([group('eur', [item])], 'EUR'));

    expect(result().groups[0]?.amount).toMatchObject({
      status: 'complete',
      amountCents: 200,
    });
    expect(ensureRates).not.toHaveBeenCalled();
  });

  test('selects historical rates on or before each expense date', async () => {
    const weekend = expense('weekend', {
      occurredOn: '2026-01-04',
      amountEurCents: 100,
    });
    const weekday = expense('weekday', {
      occurredOn: '2026-01-06',
      amountEurCents: 100,
    });
    ensureRates.mockResolvedValueOnce([
      rate('2026-01-02', 'RSD', 100),
      rate('2026-01-05', 'RSD', 110),
    ]);

    lifecycle.setInput(
      input([
        group('weekend', [weekend]),
        group('weekday', [weekday]),
      ], 'RSD'),
    );
    await flush();

    expect(ensureRates).toHaveBeenCalledWith('RSD', [
      '2026-01-04',
      '2026-01-06',
    ]);
    expect(result().groups.map((item) => item.amount)).toEqual([
      { status: 'complete', amountCents: 10_000, currency: 'RSD' },
      { status: 'complete', amountCents: 11_000, currency: 'RSD' },
    ]);
  });

  test('supports custom covered display currencies', async () => {
    const item = expense('custom', { amountEurCents: 200 });
    ensureRates.mockResolvedValueOnce([rate('2026-01-05', 'CHF', 0.95)]);

    lifecycle.setInput(input([group('custom', [item])], 'CHF'));
    await flush();

    expect(result().groups[0]?.amount).toEqual({
      status: 'complete',
      amountCents: 190,
      currency: 'CHF',
    });
  });

  test('preserves honest null anchors without requesting unusable coverage', () => {
    const item = expense('null-anchor', {
      originalCurrency: 'USD',
      amountEurCents: null,
    });

    lifecycle.setInput(input([group('null-anchor', [item])], 'RSD'));

    expect(result().groups[0]?.expenses[0]?.amount).toEqual({
      status: 'unavailable',
      reason: 'missing-anchor',
    });
    expect(result().groups[0]?.amount).toMatchObject({
      status: 'unavailable',
      unavailableExpenses: 1,
    });
    expect(ensureRates).not.toHaveBeenCalled();
  });

  test('keeps a genuine zero available', async () => {
    const passthrough = expense('zero-original', {
      receiptId: 'zero',
      originalCurrency: 'RSD',
      originalAmountCents: 0,
      amountEurCents: null,
    });
    const converted = expense('zero-anchor', {
      receiptId: 'zero',
      originalAmountCents: 0,
      amountEurCents: 0,
    });
    ensureRates.mockResolvedValueOnce([rate('2026-01-05', 'RSD', 117)]);

    lifecycle.setInput(
      input([group('zero', [passthrough, converted])], 'RSD'),
    );
    await flush();

    expect(result().groups[0]?.amount).toEqual({
      status: 'complete',
      amountCents: 0,
      currency: 'RSD',
    });
  });

  test('reports missing historical rates and retries only explicitly', async () => {
    const item = expense('missing-rate');
    ensureRates
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([rate('2026-01-05', 'RSD', 117)]);

    lifecycle.setInput(input([group('missing-rate', [item])], 'RSD'));
    await flush();

    expect(lifecycle.getState()).toMatchObject({
      status: 'missing-rates',
      missingDates: ['2026-01-05'],
      result: {
        groups: [{ amount: { status: 'unavailable' } }],
      },
    });
    expect(ensureRates).toHaveBeenCalledTimes(1);

    await flush();
    expect(ensureRates).toHaveBeenCalledTimes(1);
    lifecycle.retry();
    await flush();

    expect(ensureRates).toHaveBeenCalledTimes(2);
    expect(lifecycle.getState().status).toBe('ready');
  });

  test('keeps retrieval failure distinct and supports explicit retry', async () => {
    const item = expense('failure');
    ensureRates
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([rate('2026-01-05', 'RSD', 117)]);

    lifecycle.setInput(input([group('failure', [item])], 'RSD'));
    await flush();

    expect(lifecycle.getState()).toMatchObject({
      status: 'failure',
      error: { message: 'offline' },
      failedDates: ['2026-01-05'],
    });
    lifecycle.retry();
    await flush();

    expect(ensureRates).toHaveBeenCalledTimes(2);
    expect(result().groups[0]?.amount).toMatchObject({
      status: 'complete',
      amountCents: 11_700,
    });
  });

  test('rounds each row before aggregating the complete purchase', async () => {
    const first = expense('round-1', {
      receiptId: 'rounding',
      amountEurCents: 1,
    });
    const second = expense('round-2', {
      receiptId: 'rounding',
      amountEurCents: 1,
    });
    ensureRates.mockResolvedValueOnce([rate('2026-01-05', 'USD', 1.5)]);

    lifecycle.setInput(input([group('rounding', [first, second])], 'USD'));
    await flush();

    expect(result().groups[0]?.expenses.map((item) => item.amount)).toEqual([
      { status: 'complete', cents: 2 },
      { status: 'complete', cents: 2 },
    ]);
    expect(result().groups[0]?.amount).toMatchObject({
      status: 'complete',
      amountCents: 4,
    });
  });

  test('includes nonmatching positions in coverage and the purchase total', async () => {
    const matching = expense('matching', {
      receiptId: 'full-purchase',
      originalCurrency: 'RSD',
      originalAmountCents: 500,
      amountEurCents: null,
    });
    const nonmatching = expense('nonmatching', {
      receiptId: 'full-purchase',
      amountEurCents: 200,
    });
    const purchase = group('full-purchase', [matching, nonmatching], [matching]);
    const snapshot = JSON.stringify(purchase);
    ensureRates.mockResolvedValueOnce([
      rate('2026-01-05', 'RSD', 120),
    ]);

    lifecycle.setInput(input([purchase], 'RSD'));
    await flush();

    expect(ensureRates).toHaveBeenCalledWith('RSD', ['2026-01-05']);
    expect(result().groups[0]?.amount).toMatchObject({
      status: 'complete',
      amountCents: 24_500,
    });
    expect(result().groups[0]?.group).toBe(purchase);
    expect(result().groups[0]?.expenses[0]?.expense).toBe(matching);
    expect(result().groups[0]?.expenses[1]?.expense).toBe(nonmatching);
    expect(purchase.matchingExpenses).toEqual([matching]);
    expect(JSON.stringify(purchase)).toBe(snapshot);
  });

  test('marks a known subtotal as partial instead of a full purchase amount', () => {
    const known = expense('known', {
      receiptId: 'partial',
      originalCurrency: 'RSD',
      originalAmountCents: 500,
      amountEurCents: null,
    });
    const unknown = expense('unknown', {
      receiptId: 'partial',
      originalCurrency: 'USD',
      amountEurCents: null,
    });

    lifecycle.setInput(input([group('partial', [known, unknown])], 'RSD'));

    expect(result().groups[0]?.amount).toEqual({
      status: 'partial',
      knownCents: 500,
      availableExpenses: 1,
      unavailableExpenses: 1,
      currency: 'RSD',
    });
  });

  test('handles unsafe converted rows and unsafe purchase sums explicitly', async () => {
    const converted = expense('unsafe-conversion', {
      amountEurCents: Number.MAX_SAFE_INTEGER,
    });
    ensureRates.mockResolvedValueOnce([rate('2026-01-05', 'RSD', 2)]);

    lifecycle.setInput(input([group('unsafe-conversion', [converted])], 'RSD'));
    await flush();
    expect(result().groups[0]?.amount.status).toBe('invalid');

    const first = expense('unsafe-sum-1', {
      receiptId: 'unsafe-sum',
      originalCurrency: 'RSD',
      originalAmountCents: Number.MAX_SAFE_INTEGER,
    });
    const second = expense('unsafe-sum-2', {
      receiptId: 'unsafe-sum',
      originalCurrency: 'RSD',
      originalAmountCents: 1,
    });
    lifecycle.setInput(
      input([group('unsafe-sum', [first, second])], 'RSD', {
        resultGeneration: 1,
      }),
    );
    expect(result().groups[0]?.amount.status).toBe('invalid');
  });
});

describe('pagination-aware historical rate coverage', () => {
  test('deduplicates repeated dates into one request', async () => {
    const first = expense('same-date-1', { receiptId: 'same-date' });
    const second = expense('same-date-2', { receiptId: 'same-date' });
    ensureRates.mockResolvedValueOnce([rate('2026-01-05', 'RSD', 117)]);

    lifecycle.setInput(input([group('same-date', [first, second])], 'RSD'));
    await flush();

    expect(ensureRates).toHaveBeenCalledTimes(1);
    expect(ensureRates).toHaveBeenCalledWith('RSD', ['2026-01-05']);
  });

  test('appended pages reuse coverage for dates already resolved', async () => {
    const first = group('page-1', [expense('page-1')]);
    const second = group('page-2', [expense('page-2')]);
    ensureRates.mockResolvedValueOnce([rate('2026-01-05', 'RSD', 117)]);

    lifecycle.setInput(input([first], 'RSD'));
    await flush();
    lifecycle.setInput(input([first, second], 'RSD'));
    await flush();

    expect(ensureRates).toHaveBeenCalledTimes(1);
    expect(result().groups).toHaveLength(2);
    expect(result().groups[0]?.amount.status).toBe('complete');
    expect(result().groups[1]?.amount.status).toBe('complete');
  });

  test('appended pages request only newly required dates and retain old amounts', async () => {
    const first = group('page-1', [expense('page-1')]);
    const secondExpense = expense('page-2', { occurredOn: '2027-02-10' });
    const second = group('page-2', [secondExpense]);
    const continuation = deferred<AnchorRate[]>();
    ensureRates
      .mockResolvedValueOnce([rate('2026-01-05', 'RSD', 117)])
      .mockImplementationOnce(() => continuation.promise);

    lifecycle.setInput(input([first], 'RSD'));
    await flush();
    lifecycle.setInput(input([first, second], 'RSD'));

    expect(ensureRates.mock.calls[1]?.[1]).toEqual(['2027-02-10']);
    expect(lifecycle.getState()).toMatchObject({
      status: 'loading',
      result: {
        groups: [
          { amount: { status: 'complete', amountCents: 11_700 } },
          { amount: { status: 'awaiting-rates' } },
        ],
      },
    });

    continuation.resolve([rate('2027-02-10', 'RSD', 120)]);
    await flush();
    expect(result().groups[0]?.amount).toMatchObject({
      status: 'complete',
      amountCents: 11_700,
    });
  });

  test('a failed appended-page rate read retains earlier converted amounts', async () => {
    const first = group('page-1', [expense('page-1')]);
    const second = group('page-2', [
      expense('page-2', { occurredOn: '2027-02-10' }),
    ]);
    ensureRates
      .mockResolvedValueOnce([rate('2026-01-05', 'RSD', 117)])
      .mockRejectedValueOnce(new Error('continuation FX failed'));

    lifecycle.setInput(input([first], 'RSD'));
    await flush();
    lifecycle.setInput(input([first, second], 'RSD'));
    await flush();

    expect(lifecycle.getState()).toMatchObject({
      status: 'failure',
      error: { message: 'continuation FX failed' },
      result: {
        groups: [
          { amount: { status: 'complete', amountCents: 11_700 } },
          { amount: { status: 'awaiting-rates' } },
        ],
      },
    });
  });

  test('batches sparse dates across multiple years into one existing range call', async () => {
    const old = expense('old', { occurredOn: '2022-01-03' });
    const recent = expense('recent', { occurredOn: '2026-12-08' });
    ensureRates.mockResolvedValueOnce([
      rate('2022-01-03', 'GBP', 0.84),
      rate('2026-12-08', 'GBP', 0.87),
    ]);

    lifecycle.setInput(
      input([
        group('old', [old]),
        group('recent', [recent]),
      ], 'GBP'),
    );
    await flush();

    expect(ensureRates).toHaveBeenCalledTimes(1);
    expect(ensureRates).toHaveBeenCalledWith('GBP', [
      '2022-01-03',
      '2026-12-08',
    ]);
  });
});

describe('historical display ownership', () => {
  test('currency changes ignore an in-flight success from the old currency', async () => {
    const usd = deferred<AnchorRate[]>();
    const gbp = deferred<AnchorRate[]>();
    ensureRates
      .mockImplementationOnce(() => usd.promise)
      .mockImplementationOnce(() => gbp.promise);
    const purchase = group('currency', [expense('currency')]);

    lifecycle.setInput(input([purchase], 'USD'));
    lifecycle.setInput(input([purchase], 'GBP'));
    usd.resolve([rate('2026-01-05', 'USD', 1.2)]);
    await flush();

    expect(lifecycle.getState()).toMatchObject({
      status: 'loading',
      result: { currency: 'GBP' },
    });

    gbp.resolve([rate('2026-01-05', 'GBP', 0.85)]);
    await flush();
    expect(result()).toMatchObject({
      currency: 'GBP',
      groups: [{ amount: { status: 'complete', amountCents: 85 } }],
    });
  });

  test('query refresh invalidates the previous result generation', async () => {
    const stale = deferred<AnchorRate[]>();
    ensureRates
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce([rate('2027-01-05', 'RSD', 120)]);
    const oldGroup = group('old-query', [expense('old-query')]);
    const newExpense = expense('new-query', { occurredOn: '2027-01-05' });
    const newGroup = group('new-query', [newExpense]);

    lifecycle.setInput(input([oldGroup], 'RSD'));
    lifecycle.setInput(
      input([newGroup], 'RSD', { resultGeneration: 1 }),
    );
    await flush();
    stale.resolve([rate('2026-01-05', 'RSD', 117)]);
    await flush();

    expect(result().groups).toHaveLength(1);
    expect(result().groups[0]?.group).toBe(newGroup);
    expect(result().groups[0]?.amount).toMatchObject({ amountCents: 12_000 });
  });

  test('A → B → A uses account generation rather than the final id', async () => {
    const firstA = deferred<AnchorRate[]>();
    const b = deferred<AnchorRate[]>();
    const currentA = deferred<AnchorRate[]>();
    ensureRates
      .mockImplementationOnce(() => firstA.promise)
      .mockImplementationOnce(() => b.promise)
      .mockImplementationOnce(() => currentA.promise);
    const purchase = group('account', [expense('account')]);

    lifecycle.setInput(input([purchase], 'RSD'));
    lifecycle.setInput(
      input([purchase], 'RSD', {
        accountId: ACCOUNT_B,
        accountGeneration: 1,
      }),
    );
    lifecycle.setInput(
      input([purchase], 'RSD', { accountGeneration: 2 }),
    );
    firstA.resolve([rate('2026-01-05', 'RSD', 100)]);
    b.resolve([rate('2026-01-05', 'RSD', 110)]);
    currentA.resolve([rate('2026-01-05', 'RSD', 120)]);
    await flush();

    expect(ensureRates).toHaveBeenCalledTimes(3);
    expect(result().groups[0]?.amount).toMatchObject({ amountCents: 12_000 });
  });

  test('stale errors and finalization cannot replace the current currency result', async () => {
    const stale = deferred<AnchorRate[]>();
    ensureRates
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValueOnce([rate('2026-01-05', 'GBP', 0.9)]);
    const purchase = group('stale-error', [expense('stale-error')]);

    lifecycle.setInput(input([purchase], 'USD'));
    lifecycle.setInput(input([purchase], 'GBP'));
    await flush();
    stale.reject(new Error('old request failed'));
    await flush();

    expect(lifecycle.getState().status).toBe('ready');
    expect(result()).toMatchObject({
      currency: 'GBP',
      groups: [{ amount: { status: 'complete', amountCents: 90 } }],
    });
  });

  test('deactivation and disposal ignore late transport completion', async () => {
    const deactivated = deferred<AnchorRate[]>();
    ensureRates.mockImplementationOnce(() => deactivated.promise);
    const purchase = group('inactive', [expense('inactive')]);

    lifecycle.setInput(input([purchase], 'RSD'));
    lifecycle.setInput(input([purchase], 'RSD', { active: false }));
    deactivated.resolve([rate('2026-01-05', 'RSD', 117)]);
    await flush();
    expect(lifecycle.getState().status).toBe('inactive');

    const disposed = deferred<AnchorRate[]>();
    ensureRates.mockImplementationOnce(() => disposed.promise);
    lifecycle = createHistoricalSearchDisplayLifecycle({ ensureRates });
    lifecycle.setInput(input([purchase], 'RSD'));
    const beforeDispose = lifecycle.getState();
    lifecycle.dispose();
    disposed.resolve([rate('2026-01-05', 'RSD', 117)]);
    await flush();
    expect(lifecycle.getState()).toBe(beforeDispose);
  });
});

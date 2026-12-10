import { beforeEach, expect, jest, test } from '@jest/globals';
import { Text, TextInput } from 'react-native';
import {
  act,
  create,
  type ReactTestInstance,
  type ReactTestRenderer,
} from 'react-test-renderer';

import type { Expense } from '../db';
import type {
  HistoricalPurchaseGroup,
  HistoricalSearchAvailability,
  HistoricalSearchCursor,
  HistoricalSearchPage,
  HistoricalSearchRequest,
} from '../db/historicalSearch';
import { HistoricalSearchError } from '../db/historicalSearch';
import type { AnchorRate } from '../anchorRates';

jest.setTimeout(30_000);

const mockProbe = jest.fn<
  (expectedUserId?: string, signal?: AbortSignal) =>
    Promise<HistoricalSearchAvailability>
>();
const mockSearch = jest.fn<
  (request: HistoricalSearchRequest) => Promise<HistoricalSearchPage>
>();
const mockListExpensesByMonth = jest.fn<
  (month: string) => Promise<Expense[]>
>();
const mockEnsureRates = jest.fn<
  (currency: string, dates: readonly string[]) => Promise<AnchorRate[]>
>();
const mockPush = jest.fn();
const mockDeleteExpense = jest.fn<(id: string) => Promise<void>>();
const mockDeleteReceipt = jest.fn<
  (id: string, expectedUserId?: string) => Promise<void>
>();
const mockListReceiptExpenseIds = jest.fn<
  (receiptId: string, expectedUserId?: string) => Promise<string[]>
>();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
const mockHomeCurrency = { value: 'EUR' };
const mockAuth = {
  accountGeneration: 3,
  user: { id: '11111111-1111-4111-8111-111111111111' },
};
const mockT = (key: string, values?: { count?: number }) =>
  values?.count === undefined ? key : `${key}:${values.count}`;

jest.mock('../features', () => ({
  ANCHOR_DISPLAY: true,
  HISTORICAL_SEARCH_UI: true,
}));

jest.mock('../supabase', () => ({
  supabase: {
    auth: { getUser: jest.fn() },
    from: jest.fn(),
    functions: { invoke: jest.fn() },
    rpc: jest.fn(),
  },
}));

jest.mock('../db/historicalSearch', () => {
  const actual = jest.requireActual<typeof import('../db/historicalSearch')>(
    '../db/historicalSearch',
  );
  return {
    ...actual,
    probeHistoricalSearch: (
      expectedUserId?: string,
      signal?: AbortSignal,
    ) => mockProbe(expectedUserId, signal),
    searchPurchaseHistory: (request: HistoricalSearchRequest) =>
      mockSearch(request),
  };
});

jest.mock('../db', () => ({
  deleteExpense: (id: string) => mockDeleteExpense(id),
  deleteReceipt: (id: string, expectedUserId?: string) =>
    mockDeleteReceipt(id, expectedUserId),
  listReceiptExpenseIds: (id: string, expectedUserId?: string) =>
    mockListReceiptExpenseIds(id, expectedUserId),
  listExpensesByMonth: (month: string) => mockListExpensesByMonth(month),
}));

jest.mock('../anchorRates', () => ({
  ensureAnchorRatesForRange: (currency: string, dates: readonly string[]) =>
    mockEnsureRates(currency, dates),
  pickRateOnOrBefore: (
    rows: { date: string; quote: string; ratePerEur: number }[],
    quote: string,
    date: string,
  ) =>
    rows
      .filter((row) => row.quote === quote && row.date <= date)
      .sort((a, b) => b.date.localeCompare(a.date))[0] ?? null,
}));

jest.mock('react-native/Libraries/Lists/FlatList', () => {
  const React = require('react');
  function MockFlatList(props: {
    data: readonly unknown[];
    ItemSeparatorComponent?: React.ComponentType;
    ListEmptyComponent?: React.ReactNode;
    ListFooterComponent?: React.ReactNode;
    ListHeaderComponent?: React.ReactNode;
    renderItem: (input: { item: unknown; index: number }) => React.ReactNode;
  }) {
    return React.createElement(
      'FlatListMock',
      null,
      props.ListHeaderComponent,
      props.data.length === 0 ? props.ListEmptyComponent : null,
      ...props.data.map((item, index) =>
        React.createElement(
          React.Fragment,
          { key: index },
          props.renderItem({ item, index }),
        ),
      ),
      props.ListFooterComponent,
    );
  }
  return { __esModule: true, default: MockFlatList };
});

jest.mock('expo-router', () => {
  const React = require('react');
  return {
    useFocusEffect: (callback: () => void | (() => void)) =>
      React.useEffect(callback, [callback]),
    useLocalSearchParams: () => ({ month: '2026-11' }),
    useRouter: () => ({ push: mockPush }),
  };
});

jest.mock('@expo/vector-icons/Feather', () => {
  const React = require('react');
  return { __esModule: true, default: () => React.createElement('IconMock') };
});

jest.mock('../../components/MonthPicker', () => ({ MonthPicker: () => null }));
jest.mock('../../components/ConfirmDialog', () => ({
  ConfirmDialog: (props: Record<string, unknown>) => {
    const React = require('react');
    return React.createElement('ConfirmDialogMock', props);
  },
}));

jest.mock('../../components/ds/SearchField', () => {
  const React = require('react');
  const ReactNative = require('react-native');
  return {
    SearchField: (props: Record<string, unknown>) =>
      React.createElement(ReactNative.TextInput, props),
  };
});
jest.mock('../../components/ds/ListRow', () => {
  const React = require('react');
  return {
    ListRow: (props: Record<string, unknown>) =>
      React.createElement('ListRowMock', props),
  };
});
jest.mock('../../components/ExpenseMiniRow', () => {
  const React = require('react');
  return {
    ExpenseMiniRow: (props: Record<string, unknown>) =>
      React.createElement('ExpenseMiniRowMock', props),
  };
});
jest.mock('../../components/ds/Button', () => {
  const React = require('react');
  return {
    Button: (props: Record<string, unknown>) =>
      React.createElement('ButtonMock', props),
  };
});
jest.mock('../../components/ds/StatusBanner', () => {
  const React = require('react');
  return {
    StatusBanner: (props: Record<string, unknown>) =>
      React.createElement('StatusBannerMock', props),
  };
});

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => mockAuth,
}));
jest.mock('../../contexts/HomeCurrencyContext', () => ({
  useHomeCurrency: () => ({ homeCurrency: mockHomeCurrency.value, loading: false }),
}));
jest.mock('../../contexts/SecondaryCurrencyContext', () => ({
  useSecondaryCurrency: () => ({ secondaryCurrency: null }),
}));
jest.mock('../../contexts/LanguageContext', () => ({
  useLanguage: () => ({
    locale: 'en',
    t: mockT,
  }),
}));
jest.mock('../../contexts/ThemeContext', () => ({
  useColors: () => require('../theme').theme.color,
}));
jest.mock('../../contexts/ToastContext', () => ({
  useToast: () => ({ error: mockToastError, success: mockToastSuccess }),
}));

import { ConfirmDialog } from '../../components/ConfirmDialog';
import { ExpenseMiniRow } from '../../components/ExpenseMiniRow';
import { Button } from '../../components/ds/Button';
import { ListRow } from '../../components/ds/ListRow';
import { StatusBanner } from '../../components/ds/StatusBanner';
import HomeScreen, { PurchaseRow } from '../../app/(app)/index';

function expense(id: string, overrides: Partial<Expense> = {}): Expense {
  return {
    id,
    receiptId: null,
    occurredOn: '2026-11-20',
    description: id,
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
    createdAt: `2026-11-20T12:00:00+01:00`,
    ...overrides,
  };
}

function group(
  id: string,
  rows: readonly Expense[],
  matching = rows,
): HistoricalPurchaseGroup {
  const first = rows[0];
  if (!first) throw new Error('fixture requires an expense');
  return {
    kind: first.receiptId ? 'receipt' : 'expense',
    groupId: id,
    occurredOn: first.occurredOn,
    representativeCreatedAt: first.createdAt,
    representativeExpenseId: first.id,
    purchase: {
      key: first.receiptId ? `receipt:${id}` : `expense:${id}`,
      receiptId: first.receiptId,
      expenses: [...rows],
    },
    matchingExpenses: matching,
  };
}

function cursorFor(group: HistoricalPurchaseGroup): HistoricalSearchCursor {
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
    expenseCount: groups.reduce((sum, item) => sum + item.purchase.expenses.length, 0),
    matchingExpenseCount: groups.reduce((sum, item) => sum + item.matchingExpenses.length, 0),
    hasMore: options.hasMore ?? false,
    nextCursor: options.nextCursor ?? null,
    source: 'server',
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function renderHome(): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<HomeScreen />);
    await flush();
  });
  return renderer;
}

async function unmount(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    renderer.unmount();
  });
}

function typeQuery(renderer: ReactTestRenderer, query: string): void {
  act(() => {
    renderer.root.findByType(TextInput).props.onChangeText(query);
  });
}

function scopeOption(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  return renderer.root.findAll(
    (node) =>
      node.props.accessibilityRole === 'radio' &&
      node.props.accessibilityLabel === label &&
      typeof node.props.onPress === 'function',
  )[0]!;
}

async function chooseHistory(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    scopeOption(renderer, 'home.searchScopeHistory').props.onPress();
    await flush();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 320));
    await flush();
  });
}

function banner(
  renderer: ReactTestRenderer,
  message: string,
): ReactTestInstance {
  return renderer.root.findAllByType(StatusBanner).find(
    (item) => item.props.message === message,
  )!;
}

function button(
  renderer: ReactTestRenderer,
  label: string,
): ReactTestInstance {
  return renderer.root.findAllByType(Button).find(
    (item) => item.props.label === label,
  )!;
}

function purchaseAction(
  renderer: ReactTestRenderer,
  label: string,
): ReactTestInstance {
  return renderer.root.findAll(
    (node) =>
      typeof node.props.onPress === 'function' &&
      node.findAllByType(Text).some((text) => text.props.children === label),
  )[0]!;
}

beforeEach(() => {
  mockProbe.mockReset();
  mockSearch.mockReset();
  mockListExpensesByMonth.mockReset();
  mockEnsureRates.mockReset();
  mockPush.mockReset();
  mockDeleteExpense.mockReset();
  mockDeleteReceipt.mockReset();
  mockListReceiptExpenseIds.mockReset();
  mockToastSuccess.mockReset();
  mockToastError.mockReset();
  mockAuth.accountGeneration = 3;
  mockHomeCurrency.value = 'EUR';
  mockListExpensesByMonth.mockResolvedValue([expense('monthly')]);
  mockProbe.mockResolvedValue({ available: true, reason: null, message: null });
  mockSearch.mockResolvedValue(page([]));
  mockEnsureRates.mockResolvedValue([]);
  mockDeleteExpense.mockResolvedValue(undefined);
  mockDeleteReceipt.mockResolvedValue(undefined);
  mockListReceiptExpenseIds.mockResolvedValue([]);
});

test('keeps monthly search as default and preserves the query on scope switch', async () => {
  mockSearch.mockResolvedValueOnce(
    page([group('old', [expense('old', { occurredOn: '2024-02-03' })])]),
  );
  const renderer = await renderHome();
  typeQuery(renderer, 'old');

  expect(mockProbe).not.toHaveBeenCalled();
  expect(scopeOption(renderer, 'home.searchScopeMonth').props.accessibilityState.checked).toBe(true);
  await chooseHistory(renderer);

  expect(renderer.root.findByType(TextInput).props.value).toBe('old');
  expect(mockSearch).toHaveBeenCalledWith(
    expect.objectContaining({ query: 'old', cursor: null }),
  );
  expect(
    renderer.root.findAllByType(Text).some((node) => node.props.children === 'February 3, 2024'),
  ).toBe(true);
  expect(renderer.root.findByType(ListRow).props.place).toBe('Market');
  await unmount(renderer);
});

test('renders a partial full-purchase amount and unavailable item honestly', async () => {
  const known = expense('known', { receiptId: 'receipt-1' });
  const unknown = expense('unknown', {
    receiptId: 'receipt-1',
    originalCurrency: 'USD',
    amountEurCents: null,
  });
  mockSearch.mockResolvedValueOnce(
    page([group('receipt-1', [known, unknown], [known])]),
  );
  const renderer = await renderHome();
  typeQuery(renderer, 'milk');
  await chooseHistory(renderer);

  const row = renderer.root.findByType(ListRow);
  expect(row.props.amount).toBe('1,00 EUR');
  expect(row.props.equivalent).toBe('home.historyAmountPartial');
  act(() => row.props.onPress());
  const itemRows = renderer.root.findAllByType(ExpenseMiniRow);
  expect(itemRows.some((item) => item.props.amountLabel === 'home.historyAmountUnavailable')).toBe(true);
  await unmount(renderer);
});

test('keeps infrastructure unavailability distinct from an empty result', async () => {
  mockProbe.mockResolvedValueOnce({
    available: false,
    reason: 'rpc-unavailable',
    message: 'missing',
  });
  const renderer = await renderHome();
  typeQuery(renderer, 'milk');
  await chooseHistory(renderer);

  const banner = renderer.root.findByType(StatusBanner);
  expect(banner.props.message).toBe('home.historyUnavailable');
  expect(
    renderer.root.findAllByType(Text).some((node) => node.props.children === 'home.searchEmptyTitle'),
  ).toBe(false);
  expect(mockSearch).not.toHaveBeenCalled();
  await unmount(renderer);
});

test('clearing search returns to monthly results and resets the scope', async () => {
  mockSearch.mockResolvedValueOnce(page([]));
  const renderer = await renderHome();
  typeQuery(renderer, 'missing');
  await chooseHistory(renderer);

  act(() => {
    renderer.root.findByType(TextInput).props.onTrailingIconPress();
  });

  expect(renderer.root.findByType(TextInput).props.value).toBe('');
  expect(renderer.root.findByType(ListRow).props.place).toBe('Market');
  expect(
    renderer.root.findAll(
      (node) => node.props.accessibilityRole === 'radio',
    ),
  ).toHaveLength(0);
  await unmount(renderer);
});

test('historical loading never falls through to a monthly zero-result count', async () => {
  const pendingProbe = deferred<HistoricalSearchAvailability>();
  mockProbe.mockReturnValueOnce(pendingProbe.promise);
  const renderer = await renderHome();
  typeQuery(renderer, 'milk');

  await act(async () => {
    scopeOption(renderer, 'home.searchScopeHistory').props.onPress();
    await flush();
  });

  expect(
    renderer.root.findAllByType(Text).some(
      (node) => node.props.children === 'home.searchResultCount:0',
    ),
  ).toBe(false);
  expect(
    renderer.root.findAllByType(Text).some(
      (node) => node.props.children === 'home.historyChecking',
    ),
  ).toBe(true);
  pendingProbe.resolve({ available: true, reason: null, message: null });
  await unmount(renderer);
});

test('historical request errors are not rendered as successful empty results', async () => {
  mockSearch.mockRejectedValueOnce(
    new HistoricalSearchError('network', 'offline'),
  );
  const renderer = await renderHome();
  typeQuery(renderer, 'milk');
  await chooseHistory(renderer);

  expect(banner(renderer, 'home.historySearchFailed')).toBeDefined();
  expect(
    renderer.root.findAllByType(Text).some(
      (node) => node.props.children === 'home.searchEmptyTitle',
    ),
  ).toBe(false);
  expect(
    renderer.root.findAllByType(Text).some(
      (node) => node.props.children === 'home.searchResultCount:0',
    ),
  ).toBe(false);
  await unmount(renderer);
});

test('missing historical projections fail closed instead of using monthly FX', async () => {
  const rowExpense = expense('missing-projection');
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <PurchaseRow
        anchorRatesLoading={false}
        displayCurrency="USD"
        expanded={false}
        historicalDisplayStatus="failure"
        historicalMode={true}
        matchingExpenses={[rowExpense]}
        onOpenExpense={jest.fn()}
        rateAt={() => 1.2}
        searchMode={true}
        unit={{
          key: `expense:${rowExpense.id}`,
          receiptId: null,
          expenses: [rowExpense],
        }}
        visibleCount={20}
      />,
    );
  });

  expect(renderer.root.findByType(ListRow).props.amount).toBe(
    'home.historyAmountUnavailable',
  );
  expect(renderer.root.findByType(ListRow).props.amountLoading).toBe(false);
  expect(renderer.root.findByType(ExpenseMiniRow).props.amountLabel).toBe(
    'home.historyAmountUnavailable',
  );
  expect(renderer.root.findByType(ExpenseMiniRow).props.amountCents).toBeUndefined();
  await unmount(renderer);
});

test('FX failure removes unresolved spinners and retry restores loading then the amount', async () => {
  mockHomeCurrency.value = 'USD';
  mockListExpensesByMonth.mockResolvedValue([
    expense('monthly-usd', {
      originalCurrency: 'USD',
      originalAmountCents: 100,
    }),
  ]);
  mockSearch.mockResolvedValueOnce(page([group('fx', [expense('fx')])]));
  mockEnsureRates.mockRejectedValueOnce(new Error('rates offline'));
  const retryRates = deferred<AnchorRate[]>();
  mockEnsureRates.mockReturnValueOnce(retryRates.promise);
  const renderer = await renderHome();
  typeQuery(renderer, 'milk');
  await chooseHistory(renderer);

  expect(renderer.root.findByType(ListRow).props.amountLoading).toBe(false);
  expect(renderer.root.findByType(ListRow).props.amount).toBe(
    'home.historyAmountUnavailable',
  );
  expect(banner(renderer, 'home.historyFxFailed')).toBeDefined();

  await act(async () => {
    banner(renderer, 'home.historyFxFailed').props.action.onPress();
    await flush();
  });
  expect(renderer.root.findByType(ListRow).props.amountLoading).toBe(true);

  await act(async () => {
    retryRates.resolve([
      { date: '2026-11-20', quote: 'USD', ratePerEur: 1.2 },
    ]);
    await flush();
  });
  expect(renderer.root.findByType(ListRow).props.amountLoading).toBe(false);
  expect(renderer.root.findByType(ListRow).props.amount).toBe('1,20 USD');
  await unmount(renderer);
});

test('resolved earlier-page amounts survive an appended-page FX failure', async () => {
  mockHomeCurrency.value = 'USD';
  mockListExpensesByMonth.mockResolvedValue([
    expense('monthly-usd', {
      originalCurrency: 'USD',
      originalAmountCents: 100,
    }),
  ]);
  const directId = '11111111-1111-4111-8111-111111111111';
  const needsRateId = '22222222-2222-4222-8222-222222222222';
  const direct = group(directId, [
    expense(directId, {
      originalCurrency: 'USD',
      originalAmountCents: 250,
      occurredOn: '2026-11-20',
    }),
  ]);
  const needsRate = group(needsRateId, [
    expense(needsRateId, { occurredOn: '2026-10-20' }),
  ]);
  const firstCursor = cursorFor(direct);
  mockSearch
    .mockResolvedValueOnce(
      page([direct], { hasMore: true, nextCursor: firstCursor }),
    )
    .mockResolvedValueOnce(page([needsRate]));
  mockEnsureRates.mockRejectedValueOnce(new Error('rates offline'));
  const renderer = await renderHome();
  typeQuery(renderer, 'market');
  await chooseHistory(renderer);

  await act(async () => {
    button(renderer, 'home.historyLoadMore').props.onPress();
    await flush();
  });
  await act(async () => {
    await flush();
  });

  expect(
    renderer.root.findAllByType(StatusBanner).map((item) => item.props.message),
  ).toEqual(['home.historyFxFailed']);
  const rows = renderer.root.findAllByType(ListRow);
  expect(rows.map((row) => row.props.amount)).toEqual([
    '2,50 USD',
    'home.historyAmountUnavailable',
  ]);
  expect(rows.every((row) => row.props.amountLoading === false)).toBe(true);
  expect(banner(renderer, 'home.historyFxFailed')).toBeDefined();
  await unmount(renderer);
});

test('pagination conflict offers a functional full refresh', async () => {
  const firstId = '11111111-1111-4111-8111-111111111111';
  const freshId = '22222222-2222-4222-8222-222222222222';
  const first = group(firstId, [expense(firstId)]);
  const changed = group(firstId, [
    expense(firstId, { description: 'changed' }),
  ]);
  const refreshed = group(freshId, [expense(freshId)]);
  const firstCursor = cursorFor(first);
  mockSearch
    .mockResolvedValueOnce(
      page([first], { hasMore: true, nextCursor: firstCursor }),
    )
    .mockResolvedValueOnce(page([changed]))
    .mockResolvedValueOnce(page([refreshed]));
  const renderer = await renderHome();
  typeQuery(renderer, 'market');
  await chooseHistory(renderer);

  await act(async () => {
    button(renderer, 'home.historyLoadMore').props.onPress();
    await flush();
  });
  const recovery = banner(
    renderer,
    'home.historyPaginationRefreshRequired',
  );
  expect(recovery.props.action.label).toBe('home.historyRefreshResults');

  await act(async () => {
    recovery.props.action.onPress();
    await flush();
  });
  await act(async () => {
    await flush();
  });
  expect(mockSearch).toHaveBeenCalledTimes(3);
  expect(mockSearch.mock.calls[2]?.[0].cursor).toBeNull();
  expect(renderer.root.findByType(ListRow).props.place).toBe('Market');
  await unmount(renderer);
});

test('transient pagination failure retries the same continuation cursor', async () => {
  const firstId = '11111111-1111-4111-8111-111111111111';
  const secondId = '22222222-2222-4222-8222-222222222222';
  const first = group(firstId, [expense(firstId)]);
  const second = group(secondId, [
    expense(secondId, { occurredOn: '2026-10-20' }),
  ]);
  const firstCursor = cursorFor(first);
  mockSearch
    .mockResolvedValueOnce(
      page([first], { hasMore: true, nextCursor: firstCursor }),
    )
    .mockRejectedValueOnce(new HistoricalSearchError('network', 'offline'))
    .mockResolvedValueOnce(page([second]));
  const renderer = await renderHome();
  typeQuery(renderer, 'market');
  await chooseHistory(renderer);

  await act(async () => {
    button(renderer, 'home.historyLoadMore').props.onPress();
    await flush();
  });
  const recovery = banner(renderer, 'home.historyPaginationFailed');
  expect(recovery.props.action.label).toBe('home.retry');
  await act(async () => {
    recovery.props.action.onPress();
    await flush();
  });
  await act(async () => {
    await flush();
  });
  expect(mockSearch.mock.calls[1]?.[0].cursor).toEqual(firstCursor);
  expect(mockSearch.mock.calls[2]?.[0].cursor).toEqual(firstCursor);
  expect(
    renderer.root.findAllByType(StatusBanner).map((item) => item.props.message),
  ).toEqual([]);
  expect(renderer.root.findAllByType(ListRow)).toHaveLength(2);
  await unmount(renderer);
});

test('missing infrastructure hides retained pages and exposes no inert pagination retry', async () => {
  const firstId = '11111111-1111-4111-8111-111111111111';
  const first = group(firstId, [expense(firstId)]);
  const firstCursor = cursorFor(first);
  mockSearch
    .mockResolvedValueOnce(
      page([first], { hasMore: true, nextCursor: firstCursor }),
    )
    .mockRejectedValueOnce(
      new HistoricalSearchError('rpc-unavailable', 'missing'),
    );
  const renderer = await renderHome();
  typeQuery(renderer, 'market');
  await chooseHistory(renderer);

  await act(async () => {
    button(renderer, 'home.historyLoadMore').props.onPress();
    await flush();
  });

  expect(banner(renderer, 'home.historyUnavailable')).toBeDefined();
  expect(
    renderer.root.findAllByType(StatusBanner).some(
      (item) => item.props.message === 'home.historyPaginationFailed',
    ),
  ).toBe(false);
  expect(renderer.root.findAllByType(ListRow)).toHaveLength(0);
  await unmount(renderer);
});

test('scope change during deferred deletion does not revive the obsolete historical query', async () => {
  const firstDelete = deferred<void>();
  const one = expense('one', { receiptId: 'receipt-1' });
  const two = expense('two', { receiptId: 'receipt-1' });
  mockSearch.mockResolvedValueOnce(
    page([group('receipt-1', [one, two], [one])]),
  );
  mockListReceiptExpenseIds.mockResolvedValueOnce(['one', 'two']);
  mockDeleteExpense
    .mockReturnValueOnce(firstDelete.promise)
    .mockResolvedValue(undefined);
  const renderer = await renderHome();
  typeQuery(renderer, 'one');
  await chooseHistory(renderer);
  act(() => renderer.root.findByType(ListRow).props.onPress());
  act(() => purchaseAction(renderer, 'home.deletePurchase').props.onPress());
  act(() => renderer.root.findByType(ConfirmDialog).props.onConfirm());
  await act(async () => {
    await flush();
  });
  expect(mockDeleteExpense).toHaveBeenCalledTimes(1);

  act(() => scopeOption(renderer, 'home.searchScopeMonth').props.onPress());
  await act(async () => {
    firstDelete.resolve();
    await flush();
  });
  expect(mockSearch).toHaveBeenCalledTimes(1);
  await unmount(renderer);
});

test('account-generation change during mutation cannot refresh or notify the old owner', async () => {
  const firstDelete = deferred<void>();
  const one = expense('one', { receiptId: 'receipt-1' });
  const two = expense('two', { receiptId: 'receipt-1' });
  mockSearch.mockResolvedValueOnce(
    page([group('receipt-1', [one, two], [one])]),
  );
  mockListReceiptExpenseIds.mockResolvedValueOnce(['one', 'two']);
  mockDeleteExpense
    .mockReturnValueOnce(firstDelete.promise)
    .mockResolvedValue(undefined);
  const renderer = await renderHome();
  typeQuery(renderer, 'one');
  await chooseHistory(renderer);
  act(() => renderer.root.findByType(ListRow).props.onPress());
  act(() => purchaseAction(renderer, 'home.deletePurchase').props.onPress());
  act(() => renderer.root.findByType(ConfirmDialog).props.onConfirm());
  await act(async () => {
    await flush();
  });

  await act(async () => {
    mockAuth.accountGeneration = 4;
    renderer.update(<HomeScreen />);
    await flush();
  });
  await act(async () => {
    firstDelete.resolve();
    await flush();
  });
  expect(mockSearch).toHaveBeenCalledTimes(1);
  expect(mockToastSuccess).not.toHaveBeenCalled();
  await unmount(renderer);
});

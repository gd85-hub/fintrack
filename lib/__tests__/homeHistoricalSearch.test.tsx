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
  HistoricalSearchPage,
  HistoricalSearchRequest,
} from '../db/historicalSearch';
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
const mockHomeCurrency = { value: 'EUR' };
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
  deleteExpense: jest.fn(async () => undefined),
  deleteReceipt: jest.fn(async () => undefined),
  listReceiptExpenseIds: jest.fn(async () => []),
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
  ConfirmDialog: () => null,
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
  useAuth: () => ({
    accountGeneration: 3,
    user: { id: '11111111-1111-4111-8111-111111111111' },
  }),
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
  useToast: () => ({ error: jest.fn(), success: jest.fn() }),
}));

import { ExpenseMiniRow } from '../../components/ExpenseMiniRow';
import { ListRow } from '../../components/ds/ListRow';
import { StatusBanner } from '../../components/ds/StatusBanner';
import HomeScreen from '../../app/(app)/index';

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

function page(groups: readonly HistoricalPurchaseGroup[]): HistoricalSearchPage {
  return {
    groups,
    purchaseCount: groups.length,
    expenseCount: groups.reduce((sum, item) => sum + item.purchase.expenses.length, 0),
    matchingExpenseCount: groups.reduce((sum, item) => sum + item.matchingExpenses.length, 0),
    hasMore: false,
    nextCursor: null,
    source: 'server',
  };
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

beforeEach(() => {
  mockProbe.mockReset();
  mockSearch.mockReset();
  mockListExpensesByMonth.mockReset();
  mockEnsureRates.mockReset();
  mockPush.mockReset();
  mockHomeCurrency.value = 'EUR';
  mockListExpensesByMonth.mockResolvedValue([expense('monthly')]);
  mockProbe.mockResolvedValue({ available: true, reason: null, message: null });
  mockSearch.mockResolvedValue(page([]));
  mockEnsureRates.mockResolvedValue([]);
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

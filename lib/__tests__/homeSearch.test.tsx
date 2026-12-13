import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import { Text, TextInput } from 'react-native';
import {
  act,
  create,
  type ReactTestInstance,
  type ReactTestRenderer,
} from 'react-test-renderer';

import { ConfirmDialog } from '../../components/ConfirmDialog';
import { MonthPicker } from '../../components/MonthPicker';
import { ExpenseMiniRow } from '../../components/ExpenseMiniRow';
import { ListRow } from '../../components/ds/ListRow';
import { SearchField } from '../../components/ds/SearchField';
import { StatusBanner } from '../../components/ds/StatusBanner';
import type { Expense } from '../db';

jest.setTimeout(30_000);

const mockPush = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
const mockParams: { month?: string } = { month: '2026-11' };
const mockAuth: { user: { id: string } | null } = {
  user: { id: 'user-1' },
};
const mockHomeCurrency = { value: 'EUR' };
const mockSecondaryCurrency = { value: null as string | null };

type FocusCallback = () => void | (() => void);
const mockFocusState: {
  callback: FocusCallback | null;
  cleanup: void | (() => void);
} = { callback: null, cleanup: undefined };

jest.mock('react-native/Libraries/Lists/FlatList', () => {
  const React = require('react');

  function MockFlatList(props: {
    data: readonly unknown[];
    ItemSeparatorComponent?: React.ComponentType;
    ListEmptyComponent?: React.ReactNode;
    ListHeaderComponent?: React.ReactNode;
    renderItem: (input: { item: unknown; index: number }) => React.ReactNode;
  }) {
    const children: React.ReactNode[] = [];
    if (props.ListHeaderComponent) {
      children.push(props.ListHeaderComponent);
    }
    if (props.data.length === 0 && props.ListEmptyComponent) {
      children.push(props.ListEmptyComponent);
    }
    props.data.forEach((item, index) => {
      if (index > 0 && props.ItemSeparatorComponent) {
        children.push(
          React.createElement(props.ItemSeparatorComponent, {
            key: `separator-${index}`,
          }),
        );
      }
      children.push(
        React.createElement(
          React.Fragment,
          { key: `item-${index}` },
          props.renderItem({ item, index }),
        ),
      );
    });
    return React.createElement('FlatListMock', null, children);
  }

  return { __esModule: true, default: MockFlatList };
});

jest.mock('expo-router', () => {
  const React = require('react');
  return {
    useFocusEffect: (callback: FocusCallback) => {
      React.useEffect(() => {
        mockFocusState.callback = callback;
        const cleanup = callback();
        mockFocusState.cleanup = cleanup;
        return () => {
          cleanup?.();
          if (mockFocusState.callback === callback) {
            mockFocusState.callback = null;
            mockFocusState.cleanup = undefined;
          }
        };
      }, [callback]);
    },
    useLocalSearchParams: () => mockParams,
    useRouter: () => ({ push: mockPush }),
  };
});

jest.mock('@expo/vector-icons/Feather', () => {
  const React = require('react');
  const ReactNative = require('react-native');
  return {
    __esModule: true,
    default: (props: { name: string }) =>
      React.createElement(ReactNative.Text, null, props.name),
  };
});

jest.mock('../../components/MonthPicker', () => {
  function MonthPicker() {
    return null;
  }
  return { MonthPicker };
});

jest.mock('../../components/ConfirmDialog', () => {
  function ConfirmDialog() {
    return null;
  }
  return { ConfirmDialog };
});

jest.mock('../../components/ds/SearchField', () => {
  const React = require('react');
  const ReactNative = require('react-native');
  function SearchField(props: Record<string, unknown>) {
    return React.createElement(ReactNative.TextInput, props);
  }
  return { SearchField };
});

jest.mock('../../components/ds/ListRow', () => {
  const React = require('react');
  function ListRow(props: Record<string, unknown>) {
    return React.createElement('ListRowMock', props);
  }
  return { ListRow };
});

jest.mock('../../components/ExpenseMiniRow', () => {
  const React = require('react');
  function ExpenseMiniRow(props: Record<string, unknown>) {
    return React.createElement('ExpenseMiniRowMock', props);
  }
  return { ExpenseMiniRow };
});

jest.mock('../../components/ds/Button', () => {
  const React = require('react');
  function Button(props: Record<string, unknown>) {
    return React.createElement('ButtonMock', props);
  }
  return { Button };
});

jest.mock('../../components/ds/StatusBanner', () => {
  const React = require('react');
  function StatusBanner(props: Record<string, unknown>) {
    return React.createElement('StatusBannerMock', props);
  }
  return { StatusBanner };
});

// This suite characterizes the month-local SEARCH-01 search, so it pins the
// deployment gate off instead of reading the shipped value: the gate-disabled
// assertions below must keep describing the disabled state after the flag is
// flipped on for release.
jest.mock('../features', () => ({
  ANCHOR_DISPLAY: true,
  HISTORICAL_SEARCH_UI: false,
  PASSWORD_RESET_UI: false,
}));

const mockT = (key: string) => key;
jest.mock('../../contexts/LanguageContext', () => ({
  useLanguage: () => ({ locale: 'en', t: mockT }),
}));

jest.mock('../../contexts/ThemeContext', () => ({
  useColors: () => require('../theme').theme.color,
}));

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ accountGeneration: 0, user: mockAuth.user }),
}));

jest.mock('../../contexts/HomeCurrencyContext', () => ({
  useHomeCurrency: () => ({
    homeCurrency: mockHomeCurrency.value,
    loading: false,
  }),
}));

jest.mock('../../contexts/SecondaryCurrencyContext', () => ({
  useSecondaryCurrency: () => ({
    secondaryCurrency: mockSecondaryCurrency.value,
  }),
}));

jest.mock('../../contexts/ToastContext', () => ({
  useToast: () => ({ error: mockToastError, success: mockToastSuccess }),
}));

let mockLoadedRows: Expense[] = [];
const mockListExpensesByMonth =
  jest.fn<(month: string) => Promise<Expense[]>>();
const mockDeleteExpense = jest.fn<(id: string) => Promise<void>>();
const mockDeleteReceipt =
  jest.fn<(id: string, expectedUserId?: string) => Promise<void>>();
const mockListReceiptExpenseIds =
  jest.fn<(receiptId: string, expectedUserId?: string) => Promise<string[]>>();

jest.mock('../db', () => ({
  deleteExpense: (id: string) => mockDeleteExpense(id),
  deleteReceipt: (id: string, expectedUserId?: string) =>
    mockDeleteReceipt(id, expectedUserId),
  listReceiptExpenseIds: (id: string, expectedUserId?: string) =>
    mockListReceiptExpenseIds(id, expectedUserId),
  listExpensesByMonth: (month: string) => {
    const result = mockListExpensesByMonth(month);
    // Record the loaded dataset so the default membership mock can derive a
    // receipt's full persisted set the way the real data layer would, without
    // altering the promise the component awaits.
    void Promise.resolve(result).then(
      (rows) => {
        mockLoadedRows = rows;
      },
      () => {},
    );
    return result;
  },
}));

jest.mock('../supabase', () => ({
  supabase: {
    auth: { getUser: jest.fn() },
    from: jest.fn(),
    functions: { invoke: jest.fn() },
    rpc: jest.fn(),
  },
}));

const mockEnsureAnchorRatesForRange =
  jest.fn<(currency: string, dates: readonly string[]) => Promise<unknown[]>>();
jest.mock('../anchorRates', () => {
  return {
    ensureAnchorRatesForRange: (
      currency: string,
      dates: readonly string[],
    ) => mockEnsureAnchorRatesForRange(currency, dates),
    pickRateOnOrBefore: (
      rows: { date: string; quote: string; ratePerEur: number }[],
      quote: string,
      date: string,
    ) =>
      rows.find(
        (row) => row.quote === quote && row.date <= date,
      ) ?? null,
  };
});

import HomeScreen from '../../app/(app)/index';

function expense(
  id: string,
  overrides: Partial<Expense> = {},
): Expense {
  return {
    id,
    receiptId: null,
    occurredOn: '2026-11-20',
    description: id,
    rawName: null,
    categoryId: 'category-1',
    categoryEmoji: '🛒',
    categoryName: 'Groceries',
    categorySlug: 'groceries',
    merchantId: null,
    merchantName: null,
    merchantLabel: null,
    originalAmountCents: 100,
    originalCurrency: 'EUR',
    amountRsdCents: 11_700,
    amountUsdCents: 108,
    amountEurCents: 100,
    fxRateDate: '2026-11-20',
    note: '',
    createdAt: `2026-11-20T12:00:${id.length.toString().padStart(2, '0')}+01:00`,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

async function renderHome(rows: Expense[]): Promise<ReactTestRenderer> {
  mockListExpensesByMonth.mockResolvedValue(rows);
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<HomeScreen />);
  });
  return renderer;
}

async function unmount(renderer: ReactTestRenderer) {
  await act(async () => {
    renderer.unmount();
  });
}

function searchField(renderer: ReactTestRenderer) {
  return renderer.root.findByType(SearchField);
}

function typeQuery(renderer: ReactTestRenderer, query: string) {
  act(() => {
    searchField(renderer).props.onChangeText(query);
  });
}

function listRows(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByType(ListRow);
}

function rowPlaces(renderer: ReactTestRenderer): string[] {
  return listRows(renderer).map((row) => String(row.props.place));
}

function miniRowDescriptions(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType(ExpenseMiniRow)
    .map((row) => String(row.props.description));
}

function hasText(renderer: ReactTestRenderer, value: string): boolean {
  return renderer.root.findAll(
    (node) => node.type === Text && node.props.children === value,
  ).length > 0;
}

function needsReviewToggle(renderer: ReactTestRenderer) {
  return renderer.root.findAll((node) =>
    typeof node.props.onPress === 'function' &&
    typeof node.props.accessibilityState?.selected === 'boolean',
  )[0];
}

function dayToggle(renderer: ReactTestRenderer) {
  return renderer.root.findAll((node) =>
    typeof node.props.onPress === 'function' &&
    typeof node.props.accessibilityState?.expanded === 'boolean',
  )[0];
}

function purchaseAction(renderer: ReactTestRenderer, label: string) {
  return renderer.root.findAll((node) =>
    typeof node.props.onPress === 'function' &&
    node.findAll(
      (child) => child.type === Text && child.props.children === label,
    ).length > 0,
  )[0];
}

function renderedText(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map(renderedText).join('');
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return String(value);
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    'props' in value
  ) {
    const props = (value as { props?: { children?: unknown } }).props;
    return renderedText(props?.children);
  }
  return '';
}

function heroAmount(renderer: ReactTestRenderer): string {
  const children = renderer.root.find(
    (node) => node.type === Text && node.props.adjustsFontSizeToFit === true,
  ).props.children as unknown;
  return renderedText(children);
}

async function refocus() {
  await act(async () => {
    mockFocusState.cleanup?.();
    mockFocusState.cleanup = mockFocusState.callback?.();
  });
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockPush.mockReset();
  mockToastSuccess.mockReset();
  mockToastError.mockReset();
  mockListExpensesByMonth.mockReset();
  mockDeleteExpense.mockReset();
  mockDeleteExpense.mockResolvedValue(undefined);
  mockDeleteReceipt.mockReset();
  mockDeleteReceipt.mockResolvedValue(undefined);
  mockLoadedRows = [];
  mockListReceiptExpenseIds.mockReset();
  // By default a receipt's complete membership equals the loaded dataset's rows
  // for that receipt, mirroring a single-month, fully loaded, unfiltered feed.
  mockListReceiptExpenseIds.mockImplementation(async (receiptId: string) =>
    mockLoadedRows
      .filter((row) => row.receiptId === receiptId)
      .map((row) => row.id),
  );
  mockEnsureAnchorRatesForRange.mockReset();
  mockEnsureAnchorRatesForRange.mockResolvedValue([]);
  mockParams.month = '2026-11';
  mockAuth.user = { id: 'user-1' };
  mockHomeCurrency.value = 'EUR';
  mockSecondaryCurrency.value = null;
  mockFocusState.callback = null;
  mockFocusState.cleanup = undefined;
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Home local expense search', () => {
  test('empty query preserves the ordinary feed and search input is configured', async () => {
    const rows = [
      expense('Milk', { merchantName: 'Lidl' }),
      expense('Bread', { merchantName: 'Maxi' }),
    ];
    const renderer = await renderHome(rows);

    expect(rowPlaces(renderer)).toEqual(['Lidl', 'Maxi']);
    const field = searchField(renderer);
    expect(field.props.value).toBe('');
    expect(field.props.autoFocus).toBe(false);
    expect(field.props.autoCorrect).toBe(false);
    expect(field.props.autoCapitalize).toBe('none');
    expect(field.props.placeholder).toBe('home.searchPlaceholder');
    expect(field.props.accessibilityLabel).toBe('home.searchA11y');
    expect(field.props.trailingIcon).toBeUndefined();

    await unmount(renderer);
  });

  test('keeps the all-history scope hidden while its deployment gate is disabled', async () => {
    const renderer = await renderHome([expense('monthly')]);

    typeQuery(renderer, 'monthly');

    expect(
      renderer.root.findAll(
        (node) => node.props.accessibilityRole === 'radio',
      ),
    ).toHaveLength(0);
    expect(rowPlaces(renderer)).toEqual(['monthly']);
    await unmount(renderer);
  });

  test('query filters through the purchase model and keeps the complete amount', async () => {
    const rows = [
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        originalAmountCents: 150,
        amountEurCents: 150,
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        originalAmountCents: 200,
        amountEurCents: 200,
        receiptId: 'receipt-a',
      }),
      expense('taxi', { description: 'Taxi', merchantName: 'Taxi' }),
    ];
    const renderer = await renderHome(rows);

    typeQuery(renderer, 'milk');

    expect(rowPlaces(renderer)).toEqual(['Lidl']);
    // The header keeps the complete purchase amount; the category shows the
    // matching count relative to the full recorded purchase size.
    expect(listRows(renderer)[0]?.props.amount).toBe('3,50 EUR');
    expect(listRows(renderer)[0]?.props.category).toBe('home.searchMatchCount');
    expect(hasText(renderer, 'home.searchResultCount')).toBe(true);
    // The matching position is visible immediately, without expanding the row.
    expect(renderer.root.findAllByType(ExpenseMiniRow)).toHaveLength(1);

    await unmount(renderer);
  });

  test('clear icon restores the ordinary feed without reloading expenses', async () => {
    const renderer = await renderHome([
      expense('Milk', { merchantName: 'Lidl' }),
      expense('Bread', { merchantName: 'Maxi' }),
    ]);
    typeQuery(renderer, 'milk');
    expect(rowPlaces(renderer)).toEqual(['Lidl']);
    const loadsBeforeClear = mockListExpensesByMonth.mock.calls.length;

    act(() => {
      searchField(renderer).props.onTrailingIconPress();
    });

    expect(searchField(renderer).props.value).toBe('');
    expect(rowPlaces(renderer)).toEqual(['Lidl', 'Maxi']);
    expect(mockListExpensesByMonth).toHaveBeenCalledTimes(loadsBeforeClear);

    await unmount(renderer);
  });

  test('a non-EUR month total needs anchor FX and survives typing and clearing', async () => {
    // Home currency differs from the EUR anchor, so the month total requires
    // historical anchor conversion rather than a stored column.
    mockHomeCurrency.value = 'RSD';
    mockEnsureAnchorRatesForRange.mockResolvedValue([
      { date: '2026-11-20', quote: 'RSD', ratePerEur: 117 },
    ]);
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        originalCurrency: 'EUR',
        originalAmountCents: 1_000,
        amountEurCents: 1_000,
        occurredOn: '2026-11-20',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Maxi',
        originalCurrency: 'EUR',
        originalAmountCents: 2_000,
        amountEurCents: 2_000,
        occurredOn: '2026-11-20',
      }),
    ]);

    // Anchor conversion actually happened for the non-EUR total before searching.
    expect(mockEnsureAnchorRatesForRange).toHaveBeenCalledWith(
      'RSD',
      expect.arrayContaining(['2026-11-20']),
    );
    const summaryBefore = heroAmount(renderer);
    expect(summaryBefore).not.toBe('');
    const loadsBefore = mockListExpensesByMonth.mock.calls.length;
    const fxLoadsBefore = mockEnsureAnchorRatesForRange.mock.calls.length;
    expect(fxLoadsBefore).toBeGreaterThan(0);

    typeQuery(renderer, 'milk');
    typeQuery(renderer, 'mil');
    typeQuery(renderer, 'maxi');
    act(() => {
      searchField(renderer).props.onTrailingIconPress();
    });

    // The converted monthly total is unchanged and no extra FX/expense requests
    // were triggered by typing or clearing the query.
    expect(heroAmount(renderer)).toEqual(summaryBefore);
    expect(mockListExpensesByMonth).toHaveBeenCalledTimes(loadsBefore);
    expect(mockEnsureAnchorRatesForRange).toHaveBeenCalledTimes(fxLoadsBefore);

    await unmount(renderer);
  });

  test('search bypasses Needs review and clearing restores its selection', async () => {
    const renderer = await renderHome([
      expense('review', {
        categorySlug: 'uncategorized',
        merchantName: 'Review merchant',
      }),
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
      }),
    ]);
    const toggle = needsReviewToggle(renderer);
    expect(toggle).toBeDefined();
    act(() => {
      toggle?.props.onPress();
    });
    expect(rowPlaces(renderer)).toEqual(['Review merchant']);

    typeQuery(renderer, 'milk');
    expect(rowPlaces(renderer)).toEqual(['Lidl']);
    expect(hasText(renderer, 'home.searchAllExpensesHint')).toBe(true);

    act(() => {
      searchField(renderer).props.onTrailingIconPress();
    });
    expect(rowPlaces(renderer)).toEqual(['Review merchant']);
    expect(needsReviewToggle(renderer)?.props.accessibilityState.selected).toBe(
      true,
    );

    await unmount(renderer);
  });

  test('ordinary collapsed and expanded state is preserved across search', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        receiptId: 'receipt-a',
      }),
    ]);

    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    expect(renderer.root.findAllByType(ExpenseMiniRow).length).toBe(2);

    const header = dayToggle(renderer);
    act(() => {
      header?.props.onPress();
    });
    expect(listRows(renderer)).toHaveLength(0);

    typeQuery(renderer, 'milk');
    // Search shows the matching position by default (independent of the ordinary
    // expansion state above): one match, not the two ordinary collapsed items.
    expect(listRows(renderer)).toHaveLength(1);
    expect(renderer.root.findAllByType(ExpenseMiniRow)).toHaveLength(1);

    act(() => {
      searchField(renderer).props.onTrailingIconPress();
    });
    expect(listRows(renderer)).toHaveLength(0);

    act(() => {
      dayToggle(renderer)?.props.onPress();
    });
    expect(renderer.root.findAllByType(ExpenseMiniRow).length).toBe(2);

    await unmount(renderer);
  });

  test('no-results, empty-month, loading and error states remain distinct', async () => {
    const renderer = await renderHome([expense('Milk')]);
    typeQuery(renderer, 'coffee');
    expect(hasText(renderer, 'home.searchEmptyTitle')).toBe(true);
    expect(hasText(renderer, 'home.emptyTitle')).toBe(false);

    mockListExpensesByMonth.mockResolvedValue([]);
    await refocus();
    expect(hasText(renderer, 'home.emptyTitle')).toBe(true);
    expect(hasText(renderer, 'home.searchEmptyTitle')).toBe(false);

    const pending = deferred<Expense[]>();
    mockListExpensesByMonth.mockReturnValue(pending.promise);
    await refocus();
    expect(hasText(renderer, 'home.searchEmptyTitle')).toBe(false);
    expect(renderer.root.findAllByType(StatusBanner)).toHaveLength(0);
    await act(async () => {
      pending.reject(new Error('offline'));
    });
    expect(renderer.root.findAllByType(StatusBanner)).toHaveLength(1);
    expect(hasText(renderer, 'home.searchEmptyTitle')).toBe(false);

    await unmount(renderer);
  });

  test('month change preserves query and never shows the previous month dataset', async () => {
    const renderer = await renderHome([
      expense('november', { description: 'Milk November' }),
    ]);
    typeQuery(renderer, 'milk');
    expect(rowPlaces(renderer)).toEqual(['Milk November']);

    const october = deferred<Expense[]>();
    mockListExpensesByMonth.mockReturnValue(october.promise);
    await act(async () => {
      renderer.root.findByType(MonthPicker).props.onSelect('2026-10');
    });

    expect(searchField(renderer).props.value).toBe('milk');
    expect(listRows(renderer)).toHaveLength(0);

    await act(async () => {
      october.resolve([
        expense('october', {
          description: 'Milk October',
          occurredOn: '2026-10-10',
        }),
      ]);
    });
    expect(rowPlaces(renderer)).toEqual(['Milk October']);

    await unmount(renderer);
  });

  test('a later month request wins over an outdated response', async () => {
    const renderer = await renderHome([expense('november')]);
    const october = deferred<Expense[]>();
    const september = deferred<Expense[]>();
    mockListExpensesByMonth
      .mockReturnValueOnce(october.promise)
      .mockReturnValueOnce(september.promise);

    await act(async () => {
      renderer.root.findByType(MonthPicker).props.onSelect('2026-10');
    });
    await act(async () => {
      renderer.root.findByType(MonthPicker).props.onSelect('2026-09');
    });
    await act(async () => {
      september.resolve([
        expense('september', {
          occurredOn: '2026-09-10',
          merchantName: 'September',
        }),
      ]);
    });
    expect(rowPlaces(renderer)).toEqual(['September']);

    await act(async () => {
      october.resolve([
        expense('october', {
          occurredOn: '2026-10-10',
          merchantName: 'October stale',
        }),
      ]);
    });
    expect(rowPlaces(renderer)).toEqual(['September']);

    await unmount(renderer);
  });

  test('account change resets query and cannot expose the previous account dataset', async () => {
    mockListExpensesByMonth.mockImplementation(async () =>
      mockAuth.user?.id === 'user-1'
        ? [expense('private', { merchantName: 'First account' })]
        : [expense('new', { merchantName: 'Second account' })],
    );
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<HomeScreen />);
    });
    typeQuery(renderer, 'first');
    expect(rowPlaces(renderer)).toEqual(['First account']);

    mockAuth.user = { id: 'user-2' };
    await act(async () => {
      renderer.update(<HomeScreen />);
    });

    expect(searchField(renderer).props.value).toBe('');
    expect(rowPlaces(renderer)).toEqual(['Second account']);
    expect(rowPlaces(renderer)).not.toContain('First account');

    await unmount(renderer);
  });

  test('editing and refocus refresh search results while preserving the query', async () => {
    const initial = [
      expense('milk', {
        description: 'Milk',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        receiptId: 'receipt-a',
      }),
    ];
    const renderer = await renderHome(initial);
    typeQuery(renderer, 'milk');
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.editPurchase')?.props.onPress();
    });
    expect(mockPush).toHaveBeenCalledWith(
      '/(app)/receipt/review?receiptId=receipt-a',
    );

    mockListExpensesByMonth.mockResolvedValue([
      expense('bread', { description: 'Bread', receiptId: 'receipt-a' }),
    ]);
    await refocus();

    expect(searchField(renderer).props.value).toBe('milk');
    expect(listRows(renderer)).toHaveLength(0);
    expect(hasText(renderer, 'home.searchEmptyTitle')).toBe(true);

    await unmount(renderer);
  });

  test('delete action keeps complete purchase identity', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        receiptId: 'receipt-a',
      }),
    ]);
    typeQuery(renderer, 'milk');
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.deletePurchase')?.props.onPress();
    });

    const dialog = renderer.root.findByType(ConfirmDialog);
    expect(dialog.props.visible).toBe(true);
    expect(dialog.props.title).toBe('home.confirmDeleteTitle');

    await unmount(renderer);
  });

  test('a post-delete refresh from the old month cannot replace a newer month', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        receiptId: 'receipt-a',
      }),
    ]);
    typeQuery(renderer, 'milk');
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.deletePurchase')?.props.onPress();
    });

    const staleRefresh = deferred<Expense[]>();
    mockListExpensesByMonth.mockReturnValueOnce(staleRefresh.promise);
    await act(async () => {
      renderer.root.findByType(ConfirmDialog).props.onConfirm();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mockListExpensesByMonth).toHaveBeenCalledTimes(2);

    mockListExpensesByMonth.mockResolvedValue([
      expense('october', {
        description: 'Milk October',
        merchantName: 'October current',
        occurredOn: '2026-10-10',
      }),
    ]);
    await act(async () => {
      renderer.root.findByType(MonthPicker).props.onSelect('2026-10');
    });
    expect(rowPlaces(renderer)).toEqual(['October current']);

    await act(async () => {
      staleRefresh.resolve([
        expense('stale', { merchantName: 'November stale' }),
      ]);
    });
    expect(rowPlaces(renderer)).toEqual(['October current']);

    await unmount(renderer);
  });

  test('the controlled input instance survives query updates', async () => {
    const renderer = await renderHome([expense('Milk')]);
    const inputBefore = renderer.root.findByType(TextInput);

    typeQuery(renderer, 'm');
    typeQuery(renderer, 'mi');

    expect(renderer.root.findByType(TextInput)).toBe(inputBefore);
    await unmount(renderer);
  });

  test('a deletion completing after a month change refreshes the current month, not the old one', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);

    // Expand the purchase and begin deleting it; hold the first delete pending.
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.deletePurchase')?.props.onPress();
    });
    const firstDelete = deferred<void>();
    mockDeleteExpense.mockReturnValueOnce(firstDelete.promise);
    await act(async () => {
      renderer.root.findByType(ConfirmDialog).props.onConfirm();
    });

    // The user switches to October while the deletion is still pending, so a new
    // month load begins.
    const octoberFocus = deferred<Expense[]>();
    const octoberRefresh = deferred<Expense[]>();
    mockListExpensesByMonth
      .mockReturnValueOnce(octoberFocus.promise)
      .mockReturnValueOnce(octoberRefresh.promise);
    await act(async () => {
      renderer.root.findByType(MonthPicker).props.onSelect('2026-10');
    });

    // The obsolete November deletion now completes and triggers its refresh.
    await act(async () => {
      firstDelete.resolve();
    });
    // The stale October focus response loses to the delete-triggered refresh.
    await act(async () => {
      octoberFocus.resolve([
        expense('focus', {
          occurredOn: '2026-10-05',
          merchantName: 'October focus stale',
        }),
      ]);
    });
    await act(async () => {
      octoberRefresh.resolve([
        expense('october', {
          occurredOn: '2026-10-10',
          merchantName: 'October current',
        }),
      ]);
    });

    // Loading settled on the winning request with the correct dataset — not stuck.
    expect(rowPlaces(renderer)).toEqual(['October current']);
    // The complete November purchase was still deleted.
    expect(mockDeleteExpense).toHaveBeenCalledWith('milk');
    expect(mockDeleteExpense).toHaveBeenCalledWith('bread');
    expect(mockDeleteReceipt).toHaveBeenCalledWith('receipt-a', 'user-1');

    await unmount(renderer);
  });

  test('a post-delete refresh wins over an overlapping same-month focus refresh', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.deletePurchase')?.props.onPress();
    });
    const firstDelete = deferred<void>();
    mockDeleteExpense.mockReturnValueOnce(firstDelete.promise);
    await act(async () => {
      renderer.root.findByType(ConfirmDialog).props.onConfirm();
    });

    // A same-month focus refresh starts while the deletion is pending.
    const focusRefresh = deferred<Expense[]>();
    const deleteRefresh = deferred<Expense[]>();
    mockListExpensesByMonth
      .mockReturnValueOnce(focusRefresh.promise)
      .mockReturnValueOnce(deleteRefresh.promise);
    await refocus();

    // The deletion completes and triggers its own refresh of the same month.
    await act(async () => {
      firstDelete.resolve();
    });
    // The earlier focus refresh resolves first but is superseded.
    await act(async () => {
      focusRefresh.resolve([
        expense('stale', { merchantName: 'Stale focus' }),
      ]);
    });
    await act(async () => {
      deleteRefresh.resolve([
        expense('fresh', { merchantName: 'Fresh after delete' }),
      ]);
    });

    expect(rowPlaces(renderer)).toEqual(['Fresh after delete']);

    await unmount(renderer);
  });

  test('a successful deletion removes the purchase from active search', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('coffee', { description: 'Coffee', merchantName: 'Cafe' }),
    ]);
    typeQuery(renderer, 'lidl');
    expect(rowPlaces(renderer)).toEqual(['Lidl']);

    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.deletePurchase')?.props.onPress();
    });
    // After deletion the month reloads without the Lidl purchase.
    mockListExpensesByMonth.mockResolvedValue([
      expense('coffee', { description: 'Coffee', merchantName: 'Cafe' }),
    ]);
    await act(async () => {
      renderer.root.findByType(ConfirmDialog).props.onConfirm();
    });

    // The query is still active and the deleted purchase is gone from results.
    expect(searchField(renderer).props.value).toBe('lidl');
    expect(rowPlaces(renderer)).toEqual([]);
    expect(hasText(renderer, 'home.searchEmptyTitle')).toBe(true);

    await unmount(renderer);
  });

  test('deleting a searched purchase deletes all its expenses and its receipt', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);
    // The query matches only "milk", but the purchase carries both expenses.
    typeQuery(renderer, 'milk');
    expect(rowPlaces(renderer)).toEqual(['Lidl']);

    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.deletePurchase')?.props.onPress();
    });
    await act(async () => {
      renderer.root.findByType(ConfirmDialog).props.onConfirm();
    });

    expect(mockDeleteExpense).toHaveBeenCalledWith('milk');
    expect(mockDeleteExpense).toHaveBeenCalledWith('bread');
    expect(mockDeleteExpense).toHaveBeenCalledTimes(2);
    expect(mockDeleteReceipt).toHaveBeenCalledWith('receipt-a', 'user-1');

    await unmount(renderer);
  });

  test('repeated confirmation does not start a second deletion', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.deletePurchase')?.props.onPress();
    });

    const firstDelete = deferred<void>();
    mockDeleteExpense.mockReturnValueOnce(firstDelete.promise);
    await act(async () => {
      const dialog = renderer.root.findByType(ConfirmDialog);
      dialog.props.onConfirm();
      dialog.props.onConfirm();
    });

    // The guard let only the first operation start its first delete.
    expect(mockDeleteExpense).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstDelete.resolve();
    });

    // That single operation completes normally: each expense deleted once.
    expect(mockDeleteExpense).toHaveBeenCalledTimes(2);
    expect(mockDeleteReceipt).toHaveBeenCalledTimes(1);

    await unmount(renderer);
  });

  test('an account change suppresses the old instance deletion feedback and refresh', async () => {
    mockListExpensesByMonth.mockImplementation(async () =>
      mockAuth.user?.id === 'user-1'
        ? [
            expense('milk', {
              description: 'Milk',
              merchantName: 'Lidl',
              receiptId: 'receipt-a',
            }),
            expense('bread', {
              description: 'Bread',
              merchantName: 'Lidl',
              receiptId: 'receipt-a',
            }),
          ]
        : [expense('new', { merchantName: 'Second account' })],
    );
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<HomeScreen />);
    });

    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.deletePurchase')?.props.onPress();
    });
    const firstDelete = deferred<void>();
    mockDeleteExpense.mockReturnValueOnce(firstDelete.promise);
    await act(async () => {
      renderer.root.findByType(ConfirmDialog).props.onConfirm();
    });

    // The account switches while the deletion is pending: the old Home instance
    // unmounts and a fresh one loads the new account.
    mockAuth.user = { id: 'user-2' };
    await act(async () => {
      renderer.update(<HomeScreen />);
    });
    mockToastSuccess.mockClear();
    const loadsAfterSwitch = mockListExpensesByMonth.mock.calls.length;

    // The old deletion finally completes: no toast, no new refresh read started by
    // the unmounted instance, and the new instance's data is untouched.
    await act(async () => {
      firstDelete.resolve();
    });

    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockListExpensesByMonth).toHaveBeenCalledTimes(loadsAfterSwitch);
    expect(rowPlaces(renderer)).toEqual(['Second account']);
    expect(rowPlaces(renderer)).not.toContain('Lidl');

    await unmount(renderer);
  });

  test('a matching product is visible by default and the full purchase expands on demand', async () => {
    const rows = [
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        originalAmountCents: 150,
        amountEurCents: 150,
      }),
      expense('oatmilk', {
        description: 'Oat milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        originalAmountCents: 250,
        amountEurCents: 250,
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        originalAmountCents: 400,
        amountEurCents: 400,
      }),
      expense('eggs', {
        description: 'Eggs',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        originalAmountCents: 300,
        amountEurCents: 300,
      }),
      expense('cheese', {
        description: 'Cheese',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        originalAmountCents: 400,
        amountEurCents: 400,
      }),
    ];
    const renderer = await renderHome(rows);
    typeQuery(renderer, 'milk');

    // Full purchase amount and a matching count relative to the full size.
    expect(listRows(renderer)[0]?.props.amount).toBe('15,00 EUR');
    expect(listRows(renderer)[0]?.props.category).toBe('home.searchMatchCount');
    // Both matching positions visible by default; nonmatching hidden.
    expect(miniRowDescriptions(renderer).sort()).toEqual(['Milk', 'Oat milk']);

    // Show all reveals the complete purchase; the amount stays the full amount.
    act(() => {
      purchaseAction(renderer, 'home.searchShowAll')?.props.onPress();
    });
    expect(miniRowDescriptions(renderer).sort()).toEqual([
      'Bread',
      'Cheese',
      'Eggs',
      'Milk',
      'Oat milk',
    ]);
    expect(listRows(renderer)[0]?.props.amount).toBe('15,00 EUR');

    // Show matching items restores the matching subset.
    act(() => {
      purchaseAction(renderer, 'home.searchShowMatching')?.props.onPress();
    });
    expect(miniRowDescriptions(renderer).sort()).toEqual(['Milk', 'Oat milk']);

    await unmount(renderer);
  });

  test('an all-matching purchase has no subset toggle but keeps its actions', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('milk2', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);
    typeQuery(renderer, 'milk');

    // Every recorded expense matches: ordinary item count, no redundant toggle.
    expect(listRows(renderer)[0]?.props.category).toBe('home.itemCount');
    expect(purchaseAction(renderer, 'home.searchShowAll')).toBeUndefined();
    expect(purchaseAction(renderer, 'home.searchShowMatching')).toBeUndefined();

    // Edit and delete remain reachable through the existing detail expansion.
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    expect(purchaseAction(renderer, 'home.editPurchase')).toBeDefined();
    expect(purchaseAction(renderer, 'home.deletePurchase')).toBeDefined();

    await unmount(renderer);
  });

  test('a manual single expense keeps its actions without a subset toggle', async () => {
    const renderer = await renderHome([
      expense('solo', { description: 'Solo', merchantName: 'Solo shop' }),
    ]);
    typeQuery(renderer, 'solo');

    expect(listRows(renderer)).toHaveLength(1);
    expect(miniRowDescriptions(renderer)).toEqual(['Solo']);
    expect(purchaseAction(renderer, 'home.searchShowAll')).toBeUndefined();

    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    expect(purchaseAction(renderer, 'home.editPurchase')).toBeDefined();
    expect(purchaseAction(renderer, 'home.deletePurchase')).toBeDefined();

    await unmount(renderer);
  });

  test('visually identical matching records stay separate and open their own expense', async () => {
    const renderer = await renderHome([
      expense('a1', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('a2', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('b1', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);
    typeQuery(renderer, 'milk');

    // Two identical-looking records are shown individually (not collapsed), and
    // the count reflects persisted records (2 of 3), not one visual group.
    expect(renderer.root.findAllByType(ExpenseMiniRow)).toHaveLength(2);
    expect(listRows(renderer)[0]?.props.category).toBe('home.searchMatchCount');

    // Tapping the first matching item opens exactly its own Expense id.
    const items = renderer.root.findAll(
      (node) =>
        typeof node.props.onPress === 'function' &&
        node.findAllByType(ExpenseMiniRow).length === 1,
    );
    act(() => {
      items[0]?.props.onPress();
    });
    expect(mockPush).toHaveBeenCalledWith('/(app)/expense/a1');

    await unmount(renderer);
  });

  test('a large matching purchase paginates the matching subset', async () => {
    const rows = Array.from({ length: 25 }, (_, index) =>
      expense(`m${index}`, {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    );
    rows.push(
      ...Array.from({ length: 5 }, (_, index) =>
        expense(`b${index}`, {
          description: 'Bread',
          merchantName: 'Lidl',
          receiptId: 'receipt-a',
        }),
      ),
    );
    const renderer = await renderHome(rows);
    typeQuery(renderer, 'milk');

    // 25 matching records, paginated to the first page by default.
    expect(renderer.root.findAllByType(ExpenseMiniRow)).toHaveLength(10);
    act(() => {
      purchaseAction(renderer, 'home.showMore')?.props.onPress();
    });
    expect(renderer.root.findAllByType(ExpenseMiniRow)).toHaveLength(20);

    await unmount(renderer);
  });

  test('changing the query resets expansion and shows the new matching subset', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);
    typeQuery(renderer, 'milk');
    act(() => {
      purchaseAction(renderer, 'home.searchShowAll')?.props.onPress();
    });
    expect(renderer.root.findAllByType(ExpenseMiniRow)).toHaveLength(2);

    // A new query drops the stale full-purchase expansion and shows matches only.
    typeQuery(renderer, 'bread');
    expect(miniRowDescriptions(renderer)).toEqual(['Bread']);
    expect(purchaseAction(renderer, 'home.searchShowAll')).toBeDefined();

    await unmount(renderer);
  });

  test('a whitespace-only query keeps the ordinary feed without search chrome', async () => {
    const renderer = await renderHome([
      expense('Milk', { merchantName: 'Lidl' }),
      expense('Bread', { merchantName: 'Maxi' }),
    ]);

    typeQuery(renderer, '   ');

    expect(rowPlaces(renderer)).toEqual(['Lidl', 'Maxi']);
    expect(hasText(renderer, 'home.searchResultCount')).toBe(false);
    expect(renderer.root.findAllByType(ExpenseMiniRow)).toHaveLength(0);

    await unmount(renderer);
  });

  test('changing the query re-reveals purchases inside a previously collapsed search day', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        occurredOn: '2026-11-20',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Maxi',
        occurredOn: '2026-11-20',
      }),
    ]);

    typeQuery(renderer, 'milk');
    expect(rowPlaces(renderer)).toEqual(['Lidl']);

    // Collapse the search day: the matching purchase is hidden.
    act(() => {
      dayToggle(renderer)?.props.onPress();
    });
    expect(listRows(renderer)).toHaveLength(0);

    // A different query must surface its matches, not stay hidden behind the day
    // collapse left over from the previous query.
    typeQuery(renderer, 'bread');
    expect(rowPlaces(renderer)).toEqual(['Maxi']);

    await unmount(renderer);
  });

  test('a receipt split across two dates keeps each day scoped to its own matches', async () => {
    const renderer = await renderHome([
      expense('m20', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-20',
      }),
      expense('b20', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-20',
      }),
      expense('m21', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-21',
      }),
      expense('c21', {
        description: 'Cheese',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-21',
      }),
    ]);

    typeQuery(renderer, 'milk');

    // Two day groups share one receipt key, yet each renders its own row and only
    // its own day's matching record — never the other day's.
    expect(listRows(renderer)).toHaveLength(2);
    const matchDates = renderer.root
      .findAllByType(ExpenseMiniRow)
      .map((row) => String(row.props.date))
      .sort();
    expect(matchDates).toEqual(['2026-11-20', '2026-11-21']);

    // Each matching item opens exactly its own day's Expense id.
    const items = () =>
      renderer.root.findAll(
        (node) =>
          typeof node.props.onPress === 'function' &&
          node.findAllByType(ExpenseMiniRow).length === 1,
      );
    act(() => {
      items()[0]?.props.onPress();
    });
    expect(mockPush).toHaveBeenCalledWith('/(app)/expense/m20');
    mockPush.mockClear();
    act(() => {
      items()[1]?.props.onPress();
    });
    expect(mockPush).toHaveBeenCalledWith('/(app)/expense/m21');

    // Expanding the first day's purchase must not expand the second day's row:
    // day one reveals its two items, day two still shows only its single match.
    act(() => {
      purchaseAction(renderer, 'home.searchShowAll')?.props.onPress();
    });
    expect(renderer.root.findAllByType(ExpenseMiniRow)).toHaveLength(3);

    await unmount(renderer);
  });

  test('search result headers expose matching count and expansion state', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);

    typeQuery(renderer, 'milk');
    const header = listRows(renderer)[0];
    // The count label is carried into the accessible name; the row starts
    // collapsed (matches only).
    expect(header?.props.accessibilityExtra).toBe('home.searchMatchCount');
    expect(header?.props.expanded).toBe(false);

    act(() => {
      purchaseAction(renderer, 'home.searchShowAll')?.props.onPress();
    });
    expect(listRows(renderer)[0]?.props.expanded).toBe(true);

    await unmount(renderer);
  });

  test('an all-matching single expense header reports no expansion state', async () => {
    const renderer = await renderHome([
      expense('solo', { description: 'Solo', merchantName: 'Solo shop' }),
    ]);

    typeQuery(renderer, 'solo');
    const header = listRows(renderer)[0];
    // Every recorded item matches and there is nothing to expand, so no
    // expanded/collapsed state is announced.
    expect(header?.props.accessibilityExtra).toBe('home.itemCount');
    expect(header?.props.expanded).toBeUndefined();

    await unmount(renderer);
  });

  async function expandAndDeleteFirstPurchase(renderer: ReactTestRenderer) {
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.deletePurchase')?.props.onPress();
    });
    await act(async () => {
      renderer.root.findByType(ConfirmDialog).props.onConfirm();
    });
  }

  test('a complete single-day receipt still deletes normally', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);

    await expandAndDeleteFirstPurchase(renderer);

    // Confirmed ids equal the receipt's full membership, so deletion proceeds.
    expect(mockListReceiptExpenseIds).toHaveBeenCalledWith(
      'receipt-a',
      'user-1',
    );
    expect(mockDeleteExpense).toHaveBeenCalledWith('milk');
    expect(mockDeleteExpense).toHaveBeenCalledWith('bread');
    expect(mockDeleteReceipt).toHaveBeenCalledWith('receipt-a', 'user-1');

    await unmount(renderer);
  });

  test('a manual expense deletes without a membership request', async () => {
    const renderer = await renderHome([
      expense('solo', { description: 'Solo', merchantName: 'Solo shop' }),
    ]);

    await expandAndDeleteFirstPurchase(renderer);

    expect(mockListReceiptExpenseIds).not.toHaveBeenCalled();
    expect(mockDeleteExpense).toHaveBeenCalledWith('solo');
    expect(mockDeleteReceipt).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  test('a purchase showing only one day of a split-date receipt is blocked before any mutation', async () => {
    const renderer = await renderHome([
      expense('m20', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-20',
      }),
      expense('b21', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-21',
      }),
    ]);

    // The first day's row carries only m20, but the receipt's membership is both.
    await expandAndDeleteFirstPurchase(renderer);

    expect(mockDeleteExpense).not.toHaveBeenCalled();
    expect(mockDeleteReceipt).not.toHaveBeenCalled();
    expect(hasText(renderer, 'home.deleteIncompleteMembership')).toBe(true);

    await unmount(renderer);
  });

  test('a purchase whose receipt also spans another month is blocked', async () => {
    const renderer = await renderHome([
      expense('nov', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-20',
      }),
    ]);
    // The receipt has a line in another month the loaded feed cannot see.
    mockListReceiptExpenseIds.mockResolvedValue(['nov', 'oct-hidden']);

    await expandAndDeleteFirstPurchase(renderer);

    expect(mockDeleteExpense).not.toHaveBeenCalled();
    expect(mockDeleteReceipt).not.toHaveBeenCalled();
    expect(hasText(renderer, 'home.deleteIncompleteMembership')).toBe(true);

    await unmount(renderer);
  });

  test('a search result showing only one date group of a receipt is blocked', async () => {
    const renderer = await renderHome([
      expense('m20', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-20',
      }),
      expense('m21', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-21',
      }),
    ]);
    typeQuery(renderer, 'milk');

    await expandAndDeleteFirstPurchase(renderer);

    expect(mockDeleteExpense).not.toHaveBeenCalled();
    expect(mockDeleteReceipt).not.toHaveBeenCalled();

    await unmount(renderer);
  });

  test('deletion is blocked when Needs review hides part of the receipt', async () => {
    const renderer = await renderHome([
      expense('needs', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-20',
        categorySlug: 'uncategorized',
      }),
      expense('ok', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-20',
      }),
    ]);

    // Needs review shows only the uncategorized line of the receipt.
    act(() => {
      needsReviewToggle(renderer)?.props.onPress();
    });
    await expandAndDeleteFirstPurchase(renderer);

    expect(mockDeleteExpense).not.toHaveBeenCalled();
    expect(mockDeleteReceipt).not.toHaveBeenCalled();
    expect(hasText(renderer, 'home.deleteIncompleteMembership')).toBe(true);

    await unmount(renderer);
  });

  test('a same-size but different membership set cannot authorize deletion', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);
    // Same count (2) as the shown purchase, but one id differs: a count-only
    // check would wrongly authorize deleting the wrong set.
    mockListReceiptExpenseIds.mockResolvedValue(['milk', 'OTHER']);

    await expandAndDeleteFirstPurchase(renderer);

    expect(mockDeleteExpense).not.toHaveBeenCalled();
    expect(mockDeleteReceipt).not.toHaveBeenCalled();
    expect(hasText(renderer, 'home.deleteIncompleteMembership')).toBe(true);

    await unmount(renderer);
  });

  test('a failed membership verification blocks deletion with no mutation', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);
    mockListReceiptExpenseIds.mockRejectedValue(new Error('offline'));

    await expandAndDeleteFirstPurchase(renderer);

    expect(mockDeleteExpense).not.toHaveBeenCalled();
    expect(mockDeleteReceipt).not.toHaveBeenCalled();
    expect(hasText(renderer, 'home.deleteVerifyFailed')).toBe(true);

    await unmount(renderer);
  });

  test('an account change during membership verification performs no mutations', async () => {
    mockListExpensesByMonth.mockImplementation(async () =>
      mockAuth.user?.id === 'user-1'
        ? [
            expense('milk', {
              description: 'Milk',
              merchantName: 'Lidl',
              receiptId: 'receipt-a',
            }),
            expense('bread', {
              description: 'Bread',
              merchantName: 'Lidl',
              receiptId: 'receipt-a',
            }),
          ]
        : [expense('new', { merchantName: 'Second account' })],
    );
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<HomeScreen />);
    });

    // Hold the membership verification pending across the account switch.
    const pendingMembership = deferred<string[]>();
    mockListReceiptExpenseIds.mockReturnValueOnce(pendingMembership.promise);

    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      purchaseAction(renderer, 'home.deletePurchase')?.props.onPress();
    });
    await act(async () => {
      renderer.root.findByType(ConfirmDialog).props.onConfirm();
    });

    mockAuth.user = { id: 'user-2' };
    await act(async () => {
      renderer.update(<HomeScreen />);
    });

    // The verification resolves (even with a matching set) after the old instance
    // unmounted: the gone instance must start no destructive mutation.
    await act(async () => {
      pendingMembership.resolve(['milk', 'bread']);
    });

    expect(mockDeleteExpense).not.toHaveBeenCalled();
    expect(mockDeleteReceipt).not.toHaveBeenCalled();
    expect(rowPlaces(renderer)).toEqual(['Second account']);

    await unmount(renderer);
  });

  test('duplicate membership ids cannot authorize deletion', async () => {
    const renderer = await renderHome([
      expense('milk', {
        description: 'Milk',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
      expense('bread', {
        description: 'Bread',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
      }),
    ]);
    // Confirmed ids are {milk, bread}; a concurrent-read anomaly returns a
    // duplicate ('milk', 'milk'). This must fail closed, not pass on length.
    mockListReceiptExpenseIds.mockResolvedValue(['milk', 'milk']);

    await expandAndDeleteFirstPurchase(renderer);

    expect(mockDeleteExpense).not.toHaveBeenCalled();
    expect(mockDeleteReceipt).not.toHaveBeenCalled();
    expect(hasText(renderer, 'home.deleteIncompleteMembership')).toBe(true);

    await unmount(renderer);
  });

  test('ordinary expansion is independent across two dates of one receipt', async () => {
    const renderer = await renderHome([
      expense('m20', {
        description: 'Milk 20',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-20',
      }),
      expense('m21', {
        description: 'Milk 21',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-21',
      }),
    ]);

    // Two day-cards share receipt:receipt-a; expanding one must not expand the
    // other (day-qualified presentation keys).
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    expect(miniRowDescriptions(renderer)).toEqual(['Milk 20']);

    act(() => {
      listRows(renderer)[1]?.props.onPress();
    });
    expect(miniRowDescriptions(renderer).sort()).toEqual(['Milk 20', 'Milk 21']);

    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    expect(miniRowDescriptions(renderer)).toEqual(['Milk 21']);

    await unmount(renderer);
  });

  test('ordinary item pagination is independent across two dates of one receipt', async () => {
    const day20 = Array.from({ length: 12 }, (_, index) =>
      expense(`a${index}`, {
        description: `A${index}`,
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-20',
        originalAmountCents: 100 + index,
        amountEurCents: 100 + index,
      }),
    );
    const day21 = Array.from({ length: 12 }, (_, index) =>
      expense(`b${index}`, {
        description: `B${index}`,
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-21',
        originalAmountCents: 200 + index,
        amountEurCents: 200 + index,
      }),
    );
    const renderer = await renderHome([...day20, ...day21]);

    // Expand both day-cards: each paginates to its own first page of 10.
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    act(() => {
      listRows(renderer)[1]?.props.onPress();
    });
    expect(renderer.root.findAllByType(ExpenseMiniRow)).toHaveLength(20);

    // Show more on the first day only: it reaches 12 while the second stays 10.
    act(() => {
      purchaseAction(renderer, 'home.showMore')?.props.onPress();
    });
    expect(renderer.root.findAllByType(ExpenseMiniRow)).toHaveLength(22);

    await unmount(renderer);
  });

  test('clearing search restores date-independent ordinary expansion', async () => {
    const renderer = await renderHome([
      expense('m20', {
        description: 'Milk 20',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-20',
      }),
      expense('m21', {
        description: 'Milk 21',
        merchantName: 'Lidl',
        receiptId: 'receipt-a',
        occurredOn: '2026-11-21',
      }),
    ]);

    // Expand only the first day's purchase in the ordinary feed.
    act(() => {
      listRows(renderer)[0]?.props.onPress();
    });
    expect(miniRowDescriptions(renderer)).toEqual(['Milk 20']);

    // Search (its own day-qualified state) then clear it.
    typeQuery(renderer, 'milk');
    act(() => {
      searchField(renderer).props.onTrailingIconPress();
    });

    // Ordinary expansion survives and stays scoped to day one only.
    expect(miniRowDescriptions(renderer)).toEqual(['Milk 20']);

    await unmount(renderer);
  });
});

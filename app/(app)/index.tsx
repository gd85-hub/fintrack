import Feather from '@expo/vector-icons/Feather';
import {
  useFocusEffect,
  useLocalSearchParams,
  useRouter,
} from 'expo-router';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { ConfirmDialog } from '../../components/ConfirmDialog';
import { ExpenseMiniRow } from '../../components/ExpenseMiniRow';
import { LoadingScreen } from '../../components/LoadingScreen';
import { MonthPicker } from '../../components/MonthPicker';
import { Button } from '../../components/ds/Button';
import { ListRow } from '../../components/ds/ListRow';
import {
  SearchField,
  type SearchFieldTrailingAction,
} from '../../components/ds/SearchField';
import { StatusBanner } from '../../components/ds/StatusBanner';
import { useAuth } from '../../contexts/AuthContext';
import { useHomeCurrency } from '../../contexts/HomeCurrencyContext';
import { useLanguage } from '../../contexts/LanguageContext';
import { useSecondaryCurrency } from '../../contexts/SecondaryCurrencyContext';
import { useColors } from '../../contexts/ThemeContext';
import { useToast } from '../../contexts/ToastContext';
import {
  ensureAnchorRatesForRange,
  pickRateOnOrBefore,
  type AnchorRate,
} from '../../lib/anchorRates';
import { localizeCategoryName } from '../../lib/catalog';
import {
  deleteExpense,
  deleteReceipt,
  listExpensesByMonth,
  listReceiptExpenseIds,
  type Expense,
} from '../../lib/db';
import {
  formatDayHeader,
  formatLongDate,
  formatMonthName,
  formatMonthPrepositional,
  monthBounds,
  todayLocalISO,
} from '../../lib/dates';
import {
  ANCHOR_DISPLAY,
  HISTORICAL_SEARCH_UI,
} from '../../lib/features';
import { ANCHOR_CURRENCY } from '../../lib/fxDisplay';
import {
  aggregateDisplayAmounts,
  type RateLookup,
} from '../../lib/homeDisplay';
import {
  buildPurchaseUnits,
  groupExpensesByDate,
  type ExpenseGroup,
  type PurchaseUnit,
} from '../../lib/homePurchaseGrouping';
import type {
  HistoricalExpenseDisplayAmount,
  HistoricalPurchaseDisplay,
  HistoricalPurchaseDisplayAmount,
  HistoricalSearchDisplayState,
} from '../../lib/historicalSearchDisplay';
import {
  createHistoricalSearchHomeLifecycle,
  historicalHomeSnapshotOwnedBy,
  historicalLoadedResult,
  type HistoricalSearchHomeInput,
  type HistoricalSearchHomeState,
} from '../../lib/historicalSearchHome';
import type { HistoricalPurchaseGroup } from '../../lib/db/historicalSearch';
import {
  collapseIdenticalPurchaseItems,
  decideHomeRowPresentation,
  resolveHomeRowHeader,
} from '../../lib/homeRowPresentation';
import { type Currency, formatMoney } from '../../lib/money';
import {
  buildPurchaseSearchIndex,
  searchPurchaseIndex,
  type PurchaseSearchResults,
} from '../../lib/purchaseSearch';
import { theme, type Colors } from '../../lib/theme';
import type { Translate } from '../../lib/i18n';

export { buildPurchaseUnits } from '../../lib/homePurchaseGrouping';
export type { PurchaseUnit } from '../../lib/homePurchaseGrouping';

export type HomeDaySection = {
  data: PurchaseUnit[];
  date: string;
  dayTotal: number;
  units: PurchaseUnit[];
};

type PendingPurchaseDelete = {
  expenseCount: number;
  expenseIds: string[];
  receiptId: string | null;
  unitKey: string;
};

type SearchScope = 'month' | 'history';

type AnchorRateCache = {
  key: string;
  rates: AnchorRate[];
};

const expensePageSize = 10;
const purchaseRowTextOffset =
  theme.scale.space[3] +
  theme.scale.size.iconCircle +
  theme.scale.space[3];

const EMPTY_SEARCH_RESULTS: PurchaseSearchResults = {
  days: [],
  matchingExpenseCount: 0,
  purchaseCount: 0,
};

function historicalPresentationKey(group: HistoricalPurchaseGroup): string {
  return `${group.occurredOn}::${group.kind}:${group.groupId}`;
}

function historicalPurchaseAmountCopy(
  amount: HistoricalPurchaseDisplayAmount | null,
  displayStatus: HistoricalSearchDisplayState['status'],
  t: Translate,
): { amount: string; equivalent?: string; loading: boolean } {
  if (amount === null) {
    return displayStatus === 'loading'
      ? { amount: '', loading: true }
      : { amount: t('home.historyAmountUnavailable'), loading: false };
  }
  switch (amount.status) {
    case 'complete':
      return {
        amount: `${formatMoney(amount.amountCents)} ${amount.currency}`,
        loading: false,
      };
    case 'awaiting-rates':
      if (displayStatus !== 'loading') {
        return amount.availableExpenses > 0
          ? {
              amount: `${formatMoney(amount.knownCents)} ${amount.currency}`,
              equivalent: t('home.historyAmountPartial'),
              loading: false,
            }
          : {
              amount: t('home.historyAmountUnavailable'),
              loading: false,
            };
      }
      return amount.availableExpenses > 0
        ? {
            amount: `${formatMoney(amount.knownCents)} ${amount.currency}`,
            equivalent: t('home.historyAmountAwaiting'),
            loading: false,
          }
        : { amount: '', loading: true };
    case 'partial':
      return {
        amount: `${formatMoney(amount.knownCents)} ${amount.currency}`,
        equivalent: t('home.historyAmountPartial'),
        loading: false,
      };
    case 'unavailable':
      return {
        amount: t('home.historyAmountUnavailable'),
        loading: false,
      };
    case 'invalid':
      return { amount: t('home.historyAmountInvalid'), loading: false };
  }
}

function historicalExpenseAmountCopy(
  amount: HistoricalExpenseDisplayAmount | null,
  displayStatus: HistoricalSearchDisplayState['status'],
  t: Translate,
): { amountCents?: number; amountLabel?: string; loading: boolean } {
  if (amount === null) {
    return displayStatus === 'loading'
      ? { loading: true }
      : {
          amountLabel: t('home.historyAmountUnavailable'),
          loading: false,
        };
  }
  switch (amount.status) {
    case 'complete':
      return { amountCents: amount.cents, loading: false };
    case 'awaiting-rate':
      return displayStatus === 'loading'
        ? { loading: true }
        : {
            amountLabel: t('home.historyAmountUnavailable'),
            loading: false,
          };
    case 'unavailable':
      return {
        amountLabel: t('home.historyAmountUnavailable'),
        loading: false,
      };
    case 'invalid':
      return {
        amountLabel: t('home.historyAmountInvalid'),
        loading: false,
      };
  }
}

// A receipt's expenses can span more than one local date (individual lines are
// editable), so the same purchase key appears under multiple day groups. Qualify
// every purchase's presentation state (expansion, pagination, matches) by its
// day so two day-cards sharing a receipt key never collide — in both the
// ordinary feed and search. This key is UI-only and must never reach the
// database; persisted ids come from the PurchaseUnit's expenses.
function purchasePresentationKey(date: string, unitKey: string): string {
  return `${date}::${unitKey}`;
}

// Exact unique-set equality of two expense-id lists. Fails closed on duplicate
// ids in either input (offset pagination under concurrent writes can in theory
// return a record twice) and requires equal membership both ways — a count or
// one-way containment check could authorize a different or inconsistent set.
function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== a.length || setB.size !== b.length) {
    return false;
  }
  if (setA.size !== setB.size) {
    return false;
  }
  for (const id of setA) {
    if (!setB.has(id)) {
      return false;
    }
  }
  return true;
}

function amountForCurrency(expense: Expense, currency: Currency): number {
  if (currency === 'USD') {
    return expense.amountUsdCents;
  }

  if (currency === 'EUR') {
    return expense.amountEurCents ?? 0;
  }

  return expense.amountRsdCents;
}

export function buildDaySections(
  groups: readonly ExpenseGroup[],
  collapsedDays: ReadonlySet<string>,
  displayCurrency: Currency,
): HomeDaySection[] {
  return groups.map((group) => {
    const units = buildPurchaseUnits(group.expenses);

    return {
      data: collapsedDays.has(group.date) ? [] : units,
      date: group.date,
      dayTotal: group.expenses.reduce(
        (sum, expense) => sum + amountForCurrency(expense, displayCurrency),
        0,
      ),
      units,
    };
  });
}

export function purchaseUnitTotal(
  unit: PurchaseUnit,
  currency: Currency,
): number {
  return unit.expenses.reduce(
    (sum, expense) => sum + amountForCurrency(expense, currency),
    0,
  );
}

export function purchaseUnitsTotal(
  units: readonly PurchaseUnit[],
  currency: Currency,
): number {
  return units.reduce(
    (sum, unit) => sum + purchaseUnitTotal(unit, currency),
    0,
  );
}

function purchaseDisplayAmount(
  expenses: readonly Expense[],
  displayCurrency: Currency,
) {
  const firstExpense = expenses[0];
  const usesOneUnconvertedCurrency =
    firstExpense !== undefined &&
    expenses.every(
      (expense) =>
        expense.fxRateDate === null &&
        expense.originalCurrency === firstExpense.originalCurrency,
    );

  if (usesOneUnconvertedCurrency) {
    return {
      amountCents: expenses.reduce(
        (sum, expense) => sum + expense.originalAmountCents,
        0,
      ),
      currency: firstExpense.originalCurrency,
    };
  }

  return {
    amountCents: expenses.reduce(
      (sum, expense) =>
        sum + amountForCurrency(expense, displayCurrency),
      0,
    ),
    currency: displayCurrency,
  };
}

function anchorPurchaseDisplayAmount(
  expenses: readonly Expense[],
  displayCurrency: string,
  rateAt: RateLookup,
) {
  const amount = aggregateDisplayAmounts(
    expenses,
    displayCurrency,
    rateAt,
  );
  return { amountCents: amount.cents, currency: displayCurrency };
}

export function purchaseCategoryHint(expenses: readonly Expense[]): string {
  const categories = new Map<string, string>();

  for (const expense of expenses) {
    if (!categories.has(expense.categoryId)) {
      categories.set(expense.categoryId, expense.categoryEmoji);
    }
  }

  const emojis = new Set<string>();
  for (const categoryEmoji of categories.values()) {
    const emoji = categoryEmoji.trim();
    if (emoji) {
      emojis.add(emoji);
    }
    if (emojis.size === 3) {
      break;
    }
  }

  return [...emojis].join(' ');
}

type PurchaseRowProps = {
  anchorRatesLoading: boolean;
  displayCurrency: string;
  expanded: boolean;
  matchingExpenses?: readonly Expense[];
  historicalDisplay?: HistoricalPurchaseDisplay;
  historicalDisplayStatus?: HistoricalSearchDisplayState['status'];
  historicalMode?: boolean;
  onDelete?: () => void;
  onEdit?: () => void;
  onOpenExpense: (expenseId: string) => void;
  onShowMore?: () => void;
  onToggle?: () => void;
  rateAt: RateLookup;
  searchMode?: boolean;
  unit: PurchaseUnit;
  visibleCount: number;
};

export function PurchaseRow({
  anchorRatesLoading,
  displayCurrency,
  expanded,
  matchingExpenses,
  historicalDisplay,
  historicalDisplayStatus = 'inactive',
  historicalMode = false,
  onDelete,
  onEdit,
  onOpenExpense,
  onShowMore,
  onToggle,
  rateAt,
  searchMode = false,
  unit,
  visibleCount,
}: PurchaseRowProps) {
  const { t } = useLanguage();
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors as Colors), [colors]);
  const historicalAmount = historicalMode
    ? historicalPurchaseAmountCopy(
        historicalDisplay?.amount ?? null,
        historicalDisplayStatus,
        t,
      )
    : null;
  const displayAmount = historicalMode
    ? null
    : ANCHOR_DISPLAY
      ? anchorPurchaseDisplayAmount(unit.expenses, displayCurrency, rateAt)
      : purchaseDisplayAmount(unit.expenses, 'RSD');
  const firstExpense = unit.expenses[0];
  const header = resolveHomeRowHeader(unit.expenses);
  const iconEmoji = unit.expenses
    .find((expense) => expense.categoryEmoji.trim())
    ?.categoryEmoji.trim();
  const expandable = decideHomeRowPresentation(
    unit.expenses.length,
  ).expandable;
  const rowExpanded = expandable && expanded;
  const amountNeedsAnchorRate = expensesNeedAnchorRate(
    unit.expenses,
    displayCurrency,
  );
  const rowAmount = historicalAmount
    ? historicalAmount.amount
    : displayAmount
      ? `${formatMoney(displayAmount.amountCents)} ${displayAmount.currency}`
      : t('home.historyAmountUnavailable');
  const totalCount = unit.expenses.length;

  // Matching persisted records, kept separate from the complete purchase. The id
  // set is used only to show/mark which records matched, never to narrow the
  // purchase, its amount or its destructive actions.
  const matching = useMemo(() => matchingExpenses ?? [], [matchingExpenses]);
  const matchingIds = useMemo(
    () => new Set(matching.map((expense) => expense.id)),
    [matching],
  );
  const allMatch = searchMode && matching.length >= totalCount;
  // Whether the row offers an expand/collapse affordance: ordinary rows always
  // do; a search row does only when it has a subset to reveal (not all-match).
  const canToggle = searchMode ? !allMatch : expandable;

  // Ordinary mode groups visually identical items; search mode shows individual
  // persisted records so matching and nonmatching identical records are never
  // merged and each row keeps its exact Expense id. The grouping pass is skipped
  // entirely while searching because the search branch never uses it.
  const collapsedItems = searchMode
    ? []
    : collapseIdenticalPurchaseItems(unit.expenses);
  const visibleItems = collapsedItems.slice(0, visibleCount);
  const remaining = collapsedItems.length - visibleItems.length;

  // The default search view shows matching positions; the complete purchase is
  // revealed when the row is expanded. Pagination applies to either subset.
  const searchShownExpenses = expanded ? unit.expenses : matching;
  const searchVisibleExpenses = searchShownExpenses.slice(0, visibleCount);
  const searchRemaining =
    searchShownExpenses.length - searchVisibleExpenses.length;

  const positionLabel =
    searchMode && !allMatch
      ? t('home.searchMatchCount', {
          matched: matching.length,
          total: totalCount,
        })
      : t('home.itemCount', { count: totalCount });

  if (!firstExpense) {
    return null;
  }

  const handleRowPress = () => {
    if (expandable) {
      onToggle?.();
      return;
    }
    onOpenExpense(firstExpense.id);
  };

  const purchaseActionsBlock =
    onEdit && onDelete ? (
      <View style={styles.purchaseActions}>
        <Text style={styles.purchaseDetailsTitle}>
          {t('home.receiptItems')}
        </Text>
        <View style={styles.purchaseActionButtons}>
          <Pressable
            accessibilityLabel={t('home.editPurchaseA11y')}
            accessibilityRole="button"
            onPress={onEdit}
            style={({ pressed }) => [
              styles.editPurchaseButton,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.editPurchaseText}>
              {t('home.editPurchase')}
            </Text>
          </Pressable>
          <Pressable
            accessibilityLabel={t('home.deletePurchaseA11y', {
              count: unit.expenses.length,
            })}
            accessibilityRole="button"
            onPress={onDelete}
            style={({ pressed }) => [
              styles.deletePurchaseButton,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.deletePurchaseText}>
              {t('home.deletePurchase')}
            </Text>
          </Pressable>
        </View>
      </View>
    ) : null;

  const renderSearchItem = (expense: Expense) => {
    const matched = matchingIds.has(expense.id);
    const historicalExpense = historicalMode
      ? historicalDisplay?.expenses.find((item) => item.expense === expense)
      : undefined;
    const historicalItemAmount = historicalMode
      ? historicalExpenseAmountCopy(
          historicalExpense?.amount ?? null,
          historicalDisplayStatus,
          t,
        )
      : null;
    const itemAmount = historicalMode
      ? null
      : ANCHOR_DISPLAY
        ? anchorPurchaseDisplayAmount([expense], displayCurrency, rateAt)
        : purchaseDisplayAmount([expense], 'RSD');
    const itemDisplayName =
      expense.description.trim() || expense.categoryName.trim();

    return (
      <Pressable
        accessibilityLabel={t(
          matched ? 'home.openMatchingItemA11y' : 'home.openItemA11y',
          { name: itemDisplayName },
        )}
        accessibilityRole="button"
        key={expense.id}
        onPress={() => onOpenExpense(expense.id)}
        style={({ pressed }) => [
          styles.purchaseItem,
          matched && expanded && styles.searchMatchedItem,
          pressed && styles.rowPressed,
        ]}
      >
        <ExpenseMiniRow
          amountCents={
            historicalItemAmount?.amountCents ?? itemAmount?.amountCents
          }
          amountLabel={historicalItemAmount?.amountLabel}
          amountLoading={
            historicalItemAmount?.loading ??
            (anchorRatesLoading &&
              expensesNeedAnchorRate([expense], displayCurrency))
          }
          categoryLabel={`${expense.categoryEmoji} ${localizeCategoryName(expense.categoryName, t)}`.trim()}
          currency={itemAmount?.currency ?? displayCurrency}
          date={expense.occurredOn}
          description={itemDisplayName}
          merchantName={null}
          rawName={
            expense.rawName?.trim() === itemDisplayName
              ? null
              : expense.rawName
          }
        />
      </Pressable>
    );
  };

  return (
    <View style={styles.purchaseUnit}>
      <ListRow
        accessibilityExtra={positionLabel}
        amount={rowAmount}
        amountLoading={
          historicalAmount?.loading ??
          (anchorRatesLoading && amountNeedsAnchorRate)
        }
        category={positionLabel}
        equivalent={historicalAmount?.equivalent}
        expanded={canToggle ? (searchMode ? expanded : rowExpanded) : undefined}
        iconEmoji={iconEmoji}
        onPress={handleRowPress}
        place={header}
        showChevron={true}
      />

      {searchMode ? (
        <View style={styles.purchaseDetails}>
          {rowExpanded ? purchaseActionsBlock : null}

          {searchVisibleExpenses.map((expense) => renderSearchItem(expense))}

          {searchRemaining > 0 && onShowMore ? (
            <Pressable
              accessibilityLabel={t('home.showMoreItemsA11y', {
                count: Math.min(expensePageSize, searchRemaining),
              })}
              accessibilityRole="button"
              onPress={onShowMore}
              style={({ pressed }) => [
                styles.showMoreButton,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.showMoreText}>
                {t('home.showMore', {
                  count: Math.min(expensePageSize, searchRemaining),
                })}
              </Text>
            </Pressable>
          ) : null}

          {!allMatch ? (
            <Pressable
              accessibilityLabel={
                expanded
                  ? t('home.searchShowMatching')
                  : t('home.searchShowAll', { count: totalCount })
              }
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={onToggle}
              style={({ pressed }) => [
                styles.showMoreButton,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.showMoreText}>
                {expanded
                  ? t('home.searchShowMatching')
                  : t('home.searchShowAll', { count: totalCount })}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : rowExpanded ? (
        <View style={styles.purchaseDetails}>
          {purchaseActionsBlock}

          {visibleItems.map((item) => {
            const expense = item.firstExpense;
            const itemAmount = ANCHOR_DISPLAY
              ? anchorPurchaseDisplayAmount(
                  item.expenses,
                  displayCurrency,
                  rateAt,
                )
              : purchaseDisplayAmount(item.expenses, 'RSD');
            const displayName = `${item.displayName}${
              item.count > 1 ? ` ×${item.count}` : ''
            }`;

            return (
              <Pressable
                accessibilityLabel={t('home.openItemA11y', {
                  name: displayName,
                })}
                accessibilityRole="button"
                key={expense.id}
                onPress={() => onOpenExpense(expense.id)}
                style={({ pressed }) => [
                  styles.purchaseItem,
                  pressed && styles.rowPressed,
                ]}
              >
                <ExpenseMiniRow
                  amountCents={itemAmount.amountCents}
                  amountLoading={
                    anchorRatesLoading &&
                    expensesNeedAnchorRate(item.expenses, displayCurrency)
                  }
                  categoryLabel={`${expense.categoryEmoji} ${localizeCategoryName(expense.categoryName, t)}`.trim()}
                  currency={itemAmount.currency}
                  date={expense.occurredOn}
                  description={displayName}
                  merchantName={null}
                  rawName={
                    expense.rawName?.trim() === item.displayName
                      ? null
                      : expense.rawName
                  }
                />
              </Pressable>
            );
          })}

          {remaining > 0 && onShowMore ? (
            <Pressable
              accessibilityLabel={t('home.showMoreItemsA11y', {
                count: Math.min(expensePageSize, remaining),
              })}
              accessibilityRole="button"
              onPress={onShowMore}
              style={({ pressed }) => [
                styles.showMoreButton,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.showMoreText}>
                {t('home.showMore', {
                  count: Math.min(expensePageSize, remaining),
                })}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function DayCardSeparator() {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors as Colors), [colors]);

  return <View style={styles.dayCardGap} />;
}

function expensesNeedAnchorRate(
  expenses: readonly Expense[],
  displayCurrency: string,
): boolean {
  return expenses.some(
    (expense) =>
      expense.amountEurCents !== null &&
      expense.originalCurrency.trim().toUpperCase() !== displayCurrency,
  );
}

function monthFromParam(value: string | string[] | undefined) {
  const month = Array.isArray(value) ? value[0] : value;
  if (!month) {
    return null;
  }

  try {
    monthBounds(month);
    return month;
  } catch {
    return null;
  }
}

function HomeScreenContent({
  accountGeneration,
  accountId,
}: {
  accountGeneration: number;
  accountId: string;
}) {
  const router = useRouter();
  const { t, locale } = useLanguage();
  const { homeCurrency, loading: homeCurrencyLoading } = useHomeCurrency();
  const { secondaryCurrency } = useSecondaryCurrency();
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors as Colors), [colors]);
  const toast = useToast();
  const params = useLocalSearchParams<{ month?: string | string[] }>();
  const currentMonth = todayLocalISO().slice(0, 7);
  const requestedMonth = monthFromParam(params.month);
  const [visibleMonth, setVisibleMonth] = useState(
    requestedMonth ?? currentMonth,
  );
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [loadedMonth, setLoadedMonth] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchScope, setSearchScope] = useState<SearchScope>('month');
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [retryKey, setRetryKey] = useState(0);
  const [needsAttentionOnly, setNeedsAttentionOnly] = useState(false);
  const [collapsedDays, setCollapsedDays] = useState<Set<string>>(
    () => new Set(),
  );
  const [expandedUnitKeys, setExpandedUnitKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [searchCollapsedDays, setSearchCollapsedDays] = useState<Set<string>>(
    () => new Set(),
  );
  const [searchExpandedUnitKeys, setSearchExpandedUnitKeys] = useState<
    Set<string>
  >(() => new Set());
  const [unitVisibleCounts, setUnitVisibleCounts] = useState<
    Record<string, number>
  >({});
  const [searchUnitVisibleCounts, setSearchUnitVisibleCounts] = useState<
    Record<string, number>
  >({});
  const [historicalCollapsedDays, setHistoricalCollapsedDays] = useState<
    Set<string>
  >(() => new Set());
  const [historicalExpandedUnitKeys, setHistoricalExpandedUnitKeys] = useState<
    Set<string>
  >(() => new Set());
  const [historicalUnitVisibleCounts, setHistoricalUnitVisibleCounts] =
    useState<Record<string, number>>({});
  const [pendingPurchaseDelete, setPendingPurchaseDelete] =
    useState<PendingPurchaseDelete | null>(null);
  const [deletingPurchase, setDeletingPurchase] = useState(false);
  const [purchaseErrorMessage, setPurchaseErrorMessage] = useState('');
  const [monthPickerVisible, setMonthPickerVisible] = useState(false);
  const [anchorRateCache, setAnchorRateCache] = useState<AnchorRateCache>({
    key: '',
    rates: [],
  });
  const [anchorRatesLoading, setAnchorRatesLoading] = useState(false);
  const [secondaryRateCache, setSecondaryRateCache] =
    useState<AnchorRateCache>({
      key: '',
      rates: [],
    });
  const [secondaryRatesLoading, setSecondaryRatesLoading] = useState(false);
  const expenseRequestRef = useRef(0);
  const visibleMonthRef = useRef(visibleMonth);
  visibleMonthRef.current = visibleMonth;
  // This (account-keyed) Home instance's mount flag: a deletion or refresh that
  // completes after an account change or unmount must not run obsolete side
  // effects (toast, dataset, loading) against a screen that is gone.
  const mountedRef = useRef(true);
  // Synchronous guard so rapid repeated confirmation cannot start a second
  // deletion of the same purchase before React re-renders the dialog.
  const deleteInFlightRef = useRef(false);
  const historicalActiveRef = useRef(false);
  const refreshHistoricalOnFocusRef = useRef(false);
  const historicalLifecycleRef =
    useRef<ReturnType<typeof createHistoricalSearchHomeLifecycle> | null>(null);
  if (historicalLifecycleRef.current === null) {
    // Construction is side-effect free: requests begin only when setInput runs
    // in the layout effect below, never during render.
    historicalLifecycleRef.current = createHistoricalSearchHomeLifecycle();
  }
  const historicalLifecycle = historicalLifecycleRef.current;
  const [historicalSnapshot, setHistoricalSnapshot] =
    useState<HistoricalSearchHomeState>(() => historicalLifecycle.getState());
  const historicalDisposeTicketRef = useRef<object | null>(null);

  useEffect(() => {
    // Setup restores the flag so an effect replay can never permanently disable
    // request ownership; cleanup marks the instance gone on unmount.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const searchActive = searchQuery.trim().length > 0;
  const historicalSearchActive =
    HISTORICAL_SEARCH_UI && searchActive && searchScope === 'history';
  historicalActiveRef.current = historicalSearchActive;
  const historicalInput = useMemo<HistoricalSearchHomeInput>(
    () => ({
      accountId,
      accountGeneration,
      active: historicalSearchActive,
      query: searchQuery,
      displayCurrency: homeCurrency,
    }),
    [
      accountGeneration,
      accountId,
      historicalSearchActive,
      homeCurrency,
      searchQuery,
    ],
  );
  const historicalInputRef = useRef(historicalInput);
  historicalInputRef.current = historicalInput;
  const historicalSnapshotOwned = historicalHomeSnapshotOwnedBy(
    historicalSnapshot,
    historicalInput,
  );
  const clearSearch = useCallback(() => {
    setSearchQuery('');
    setSearchScope('month');
  }, []);
  const datasetReady = loadedMonth === visibleMonth;
  const searchFieldTrailingAction: SearchFieldTrailingAction =
    searchQuery.length > 0
      ? {
          onTrailingIconPress: clearSearch,
          trailingIconAccessibilityLabel: t('home.clearSearchA11y'),
        }
      : {};

  useEffect(
    () => historicalLifecycle.subscribe(setHistoricalSnapshot),
    [historicalLifecycle],
  );

  useLayoutEffect(() => {
    historicalLifecycle.setInput(historicalInput);
    setHistoricalSnapshot(historicalLifecycle.getState());
  }, [historicalInput, historicalLifecycle]);

  const refreshCurrentHistorical = useCallback(() => {
    const input = historicalInputRef.current;
    const current = historicalLifecycle.getState();
    if (
      !input.active ||
      !historicalActiveRef.current ||
      !historicalHomeSnapshotOwnedBy(current, input)
    ) {
      return;
    }
    historicalLifecycle.refresh();
    setHistoricalSnapshot(historicalLifecycle.getState());
  }, [historicalLifecycle]);

  useEffect(() => {
    // React Strict Mode replays effects without discarding refs. Defer disposal
    // one microtask so the replayed setup can cancel it; a real unmount has no
    // following setup and therefore disposes both owned controllers.
    historicalDisposeTicketRef.current = null;
    return () => {
      const ticket = {};
      historicalDisposeTicketRef.current = ticket;
      queueMicrotask(() => {
        if (historicalDisposeTicketRef.current === ticket) {
          historicalLifecycle.dispose();
        }
      });
    };
  }, [historicalLifecycle]);

  useEffect(() => {
    if (requestedMonth) {
      setVisibleMonth(requestedMonth);
    }
  }, [requestedMonth]);

  useEffect(() => {
    setCollapsedDays(new Set());
    setExpandedUnitKeys(new Set());
    setUnitVisibleCounts({});
    setSearchCollapsedDays(new Set());
    setSearchExpandedUnitKeys(new Set());
    setSearchUnitVisibleCounts({});
    setPurchaseErrorMessage('');
  }, [visibleMonth]);

  useEffect(() => {
    if (!searchActive) {
      setSearchScope('month');
      setSearchCollapsedDays(new Set());
      setSearchExpandedUnitKeys(new Set());
      setSearchUnitVisibleCounts({});
    }
  }, [searchActive]);

  useEffect(() => {
    // A new or changed query shows matching positions by default, dropping any
    // stale full-purchase expansion, pagination, or day collapse from the
    // previous query. Resetting the day collapse too ensures a purchase that now
    // matches is never hidden inside a day the previous query had collapsed.
    setSearchCollapsedDays(new Set());
    setSearchExpandedUnitKeys(new Set());
    setSearchUnitVisibleCounts({});
  }, [searchQuery]);

  useEffect(() => {
    setHistoricalCollapsedDays(new Set());
    setHistoricalExpandedUnitKeys(new Set());
    setHistoricalUnitVisibleCounts({});
  }, [accountGeneration, searchQuery, searchScope]);

  const monthlyExpenses = useMemo(
    () => (loadedMonth === visibleMonth ? expenses : []),
    [expenses, loadedMonth, visibleMonth],
  );

  const needsAttentionExpenses = useMemo(
    () =>
      monthlyExpenses.filter(
        (expense) =>
          expense.categorySlug === 'uncategorized' ||
          expense.fxRateDate === null,
      ),
    [monthlyExpenses],
  );
  const visibleExpenses = useMemo(
    () =>
      needsAttentionOnly && needsAttentionExpenses.length > 0
        ? needsAttentionExpenses
        : monthlyExpenses,
    [monthlyExpenses, needsAttentionExpenses, needsAttentionOnly],
  );
  const anchorRateKey = `${visibleMonth}:${homeCurrency}`;
  const neededAnchorRateDates = useMemo(
    () => [
      ...new Set(
        monthlyExpenses
          .filter((expense) =>
            expensesNeedAnchorRate([expense], homeCurrency),
          )
          .map((expense) => expense.occurredOn),
      ),
    ],
    [homeCurrency, monthlyExpenses],
  );
  const neededAnchorRateDatesKey = neededAnchorRateDates.join(',');
  const needsAnchorRates =
    ANCHOR_DISPLAY &&
    !homeCurrencyLoading &&
    homeCurrency !== ANCHOR_CURRENCY &&
    neededAnchorRateDates.length > 0;

  useEffect(() => {
    if (!needsAnchorRates) {
      setAnchorRatesLoading(false);
      return;
    }

    let active = true;
    setAnchorRateCache({ key: '', rates: [] });
    setAnchorRatesLoading(true);

    void ensureAnchorRatesForRange(homeCurrency, neededAnchorRateDates)
      .then((rates) => {
        if (active) {
          setAnchorRateCache({ key: anchorRateKey, rates });
        }
      })
      .catch((error: unknown) => {
        console.error('Unable to load Home anchor FX rates:', error);
        if (active) {
          setAnchorRateCache({ key: anchorRateKey, rates: [] });
        }
      })
      .finally(() => {
        if (active) {
          setAnchorRatesLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [
    anchorRateKey,
    homeCurrency,
    neededAnchorRateDatesKey,
    needsAnchorRates,
  ]);

  const showSecondaryCurrency =
    ANCHOR_DISPLAY &&
    secondaryCurrency !== null &&
    secondaryCurrency !== homeCurrency;
  const secondaryRateKey = `${visibleMonth}:${secondaryCurrency ?? 'off'}`;
  const neededSecondaryRateDates = useMemo(() => {
    if (!secondaryCurrency) {
      return [];
    }

    return [
      ...new Set(
        monthlyExpenses
          .filter((expense) =>
            expensesNeedAnchorRate([expense], secondaryCurrency),
          )
          .map((expense) => expense.occurredOn),
      ),
    ];
  }, [monthlyExpenses, secondaryCurrency]);
  const neededSecondaryRateDatesKey = neededSecondaryRateDates.join(',');
  const needsSecondaryRates =
    showSecondaryCurrency &&
    secondaryCurrency !== ANCHOR_CURRENCY &&
    neededSecondaryRateDates.length > 0;

  useEffect(() => {
    if (!needsSecondaryRates || !secondaryCurrency) {
      setSecondaryRatesLoading(false);
      return;
    }

    let active = true;
    setSecondaryRateCache({ key: '', rates: [] });
    setSecondaryRatesLoading(true);

    void ensureAnchorRatesForRange(
      secondaryCurrency,
      neededSecondaryRateDates,
    )
      .then((rates) => {
        if (active) {
          setSecondaryRateCache({ key: secondaryRateKey, rates });
        }
      })
      .catch((error: unknown) => {
        console.error('Unable to load secondary Home FX rates:', error);
        if (active) {
          setSecondaryRateCache({ key: secondaryRateKey, rates: [] });
        }
      })
      .finally(() => {
        if (active) {
          setSecondaryRatesLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [
    neededSecondaryRateDatesKey,
    needsSecondaryRates,
    secondaryCurrency,
    secondaryRateKey,
  ]);

  // Single owner of month-expense loading for every trigger — initial load, month
  // change, focus refresh, retry and post-delete refresh. Only the latest request
  // (by id) for the still-selected month on a mounted screen writes the dataset,
  // error and loading states, so a superseded or stale request can neither
  // overwrite the current dataset nor leave loading stuck.
  const loadExpenses = useCallback(
    async (
      month: string,
      options: {
        showLoading?: boolean;
        failMessage?: string;
        onApplied?: () => void;
      } = {},
    ) => {
      const requestId = (expenseRequestRef.current += 1);
      const owns = () =>
        mountedRef.current &&
        requestId === expenseRequestRef.current &&
        visibleMonthRef.current === month;

      if (options.showLoading !== false) {
        setLoading(true);
      }
      setErrorMessage('');

      try {
        const loadedExpenses = await listExpensesByMonth(month);
        if (owns()) {
          setExpenses(loadedExpenses);
          setLoadedMonth(month);
          options.onApplied?.();
        }
      } catch (error: unknown) {
        console.error('Unable to load month expenses:', error);
        if (owns()) {
          setErrorMessage(options.failMessage ?? t('home.errorLoad'));
        }
      } finally {
        if (owns()) {
          setLoading(false);
        }
      }
    },
    [t],
  );

  useFocusEffect(
    useCallback(() => {
      void loadExpenses(visibleMonth);
      const refreshAfterEdit = refreshHistoricalOnFocusRef.current;
      refreshHistoricalOnFocusRef.current = false;
      if (refreshAfterEdit) {
        refreshCurrentHistorical();
      }
      return () => {
        // Leaving the screen (blur) or unmounting supersedes the in-flight focus
        // load so a late response cannot apply after the user has moved on.
        expenseRequestRef.current += 1;
      };
    }, [loadExpenses, refreshCurrentHistorical, retryKey, visibleMonth]),
  );

  const purchaseSearchIndex = useMemo(
    () => buildPurchaseSearchIndex(monthlyExpenses),
    [monthlyExpenses],
  );
  // Empty or whitespace-only queries render the ordinary feed, so skip purchase
  // result assembly entirely rather than assembling every purchase unused.
  const purchaseSearchResults = useMemo(
    () =>
      searchActive && !historicalSearchActive
        ? searchPurchaseIndex(purchaseSearchIndex, searchQuery)
        : EMPTY_SEARCH_RESULTS,
    [
      historicalSearchActive,
      purchaseSearchIndex,
      searchActive,
      searchQuery,
    ],
  );
  // Matching persisted records per purchase, kept separate from the complete
  // purchase so rows can show matches by default without narrowing unit.expenses
  // or re-running the search engine per row. Keyed by day + purchase so a receipt
  // whose expenses span two local dates keeps each day's matches distinct, and
  // the already-immutable matching arrays are stored without copying.
  const searchMatchesByKey = useMemo(() => {
    const matches = new Map<string, readonly Expense[]>();
    for (const day of purchaseSearchResults.days) {
      for (const result of day.results) {
        matches.set(
          purchasePresentationKey(day.date, result.purchase.key),
          result.matchingExpenses,
        );
      }
    }
    return matches;
  }, [purchaseSearchResults.days]);
  const historicalRetrieval = historicalSnapshotOwned
    ? historicalSnapshot.retrieval
    : null;
  const historicalLoaded =
    historicalRetrieval &&
    historicalRetrieval.capability.status !== 'unavailable'
    ? historicalLoadedResult(historicalRetrieval.search)
    : null;
  const historicalDisplayResult =
    historicalSnapshotOwned && historicalSnapshot.display.status !== 'inactive'
      ? historicalSnapshot.display.result
      : null;
  const historicalMatchesByKey = useMemo(() => {
    const matches = new Map<string, readonly Expense[]>();
    for (const group of historicalLoaded?.groups ?? []) {
      matches.set(historicalPresentationKey(group), group.matchingExpenses);
    }
    return matches;
  }, [historicalLoaded?.groups]);
  const historicalDisplayByKey = useMemo(() => {
    const displays = new Map<string, HistoricalPurchaseDisplay>();
    if (historicalDisplayResult?.currency !== homeCurrency) {
      return displays;
    }
    const ownedGroups = new Map(
      (historicalLoaded?.groups ?? []).map((group) => [
        historicalPresentationKey(group),
        group,
      ] as const),
    );
    for (const item of historicalDisplayResult?.groups ?? []) {
      const key = historicalPresentationKey(item.group);
      if (ownedGroups.get(key) === item.group) {
        displays.set(key, item);
      }
    }
    return displays;
  }, [historicalDisplayResult, historicalLoaded?.groups, homeCurrency]);

  const groups = useMemo(
    () => groupExpensesByDate(visibleExpenses),
    [visibleExpenses],
  );
  const rateAt = useMemo<RateLookup>(() => {
    if (
      homeCurrency === ANCHOR_CURRENCY ||
      anchorRateCache.key !== anchorRateKey
    ) {
      return () => null;
    }

    return (dateISO) =>
      pickRateOnOrBefore(
        anchorRateCache.rates,
        homeCurrency,
        dateISO,
      )?.ratePerEur ?? null;
  }, [anchorRateCache, anchorRateKey, homeCurrency]);
  const secondaryRateAt = useMemo<RateLookup>(() => {
    if (
      secondaryCurrency === null ||
      secondaryCurrency === ANCHOR_CURRENCY ||
      secondaryRateCache.key !== secondaryRateKey
    ) {
      return () => null;
    }

    return (dateISO) =>
      pickRateOnOrBefore(
        secondaryRateCache.rates,
        secondaryCurrency,
        dateISO,
      )?.ratePerEur ?? null;
  }, [secondaryCurrency, secondaryRateCache, secondaryRateKey]);
  const ordinarySections = useMemo(
    () => {
      if (!ANCHOR_DISPLAY) {
        return buildDaySections(groups, collapsedDays, 'RSD');
      }

      return groups.map((group) => {
        const units = buildPurchaseUnits(group.expenses);
        return {
          data: collapsedDays.has(group.date) ? [] : units,
          date: group.date,
          dayTotal: aggregateDisplayAmounts(
            group.expenses,
            homeCurrency,
            rateAt,
          ).cents,
          units,
        };
      });
    },
    [collapsedDays, groups, homeCurrency, rateAt],
  );
  const searchSections = useMemo<HomeDaySection[]>(
    () =>
      purchaseSearchResults.days.map((day) => {
        const units = day.results.map(({ purchase }) => purchase);
        return {
          data: searchCollapsedDays.has(day.date) ? [] : units,
          date: day.date,
          // Day totals are deliberately hidden during search: the visible
          // purchases are a subset of the day, while every purchase itself
          // still carries its complete expenses and full display amount.
          dayTotal: 0,
          units,
        };
      }),
    [purchaseSearchResults.days, searchCollapsedDays],
  );
  const historicalSections = useMemo<HomeDaySection[]>(() => {
    const sections: HomeDaySection[] = [];
    const byDate = new Map<string, HomeDaySection>();
    for (const group of historicalLoaded?.groups ?? []) {
      let section = byDate.get(group.occurredOn);
      if (!section) {
        section = {
          data: [],
          date: group.occurredOn,
          dayTotal: 0,
          units: [],
        };
        byDate.set(group.occurredOn, section);
        sections.push(section);
      }
      section.units.push(group.purchase);
    }
    return sections.map((section) => ({
      ...section,
      data: historicalCollapsedDays.has(section.date) ? [] : section.units,
    }));
  }, [historicalCollapsedDays, historicalLoaded?.groups]);
  const sections = historicalSearchActive
    ? historicalSections
    : searchActive
      ? searchSections
      : ordinarySections;
  const monthTotals = useMemo(
    () => ({
      rsd: monthlyExpenses.reduce(
        (sum, expense) =>
          sum + amountForCurrency(expense, 'RSD'),
        0,
      ),
      eur: monthlyExpenses.reduce(
        (sum, expense) => sum + amountForCurrency(expense, 'EUR'),
        0,
      ),
      usd: monthlyExpenses.reduce(
        (sum, expense) => sum + amountForCurrency(expense, 'USD'),
        0,
      ),
    }),
    [monthlyExpenses],
  );
  const anchorMonthTotal = useMemo(
    () =>
      ANCHOR_DISPLAY
        ? aggregateDisplayAmounts(monthlyExpenses, homeCurrency, rateAt)
        : { cents: 0, unavailable: 0 },
    [monthlyExpenses, homeCurrency, rateAt],
  );
  const secondaryMonthTotal = useMemo(
    () =>
      showSecondaryCurrency && secondaryCurrency
        ? aggregateDisplayAmounts(
            monthlyExpenses,
            secondaryCurrency,
            secondaryRateAt,
          ).cents
        : null,
    [
      monthlyExpenses,
      secondaryCurrency,
      secondaryRateAt,
      showSecondaryCurrency,
    ],
  );
  const secondaryRatesPending =
    needsSecondaryRates &&
    (secondaryRatesLoading ||
      secondaryRateCache.key !== secondaryRateKey);
  const monthName = formatMonthName(visibleMonth, locale);
  const monthPrepositional = formatMonthPrepositional(visibleMonth, locale);

  const historicalStatusElement = useMemo(() => {
    if (!historicalSearchActive) {
      return null;
    }
    if (!historicalSnapshotOwned || historicalRetrieval === null) {
      return (
        <View style={styles.searchStatus}>
          <Text style={styles.searchHint}>{t('home.historyChecking')}</Text>
        </View>
      );
    }

    const { capability, search } = historicalRetrieval;
    if (capability.status === 'checking' || capability.status === 'unknown') {
      return (
        <View style={styles.searchStatus}>
          <Text style={styles.searchHint}>{t('home.historyChecking')}</Text>
        </View>
      );
    }
    if (capability.status === 'unavailable') {
      return (
        <StatusBanner
          action={{
            label: t('home.searchScopeMonth'),
            onPress: () => setSearchScope('month'),
          }}
          message={t('home.historyUnavailable')}
          tone="warning"
        />
      );
    }
    if (capability.status === 'failure') {
      return (
        <StatusBanner
          action={{
            label: t('home.retry'),
            onPress: historicalLifecycle.retryCapability,
          }}
          message={t('home.historyCapabilityFailed')}
          tone="error"
        />
      );
    }
    if (search.status === 'waiting-capability') {
      return (
        <View style={styles.searchStatus}>
          <Text style={styles.searchHint}>{t('home.historyChecking')}</Text>
        </View>
      );
    }
    if (search.status === 'debouncing') {
      return (
        <View style={styles.searchStatus}>
          <Text style={styles.searchHint}>{t('home.historyWaiting')}</Text>
        </View>
      );
    }
    if (search.status === 'initial-loading') {
      return (
        <View style={styles.searchStatus}>
          <Text style={styles.searchHint}>{t('home.historyLoading')}</Text>
          <ActivityIndicator color={colors.icon.secondary} size="small" />
        </View>
      );
    }
    if (search.status === 'initial-failure') {
      const message =
        search.error.kind === 'response-too-large'
          ? t('home.historyTooLarge')
          : search.error.kind === 'invalid-argument'
            ? t('home.historyInvalidQuery')
            : t('home.historySearchFailed');
      return (
        <StatusBanner
          action={{
            label: t('home.retry'),
            onPress: historicalLifecycle.retrySearch,
          }}
          message={message}
          tone="error"
        />
      );
    }
    if (historicalSnapshot.display.status === 'failure') {
      return (
        <StatusBanner
          action={{
            label: t('home.retry'),
            onPress: historicalLifecycle.retryDisplay,
          }}
          message={t('home.historyFxFailed')}
          tone="error"
        />
      );
    }
    if (historicalSnapshot.display.status === 'missing-rates') {
      return (
        <StatusBanner
          action={{
            label: t('home.retry'),
            onPress: historicalLifecycle.retryDisplay,
          }}
          message={t('home.historyFxMissing')}
          tone="warning"
        />
      );
    }
    if (historicalSnapshot.display.status === 'loading') {
      return (
        <View style={styles.searchStatus}>
          <Text style={styles.searchHint}>{t('home.historyFxLoading')}</Text>
        </View>
      );
    }
    return null;
  }, [
    colors.icon.secondary,
    historicalLifecycle,
    historicalRetrieval,
    historicalSearchActive,
    historicalSnapshot.display,
    historicalSnapshotOwned,
    styles.searchHint,
    styles.searchStatus,
    t,
  ]);

  const listHeaderElement = useMemo(
    () => (
      <View style={styles.listHeader}>
        <View style={styles.balanceGroup}>
          <View style={styles.homeHeader}>
            <Pressable
              accessibilityLabel={t('home.selectMonth')}
              accessibilityRole="button"
              onPress={() => setMonthPickerVisible(true)}
              style={({ pressed }) => [
                styles.monthPickerButton,
                pressed && styles.pressed,
              ]}
            >
              <Text numberOfLines={1} style={styles.headerMonth}>
                {monthName}
              </Text>
              <Feather
                color={colors.icon.primary}
                name="chevron-down"
                size={theme.scale.size.iconMd}
              />
            </Pressable>
          </View>

          <View style={styles.heroCard}>
            <View style={styles.hero}>
              <Text style={styles.heroTitle}>
                {t('home.spentIn', { month: monthPrepositional })}
              </Text>
              {anchorRatesLoading ? (
                <ActivityIndicator
                  color={colors.icon.secondary}
                  size="small"
                />
              ) : (
                <Text
                  adjustsFontSizeToFit
                  numberOfLines={1}
                  style={styles.heroAmount}
                >
                  {ANCHOR_DISPLAY
                    ? formatMoney(anchorMonthTotal.cents)
                    : formatMoney(monthTotals.rsd)}
                  <Text style={styles.heroCurrency}>
                    {ANCHOR_DISPLAY ? ` ${homeCurrency}` : ' RSD'}
                  </Text>
                </Text>
              )}
              {!ANCHOR_DISPLAY ? (
                <Text numberOfLines={1} style={styles.heroEquivalents}>
                  {`≈ ${formatMoney(monthTotals.eur)} €   ·   ≈ ${formatMoney(monthTotals.usd)} $`}
                </Text>
              ) : showSecondaryCurrency ? (
                secondaryRatesPending ? (
                  <ActivityIndicator
                    color={colors.icon.secondary}
                    size="small"
                  />
                ) : secondaryMonthTotal !== null ? (
                  <Text numberOfLines={1} style={styles.heroEquivalents}>
                    {formatMoney(secondaryMonthTotal)} {secondaryCurrency}
                  </Text>
                ) : null
              ) : null}
              {ANCHOR_DISPLAY &&
              !anchorRatesLoading &&
              anchorMonthTotal.unavailable > 0 ? (
                <Text style={styles.heroEquivalents}>
                  {t('home.unconverted', {
                    count: anchorMonthTotal.unavailable,
                  })}
                </Text>
              ) : null}
            </View>
          </View>
        </View>

        <View style={styles.searchGroup}>
          <SearchField
            accessibilityLabel={t('home.searchA11y')}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus={false}
            onChangeText={setSearchQuery}
            placeholder={t('home.searchPlaceholder')}
            trailingIcon={searchQuery.length > 0 ? 'x' : undefined}
            value={searchQuery}
            {...searchFieldTrailingAction}
          />
          {searchActive && HISTORICAL_SEARCH_UI ? (
            <View
              accessibilityLabel={t('home.searchScopeA11y')}
              accessibilityRole="radiogroup"
              style={styles.searchScope}
            >
              {(['month', 'history'] as const).map((scope) => {
                const selected = searchScope === scope;
                return (
                  <Pressable
                    accessibilityLabel={t(
                      scope === 'month'
                        ? 'home.searchScopeMonth'
                        : 'home.searchScopeHistory',
                    )}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected }}
                    key={scope}
                    onPress={() => setSearchScope(scope)}
                    style={({ pressed }) => [
                      styles.searchScopeOption,
                      selected && styles.searchScopeOptionSelected,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text
                      style={[
                        styles.searchScopeLabel,
                        selected && styles.searchScopeLabelSelected,
                      ]}
                    >
                      {t(
                        scope === 'month'
                          ? 'home.searchScopeMonth'
                          : 'home.searchScopeHistory',
                      )}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {historicalSearchActive ? (
            historicalLoaded ? (
              <View style={styles.searchStatus}>
                <Text style={styles.searchResultCount}>
                  {t('home.historyLoadedCount', {
                    count: historicalLoaded.purchaseCount,
                  })}
                </Text>
                <Text style={styles.searchHint}>
                  {t('home.historyScopeHint')}
                </Text>
              </View>
            ) : null
          ) : searchActive && datasetReady && !loading && !errorMessage ? (
            <View style={styles.searchStatus}>
              <Text style={styles.searchResultCount}>
                {t('home.searchResultCount', {
                  count: purchaseSearchResults.purchaseCount,
                })}
              </Text>
              {needsAttentionOnly ? (
                <Text style={styles.searchHint}>
                  {t('home.searchAllExpensesHint')}
                </Text>
              ) : null}
            </View>
          ) : null}
          {historicalStatusElement}
        </View>

        {needsAttentionExpenses.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: needsAttentionOnly }}
            onPress={() => setNeedsAttentionOnly((current) => !current)}
            style={({ pressed }) => [
              styles.triageChip,
              needsAttentionOnly && styles.triageChipSelected,
              pressed && styles.pressed,
            ]}
          >
            <Text
              style={[
                styles.triageChipText,
                needsAttentionOnly && styles.triageChipTextSelected,
              ]}
            >
              {t('home.needsReview', {
                count: needsAttentionExpenses.length,
              })}
            </Text>
          </Pressable>
        ) : null}

        {errorMessage ? (
          <StatusBanner
            action={{
              label: t('home.retry'),
              onPress: () => setRetryKey((current) => current + 1),
            }}
            message={errorMessage}
            tone="error"
          />
        ) : null}

        {purchaseErrorMessage ? (
          <View style={styles.errorState}>
            <Text style={styles.errorText}>{purchaseErrorMessage}</Text>
          </View>
        ) : null}

        {loading && !historicalSearchActive ? <LoadingScreen compact /> : null}
      </View>
    ),
    [
      errorMessage,
      datasetReady,
      anchorMonthTotal,
      anchorRatesLoading,
      homeCurrency,
      loading,
      monthName,
      monthPrepositional,
      monthTotals,
      needsAttentionExpenses.length,
      needsAttentionOnly,
      purchaseSearchResults.purchaseCount,
      purchaseErrorMessage,
      searchActive,
      searchScope,
      searchQuery,
      historicalLoaded,
      historicalSearchActive,
      historicalStatusElement,
      secondaryCurrency,
      secondaryMonthTotal,
      secondaryRatesPending,
      showSecondaryCurrency,
      colors.icon.primary,
      colors.icon.secondary,
      styles,
      t,
    ],
  );

  const listEmptyElement = useMemo(
    () => {
      if (historicalSearchActive) {
        if (!historicalSnapshotOwned || historicalRetrieval === null) {
          return null;
        }
        const search = historicalRetrieval.search;
        if (
          historicalRetrieval.capability.status === 'available' &&
          (search.status === 'success-empty' || search.status === 'idle')
        ) {
          return (
            <View style={styles.emptyState}>
              <Text style={styles.emptyTitle}>
                {t('home.searchEmptyTitle')}
              </Text>
              <Text style={styles.emptyHint}>
                {t('home.historyEmptySubtitle')}
              </Text>
              <Button
                label={t('home.clearSearch')}
                onPress={clearSearch}
                variant="surface"
              />
            </View>
          );
        }
        return null;
      }
      if (loading || errorMessage || !datasetReady) {
        return null;
      }

      if (monthlyExpenses.length === 0) {
        return (
          <View style={styles.emptyState}>
            <Text style={styles.emptyTitle}>{t('home.emptyTitle')}</Text>
            <Text style={styles.emptyHint}>{t('home.emptySubtitle')}</Text>
          </View>
        );
      }

      if (searchActive && purchaseSearchResults.purchaseCount === 0) {
        return (
          <View style={styles.emptyState}>
            <Text style={styles.emptyTitle}>
              {t('home.searchEmptyTitle')}
            </Text>
            <Text style={styles.emptyHint}>
              {t('home.searchEmptySubtitle')}
            </Text>
            <Button
              label={t('home.clearSearch')}
              onPress={clearSearch}
              variant="surface"
            />
          </View>
        );
      }

      return sections.length === 0 ? (
        <View style={styles.emptyState}>
          <Text style={styles.emptyTitle}>{t('home.emptyTitle')}</Text>
          <Text style={styles.emptyHint}>{t('home.emptySubtitle')}</Text>
        </View>
      ) : null;
    },
    [
      datasetReady,
      clearSearch,
      errorMessage,
      historicalRetrieval,
      historicalSearchActive,
      historicalSnapshotOwned,
      loading,
      monthlyExpenses.length,
      purchaseSearchResults.purchaseCount,
      searchActive,
      sections.length,
      styles,
      t,
    ],
  );

  const listSections = useMemo(
    () =>
      historicalSearchActive
        ? historicalSnapshotOwned
          ? sections
          : []
        : loading || errorMessage || !datasetReady
          ? []
          : sections,
    [
      datasetReady,
      errorMessage,
      historicalSearchActive,
      historicalSnapshotOwned,
      loading,
      sections,
    ],
  );

  function toggleDay(date: string) {
    const setDays = historicalSearchActive
      ? setHistoricalCollapsedDays
      : searchActive
        ? setSearchCollapsedDays
        : setCollapsedDays;
    setDays((current) => {
      const next = new Set(current);
      if (next.has(date)) {
        next.delete(date);
      } else {
        next.add(date);
      }
      return next;
    });
  }

  function toggleUnit(unitKey: string) {
    const currentExpandedKeys = historicalSearchActive
      ? historicalExpandedUnitKeys
      : searchActive
        ? searchExpandedUnitKeys
        : expandedUnitKeys;
    const setExpandedKeys = historicalSearchActive
      ? setHistoricalExpandedUnitKeys
      : searchActive
        ? setSearchExpandedUnitKeys
        : setExpandedUnitKeys;
    const setVisibleCounts = historicalSearchActive
      ? setHistoricalUnitVisibleCounts
      : searchActive
        ? setSearchUnitVisibleCounts
        : setUnitVisibleCounts;
    const willExpand = !currentExpandedKeys.has(unitKey);

    setExpandedKeys((current) => {
      const next = new Set(current);
      if (willExpand) {
        next.add(unitKey);
      } else {
        next.delete(unitKey);
      }
      return next;
    });
    setVisibleCounts((current) => {
      if (willExpand) {
        return { ...current, [unitKey]: expensePageSize };
      }

      const next = { ...current };
      delete next[unitKey];
      return next;
    });
  }

  function showMoreUnit(unitKey: string) {
    const setVisibleCounts = historicalSearchActive
      ? setHistoricalUnitVisibleCounts
      : searchActive
        ? setSearchUnitVisibleCounts
        : setUnitVisibleCounts;
    setVisibleCounts((current) => ({
      ...current,
      [unitKey]: (current[unitKey] ?? expensePageSize) + expensePageSize,
    }));
  }

  const historicalFooterElement = useMemo(() => {
    if (
      !historicalSearchActive ||
      !historicalSnapshotOwned ||
      historicalRetrieval === null
    ) {
      return null;
    }
    const { search } = historicalRetrieval;
    if (historicalRetrieval.capability.status === 'unavailable') {
      return null;
    }
    if (search.status === 'pagination-failure') {
      const refreshRequired = search.error.kind === 'invalid-response';
      return (
        <View style={styles.historicalFooter}>
          <StatusBanner
            action={{
              label: t(
                refreshRequired ? 'home.historyRefreshResults' : 'home.retry',
              ),
              onPress: refreshRequired
                ? historicalLifecycle.refresh
                : historicalLifecycle.retrySearch,
            }}
            message={t(
              refreshRequired
                ? 'home.historyPaginationRefreshRequired'
                : 'home.historyPaginationFailed',
            )}
            tone="error"
          />
        </View>
      );
    }
    const loaded = historicalLoadedResult(search);
    if (!loaded || (!loaded.hasMore && search.status !== 'loading-more')) {
      return null;
    }
    return (
      <View style={styles.historicalFooter}>
        <Button
          fullWidth
          label={t('home.historyLoadMore')}
          loading={search.status === 'loading-more'}
          onPress={historicalLifecycle.loadMore}
          variant="surface"
        />
      </View>
    );
  }, [
    historicalLifecycle,
    historicalRetrieval,
    historicalSearchActive,
    historicalSnapshotOwned,
    styles.historicalFooter,
    t,
  ]);

  function requestPurchaseDelete(unit: PurchaseUnit, stateKey: string) {
    setPendingPurchaseDelete({
      expenseCount: unit.expenses.length,
      expenseIds: unit.expenses.map((expense) => expense.id),
      receiptId: unit.receiptId,
      // The day-qualified presentation key, so post-delete cleanup clears the
      // exact search expansion/pagination entry for this day's purchase.
      unitKey: stateKey,
    });
  }

  async function handlePurchaseDelete() {
    if (!pendingPurchaseDelete || deleteInFlightRef.current) {
      return;
    }
    deleteInFlightRef.current = true;

    const { expenseIds, receiptId, unitKey } = pendingPurchaseDelete;
    let deletionFailed = false;
    let blockedMessage: string | null = null;

    setDeletingPurchase(true);
    setPurchaseErrorMessage('');

    try {
      // Preflight (receipt-backed purchases only): prove the confirmed expense
      // ids are the receipt's complete persisted membership — across all dates
      // and months, never only the loaded month or filtered feed — before any
      // mutation. Fail closed on a mismatch or a failed verification read, so a
      // subset delete can never detach surviving line items (receipt_id is
      // ON DELETE SET NULL). Manual expenses carry no receipt, so they skip it.
      if (receiptId !== null) {
        let membership: string[] | null = null;
        try {
          // Bound to the account that opened this Home instance: a mismatch is
          // rejected before any membership database access.
          membership = await listReceiptExpenseIds(receiptId, accountId);
        } catch (error: unknown) {
          console.error('Unable to verify receipt membership:', error);
        }
        // The account or screen may have become invalid while the read was
        // pending; never start destructive mutations on a gone instance.
        if (!mountedRef.current) {
          return;
        }
        if (membership === null) {
          blockedMessage = t('home.deleteVerifyFailed');
        } else if (!sameIdSet(expenseIds, membership)) {
          blockedMessage = t('home.deleteIncompleteMembership');
        }
      }

      if (blockedMessage === null) {
        try {
          // Delete the complete purchase — every original expense id plus the
          // receipt — not just the items currently matching a search. The
          // guarded deleteReceipt refuses to remove a receipt that still has
          // linked expenses, so a concurrent insert cannot detach survivors.
          for (const expenseId of expenseIds) {
            await deleteExpense(expenseId);
          }
          if (receiptId !== null) {
            await deleteReceipt(receiptId, accountId);
          }
        } catch (error: unknown) {
          deletionFailed = true;
          console.error('Unable to delete the complete purchase:', error);
        }

        if (!deletionFailed && mountedRef.current) {
          toast.success(t('toast.expenseDeleted'));
        }

        // Refresh the month the user is on NOW — not the one captured before the
        // deletion awaited — through the shared loader, so the winning request
        // settles loading/error consistently and an obsolete deletion completion
        // cannot supersede a newer month's request. If this screen unmounted
        // during the deletion (e.g. an account change), start no new read. A
        // failure after mutations began (including the receipt kept because
        // linked expenses remain) reports the honest partial-delete message.
        if (mountedRef.current) {
          refreshCurrentHistorical();
          await loadExpenses(visibleMonthRef.current, {
            showLoading: false,
            failMessage: deletionFailed
              ? t('home.deleteErrorBoth')
              : t('home.deleteErrorRefresh'),
            onApplied: deletionFailed
              ? () => setPurchaseErrorMessage(t('home.deleteErrorPartial'))
              : undefined,
          });
        }
      } else if (mountedRef.current) {
        // Nothing was mutated: surface the honest safety message and leave the
        // dataset untouched — no success toast, no refresh.
        setPurchaseErrorMessage(blockedMessage);
      }
    } finally {
      deleteInFlightRef.current = false;
      if (mountedRef.current) {
        setDeletingPurchase(false);
        setPendingPurchaseDelete(null);
        // On a blocked purchase nothing changed, so keep the row's expansion so
        // the user can open the receipt and review every item before retrying.
        if (blockedMessage === null) {
          setExpandedUnitKeys((current) => {
            const next = new Set(current);
            next.delete(unitKey);
            return next;
          });
          setSearchExpandedUnitKeys((current) => {
            const next = new Set(current);
            next.delete(unitKey);
            return next;
          });
          setHistoricalExpandedUnitKeys((current) => {
            const next = new Set(current);
            next.delete(unitKey);
            return next;
          });
          setUnitVisibleCounts((current) => {
            const next = { ...current };
            delete next[unitKey];
            return next;
          });
          setSearchUnitVisibleCounts((current) => {
            const next = { ...current };
            delete next[unitKey];
            return next;
          });
          setHistoricalUnitVisibleCounts((current) => {
            const next = { ...current };
            delete next[unitKey];
            return next;
          });
        }
      }
    }
  }

  return (
    <View style={styles.screen}>
      <FlatList<HomeDaySection>
        contentContainerStyle={styles.content}
        data={listSections}
        ItemSeparatorComponent={DayCardSeparator}
        keyExtractor={(section) => section.date}
        ListEmptyComponent={listEmptyElement}
        ListFooterComponent={historicalFooterElement}
        ListHeaderComponent={listHeaderElement}
        renderItem={({ item: section }) => {
          const collapsed = historicalSearchActive
            ? historicalCollapsedDays.has(section.date)
            : searchActive
              ? searchCollapsedDays.has(section.date)
              : collapsedDays.has(section.date);
          const renderedExpandedUnitKeys = historicalSearchActive
            ? historicalExpandedUnitKeys
            : searchActive
              ? searchExpandedUnitKeys
              : expandedUnitKeys;
          const renderedUnitVisibleCounts = historicalSearchActive
            ? historicalUnitVisibleCounts
            : searchActive
              ? searchUnitVisibleCounts
              : unitVisibleCounts;

          return (
            <View style={styles.dayCard}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: !collapsed }}
                onPress={() => toggleDay(section.date)}
                style={({ pressed }) => [
                  styles.dayHeader,
                  pressed && styles.rowPressed,
                ]}
              >
                <Text numberOfLines={1} style={styles.dayTitle}>
                  {historicalSearchActive
                    ? formatLongDate(section.date, locale)
                    : formatDayHeader(section.date, locale)}
                </Text>
                {searchActive ? null : anchorRatesLoading &&
                expensesNeedAnchorRate(
                  section.units.flatMap((unit) => unit.expenses),
                  homeCurrency,
                ) ? (
                  <ActivityIndicator
                    color={colors.icon.secondary}
                    size="small"
                  />
                ) : (
                  <Text numberOfLines={1} style={styles.dayTotal}>
                    {ANCHOR_DISPLAY
                      ? `${
                          formatMoney(section.dayTotal)
                        } ${homeCurrency}`
                      : `${formatMoney(section.dayTotal)} RSD`}
                  </Text>
                )}
              </Pressable>

              {!collapsed
                ? section.units.map((unit, index) => {
                    const expense = unit.expenses[0];

                    if (!expense) {
                      return null;
                    }

                    const receiptId = unit.receiptId;
                    // Day-qualified in both modes so two day groups sharing a
                    // receipt key never share expansion, pagination or matches.
                    // Ordinary and search still use separate state sets.
                    const stateKey = purchasePresentationKey(
                      section.date,
                      unit.key,
                    );

                    return (
                      <View key={unit.key}>
                        <PurchaseRow
                          anchorRatesLoading={
                            historicalSearchActive ? false : anchorRatesLoading
                          }
                          displayCurrency={homeCurrency}
                          expanded={renderedExpandedUnitKeys.has(stateKey)}
                          historicalDisplay={
                            historicalSearchActive
                              ? historicalDisplayByKey.get(stateKey)
                              : undefined
                          }
                          historicalDisplayStatus={
                            historicalSnapshotOwned
                              ? historicalSnapshot.display.status
                              : 'inactive'
                          }
                          historicalMode={historicalSearchActive}
                          matchingExpenses={
                            historicalSearchActive
                              ? historicalMatchesByKey.get(stateKey) ?? []
                              : searchActive
                              ? searchMatchesByKey.get(stateKey) ?? []
                              : undefined
                          }
                          searchMode={searchActive}
                          onDelete={() => requestPurchaseDelete(unit, stateKey)}
                          onEdit={
                            receiptId !== null
                              ? () =>
                                  {
                                    refreshHistoricalOnFocusRef.current =
                                      historicalSearchActive;
                                    router.push(
                                      `/(app)/receipt/review?receiptId=${encodeURIComponent(receiptId)}`,
                                    );
                                  }
                              : () =>
                                  {
                                    refreshHistoricalOnFocusRef.current =
                                      historicalSearchActive;
                                    router.push(
                                      `/(app)/expense/${expense.id}`,
                                    );
                                  }
                          }
                          onOpenExpense={(expenseId) => {
                            refreshHistoricalOnFocusRef.current =
                              historicalSearchActive;
                            router.push(`/(app)/expense/${expenseId}`);
                          }}
                          onShowMore={() => showMoreUnit(stateKey)}
                          onToggle={() => toggleUnit(stateKey)}
                          rateAt={rateAt}
                          unit={unit}
                          visibleCount={
                            renderedUnitVisibleCounts[stateKey] ??
                            expensePageSize
                          }
                        />
                        {index < section.units.length - 1 ? (
                          <View style={styles.purchaseRowSeparator} />
                        ) : null}
                      </View>
                    );
                  })
                : null}
            </View>
          );
        }}
        style={styles.list}
      />

      <MonthPicker
        currentMonth={currentMonth}
        onClose={() => setMonthPickerVisible(false)}
        onSelect={setVisibleMonth}
        selectedMonth={visibleMonth}
        visible={monthPickerVisible}
      />

      <ConfirmDialog
        confirming={deletingPurchase}
        onCancel={() => {
          if (!deletingPurchase) {
            setPendingPurchaseDelete(null);
          }
        }}
        onConfirm={() => void handlePurchaseDelete()}
        title={
          pendingPurchaseDelete
            ? t('home.confirmDeleteTitle', {
                count: pendingPurchaseDelete.expenseCount,
              })
            : ''
        }
        visible={pendingPurchaseDelete !== null}
      />
    </View>
  );
}

export default function HomeScreen() {
  const { accountGeneration, user } = useAuth();

  if (!user) {
    return <LoadingScreen />;
  }

  return (
    <HomeScreenContent
      accountGeneration={accountGeneration}
      accountId={user.id}
      key={`${user.id}:${accountGeneration}`}
    />
  );
}

const makeStyles = (c: Colors) => StyleSheet.create({
  balanceGroup: {
    gap: theme.scale.space[2],
  },
  content: {
    alignSelf: 'center',
    maxWidth: theme.sizes.maxContentWidth,
    paddingBottom: theme.spacing.listBottom,
    paddingHorizontal: theme.scale.space[4],
    paddingTop: theme.spacing.lg,
    width: '100%',
  },
  dayCard: {
    backgroundColor: c.surface.raised,
    borderColor: c.border.subtle,
    borderRadius: theme.scale.radius.lg,
    borderWidth: theme.scale.stroke.hairline,
    overflow: 'hidden',
  },
  dayCardGap: {
    height: theme.scale.space[4],
  },
  dayHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: theme.scale.space[3],
    justifyContent: 'space-between',
    paddingBottom: theme.scale.space[2],
    paddingHorizontal: theme.scale.space[4],
    paddingTop: theme.scale.space[4],
  },
  dayTitle: {
    ...theme.type.captionDefault,
    color: c.text.secondary,
    flex: 1,
  },
  dayTotal: {
    ...theme.type.amountSecondary,
    color: c.text.secondary,
    fontVariant: [...theme.type.amountSecondary.fontVariant],
    textAlign: 'right',
  },
  deletePurchaseButton: {
    justifyContent: 'center',
    minHeight: theme.sizes.iconButton,
  },
  deletePurchaseText: {
    color: c.status.error.content,
    fontSize: theme.fontSizes.label,
    fontWeight: '600',
  },
  editPurchaseButton: {
    justifyContent: 'center',
    minHeight: theme.sizes.iconButton,
  },
  editPurchaseText: {
    color: c.action.link.rest,
    fontSize: theme.fontSizes.label,
    fontWeight: '600',
  },
  emptyHint: {
    color: c.text.secondary,
    fontSize: theme.fontSizes.label,
    textAlign: 'center',
  },
  emptyState: {
    alignItems: 'center',
    gap: theme.spacing.xs,
    paddingVertical: theme.spacing.xxl,
  },
  emptyTitle: {
    color: c.text.primary,
    fontSize: theme.fontSizes.body,
    fontWeight: '600',
    textAlign: 'center',
  },
  errorState: {
    alignItems: 'center',
    gap: theme.spacing.xs,
  },
  errorText: {
    color: c.status.error.content,
    fontSize: theme.fontSizes.caption,
    textAlign: 'center',
  },
  headerMonth: {
    ...theme.type.titleScreen,
    color: c.text.primary,
    flexShrink: 1,
  },
  hero: {
    gap: theme.scale.space[1],
  },
  heroAmount: {
    ...theme.type.displayHero,
    color: c.text.primary,
  },
  heroCurrency: {
    ...theme.type.titleSection,
    color: c.text.secondary,
  },
  heroEquivalents: {
    ...theme.type.amountSecondary,
    color: c.text.secondary,
    fontVariant: [...theme.type.amountSecondary.fontVariant],
  },
  heroTitle: {
    ...theme.type.captionDefault,
    color: c.text.secondary,
  },
  historicalFooter: {
    paddingTop: theme.scale.space[4],
  },
  heroCard: {
    backgroundColor: c.surface.raised,
    borderColor: c.border.subtle,
    borderRadius: theme.scale.radius.lg,
    borderWidth: theme.scale.stroke.hairline,
    padding: theme.scale.space[4],
  },
  homeHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: theme.scale.space[2],
    paddingVertical: theme.scale.space[1],
  },
  list: {
    flex: 1,
  },
  listHeader: {
    gap: theme.scale.space[4],
    marginBottom: theme.scale.space[4],
  },
  monthPickerButton: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: theme.scale.space[2],
  },
  pressed: {
    opacity: theme.opacity.pressed,
  },
  purchaseActions: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: theme.spacing.sm,
    justifyContent: 'space-between',
  },
  purchaseActionButtons: {
    flexDirection: 'row',
    flexShrink: 1,
    flexWrap: 'wrap',
    gap: theme.spacing.sm,
    justifyContent: 'flex-end',
  },
  purchaseDetails: {
    backgroundColor: c.surface.default,
    borderRadius: theme.radii.card,
    marginBottom: theme.spacing.sm,
    marginLeft: theme.spacing.lg,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.xxs,
  },
  purchaseDetailsTitle: {
    color: c.text.secondary,
    fontSize: theme.fontSizes.label,
    fontWeight: '600',
  },
  purchaseItem: {
    borderBottomColor: c.border.default,
    borderBottomWidth: theme.sizes.border,
  },
  searchMatchedItem: {
    // A restrained accent marks which items matched in the full-purchase view.
    // Nonmatching items keep full opacity and stay tappable; the leading bar plus
    // indentation (not color alone) and a distinct accessibility name signal the
    // match across light and dark themes.
    borderLeftColor: c.action.primary.fill,
    borderLeftWidth: theme.scale.space[1],
    paddingLeft: theme.spacing.sm,
  },
  purchaseRowSeparator: {
    backgroundColor: c.separatorInset,
    height: theme.scale.stroke.hairline,
    marginLeft: purchaseRowTextOffset,
  },
  purchaseUnit: {
    width: '100%',
  },
  rowPressed: {
    backgroundColor: c.surface.default,
  },
  searchGroup: {
    gap: theme.scale.space[1],
    width: '100%',
  },
  searchHint: {
    ...theme.type.captionDefault,
    color: c.text.secondary,
  },
  searchResultCount: {
    ...theme.type.captionDefault,
    color: c.text.primary,
  },
  searchScope: {
    alignSelf: 'flex-start',
    backgroundColor: c.surface.muted,
    borderRadius: theme.scale.radius.pill,
    flexDirection: 'row',
    padding: theme.scale.stroke.hairline,
  },
  searchScopeLabel: {
    ...theme.type.labelDefault,
    color: c.text.secondary,
  },
  searchScopeLabelSelected: {
    color: c.text.primary,
  },
  searchScopeOption: {
    alignItems: 'center',
    borderRadius: theme.scale.radius.pill,
    justifyContent: 'center',
    minHeight: theme.scale.size.touchTarget,
    paddingHorizontal: theme.scale.space[4],
  },
  searchScopeOptionSelected: {
    backgroundColor: c.surface.raised,
  },
  searchStatus: {
    gap: theme.scale.space[1],
    paddingHorizontal: theme.scale.space[1],
  },
  screen: {
    backgroundColor: c.bg.base,
    flex: 1,
  },
  showMoreButton: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: theme.sizes.iconButton,
  },
  showMoreText: {
    color: c.action.link.rest,
    fontSize: theme.fontSizes.label,
    fontWeight: '600',
  },
  triageChip: {
    alignSelf: 'center',
    borderColor: c.action.primary.fill,
    borderRadius: theme.radii.chip,
    borderWidth: theme.sizes.border,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.xs,
  },
  triageChipSelected: {
    backgroundColor: c.action.primary.fill,
  },
  triageChipText: {
    color: c.action.link.rest,
    fontSize: theme.fontSizes.label,
    fontWeight: '600',
  },
  triageChipTextSelected: {
    color: c.action.primary.content,
  },
});

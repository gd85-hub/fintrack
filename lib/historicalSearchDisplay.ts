import {
  ensureAnchorRatesForRange,
  pickRateOnOrBefore,
  type AnchorRate,
} from './anchorRates';
import type { Expense } from './db';
import type { HistoricalPurchaseGroup } from './db/historicalSearch';
import { ANCHOR_CURRENCY } from './fxDisplay';
import { displayAmountForExpense } from './homeDisplay';
import { normalizeCurrencyCode } from './money';

export type HistoricalSearchDisplayInput = Readonly<{
  accountId: string | null;
  accountGeneration: number;
  active: boolean;
  /** Stable while pages append; changes for a new query or explicit refresh. */
  resultGeneration: number;
  displayCurrency: string;
  groups: readonly HistoricalPurchaseGroup[];
}>;

export type HistoricalExpenseDisplayAmount =
  | Readonly<{ status: 'complete'; cents: number }>
  | Readonly<{ status: 'awaiting-rate' }>
  | Readonly<{
      status: 'unavailable';
      reason: 'missing-anchor' | 'missing-rate';
    }>
  | Readonly<{ status: 'invalid'; message: string }>;

export type HistoricalPurchaseDisplayAmount =
  | Readonly<{
      status: 'complete';
      amountCents: number;
      currency: string;
    }>
  | Readonly<{
      status: 'awaiting-rates';
      knownCents: number;
      availableExpenses: number;
      awaitingExpenses: number;
      unavailableExpenses: number;
      currency: string;
    }>
  | Readonly<{
      status: 'partial';
      knownCents: number;
      availableExpenses: number;
      unavailableExpenses: number;
      currency: string;
    }>
  | Readonly<{
      status: 'unavailable';
      unavailableExpenses: number;
      currency: string;
    }>
  | Readonly<{
      status: 'invalid';
      message: string;
      currency: string;
    }>;

export type HistoricalExpenseDisplay = Readonly<{
  /** The validated search expense object; never copied or mutated. */
  expense: Expense;
  amount: HistoricalExpenseDisplayAmount;
}>;

export type HistoricalPurchaseDisplay = Readonly<{
  /** The validated complete purchase group; matching object identity is retained. */
  group: HistoricalPurchaseGroup;
  expenses: readonly HistoricalExpenseDisplay[];
  amount: HistoricalPurchaseDisplayAmount;
}>;

export type HistoricalSearchDisplayResult = Readonly<{
  currency: string;
  groups: readonly HistoricalPurchaseDisplay[];
  requiredDates: readonly string[];
  coveredDates: readonly string[];
  missingRateDates: readonly string[];
}>;

export type HistoricalSearchDisplayState =
  | Readonly<{ status: 'inactive' }>
  | Readonly<{ status: 'ready'; result: HistoricalSearchDisplayResult }>
  | Readonly<{
      status: 'loading';
      result: HistoricalSearchDisplayResult;
      requestedDates: readonly string[];
    }>
  | Readonly<{
      status: 'missing-rates';
      result: HistoricalSearchDisplayResult;
      missingDates: readonly string[];
    }>
  | Readonly<{
      status: 'failure';
      result: HistoricalSearchDisplayResult;
      error: Error;
      failedDates: readonly string[];
    }>;

type EnsureRates = (
  currency: string,
  dates: readonly string[],
) => Promise<AnchorRate[]>;

export type HistoricalSearchDisplayOptions = Readonly<{
  ensureRates?: EnsureRates;
}>;

export type HistoricalSearchDisplayLifecycle = Readonly<{
  getState: () => HistoricalSearchDisplayState;
  subscribe: (
    listener: (state: HistoricalSearchDisplayState) => void,
  ) => () => void;
  setInput: (input: HistoricalSearchDisplayInput) => void;
  retry: () => void;
  dispose: () => void;
}>;

type RequestOwnership = Readonly<{
  accountId: string;
  accountGeneration: number;
  resultGeneration: number;
  displayCurrency: string;
  scopeGeneration: number;
  requestId: number;
}>;

const INITIAL_INPUT: HistoricalSearchDisplayInput = {
  accountId: null,
  accountGeneration: 0,
  active: false,
  resultGeneration: 0,
  displayCurrency: ANCHOR_CURRENCY,
  groups: [],
};

function expenseNeedsRate(expense: Expense, displayCurrency: string): boolean {
  const originalCurrency = normalizeCurrencyCode(expense.originalCurrency);
  return (
    displayCurrency !== ANCHOR_CURRENCY &&
    originalCurrency !== displayCurrency &&
    expense.amountEurCents !== null &&
    Number.isSafeInteger(expense.amountEurCents) &&
    expense.amountEurCents >= 0
  );
}

function requiredDates(
  groups: readonly HistoricalPurchaseGroup[],
  displayCurrency: string,
): string[] {
  const dates = new Set<string>();
  for (const group of groups) {
    for (const expense of group.purchase.expenses) {
      if (expenseNeedsRate(expense, displayCurrency)) {
        dates.add(expense.occurredOn);
      }
    }
  }
  return [...dates].sort();
}

function asError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error('Historical display-rate retrieval failed.', { cause: error });
}

function rateKey(rate: AnchorRate): string {
  return `${rate.quote.trim().toUpperCase()}|${rate.date}`;
}

function validRate(rate: AnchorRate, currency: string): boolean {
  return (
    normalizeCurrencyCode(rate.quote) === currency &&
    typeof rate.date === 'string' &&
    Number.isFinite(rate.ratePerEur) &&
    rate.ratePerEur > 0
  );
}

function invalidAmount(message: string, currency: string): HistoricalPurchaseDisplayAmount {
  return { status: 'invalid', message, currency };
}

function aggregatePurchaseAmount(
  amounts: readonly HistoricalExpenseDisplayAmount[],
  currency: string,
): HistoricalPurchaseDisplayAmount {
  let knownCents = 0;
  let availableExpenses = 0;
  let awaitingExpenses = 0;
  let unavailableExpenses = 0;

  for (const amount of amounts) {
    if (amount.status === 'invalid') {
      return invalidAmount(amount.message, currency);
    }
    if (amount.status === 'awaiting-rate') {
      awaitingExpenses += 1;
      continue;
    }
    if (amount.status === 'unavailable') {
      unavailableExpenses += 1;
      continue;
    }
    const next = knownCents + amount.cents;
    if (!Number.isSafeInteger(next) || next < 0) {
      return invalidAmount(
        'Purchase display amount is outside safe integer cents.',
        currency,
      );
    }
    knownCents = next;
    availableExpenses += 1;
  }

  if (awaitingExpenses > 0) {
    return {
      status: 'awaiting-rates',
      knownCents,
      availableExpenses,
      awaitingExpenses,
      unavailableExpenses,
      currency,
    };
  }
  if (unavailableExpenses > 0 && availableExpenses > 0) {
    return {
      status: 'partial',
      knownCents,
      availableExpenses,
      unavailableExpenses,
      currency,
    };
  }
  if (unavailableExpenses > 0) {
    return { status: 'unavailable', unavailableExpenses, currency };
  }
  return { status: 'complete', amountCents: knownCents, currency };
}

class HistoricalSearchDisplayController
  implements HistoricalSearchDisplayLifecycle
{
  private readonly ensureRates: EnsureRates;
  private readonly listeners = new Set<
    (state: HistoricalSearchDisplayState) => void
  >();
  private input = INITIAL_INPUT;
  private state: HistoricalSearchDisplayState = { status: 'inactive' };
  private displayCurrency = ANCHOR_CURRENCY;
  private disposed = false;
  private scopeGeneration = 0;
  private requestId = 0;
  private requestInFlight = false;
  private rates = new Map<string, AnchorRate>();
  private attemptedDates = new Set<string>();
  private pendingDates = new Set<string>();
  private failedDates = new Set<string>();

  constructor(options: HistoricalSearchDisplayOptions) {
    this.ensureRates = options.ensureRates ?? ensureAnchorRatesForRange;
  }

  getState = (): HistoricalSearchDisplayState => this.state;

  subscribe = (
    listener: (state: HistoricalSearchDisplayState) => void,
  ): (() => void) => {
    if (this.disposed) {
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  setInput = (input: HistoricalSearchDisplayInput): void => {
    if (this.disposed) {
      return;
    }
    const currency = normalizeCurrencyCode(input.displayCurrency);
    const contextChanged =
      input.accountId !== this.input.accountId ||
      input.accountGeneration !== this.input.accountGeneration ||
      input.active !== this.input.active ||
      input.resultGeneration !== this.input.resultGeneration ||
      currency !== this.displayCurrency;
    const groupsChanged = input.groups !== this.input.groups;
    this.input = input;

    if (contextChanged) {
      this.scopeGeneration += 1;
      this.requestId += 1;
      this.requestInFlight = false;
      this.rates.clear();
      this.attemptedDates.clear();
      this.pendingDates.clear();
      this.failedDates.clear();
      if (!input.active || input.accountId === null) {
        this.state = { status: 'inactive' };
        this.emit();
        return;
      }
      if (!currency) {
        this.displayCurrency = input.displayCurrency;
        const result = this.emptyResult(input.displayCurrency);
        this.state = {
          status: 'failure',
          result,
          error: new Error('Display currency must be a three-letter ISO code.'),
          failedDates: [],
        };
        this.emit();
        return;
      }
      this.displayCurrency = currency;
      this.reconcile(true);
      return;
    }

    if (groupsChanged) {
      this.reconcile(this.state.status !== 'failure');
    }
  };

  retry = (): void => {
    if (
      this.disposed ||
      !this.input.active ||
      this.input.accountId === null ||
      this.requestInFlight
    ) {
      return;
    }
    const result = this.buildResult();
    const dates =
      this.state.status === 'missing-rates'
        ? [...this.state.missingDates]
        : result.requiredDates.filter(
            (date) => !this.attemptedDates.has(date),
          );
    if (dates.length > 0) {
      this.startRequest(dates);
    } else {
      this.publishSettled(result);
    }
  };

  dispose = (): void => {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.scopeGeneration += 1;
    this.requestId += 1;
    this.requestInFlight = false;
    this.pendingDates.clear();
    this.listeners.clear();
  };

  private emit(): void {
    if (this.disposed) {
      return;
    }
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private emptyResult(currency: string): HistoricalSearchDisplayResult {
    return {
      currency,
      groups: [],
      requiredDates: [],
      coveredDates: [],
      missingRateDates: [],
    };
  }

  private ownership(requestId: number): RequestOwnership | null {
    if (!this.input.accountId) {
      return null;
    }
    return {
      accountId: this.input.accountId,
      accountGeneration: this.input.accountGeneration,
      resultGeneration: this.input.resultGeneration,
      displayCurrency: this.displayCurrency,
      scopeGeneration: this.scopeGeneration,
      requestId,
    };
  }

  private owns(token: RequestOwnership): boolean {
    return (
      !this.disposed &&
      this.input.active &&
      this.input.accountId === token.accountId &&
      this.input.accountGeneration === token.accountGeneration &&
      this.input.resultGeneration === token.resultGeneration &&
      this.displayCurrency === token.displayCurrency &&
      this.scopeGeneration === token.scopeGeneration &&
      this.requestId === token.requestId
    );
  }

  private rateAt(dateISO: string): number | null {
    const selected = pickRateOnOrBefore(
      [...this.rates.values()],
      this.displayCurrency,
      dateISO,
    );
    return selected?.ratePerEur ?? null;
  }

  private expenseAmount(expense: Expense): HistoricalExpenseDisplayAmount {
    if (
      expenseNeedsRate(expense, this.displayCurrency) &&
      !this.attemptedDates.has(expense.occurredOn)
    ) {
      return { status: 'awaiting-rate' };
    }

    try {
      const cents = displayAmountForExpense(
        expense,
        this.displayCurrency,
        (dateISO) => this.rateAt(dateISO),
      );
      if (cents === null) {
        return {
          status: 'unavailable',
          reason:
            expense.amountEurCents === null
              ? 'missing-anchor'
              : 'missing-rate',
        };
      }
      if (!Number.isSafeInteger(cents) || cents < 0) {
        return {
          status: 'invalid',
          message: 'Expense display amount is outside safe integer cents.',
        };
      }
      return { status: 'complete', cents };
    } catch (error: unknown) {
      return { status: 'invalid', message: asError(error).message };
    }
  }

  private buildResult(): HistoricalSearchDisplayResult {
    const needed = requiredDates(this.input.groups, this.displayCurrency);
    const coveredDates: string[] = [];
    const missingRateDates: string[] = [];
    for (const date of needed) {
      if (!this.attemptedDates.has(date)) {
        continue;
      }
      if (this.rateAt(date) === null) {
        missingRateDates.push(date);
      } else {
        coveredDates.push(date);
      }
    }

    const groups = this.input.groups.map((group) => {
      const expenses = group.purchase.expenses.map((expense) => ({
        expense,
        amount: this.expenseAmount(expense),
      }));
      return {
        group,
        expenses,
        amount: aggregatePurchaseAmount(
          expenses.map((item) => item.amount),
          this.displayCurrency,
        ),
      };
    });

    return {
      currency: this.displayCurrency,
      groups,
      requiredDates: needed,
      coveredDates,
      missingRateDates,
    };
  }

  private reconcile(allowRequest: boolean): void {
    if (!this.input.active || this.input.accountId === null) {
      this.state = { status: 'inactive' };
      this.emit();
      return;
    }
    const result = this.buildResult();
    const uncovered = result.requiredDates.filter(
      (date) =>
        !this.attemptedDates.has(date) && !this.pendingDates.has(date),
    );
    if (!this.requestInFlight && allowRequest && uncovered.length > 0) {
      this.startRequest(uncovered);
      return;
    }
    if (this.requestInFlight) {
      this.state = {
        status: 'loading',
        result,
        requestedDates: [...this.pendingDates].sort(),
      };
      this.emit();
      return;
    }
    if (this.state.status === 'failure' && !allowRequest) {
      this.state = {
        ...this.state,
        result,
        failedDates: [...new Set([...this.failedDates, ...uncovered])].sort(),
      };
      this.emit();
      return;
    }
    this.publishSettled(result);
  }

  private publishSettled(result = this.buildResult()): void {
    if (result.missingRateDates.length > 0) {
      this.state = {
        status: 'missing-rates',
        result,
        missingDates: result.missingRateDates,
      };
    } else {
      this.state = { status: 'ready', result };
    }
    this.emit();
  }

  private startRequest(dates: readonly string[]): void {
    const requestedDates = [...new Set(dates)].sort();
    if (requestedDates.length === 0 || this.requestInFlight) {
      return;
    }
    this.requestId += 1;
    const token = this.ownership(this.requestId);
    if (!token) {
      return;
    }
    this.requestInFlight = true;
    this.pendingDates = new Set(requestedDates);
    this.failedDates.clear();
    this.state = {
      status: 'loading',
      result: this.buildResult(),
      requestedDates,
    };
    this.emit();

    void this.ensureRates(this.displayCurrency, requestedDates)
      .then((rates) => {
        if (!this.owns(token)) {
          return;
        }
        for (const rate of rates) {
          if (validRate(rate, this.displayCurrency)) {
            this.rates.set(rateKey(rate), rate);
          }
        }
        for (const date of requestedDates) {
          this.attemptedDates.add(date);
        }
        this.requestInFlight = false;
        this.pendingDates.clear();
        this.reconcile(true);
      })
      .catch((error: unknown) => {
        if (!this.owns(token)) {
          return;
        }
        this.requestInFlight = false;
        this.pendingDates.clear();
        this.failedDates = new Set(requestedDates);
        this.state = {
          status: 'failure',
          result: this.buildResult(),
          error: asError(error),
          failedDates: requestedDates,
        };
        this.emit();
      });
  }
}

/**
 * Scope-local historical display owner. Sparse dates in one request are read
 * through the existing complete min/max range (plus its bounded lookback), so
 * a very wide sparse page can cost a multi-year paginated rate read. Appended
 * pages request only dates not already attempted for this result generation.
 */
export function createHistoricalSearchDisplayLifecycle(
  options: HistoricalSearchDisplayOptions = {},
): HistoricalSearchDisplayLifecycle {
  return new HistoricalSearchDisplayController(options);
}

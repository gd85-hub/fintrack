import { searchQueryTokens } from './expenseSearch';
import {
  HISTORICAL_SEARCH_DEFAULT_PAGE_SIZE,
  HistoricalSearchError,
  historicalSearchCursorAdvances,
  probeHistoricalSearch,
  searchPurchaseHistory,
  type HistoricalPurchaseGroup,
  type HistoricalSearchAvailability,
  type HistoricalSearchCursor,
  type HistoricalSearchFailureKind,
  type HistoricalSearchPage,
  type HistoricalSearchRequest,
} from './db/historicalSearch';

export const HISTORICAL_SEARCH_DEBOUNCE_MS = 300;

export type HistoricalSearchLifecycleInput = Readonly<{
  accountId: string | null;
  /** Monotonic identity-transition generation supplied by AuthContext. */
  accountGeneration: number;
  active: boolean;
  query: string;
}>;

export type HistoricalSearchCapabilityState =
  | Readonly<{ status: 'unknown' }>
  | Readonly<{ status: 'checking' }>
  | Readonly<{ status: 'available' }>
  | Readonly<{
      status: 'unavailable';
      reason: 'rpc-unavailable' | 'foundation-unavailable';
      message: string;
    }>
  | Readonly<{ status: 'failure'; error: HistoricalSearchError }>;

export type HistoricalSearchLoadedResult = Readonly<{
  groups: readonly HistoricalPurchaseGroup[];
  purchaseCount: number;
  expenseCount: number;
  matchingExpenseCount: number;
  hasMore: boolean;
  nextCursor: HistoricalSearchCursor | null;
}>;

export type HistoricalSearchResultState =
  | Readonly<{ status: 'inactive' }>
  | Readonly<{ status: 'idle'; query: string }>
  | Readonly<{ status: 'waiting-capability'; query: string }>
  | Readonly<{ status: 'debouncing'; query: string }>
  | Readonly<{ status: 'initial-loading'; query: string }>
  | Readonly<{
      status: 'success-empty';
      query: string;
      result: HistoricalSearchLoadedResult;
    }>
  | Readonly<{
      status: 'success';
      query: string;
      result: HistoricalSearchLoadedResult;
    }>
  | Readonly<{
      status: 'loading-more';
      query: string;
      result: HistoricalSearchLoadedResult;
    }>
  | Readonly<{
      status: 'initial-failure';
      query: string;
      error: HistoricalSearchError;
    }>
  | Readonly<{
      status: 'pagination-failure';
      query: string;
      result: HistoricalSearchLoadedResult;
      error: HistoricalSearchError;
      failedCursor: HistoricalSearchCursor;
    }>;

export type HistoricalSearchLifecycleState = Readonly<{
  capability: HistoricalSearchCapabilityState;
  search: HistoricalSearchResultState;
}>;

type SearchFunction = (
  request: HistoricalSearchRequest,
) => Promise<HistoricalSearchPage>;
type ProbeFunction = (
  expectedUserId?: string,
  signal?: AbortSignal,
) => Promise<HistoricalSearchAvailability>;

export type HistoricalSearchLifecycleOptions = Readonly<{
  debounceMs?: number;
  pageSize?: number;
  search?: SearchFunction;
  probe?: ProbeFunction;
}>;

export type HistoricalSearchLifecycle = Readonly<{
  getState: () => HistoricalSearchLifecycleState;
  subscribe: (listener: (state: HistoricalSearchLifecycleState) => void) => () => void;
  setInput: (input: HistoricalSearchLifecycleInput) => void;
  loadMore: () => void;
  retry: () => void;
  retryCapability: () => void;
  refresh: () => void;
  reset: () => void;
  dispose: () => void;
}>;

type CapabilityOwnership = Readonly<{
  accountId: string;
  accountGeneration: number;
  scopeGeneration: number;
  requestId: number;
}>;

type SearchRequestOwnership = Readonly<{
  accountId: string;
  accountGeneration: number;
  scopeGeneration: number;
  queryGeneration: number;
  refreshGeneration: number;
  requestId: number;
}>;

const INITIAL_INPUT: HistoricalSearchLifecycleInput = {
  accountId: null,
  accountGeneration: 0,
  active: false,
  query: '',
};

const INITIAL_STATE: HistoricalSearchLifecycleState = {
  capability: { status: 'unknown' },
  search: { status: 'inactive' },
};

function toFailure(error: unknown): HistoricalSearchError {
  if (error instanceof HistoricalSearchError) {
    return error;
  }
  return new HistoricalSearchError(
    'network',
    error instanceof Error
      ? error.message
      : 'Historical search request failed.',
    { cause: error },
  );
}

function availabilityFailure(
  availability: HistoricalSearchAvailability,
): HistoricalSearchError {
  return new HistoricalSearchError(
    availability.reason ?? 'network',
    availability.message ?? 'Historical search capability check failed.',
  );
}

function isInfrastructureFailure(
  kind: HistoricalSearchFailureKind,
): kind is 'rpc-unavailable' | 'foundation-unavailable' {
  return kind === 'rpc-unavailable' || kind === 'foundation-unavailable';
}

function hasSearchableQuery(query: string): boolean {
  return query.trim().length > 0 && searchQueryTokens(query).length > 0;
}

function groupIdentity(group: HistoricalPurchaseGroup): string {
  return `${group.occurredOn}|${group.kind}:${group.groupId}`;
}

function groupCursor(group: HistoricalPurchaseGroup): HistoricalSearchCursor {
  return {
    occurredOn: group.occurredOn,
    representativeCreatedAt: group.representativeCreatedAt,
    representativeExpenseId: group.representativeExpenseId,
    kind: group.kind,
    groupId: group.groupId,
  };
}

/** A conservative equality check: identical duplicates are ignored, conflicts refresh. */
function groupSnapshot(group: HistoricalPurchaseGroup): string {
  return JSON.stringify({
    kind: group.kind,
    groupId: group.groupId,
    occurredOn: group.occurredOn,
    representativeCreatedAt: group.representativeCreatedAt,
    representativeExpenseId: group.representativeExpenseId,
    purchase: group.purchase,
    matchingExpenseIds: group.matchingExpenses.map((expense) => expense.id),
  });
}

function loadedResult(
  groups: readonly HistoricalPurchaseGroup[],
  hasMore: boolean,
  nextCursor: HistoricalSearchCursor | null,
): HistoricalSearchLoadedResult {
  let expenseCount = 0;
  let matchingExpenseCount = 0;
  for (const group of groups) {
    expenseCount += group.purchase.expenses.length;
    matchingExpenseCount += group.matchingExpenses.length;
  }
  return {
    groups,
    purchaseCount: groups.length,
    expenseCount,
    matchingExpenseCount,
    hasMore,
    nextCursor,
  };
}

function pageResult(page: HistoricalSearchPage): HistoricalSearchLoadedResult {
  return loadedResult(page.groups, page.hasMore, page.nextCursor);
}

function successfulState(
  query: string,
  result: HistoricalSearchLoadedResult,
): HistoricalSearchResultState {
  return result.groups.length === 0
    ? { status: 'success-empty', query, result }
    : { status: 'success', query, result };
}

function requireServerPage(page: HistoricalSearchPage): void {
  if (page.source !== 'server') {
    throw new HistoricalSearchError(
      'invalid-response',
      'A non-empty historical query returned a local empty page.',
    );
  }
}

function mergePage(
  retained: HistoricalSearchLoadedResult,
  page: HistoricalSearchPage,
  requestedCursor: HistoricalSearchCursor,
): HistoricalSearchLoadedResult {
  requireServerPage(page);

  if (
    page.nextCursor &&
    !historicalSearchCursorAdvances(requestedCursor, page.nextCursor)
  ) {
    throw new HistoricalSearchError(
      'invalid-response',
      'Historical search returned a repeated or non-progressing cursor; refresh is required.',
    );
  }

  const identities = new Map(
    retained.groups.map((group) => [groupIdentity(group), group] as const),
  );
  const expenseOwners = new Map<string, string>();
  for (const group of retained.groups) {
    const identity = groupIdentity(group);
    for (const expense of group.purchase.expenses) {
      expenseOwners.set(expense.id, identity);
    }
  }

  const appended: HistoricalPurchaseGroup[] = [];
  for (const group of page.groups) {
    const identity = groupIdentity(group);
    const existing = identities.get(identity);
    if (existing) {
      if (groupSnapshot(existing) !== groupSnapshot(group)) {
        throw new HistoricalSearchError(
          'invalid-response',
          'Historical purchase changed between pages; refresh is required.',
        );
      }
      continue;
    }

    for (const expense of group.purchase.expenses) {
      const owner = expenseOwners.get(expense.id);
      if (owner) {
        throw new HistoricalSearchError(
          'invalid-response',
          'Historical expense appeared in conflicting purchases; refresh is required.',
        );
      }
    }

    const previous = appended[appended.length - 1] ??
      retained.groups[retained.groups.length - 1];
    const previousCursor = previous ? groupCursor(previous) : requestedCursor;
    if (!historicalSearchCursorAdvances(previousCursor, groupCursor(group))) {
      throw new HistoricalSearchError(
        'invalid-response',
        'Historical search page did not advance in deterministic order; refresh is required.',
      );
    }

    identities.set(identity, group);
    for (const expense of group.purchase.expenses) {
      expenseOwners.set(expense.id, identity);
    }
    appended.push(group);
  }

  return loadedResult(
    [...retained.groups, ...appended],
    page.hasMore,
    page.nextCursor,
  );
}

class HistoricalSearchLifecycleController implements HistoricalSearchLifecycle {
  private readonly debounceMs: number;
  private readonly pageSize: number;
  private readonly searchRequest: SearchFunction;
  private readonly probeRequest: ProbeFunction;
  private readonly listeners = new Set<
    (state: HistoricalSearchLifecycleState) => void
  >();

  private input = INITIAL_INPUT;
  private state = INITIAL_STATE;
  private disposed = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private capabilityController: AbortController | null = null;
  private searchController: AbortController | null = null;
  private scopeGeneration = 0;
  private queryGeneration = 0;
  private refreshGeneration = 0;
  private capabilityRequestId = 0;
  private searchRequestId = 0;

  constructor(options: HistoricalSearchLifecycleOptions) {
    this.debounceMs = options.debounceMs ?? HISTORICAL_SEARCH_DEBOUNCE_MS;
    this.pageSize = options.pageSize ?? HISTORICAL_SEARCH_DEFAULT_PAGE_SIZE;
    this.searchRequest = options.search ?? searchPurchaseHistory;
    this.probeRequest = options.probe ?? probeHistoricalSearch;
  }

  getState = (): HistoricalSearchLifecycleState => this.state;

  subscribe = (
    listener: (state: HistoricalSearchLifecycleState) => void,
  ): (() => void) => {
    if (this.disposed) {
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  setInput = (input: HistoricalSearchLifecycleInput): void => {
    if (this.disposed) {
      return;
    }
    const contextChanged =
      input.accountId !== this.input.accountId ||
      input.accountGeneration !== this.input.accountGeneration ||
      input.active !== this.input.active;
    const queryChanged = input.query !== this.input.query;
    this.input = input;

    if (contextChanged) {
      this.scopeGeneration += 1;
      this.queryGeneration += 1;
      this.refreshGeneration += 1;
      this.cancelAll();
      if (!input.active || input.accountId === null) {
        this.replace({ status: 'unknown' }, { status: 'inactive' });
        return;
      }
      this.replace(
        { status: 'unknown' },
        hasSearchableQuery(input.query)
          ? { status: 'waiting-capability', query: input.query }
          : { status: 'idle', query: input.query },
      );
      this.startCapabilityCheck(false);
      return;
    }

    if (queryChanged) {
      this.queryGeneration += 1;
      this.clearDebounce();
      this.cancelSearch();
      this.prepareCurrentQuery(false);
    }
  };

  loadMore = (): void => {
    if (this.disposed || this.state.search.status !== 'success') {
      return;
    }
    const { result } = this.state.search;
    if (!result.hasMore || !result.nextCursor) {
      return;
    }
    this.startPagination(result, result.nextCursor);
  };

  retry = (): void => {
    if (this.disposed) {
      return;
    }
    if (this.state.search.status === 'initial-failure') {
      if (this.state.capability.status === 'available') {
        this.startInitialSearch();
      } else {
        this.retryCapability();
      }
    } else if (
      this.state.search.status === 'pagination-failure' &&
      this.state.capability.status === 'available'
    ) {
      this.startPagination(
        this.state.search.result,
        this.state.search.failedCursor,
      );
    }
  };

  retryCapability = (): void => {
    if (
      this.disposed ||
      !this.input.active ||
      this.input.accountId === null
    ) {
      return;
    }
    this.refreshGeneration += 1;
    this.clearDebounce();
    this.cancelSearch();
    this.replace(
      this.state.capability,
      hasSearchableQuery(this.input.query)
        ? { status: 'waiting-capability', query: this.input.query }
        : { status: 'idle', query: this.input.query },
    );
    this.startCapabilityCheck(true);
  };

  refresh = (): void => {
    if (
      this.disposed ||
      !this.input.active ||
      this.input.accountId === null
    ) {
      return;
    }
    this.refreshGeneration += 1;
    this.clearDebounce();
    this.cancelSearch();
    if (!hasSearchableQuery(this.input.query)) {
      this.replace(this.state.capability, {
        status: 'idle',
        query: this.input.query,
      });
      return;
    }
    if (this.state.capability.status === 'available') {
      this.startInitialSearch();
    } else {
      this.replace(this.state.capability, {
        status: 'waiting-capability',
        query: this.input.query,
      });
      this.startCapabilityCheck(true);
    }
  };

  reset = (): void => {
    if (this.disposed) {
      return;
    }
    this.refreshGeneration += 1;
    this.clearDebounce();
    this.cancelSearch();
    this.prepareCurrentQuery(false);
  };

  dispose = (): void => {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.scopeGeneration += 1;
    this.queryGeneration += 1;
    this.refreshGeneration += 1;
    this.cancelAll();
    this.listeners.clear();
  };

  private replace(
    capability: HistoricalSearchCapabilityState,
    search: HistoricalSearchResultState,
  ): void {
    if (this.disposed) {
      return;
    }
    this.state = { capability, search };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private replaceCapability(capability: HistoricalSearchCapabilityState): void {
    this.replace(capability, this.state.search);
  }

  private replaceSearch(search: HistoricalSearchResultState): void {
    this.replace(this.state.capability, search);
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private cancelCapability(): void {
    this.capabilityRequestId += 1;
    this.capabilityController?.abort();
    this.capabilityController = null;
  }

  private cancelSearch(): void {
    this.searchRequestId += 1;
    this.searchController?.abort();
    this.searchController = null;
  }

  private cancelAll(): void {
    this.clearDebounce();
    this.cancelCapability();
    this.cancelSearch();
  }

  private capabilityOwnership(requestId: number): CapabilityOwnership | null {
    if (!this.input.accountId) {
      return null;
    }
    return {
      accountId: this.input.accountId,
      accountGeneration: this.input.accountGeneration,
      scopeGeneration: this.scopeGeneration,
      requestId,
    };
  }

  private ownsCapability(
    token: CapabilityOwnership,
    requestId: number,
  ): boolean {
    return (
      !this.disposed &&
      this.input.active &&
      this.input.accountId === token.accountId &&
      this.input.accountGeneration === token.accountGeneration &&
      this.scopeGeneration === token.scopeGeneration &&
      requestId === token.requestId
    );
  }

  private searchOwnership(requestId: number): SearchRequestOwnership | null {
    if (!this.input.accountId) {
      return null;
    }
    return {
      accountId: this.input.accountId,
      accountGeneration: this.input.accountGeneration,
      scopeGeneration: this.scopeGeneration,
      queryGeneration: this.queryGeneration,
      refreshGeneration: this.refreshGeneration,
      requestId,
    };
  }

  private ownsSearch(
    token: SearchRequestOwnership,
    requestId: number,
  ): boolean {
    return (
      !this.disposed &&
      this.input.active &&
      this.input.accountId === token.accountId &&
      this.input.accountGeneration === token.accountGeneration &&
      this.scopeGeneration === token.scopeGeneration &&
      this.queryGeneration === token.queryGeneration &&
      this.refreshGeneration === token.refreshGeneration &&
      requestId === token.requestId
    );
  }

  private prepareCurrentQuery(immediate: boolean): void {
    if (!this.input.active || this.input.accountId === null) {
      this.replaceSearch({ status: 'inactive' });
      return;
    }
    if (!hasSearchableQuery(this.input.query)) {
      this.replaceSearch({ status: 'idle', query: this.input.query });
      return;
    }
    if (this.state.capability.status !== 'available') {
      this.replaceSearch({
        status: 'waiting-capability',
        query: this.input.query,
      });
      return;
    }
    if (immediate) {
      this.startInitialSearch();
      return;
    }

    const token = this.searchOwnership(this.searchRequestId);
    if (!token) {
      return;
    }
    this.replaceSearch({ status: 'debouncing', query: this.input.query });
    this.clearDebounce();
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.ownsSearch(token, this.searchRequestId)) {
        this.startInitialSearch();
      }
    }, this.debounceMs);
  }

  private startCapabilityCheck(searchImmediately: boolean): void {
    const accountId = this.input.accountId;
    if (!this.input.active || accountId === null || this.disposed) {
      return;
    }
    this.cancelCapability();
    const requestId = this.capabilityRequestId;
    const token = this.capabilityOwnership(requestId);
    if (!token) {
      return;
    }
    const queryGeneration = this.queryGeneration;
    const controller = new AbortController();
    this.capabilityController = controller;
    this.replaceCapability({ status: 'checking' });

    void this.probeRequest(accountId, controller.signal)
      .then((availability) => {
        if (!this.ownsCapability(token, this.capabilityRequestId)) {
          return;
        }
        if (availability.available) {
          this.replaceCapability({ status: 'available' });
          this.prepareCurrentQuery(
            searchImmediately && this.queryGeneration === queryGeneration,
          );
          return;
        }
        const error = availabilityFailure(availability);
        if (isInfrastructureFailure(error.kind)) {
          this.replaceCapability({
            status: 'unavailable',
            reason: error.kind,
            message: error.message,
          });
        } else {
          this.replaceCapability({ status: 'failure', error });
        }
      })
      .catch((error: unknown) => {
        if (!this.ownsCapability(token, this.capabilityRequestId)) {
          return;
        }
        const failure = toFailure(error);
        if (isInfrastructureFailure(failure.kind)) {
          this.replaceCapability({
            status: 'unavailable',
            reason: failure.kind,
            message: failure.message,
          });
        } else {
          this.replaceCapability({ status: 'failure', error: failure });
        }
      })
      .finally(() => {
        if (this.ownsCapability(token, this.capabilityRequestId)) {
          this.capabilityController = null;
        }
      });
  }

  private startInitialSearch(): void {
    const accountId = this.input.accountId;
    if (
      !this.input.active ||
      accountId === null ||
      !hasSearchableQuery(this.input.query) ||
      this.disposed
    ) {
      return;
    }
    this.clearDebounce();
    this.cancelSearch();
    const requestId = this.searchRequestId;
    const token = this.searchOwnership(requestId);
    if (!token) {
      return;
    }
    const query = this.input.query;
    const controller = new AbortController();
    this.searchController = controller;
    this.replaceSearch({ status: 'initial-loading', query });

    void this.searchRequest({
      query,
      pageSize: this.pageSize,
      cursor: null,
      expectedUserId: accountId,
      signal: controller.signal,
    })
      .then((page) => {
        if (!this.ownsSearch(token, this.searchRequestId)) {
          return;
        }
        requireServerPage(page);
        this.replace(
          { status: 'available' },
          successfulState(query, pageResult(page)),
        );
      })
      .catch((error: unknown) => {
        if (!this.ownsSearch(token, this.searchRequestId)) {
          return;
        }
        const failure = toFailure(error);
        const capability = isInfrastructureFailure(failure.kind)
          ? ({
              status: 'unavailable',
              reason: failure.kind,
              message: failure.message,
            } as const)
          : this.state.capability;
        this.replace(capability, {
          status: 'initial-failure',
          query,
          error: failure,
        });
      })
      .finally(() => {
        if (this.ownsSearch(token, this.searchRequestId)) {
          this.searchController = null;
        }
      });
  }

  private startPagination(
    retained: HistoricalSearchLoadedResult,
    cursor: HistoricalSearchCursor,
  ): void {
    const accountId = this.input.accountId;
    if (!this.input.active || accountId === null || this.disposed) {
      return;
    }
    this.cancelSearch();
    const requestId = this.searchRequestId;
    const token = this.searchOwnership(requestId);
    if (!token) {
      return;
    }
    const query = this.input.query;
    const controller = new AbortController();
    this.searchController = controller;
    this.replaceSearch({ status: 'loading-more', query, result: retained });

    void this.searchRequest({
      query,
      pageSize: this.pageSize,
      cursor,
      expectedUserId: accountId,
      signal: controller.signal,
    })
      .then((page) => {
        if (!this.ownsSearch(token, this.searchRequestId)) {
          return;
        }
        const merged = mergePage(retained, page, cursor);
        this.replaceSearch(successfulState(query, merged));
      })
      .catch((error: unknown) => {
        if (!this.ownsSearch(token, this.searchRequestId)) {
          return;
        }
        const failure = toFailure(error);
        const capability = isInfrastructureFailure(failure.kind)
          ? ({
              status: 'unavailable',
              reason: failure.kind,
              message: failure.message,
            } as const)
          : this.state.capability;
        this.replace(capability, {
          status: 'pagination-failure',
          query,
          result: retained,
          error: failure,
          failedCursor: cursor,
        });
      })
      .finally(() => {
        if (this.ownsSearch(token, this.searchRequestId)) {
          this.searchController = null;
        }
      });
  }
}

/**
 * Creates one non-persistent owner for one future Home historical-search scope.
 * Call `dispose` from the consumer's cleanup (including Strict Mode cleanup).
 */
export function createHistoricalSearchLifecycle(
  options: HistoricalSearchLifecycleOptions = {},
): HistoricalSearchLifecycle {
  return new HistoricalSearchLifecycleController(options);
}

import {
  createHistoricalSearchDisplayLifecycle,
  type HistoricalSearchDisplayLifecycle,
  type HistoricalSearchDisplayState,
} from './historicalSearchDisplay';
import {
  createHistoricalSearchLifecycle,
  type HistoricalSearchLifecycle,
  type HistoricalSearchLifecycleState,
  type HistoricalSearchLoadedResult,
  type HistoricalSearchResultState,
} from './historicalSearchLifecycle';

export type HistoricalSearchHomeInput = Readonly<{
  accountId: string | null;
  accountGeneration: number;
  active: boolean;
  query: string;
  displayCurrency: string;
}>;

export type HistoricalSearchHomeOwner = HistoricalSearchHomeInput &
  Readonly<{ resultGeneration: number }>;

export type HistoricalSearchHomeState = Readonly<{
  owner: HistoricalSearchHomeOwner;
  retrieval: HistoricalSearchLifecycleState;
  display: HistoricalSearchDisplayState;
}>;

export type HistoricalSearchHomeLifecycle = Readonly<{
  getState: () => HistoricalSearchHomeState;
  subscribe: (listener: (state: HistoricalSearchHomeState) => void) => () => void;
  setInput: (input: HistoricalSearchHomeInput) => void;
  loadMore: () => void;
  retrySearch: () => void;
  retryCapability: () => void;
  retryDisplay: () => void;
  refresh: () => void;
  dispose: () => void;
}>;

export type HistoricalSearchHomeOptions = Readonly<{
  retrieval?: HistoricalSearchLifecycle;
  display?: HistoricalSearchDisplayLifecycle;
}>;

const INITIAL_INPUT: HistoricalSearchHomeInput = {
  accountId: null,
  accountGeneration: 0,
  active: false,
  query: '',
  displayCurrency: 'EUR',
};

export function historicalLoadedResult(
  state: HistoricalSearchResultState,
): HistoricalSearchLoadedResult | null {
  switch (state.status) {
    case 'success':
    case 'success-empty':
    case 'loading-more':
    case 'pagination-failure':
      return state.result;
    default:
      return null;
  }
}

export function historicalHomeSnapshotOwnedBy(
  state: HistoricalSearchHomeState,
  input: HistoricalSearchHomeInput,
): boolean {
  return (
    state.owner.accountId === input.accountId &&
    state.owner.accountGeneration === input.accountGeneration &&
    state.owner.active === input.active &&
    state.owner.query === input.query &&
    state.owner.displayCurrency === input.displayCurrency
  );
}

class HistoricalSearchHomeController implements HistoricalSearchHomeLifecycle {
  private readonly retrieval: HistoricalSearchLifecycle;
  private readonly display: HistoricalSearchDisplayLifecycle;
  private readonly listeners = new Set<
    (state: HistoricalSearchHomeState) => void
  >();
  private unsubscribeRetrieval: (() => void) | null = null;
  private unsubscribeDisplay: (() => void) | null = null;
  private input = INITIAL_INPUT;
  private resultGeneration = 0;
  private retrievalState: HistoricalSearchLifecycleState;
  private displayState: HistoricalSearchDisplayState;
  private disposed = false;

  constructor(options: HistoricalSearchHomeOptions) {
    this.retrieval = options.retrieval ?? createHistoricalSearchLifecycle();
    this.display = options.display ?? createHistoricalSearchDisplayLifecycle();
    this.retrievalState = this.retrieval.getState();
    this.displayState = this.display.getState();
    this.unsubscribeRetrieval = this.retrieval.subscribe((state) => {
      this.retrievalState = state;
      this.syncDisplay();
      this.emit();
    });
    this.unsubscribeDisplay = this.display.subscribe((state) => {
      this.displayState = state;
      this.emit();
    });
  }

  getState = (): HistoricalSearchHomeState => ({
    owner: { ...this.input, resultGeneration: this.resultGeneration },
    retrieval: this.retrievalState,
    display: this.displayState,
  });

  subscribe = (
    listener: (state: HistoricalSearchHomeState) => void,
  ): (() => void) => {
    if (this.disposed) {
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setInput = (input: HistoricalSearchHomeInput): void => {
    if (this.disposed) {
      return;
    }
    const resultOwnerChanged =
      input.accountId !== this.input.accountId ||
      input.accountGeneration !== this.input.accountGeneration ||
      input.active !== this.input.active ||
      input.query !== this.input.query;
    if (resultOwnerChanged) {
      this.resultGeneration += 1;
    }
    this.input = input;
    this.retrieval.setInput({
      accountId: input.accountId,
      accountGeneration: input.accountGeneration,
      active: input.active,
      query: input.query,
    });
    this.retrievalState = this.retrieval.getState();
    this.syncDisplay();
    this.emit();
  };

  loadMore = (): void => this.retrieval.loadMore();
  retrySearch = (): void => this.retrieval.retry();
  retryCapability = (): void => this.retrieval.retryCapability();
  retryDisplay = (): void => this.display.retry();

  refresh = (): void => {
    if (this.disposed || !this.input.active) {
      return;
    }
    this.resultGeneration += 1;
    this.display.setInput({
      accountId: this.input.accountId,
      accountGeneration: this.input.accountGeneration,
      active: false,
      resultGeneration: this.resultGeneration,
      displayCurrency: this.input.displayCurrency,
      groups: [],
    });
    this.displayState = this.display.getState();
    this.retrieval.refresh();
    this.retrievalState = this.retrieval.getState();
    this.syncDisplay();
    this.emit();
  };

  dispose = (): void => {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unsubscribeRetrieval?.();
    this.unsubscribeDisplay?.();
    this.unsubscribeRetrieval = null;
    this.unsubscribeDisplay = null;
    this.retrieval.dispose();
    this.display.dispose();
    this.listeners.clear();
  };

  private syncDisplay(): void {
    const loaded = historicalLoadedResult(this.retrievalState.search);
    this.display.setInput({
      accountId: this.input.accountId,
      accountGeneration: this.input.accountGeneration,
      active: this.input.active && loaded !== null,
      resultGeneration: this.resultGeneration,
      displayCurrency: this.input.displayCurrency,
      groups: loaded?.groups ?? [],
    });
    this.displayState = this.display.getState();
  }

  private emit(): void {
    if (this.disposed) {
      return;
    }
    const state = this.getState();
    for (const listener of this.listeners) {
      listener(state);
    }
  }
}

export function createHistoricalSearchHomeLifecycle(
  options: HistoricalSearchHomeOptions = {},
): HistoricalSearchHomeLifecycle {
  return new HistoricalSearchHomeController(options);
}

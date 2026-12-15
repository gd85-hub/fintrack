import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { AnchorRate } from '../anchorRates';
import { supabase } from '../supabase';

jest.mock('../supabase', () => ({
  supabase: {
    from: jest.fn(),
    functions: { invoke: jest.fn() },
  },
}));

const {
  AnchorRateUnavailableError,
  anchorRateForExpense,
  ensureAnchorRatesForRange,
  fetchAnchorRatesForRange,
  fetchLatestAnchorRates,
  parseAnchorRows,
  pickRateOnOrBefore,
  resolveAnchorRate,
} = require('../anchorRates') as typeof import('../anchorRates');
const fromMock = supabase.from as unknown as jest.Mock;
const invokeMock = supabase.functions.invoke as unknown as jest.Mock;

type PageOptions = {
  /** Fail every page whose offset is at or past this value. */
  errorFrom?: number;
  /** Server-side cap, independent of the requested page size. */
  serverLimit?: number;
};

const SHARED_PAGE_SIZE = 1_000;

/**
 * How many `supabase.from()` calls the paginated range will make: the shared
 * helper issues one request per page, so the mock queue must serve that many.
 * Mirrors `fetchAllRows` exactly, including that only an empty page is terminal.
 */
function rangePageCount(total: number, options: PageOptions = {}): number {
  const cap = Math.min(SHARED_PAGE_SIZE, options.serverLimit ?? SHARED_PAGE_SIZE);
  let from = 0;
  let calls = 0;

  for (;;) {
    calls += 1;
    if (options.errorFrom !== undefined && from >= options.errorFrom) {
      return calls;
    }
    const returned = Math.min(cap, Math.max(0, total - from));
    if (returned === 0) {
      return calls;
    }
    from += returned;
  }
}

// fx_rates range: select → eq(base) → eq(quote) → lte → gte → order → range.
// Stateless by offset, like PostgREST: the same client answers every page and a
// slice past the end returns nothing, which ends the shared pagination loop.
function rangeQuery(data: unknown[], options: PageOptions = {}) {
  const range = jest.fn(async (from: number, to: number) => {
    if (options.errorFrom !== undefined && from >= options.errorFrom) {
      return { data: null, error: { message: `page-${from}` } };
    }
    const requested = to - from + 1;
    const returned = Math.min(requested, options.serverLimit ?? requested);
    return { data: data.slice(from, from + returned), error: null };
  });
  const order = jest.fn(() => ({ range }));
  const gte = jest.fn(() => ({ order }));
  const lte = jest.fn(() => ({ gte }));
  const quoteEq = jest.fn(() => ({ lte }));
  const baseEq = jest.fn(() => ({ eq: quoteEq }));
  const select = jest.fn(() => ({ eq: baseEq }));
  return {
    client: { select } as unknown as ReturnType<typeof supabase.from>,
    baseEq,
    fromCalls: rangePageCount(data.length, options),
    gte,
    lte,
    order,
    quoteEq,
    range,
    select,
  };
}

/**
 * A range client that queues itself for each `from()` call it will consume, so
 * it composes with the ordered `mockReturnValueOnce` chains the other mocks use
 * (arguments are evaluated in chain order, so construction order is queue
 * order).
 */
function queuedRange(data: unknown[], options: PageOptions = {}) {
  const range = rangeQuery(data, options);
  for (let call = 0; call < range.fromCalls; call += 1) {
    fromMock.mockReturnValueOnce(range.client);
  }
  return range;
}

/** Descending daily EUR→quote rows, newest first, as the query returns them. */
function dailyRows(
  count: number,
  newestISO: string,
  quote = 'RUB',
): { date: string; quote_currency: string; rate: string }[] {
  const [year, month, day] = newestISO.split('-').map(Number);
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(year, (month ?? 1) - 1, (day ?? 1) - index);
    const iso = `${date.getFullYear()}-${String(
      date.getMonth() + 1,
    ).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    return {
      date: iso,
      quote_currency: quote,
      rate: (90 + index / 1000).toFixed(4),
    };
  });
}

function rateQuery(data: unknown[]) {
  const limit = jest.fn(async () => ({ data, error: null }));
  const order = jest.fn(() => ({ limit }));
  const lte = jest.fn(() => ({ order }));
  const quoteEq = jest.fn(() => ({ lte, order }));
  const baseEq = jest.fn(() => ({ eq: quoteEq }));
  const select = jest.fn(() => ({ eq: baseEq }));
  return {
    client: { select } as unknown as ReturnType<typeof supabase.from>,
  };
}

function latestRateQuery(data: unknown[], error: unknown = null) {
  const limit = jest.fn(async () => ({ data, error }));
  const order = jest.fn(() => ({ limit }));
  const lte = jest.fn(() => ({ order }));
  const quoteEq = jest.fn(() => ({ lte }));
  const baseEq = jest.fn(() => ({ eq: quoteEq }));
  const select = jest.fn(() => ({ eq: baseEq }));
  return {
    client: { select } as unknown as ReturnType<typeof supabase.from>,
    baseEq,
    limit,
    lte,
    order,
    quoteEq,
    select,
  };
}

describe('parseAnchorRows', () => {
  it.each([null, undefined, {}, 'rates'])(
    'returns an empty list for non-array input %#',
    (data) => {
      expect(parseAnchorRows(data)).toEqual([]);
    },
  );

  it('accepts numeric and string rates and normalizes quote codes', () => {
    expect(
      parseAnchorRows([
        {
          date: '2026-10-15',
          base_currency: 'EUR',
          quote_currency: ' rsd ',
          rate: '117.2041',
        },
        {
          date: '2026-10-15',
          base_currency: 'EUR',
          quote_currency: 'USD',
          rate: 1.08,
        },
      ]),
    ).toEqual([
      { date: '2026-10-15', quote: 'RSD', ratePerEur: 117.2041 },
      { date: '2026-10-15', quote: 'USD', ratePerEur: 1.08 },
    ]);
  });

  it('skips malformed rows without dropping valid neighbours', () => {
    const valid = {
      date: '2026-10-15',
      base_currency: 'EUR',
      quote_currency: 'USD',
      rate: '1.08',
    };

    expect(
      parseAnchorRows([
        null,
        42,
        { ...valid, base_currency: 'USD' },
        { ...valid, quote_currency: 'US' },
        { ...valid, rate: 0 },
        { ...valid, rate: -1 },
        { ...valid, rate: Number.POSITIVE_INFINITY },
        { ...valid, rate: 'not-a-number' },
        valid,
      ]),
    ).toEqual([
      { date: '2026-10-15', quote: 'USD', ratePerEur: 1.08 },
    ]);
  });
});

describe('resolveAnchorRate', () => {
  beforeEach(() => {
    fromMock.mockReset();
    invokeMock.mockReset();
  });

  it('returns EUR parity without querying a stored rate', async () => {
    await expect(resolveAnchorRate(' eur ', '2026-10-15')).resolves.toEqual({
      date: '2026-10-15',
      quote: 'EUR',
      ratePerEur: 1,
    });
    expect(fromMock).not.toHaveBeenCalled();
  });
});

describe('anchorRateForExpense', () => {
  beforeEach(() => {
    fromMock.mockReset();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => ({ data: null, error: null }));
  });

  it('returns EUR parity without queries or synchronization', async () => {
    await expect(
      anchorRateForExpense(' eur ', '2026-10-15'),
    ).resolves.toEqual({
      date: '2026-10-15',
      quote: 'EUR',
      ratePerEur: 1,
    });
    expect(fromMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('synchronizes after a miss and resolves the refreshed rate', async () => {
    const emptyEarlier = rateQuery([]);
    const emptyEarliest = rateQuery([]);
    const refreshed = rateQuery([
      { date: '2026-10-14', quote_currency: 'USD', rate: '1.08' },
    ]);
    fromMock
      .mockReturnValueOnce(emptyEarlier.client)
      .mockReturnValueOnce(emptyEarliest.client)
      .mockReturnValueOnce(refreshed.client);

    await expect(
      anchorRateForExpense('USD', '2026-10-15'),
    ).resolves.toEqual({
      date: '2026-10-14',
      quote: 'USD',
      ratePerEur: 1.08,
    });
    expect(invokeMock).toHaveBeenCalledWith('sync-rates', {
      body: { dates: ['2026-10-15'] },
    });
  });

  it('throws after synchronization when the rate is still unavailable', async () => {
    fromMock
      .mockReturnValueOnce(rateQuery([]).client)
      .mockReturnValueOnce(rateQuery([]).client)
      .mockReturnValueOnce(rateQuery([]).client)
      .mockReturnValueOnce(rateQuery([]).client);

    await expect(
      anchorRateForExpense('USD', '2026-10-15'),
    ).rejects.toBeInstanceOf(AnchorRateUnavailableError);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });
});

describe('pickRateOnOrBefore', () => {
  const rows: AnchorRate[] = [
    { date: '2025-03-13', quote: 'USD', ratePerEur: 1.08 },
    { date: '2025-03-14', quote: 'USD', ratePerEur: 1.09 },
    { date: '2025-03-14', quote: 'GBP', ratePerEur: 0.84 },
  ];

  it('returns an exact-date rate', () => {
    expect(pickRateOnOrBefore(rows, ' usd ', '2025-03-14')).toEqual({
      date: '2025-03-14',
      quote: 'USD',
      ratePerEur: 1.09,
    });
  });

  it.each(['2025-03-15', '2025-03-16'])(
    'uses the Friday rate for weekend date %s',
    (dateISO) => {
      expect(pickRateOnOrBefore(rows, 'USD', dateISO)).toEqual({
        date: '2025-03-14',
        quote: 'USD',
        ratePerEur: 1.09,
      });
    },
  );

  it('returns null before the earliest available rate', () => {
    expect(pickRateOnOrBefore(rows, 'USD', '2025-03-12')).toBeNull();
  });

  it('chooses the newest of several eligible rows', () => {
    expect(pickRateOnOrBefore(rows, 'USD', '2025-03-20')?.date).toBe(
      '2025-03-14',
    );
  });
});

describe('fetchAnchorRatesForRange pagination', () => {
  beforeEach(() => {
    fromMock.mockReset();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => ({ data: null, error: null }));
  });

  it('returns an empty range without a partial result', async () => {
    const range = queuedRange([]);
    fromMock.mockReturnValueOnce(rateQuery([]).client);

    await expect(
      fetchAnchorRatesForRange('RUB', '2026-10-15', '2026-10-16'),
    ).resolves.toEqual([]);
    // An empty first page is terminal.
    expect(range.range).toHaveBeenCalledTimes(1);
  });

  it('retrieves a range smaller than one page and preserves the query shape', async () => {
    const range = queuedRange(dailyRows(5, '2026-10-16'));

    const rates = await fetchAnchorRatesForRange(
      ' rub ',
      '2026-10-15',
      '2026-10-16',
    );

    expect(rates).toHaveLength(5);
    expect(rates[0]).toEqual({
      date: '2026-10-16',
      quote: 'RUB',
      ratePerEur: 90,
    });
    // Ten-day lookback padding, bounds and descending order are unchanged.
    expect(range.gte).toHaveBeenCalledWith('date', '2026-10-05');
    expect(range.lte).toHaveBeenCalledWith('date', '2026-10-16');
    expect(range.order).toHaveBeenCalledWith('date', { ascending: false });
    expect(range.baseEq).toHaveBeenCalledWith('base_currency', 'EUR');
    expect(range.quoteEq).toHaveBeenCalledWith('quote_currency', 'RUB');
    expect(range.range.mock.calls).toEqual([
      [0, 999],
      [5, 1004],
    ]);
    // The range covered the start date, so nothing beyond the pages themselves
    // was requested — no bounded fallback lookup.
    expect(fromMock).toHaveBeenCalledTimes(range.range.mock.calls.length);
  });

  it('retrieves exactly one full page', async () => {
    const range = queuedRange(dailyRows(1000, '2026-10-16'));

    const rates = await fetchAnchorRatesForRange(
      'RUB',
      '2026-10-15',
      '2026-10-16',
    );

    expect(rates).toHaveLength(1000);
    expect(range.range.mock.calls).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
  });

  it('retrieves multiple pages and keeps every row', async () => {
    const range = queuedRange(dailyRows(1500, '2026-10-16'));

    const rates = await fetchAnchorRatesForRange(
      'RUB',
      '2026-10-15',
      '2026-10-16',
    );

    expect(rates).toHaveLength(1500);
    expect(range.range.mock.calls).toEqual([
      [0, 999],
      [1000, 1999],
      [1500, 2499],
    ]);
  });

  it('exhausts pages when the server caps responses below the requested size', async () => {
    const range = queuedRange(dailyRows(1000, '2026-10-16'), {
      serverLimit: 400,
    });

    const rates = await fetchAnchorRatesForRange(
      'RUB',
      '2026-10-15',
      '2026-10-16',
    );

    // A short page is not proof of exhaustion.
    expect(rates).toHaveLength(1000);
    expect(range.range).toHaveBeenCalledTimes(4);
  });

  it('retrieves a complete multi-year dataset and still resolves older dates', async () => {
    // ~3.3 years of daily rows: one unpaginated read would be capped and the
    // older end of the window would silently disappear.
    const rows = dailyRows(1200, '2026-10-16');
    const beyondFirstPage = rows[1100];
    const oldest = rows[1199];
    if (!beyondFirstPage || !oldest) {
      throw new Error('fixture must hold 1200 rows');
    }
    const range = queuedRange(rows);

    const rates = await fetchAnchorRatesForRange(
      'RUB',
      beyondFirstPage.date,
      '2026-10-16',
    );

    expect(rates).toHaveLength(1200);
    // A date whose only rate lives past the first page resolves correctly.
    expect(pickRateOnOrBefore(rates, 'RUB', beyondFirstPage.date)).toEqual({
      date: beyondFirstPage.date,
      quote: 'RUB',
      ratePerEur: Number(beyondFirstPage.rate),
    });
    // The oldest row the early end of the window needs is still present.
    expect(rates.some((rate) => rate.date === oldest.date)).toBe(true);
    // Pages only: coverage was complete, so no fallback lookup was issued.
    expect(fromMock).toHaveBeenCalledTimes(range.range.mock.calls.length);
  });

  it('issues the bounded fallback lookup only after the complete range', async () => {
    // The window holds rows, but none on or before the requested start date.
    const range = queuedRange(dailyRows(1200, '2026-10-16'));
    fromMock.mockReturnValueOnce(
      rateQuery([
        { date: '2019-01-04', quote_currency: 'RUB', rate: '75.5' },
      ]).client,
    );

    const rates = await fetchAnchorRatesForRange(
      'RUB',
      '2019-01-05',
      '2026-10-16',
    );

    // Every page was read before the fallback was considered: three page
    // requests, then exactly one bounded fallback lookup.
    expect(range.range).toHaveBeenCalledTimes(3);
    expect(fromMock).toHaveBeenCalledTimes(4);
    expect(rates).toHaveLength(1201);
    expect(rates[rates.length - 1]).toEqual({
      date: '2019-01-04',
      quote: 'RUB',
      ratePerEur: 75.5,
    });
  });

  it('rejects when the first page fails and issues no fallback lookup', async () => {
    const range = queuedRange(dailyRows(1500, '2026-10-16'), { errorFrom: 0 });

    await expect(
      fetchAnchorRatesForRange('RUB', '2026-10-15', '2026-10-16'),
    ).rejects.toMatchObject({ message: 'page-0' });
    expect(fromMock).toHaveBeenCalledTimes(1);
  });

  it('rejects when a later page fails instead of returning a partial dataset', async () => {
    const range = queuedRange(dailyRows(1500, '2026-10-16'), {
      errorFrom: 1000,
    });

    await expect(
      fetchAnchorRatesForRange('RUB', '2026-10-15', '2026-10-16'),
    ).rejects.toMatchObject({ message: 'page-1000' });
    // The first page succeeded, the second failed, and nothing else ran: no
    // fallback lookup and no partial dataset returned.
    expect(range.range).toHaveBeenCalledTimes(2);
    expect(fromMock).toHaveBeenCalledTimes(2);
  });
});

describe('ensureAnchorRatesForRange', () => {
  beforeEach(() => {
    fromMock.mockReset();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => ({ data: null, error: null }));
  });

  it('returns stored rows without syncing when every date is covered', async () => {
    queuedRange([
      { date: '2026-10-14', quote_currency: 'RUB', rate: '92.5' },
    ]);

    await expect(
      ensureAnchorRatesForRange(' rub ', ['2026-10-15', '2026-10-16']),
    ).resolves.toEqual([
      { date: '2026-10-14', quote: 'RUB', ratePerEur: 92.5 },
    ]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('syncs all missing dates once and returns the refreshed rows', async () => {
    queuedRange([]);
    fromMock.mockReturnValueOnce(rateQuery([]).client);
    queuedRange([
      { date: '2026-10-15', quote_currency: 'RUB', rate: '92.5' },
      { date: '2026-10-16', quote_currency: 'RUB', rate: '93' },
    ]);

    await expect(
      ensureAnchorRatesForRange('RUB', [
        '2026-10-15',
        '2026-10-16',
        '2026-10-15',
      ]),
    ).resolves.toEqual([
      { date: '2026-10-15', quote: 'RUB', ratePerEur: 92.5 },
      { date: '2026-10-16', quote: 'RUB', ratePerEur: 93 },
    ]);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('sync-rates', {
      body: { dates: ['2026-10-15', '2026-10-16'] },
    });
  });

  it('returns early for EUR', async () => {
    await expect(
      ensureAnchorRatesForRange('EUR', ['2026-10-15']),
    ).resolves.toEqual([]);
    expect(fromMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('returns early for an empty date list', async () => {
    await expect(ensureAnchorRatesForRange('RUB', [])).resolves.toEqual([]);
    expect(fromMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('checks coverage for the requested quote instead of any EUR-base row', async () => {
    queuedRange([
      { date: '2026-10-14', quote_currency: 'RSD', rate: '117.2' },
    ]);
    fromMock.mockReturnValueOnce(rateQuery([]).client);
    queuedRange([
      { date: '2026-10-14', quote_currency: 'RUB', rate: '92.5' },
    ]);

    await ensureAnchorRatesForRange('RUB', ['2026-10-15']);

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('sync-rates', {
      body: { dates: ['2026-10-15'] },
    });
  });

  it('does not synchronize when a multi-page range covers every date', async () => {
    const range = queuedRange(dailyRows(1500, '2026-10-16'));

    const rates = await ensureAnchorRatesForRange('RUB', [
      '2026-10-16',
      '2026-10-10',
    ]);

    // Complete stored coverage, proven across pages, never triggers a sync.
    expect(rates).toHaveLength(1500);
    expect(range.range).toHaveBeenCalledTimes(3);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe('fetchLatestAnchorRates', () => {
  beforeEach(() => {
    fromMock.mockReset();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => ({ data: null, error: null }));
  });

  it('reads the latest same-day rate independently for every quote', async () => {
    const usd = latestRateQuery([
      { date: '2026-11-12', quote_currency: 'USD', rate: '1.08' },
    ]);
    const rsd = latestRateQuery([
      { date: '2026-11-12', quote_currency: 'RSD', rate: '117.2' },
    ]);
    fromMock
      .mockReturnValueOnce(usd.client)
      .mockReturnValueOnce(rsd.client);

    const rates = await fetchLatestAnchorRates(
      ['USD', 'RSD'],
      '2026-11-13',
    );

    expect([...rates.entries()]).toEqual([
      ['USD', { date: '2026-11-12', ratePerEur: 1.08 }],
      ['RSD', { date: '2026-11-12', ratePerEur: 117.2 }],
    ]);
    expect(usd.baseEq).toHaveBeenCalledWith('base_currency', 'EUR');
    expect(usd.quoteEq).toHaveBeenCalledWith('quote_currency', 'USD');
    expect(usd.lte).toHaveBeenCalledWith('date', '2026-11-13');
    expect(usd.order).toHaveBeenCalledWith('date', { ascending: false });
    expect(usd.limit).toHaveBeenCalledWith(1);
    expect(rsd.quoteEq).toHaveBeenCalledWith('quote_currency', 'RSD');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('keeps different latest dates for different quotes', async () => {
    fromMock
      .mockReturnValueOnce(
        latestRateQuery([
          { date: '2026-11-12', quote_currency: 'USD', rate: '1.08' },
        ]).client,
      )
      .mockReturnValueOnce(
        latestRateQuery([
          { date: '2026-10-31', quote_currency: 'RSD', rate: '117.2' },
        ]).client,
      );

    await expect(
      fetchLatestAnchorRates(['USD', 'RSD'], '2026-11-13'),
    ).resolves.toEqual(
      new Map([
        ['USD', { date: '2026-11-12', ratePerEur: 1.08 }],
        ['RSD', { date: '2026-10-31', ratePerEur: 117.2 }],
      ]),
    );
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('does not lose a sparse quote behind a dense quote server cap', async () => {
    const denseUsdRows = dailyRows(1000, '2026-11-13', 'USD');
    const sparseRsdRow = {
      date: '2020-01-02',
      quote_currency: 'RSD',
      rate: '117.2',
    };
    // The former global date sort would fill the first 1,000 server-capped
    // rows with USD and omit RSD entirely. Per-quote limit(1) reads both.
    expect([...denseUsdRows, sparseRsdRow].slice(0, 1000)).not.toContainEqual(
      sparseRsdRow,
    );
    const latestUsd = denseUsdRows[0];
    if (!latestUsd) {
      throw new Error('dense fixture must contain a latest USD row');
    }
    fromMock
      .mockReturnValueOnce(latestRateQuery([latestUsd]).client)
      .mockReturnValueOnce(latestRateQuery([sparseRsdRow]).client);

    const rates = await fetchLatestAnchorRates(
      ['USD', 'RSD'],
      '2026-11-13',
    );

    expect(rates.get('RSD')).toEqual({
      date: '2020-01-02',
      ratePerEur: 117.2,
    });
    expect(fromMock).toHaveBeenCalledTimes(2);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('syncs once for a genuinely missing quote and rereads every quote', async () => {
    fromMock
      .mockReturnValueOnce(
        latestRateQuery([
          { date: '2026-11-12', quote_currency: 'USD', rate: '1.08' },
        ]).client,
      )
      .mockReturnValueOnce(latestRateQuery([]).client)
      .mockReturnValueOnce(
        latestRateQuery([
          { date: '2026-11-13', quote_currency: 'USD', rate: '1.09' },
        ]).client,
      )
      .mockReturnValueOnce(
        latestRateQuery([
          { date: '2026-11-12', quote_currency: 'RUB', rate: '92.5' },
        ]).client,
      );

    const rates = await fetchLatestAnchorRates(
      ['USD', 'RUB'],
      '2026-11-13',
    );

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('sync-rates', {
      body: { dates: ['2026-11-13'] },
    });
    expect(fromMock).toHaveBeenCalledTimes(4);
    expect(rates.get('USD')).toEqual({
      date: '2026-11-13',
      ratePerEur: 1.09,
    });
    expect(rates.get('RUB')).toEqual({
      date: '2026-11-12',
      ratePerEur: 92.5,
    });
  });

  it('does not accept a rate later than the requested date', async () => {
    const initial = latestRateQuery([
      { date: '2026-11-14', quote_currency: 'USD', rate: '1.08' },
    ]);
    const refreshed = latestRateQuery([
      { date: '2026-11-14', quote_currency: 'USD', rate: '1.08' },
    ]);
    fromMock
      .mockReturnValueOnce(initial.client)
      .mockReturnValueOnce(refreshed.client);

    await expect(
      fetchLatestAnchorRates(['USD'], '2026-11-13'),
    ).resolves.toEqual(new Map());
    expect(initial.lte).toHaveBeenCalledWith('date', '2026-11-13');
    expect(refreshed.lte).toHaveBeenCalledWith('date', '2026-11-13');
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('normalizes and deduplicates quote codes before reading', async () => {
    fromMock.mockReturnValueOnce(
      latestRateQuery([
        { date: '2026-11-12', quote_currency: 'USD', rate: '1.08' },
      ]).client,
    );

    await expect(
      fetchLatestAnchorRates(
        [' usd ', 'USD', 'Usd', 'EUR', ' eur ', 'invalid'],
        '2026-11-13',
      ),
    ).resolves.toEqual(
      new Map([['USD', { date: '2026-11-12', ratePerEur: 1.08 }]]),
    );
    expect(fromMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('rejects the whole read when one quote query fails', async () => {
    const readError = { message: 'rate-read-failed' };
    fromMock
      .mockReturnValueOnce(
        latestRateQuery([
          { date: '2026-11-12', quote_currency: 'USD', rate: '1.08' },
        ]).client,
      )
      .mockReturnValueOnce(latestRateQuery([], readError).client);

    await expect(
      fetchLatestAnchorRates(['USD', 'RSD'], '2026-11-13'),
    ).rejects.toBe(readError);
    expect(fromMock).toHaveBeenCalledTimes(2);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('never returns invalid rates as valid values', async () => {
    fromMock
      .mockReturnValueOnce(
        latestRateQuery([
          { date: '2026-11-12', quote_currency: 'USD', rate: 0 },
        ]).client,
      )
      .mockReturnValueOnce(
        latestRateQuery([
          { date: '2026-11-12', quote_currency: 'RSD', rate: 'not-a-rate' },
        ]).client,
      )
      .mockReturnValueOnce(
        latestRateQuery([
          { date: '2026-11-12', quote_currency: 'USD', rate: -1 },
        ]).client,
      )
      .mockReturnValueOnce(
        latestRateQuery([
          {
            date: '2026-11-12',
            quote_currency: 'RSD',
            rate: Number.POSITIVE_INFINITY,
          },
        ]).client,
      );

    await expect(
      fetchLatestAnchorRates(['USD', 'RSD'], '2026-11-13'),
    ).resolves.toEqual(new Map());
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(fromMock).toHaveBeenCalledTimes(4);
  });

  it('returns early for an empty quote list', async () => {
    await expect(
      fetchLatestAnchorRates([], '2026-11-13'),
    ).resolves.toEqual(new Map());
    expect(fromMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('returns early when the list contains only EUR or invalid codes', async () => {
    await expect(
      fetchLatestAnchorRates(
        ['EUR', ' eur ', 'invalid'],
        '2026-11-13',
      ),
    ).resolves.toEqual(new Map());
    expect(fromMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

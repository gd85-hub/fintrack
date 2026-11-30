import { beforeEach, describe, expect, jest, test } from '@jest/globals';

import { deleteReceipt, listReceiptExpenseIds } from '../db/expenses';
import { supabase } from '../supabase';

jest.mock('../supabase', () => ({
  supabase: {
    auth: { getSession: jest.fn() },
    from: jest.fn(),
  },
}));

const getSessionMock = supabase.auth.getSession as unknown as jest.Mock;
const fromMock = supabase.from as unknown as jest.Mock;

type PageOptions = { errorFrom?: number; serverLimit?: number };

// Stateless-by-`from` page loader for fetchAllRows: the same client answers every
// page, and a slice past the end ends the loop.
function pageRange(data: unknown[], options: PageOptions = {}) {
  return jest.fn(async (from: number, to: number) => {
    if (options.errorFrom !== undefined && from >= options.errorFrom) {
      return { data: null, error: { message: `page-${from}` } };
    }
    const requested = to - from + 1;
    const returned = Math.min(requested, options.serverLimit ?? requested);
    return { data: data.slice(from, from + returned), error: null };
  });
}

// expenses: select(id) → eq(receipt_id) → eq(user_id) → order(id) → range
function expensesClient(data: unknown[], options: PageOptions = {}) {
  const range = pageRange(data, options);
  const order = jest.fn(() => ({ range }));
  const eqUser = jest.fn(() => ({ order }));
  const eqReceipt = jest.fn(() => ({ eq: eqUser }));
  const select = jest.fn(() => ({ eq: eqReceipt }));
  return { client: { select }, select, eqReceipt, eqUser, order, range };
}

// receipts: delete() → eq(id) → eq(user_id) → { error }
function receiptsDeleteClient(error: unknown = null) {
  const eqUser = jest.fn(async () => ({ error }));
  const eqId = jest.fn(() => ({ eq: eqUser }));
  const del = jest.fn(() => ({ eq: eqId }));
  return { client: { delete: del }, del, eqId, eqUser };
}

function install(
  expenses: ReturnType<typeof expensesClient>,
  receipts?: ReturnType<typeof receiptsDeleteClient>,
) {
  fromMock.mockImplementation((table: unknown) => {
    if (table === 'expenses') {
      return expenses.client;
    }
    if (table === 'receipts' && receipts) {
      return receipts.client;
    }
    throw new Error(`Unexpected from(${String(table)})`);
  });
}

beforeEach(() => {
  getSessionMock.mockReset();
  fromMock.mockReset();
  getSessionMock.mockImplementation(async () => ({
    data: { session: { user: { id: 'user-1' } } },
    error: null,
  }));
});

describe('listReceiptExpenseIds', () => {
  test('returns the complete account-scoped membership in deterministic order', async () => {
    const expenses = expensesClient([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    install(expenses);

    const ids = await listReceiptExpenseIds('r1');

    expect(ids).toEqual(['a', 'b', 'c']);
    expect(expenses.eqReceipt).toHaveBeenCalledWith('receipt_id', 'r1');
    expect(expenses.eqUser).toHaveBeenCalledWith('user_id', 'user-1');
    expect(expenses.order).toHaveBeenCalledWith('id', { ascending: true });
  });

  test('exhausts bounded pages across a pagination boundary', async () => {
    const expenses = expensesClient([{ id: 'a' }, { id: 'b' }, { id: 'c' }], {
      serverLimit: 1,
    });
    install(expenses);

    const ids = await listReceiptExpenseIds('r1');

    expect(ids).toEqual(['a', 'b', 'c']);
    expect(expenses.range.mock.calls.length).toBeGreaterThan(1);
  });

  test('propagates a read failure instead of returning a partial set', async () => {
    const expenses = expensesClient([{ id: 'a' }], { errorFrom: 0 });
    install(expenses);

    await expect(listReceiptExpenseIds('r1')).rejects.toMatchObject({
      message: 'page-0',
    });
  });

  test('rejects a mismatched originating account before any membership read', async () => {
    const expenses = expensesClient([{ id: 'a' }]);
    install(expenses);

    await expect(
      listReceiptExpenseIds('r1', 'other-user'),
    ).rejects.toBeInstanceOf(Error);
    // The guard fires before touching the expenses table.
    expect(fromMock).not.toHaveBeenCalled();
  });

  test('allows a matching originating account', async () => {
    const expenses = expensesClient([{ id: 'a' }, { id: 'b' }]);
    install(expenses);

    await expect(listReceiptExpenseIds('r1', 'user-1')).resolves.toEqual([
      'a',
      'b',
    ]);
  });
});

describe('deleteReceipt', () => {
  test('removes a receipt that has no linked expenses', async () => {
    const expenses = expensesClient([]);
    const receipts = receiptsDeleteClient(null);
    install(expenses, receipts);

    await expect(deleteReceipt('r1')).resolves.toBeUndefined();
    expect(expenses.eqReceipt).toHaveBeenCalledWith('receipt_id', 'r1');
    expect(expenses.eqUser).toHaveBeenCalledWith('user_id', 'user-1');
    expect(receipts.del).toHaveBeenCalledTimes(1);
    expect(receipts.eqId).toHaveBeenCalledWith('id', 'r1');
    // The delete is scoped to the verified account.
    expect(receipts.eqUser).toHaveBeenCalledWith('user_id', 'user-1');
  });

  test('rejects a mismatched originating account before any read or delete', async () => {
    const expenses = expensesClient([]);
    const receipts = receiptsDeleteClient(null);
    install(expenses, receipts);

    await expect(deleteReceipt('r1', 'other-user')).rejects.toBeInstanceOf(
      Error,
    );
    expect(fromMock).not.toHaveBeenCalled();
    expect(receipts.del).not.toHaveBeenCalled();
  });

  test('deletes scoped to a matching originating account', async () => {
    const expenses = expensesClient([]);
    const receipts = receiptsDeleteClient(null);
    install(expenses, receipts);

    await expect(deleteReceipt('r1', 'user-1')).resolves.toBeUndefined();
    expect(receipts.eqId).toHaveBeenCalledWith('id', 'r1');
    expect(receipts.eqUser).toHaveBeenCalledWith('user_id', 'user-1');
  });

  test('refuses to delete and performs no mutation when linked expenses remain', async () => {
    const expenses = expensesClient([{ id: 'surviving' }]);
    const receipts = receiptsDeleteClient(null);
    install(expenses, receipts);

    await expect(deleteReceipt('r1')).rejects.toBeInstanceOf(Error);
    expect(receipts.del).not.toHaveBeenCalled();
  });

  test('performs no delete when the membership verification read fails', async () => {
    const expenses = expensesClient([], { errorFrom: 0 });
    const receipts = receiptsDeleteClient(null);
    install(expenses, receipts);

    await expect(deleteReceipt('r1')).rejects.toMatchObject({
      message: 'page-0',
    });
    expect(receipts.del).not.toHaveBeenCalled();
  });

  test('propagates a receipt delete failure', async () => {
    const expenses = expensesClient([]);
    const receipts = receiptsDeleteClient({ message: 'delete-failed' });
    install(expenses, receipts);

    await expect(deleteReceipt('r1')).rejects.toMatchObject({
      message: 'delete-failed',
    });
  });
});

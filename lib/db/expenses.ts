import { anchorRateForExpense } from '../anchorRates';
import { monthBounds } from '../dates';
import { ratesForExpense } from '../fx';
import { isSupportedHomeCurrency } from '../homeCurrency';
import {
  centsToDecimal,
  decimalToCents,
  isCurrency,
  isPositiveCents,
  normalizeCurrencyCode,
} from '../money';
import { supabase } from '../supabase';
import {
  authenticatedUserId,
  bumpMerchantUsage,
  EXPENSE_SELECT,
  mapExpense,
  receiptExpenseAmounts,
  type ExpenseQueryRow,
} from './internal';
import { fetchAllRows } from './pagination';
import type { Expense, ExpenseInput } from './types';

type ExistingExpenseRow = {
  original_amount: number | string;
  original_currency: string;
  occurred_on: string;
};


export async function listExpensesByMonth(
  yyyyMm: string,
): Promise<Expense[]> {
  const { first, last } = monthBounds(yyyyMm);
  const rows = await fetchAllRows<ExpenseQueryRow>((from, to) =>
    supabase
      .from('expenses')
      .select(EXPENSE_SELECT)
      .gte('occurred_on', first)
      .lte('occurred_on', last)
      .order('occurred_on', { ascending: false })
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to),
  );

  return rows.map(mapExpense);
}

export async function getExpense(id: string): Promise<Expense | null> {
  const { data, error } = await supabase
    .from('expenses')
    .select(EXPENSE_SELECT)
    .eq('id', id)
    .maybeSingle();

  if (error) {
    throw error;
  }

  return data ? mapExpense(data as unknown as ExpenseQueryRow) : null;
}

async function conversionPayload(
  input: ExpenseInput,
  currency: string,
) {
  if (!isCurrency(currency)) {
    if (isSupportedHomeCurrency(currency)) {
      const anchorRate = await anchorRateForExpense(
        currency,
        input.occurredOn,
      );
      return receiptExpenseAmounts(
        input.amountCents,
        currency,
        null,
        null,
        anchorRate.ratePerEur,
      );
    }

    const manualRsdCents = input.manualRsdCents ?? null;
    if (
      manualRsdCents !== null &&
      (!Number.isSafeInteger(manualRsdCents) || manualRsdCents <= 0)
    ) {
      throw new Error('Сумма в RSD должна быть больше нуля.');
    }
    const anchorRate = manualRsdCents === null
      ? null
      : await anchorRateForExpense('RSD', input.occurredOn);
    return receiptExpenseAmounts(
      input.amountCents,
      currency,
      null,
      manualRsdCents,
      anchorRate?.ratePerEur ?? null,
    );
  }

  const [rates, anchorRate] = await Promise.all([
    ratesForExpense(input.occurredOn),
    currency === 'EUR'
      ? Promise.resolve(null)
      : anchorRateForExpense(currency, input.occurredOn),
  ]);
  return receiptExpenseAmounts(
    input.amountCents,
    currency,
    rates,
    null,
    anchorRate?.ratePerEur ?? null,
  );
}

export async function insertExpense(input: ExpenseInput): Promise<void> {
  const currency = normalizeCurrencyCode(input.currency);
  if (!currency) {
    throw new Error('Укажите трёхбуквенный код валюты.');
  }
  if (!isPositiveCents(input.amountCents)) {
    throw new Error('Сумма должна быть больше нуля.');
  }
  const [userId, converted] = await Promise.all([
    authenticatedUserId(),
    conversionPayload(input, currency),
  ]);

  const { error } = await supabase.from('expenses').insert({
    user_id: userId,
    occurred_on: input.occurredOn,
    description: input.description.trim(),
    category_id: input.categoryId,
    merchant_id: input.merchantId,
    original_amount: centsToDecimal(input.amountCents),
    original_currency: currency,
    ...converted,
    note: input.note.trim() || null,
    source: 'manual',
  });

  if (error) {
    throw error;
  }

  await bumpMerchantUsage(input.merchantId);
}

export async function updateExpense(
  id: string,
  input: ExpenseInput,
): Promise<void> {
  const currency = normalizeCurrencyCode(input.currency);
  if (!currency) {
    throw new Error('Укажите трёхбуквенный код валюты.');
  }
  if (!isPositiveCents(input.amountCents)) {
    throw new Error('Сумма должна быть больше нуля.');
  }
  const { data, error: fetchError } = await supabase
    .from('expenses')
    .select('original_amount,original_currency,occurred_on')
    .eq('id', id)
    .single();

  if (fetchError) {
    throw fetchError;
  }

  const existing = data as unknown as ExistingExpenseRow;
  const conversionChanged =
    decimalToCents(existing.original_amount) !== input.amountCents ||
    existing.original_currency !== currency ||
    existing.occurred_on !== input.occurredOn ||
    !isCurrency(currency);

  const converted = conversionChanged
    ? await conversionPayload(input, currency)
    : {};
  const { error } = await supabase
    .from('expenses')
    .update({
      occurred_on: input.occurredOn,
      description: input.description.trim(),
      category_id: input.categoryId,
      merchant_id: input.merchantId,
      original_amount: centsToDecimal(input.amountCents),
      original_currency: currency,
      ...converted,
      note: input.note.trim() || null,
      source: 'manual',
    })
    .eq('id', id);

  if (error) {
    throw error;
  }

  await bumpMerchantUsage(input.merchantId);
}

export async function deleteExpense(id: string): Promise<void> {
  const { error } = await supabase.from('expenses').delete().eq('id', id);

  if (error) {
    throw error;
  }
}

// Account-scoped, fully paginated, deterministically ordered read of every
// expense id linked to a receipt — across all dates and months, not just the
// loaded month or a filtered feed. Read errors propagate (via fetchAllRows).
async function receiptExpenseIdSet(
  receiptId: string,
  userId: string,
): Promise<string[]> {
  const rows = await fetchAllRows<{ id: string }>((from, to) =>
    supabase
      .from('expenses')
      .select('id')
      .eq('receipt_id', receiptId)
      .eq('user_id', userId)
      .order('id', { ascending: true })
      .range(from, to),
  );
  return rows.map((row) => row.id);
}

/**
 * Complete membership of a receipt: every persisted expense id linked to it for
 * the authenticated account, across all dates and months. Used before a
 * destructive purchase delete to prove the confirmed expense ids are the
 * receipt's entire set, so deleting the receipt cannot detach surviving line
 * items (the `receipt_id` FK is ON DELETE SET NULL). Read errors propagate.
 *
 * Pass `expectedUserId` to bind the read to the account that initiated it: a
 * mismatch (e.g. the account changed mid-flight) is rejected before any
 * membership database access.
 */
export async function listReceiptExpenseIds(
  receiptId: string,
  expectedUserId?: string,
): Promise<string[]> {
  const userId = await authenticatedUserId();
  if (expectedUserId != null && expectedUserId !== userId) {
    throw new Error('Проверка состава чека относится к другому аккаунту.');
  }
  return receiptExpenseIdSet(receiptId, userId);
}

export async function deleteReceipt(
  id: string,
  expectedUserId?: string,
): Promise<void> {
  const userId = await authenticatedUserId();
  if (expectedUserId != null && expectedUserId !== userId) {
    throw new Error('Удаление чека относится к другому аккаунту.');
  }
  // Fail closed: never remove a receipt whose line items still exist, or the
  // ON DELETE SET NULL FK would silently detach the survivors. This is a
  // client-side guard checked just before the delete, not transaction-level
  // protection — a concurrent insert after this read could still race it.
  const remaining = await receiptExpenseIdSet(id, userId);
  if (remaining.length > 0) {
    throw new Error('Чек ещё содержит позиции и не был удалён.');
  }

  // Scope the delete to the verified account as well (RLS stays enabled).
  const { error } = await supabase
    .from('receipts')
    .delete()
    .eq('id', id)
    .eq('user_id', userId);

  if (error) {
    throw error;
  }
}

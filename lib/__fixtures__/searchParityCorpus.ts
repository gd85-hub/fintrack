/**
 * SEARCH-02B.1 — the search-parity corpus (inputs only).
 *
 * Test and tooling material: nothing in the app imports this module.
 *
 * `lib/expenseSearch.ts` is the behavioural oracle. These fixtures carry only
 * *inputs*; every expectation lives in `searchParityExpected.generated.ts`,
 * which `scripts/search-parity.mjs --write` regenerates by running the oracle.
 * Keeping expectations generated means a change in oracle behaviour shows up as
 * a failing test rather than being silently absorbed, and the same expectations
 * can be replayed against a PostgreSQL implementation in SEARCH-02B.2.
 *
 * Values PostgreSQL `text` cannot represent are deliberately absent from the
 * parity fixtures and listed in `UNREPRESENTABLE_IN_POSTGRES` instead.
 */

import type { Expense } from '../db';
import {
  buildExpenseSearchIndex,
  searchExpenseIndex,
} from '../expenseSearch';

export type NormalizationFixture = Readonly<{
  label: string;
  input: string;
}>;

/**
 * Normalization inputs. Every group named by the SEARCH-02B.1 brief is present;
 * supplementary-plane and boundary cases are included explicitly.
 */
export const NORMALIZATION_FIXTURES: readonly NormalizationFixture[] = [
  // --- Latin ---
  { label: 'ascii-case', input: 'MiLK BrEaD' },
  { label: 'serbian-latin-lower', input: 'čokolada ćevapi šunka žito đevrek' },
  { label: 'serbian-latin-upper', input: 'ČOKOLADA ĆEVAPI ŠUNKA ŽITO ĐEVREK' },
  { label: 'composed-diacritic', input: 'café kremšnita' },
  { label: 'decomposed-diacritic', input: 'café kremšnita' },
  { label: 'non-decomposing-latin-lower', input: 'æther ðing đak łódź øre œuvre þorn' },
  { label: 'non-decomposing-latin-upper', input: 'ÆTHER ÐING ĐAK ŁÓDŹ ØRE ŒUVRE ÞORN' },
  { label: 'german-sharp-s', input: 'Straße STRASSE ẛ' },
  { label: 'turkish-dotted-and-dotless-i', input: 'İstanbul ısparta I i ı İ' },
  { label: 'multiple-combining-marks', input: 'á̂̃ ȫu' },
  { label: 'latin-then-cyrillic-marks', input: 'á̄и́̄' },
  { label: 'latin-digraph-title-case', input: 'ǅ Ǆ ǆ' },

  // --- Cyrillic and other scripts ---
  { label: 'yo-and-ye', input: 'Ёлка ёлка Елка елка' },
  { label: 'short-i-preserved', input: 'йогурт Йогурт иогурт' },
  { label: 'cyrillic-decomposed-short-i', input: 'й й Й Й' },
  { label: 'cyrillic-with-stress-mark', input: 'молоко́' },
  { label: 'greek-final-sigma', input: 'ΟΔΟΣ ΣΟΣ Σ οδος σ ς' },
  { label: 'greek-mixed-case', input: 'Ελληνικά ΕΛΛΗΝΙΚΑ ελληνικά' },
  { label: 'mixed-script', input: 'Молоко milk ΓΑΛΑ' },
  { label: 'arabic', input: 'لبن حليب' },
  { label: 'hebrew-plain', input: 'חלב' },
  { label: 'hebrew-with-points', input: 'חָלָב' },
  { label: 'devanagari', input: 'दूध पनीर' },
  { label: 'thai', input: 'นมสด' },
  { label: 'cjk-and-hangul', input: '牛乳 ミルク 우유' },
  { label: 'hiragana-with-voiced-mark', input: 'が が' },

  // --- Compatibility and separators ---
  { label: 'fullwidth', input: 'ＭＩＬＫ　１２３' },
  { label: 'compatibility-ligatures', input: 'ﬁﬂﬀ ﬄ ﬅ' },
  { label: 'superscript-and-fraction', input: 'm² x³ ½' },
  { label: 'roman-numerals', input: 'Ⅻ ⅻ' },
  { label: 'emoji', input: '🥛 milk 🧀' },
  { label: 'variation-selector', input: '☕️ coffee' },
  { label: 'zero-width-joiner-sequence', input: '👨‍👩‍👧 family' },
  { label: 'ascii-punctuation', input: 'milk,bread;cheese!' },
  { label: 'unicode-punctuation', input: '«молоко» — «хлеб»… „kafa“' },
  { label: 'nonbreaking-space', input: 'milk bread cheese' },
  { label: 'ecmascript-whitespace', input: '\u000bmilk\u000c bread 　cheese\t\n' },
  { label: 'byte-order-mark', input: '﻿milk﻿bread' },
  { label: 'empty', input: '' },
  { label: 'whitespace-only', input: '   \t\n 　 ' },
  { label: 'punctuation-only', input: '!!! --- ,,, «»…' },
  { label: 'sql-and-regex-metacharacters', input: "100% _a_ b\\c (d) [e] f*g .h. 'i'" },

  // --- Supplementary plane ---
  { label: 'supplementary-deseret-case', input: '𐐃𐐸 𐐨' },
  { label: 'supplementary-adlam-case', input: '𞤀𞤢' },
  { label: 'supplementary-math-alphanumerics', input: '𝐌𝐈𝐋𝐊 𝑚𝑖𝑙𝑘' },
  { label: 'supplementary-combining-mark', input: 'a\u{1d167}' },
  { label: 'supplementary-tag-characters', input: 'milk\u{e0041}' },
  { label: 'combining-enclosing-mark', input: 'a⃝ и⃝' },
] as const;

/**
 * Inputs PostgreSQL `text` cannot store, so they can never reach a server-side
 * normalizer and are excluded from parity fixtures by design rather than
 * silently dropped. Recorded here so the exclusion stays visible and auditable.
 *
 * - NUL terminates a C string: PostgreSQL rejects `\u0000` in `text`.
 * - Lone surrogates are not Unicode scalar values and cannot be encoded as
 *   UTF-8, so PostgreSQL rejects them; JavaScript strings can hold them.
 */
export const UNREPRESENTABLE_IN_POSTGRES: readonly NormalizationFixture[] = [
  { label: 'nul', input: 'milk\u0000bread' },
  { label: 'lone-high-surrogate', input: 'milk\ud800bread' },
  { label: 'lone-low-surrogate', input: 'milk\udc00bread' },
] as const;

export type ParityExpenseRow = Readonly<{
  id: string;
  description: string;
  rawName?: string | null;
  merchantName?: string | null;
  merchantLabel?: string | null;
  categoryName?: string;
  note?: string;
}>;

/**
 * One record per searchable-field combination the matcher supports, including
 * null and empty optional fields, so a query can be shown to match the right
 * field and only the right record.
 *
 * Category names stay raw: both scopes remain raw-only until a
 * provenance-safe BUG-5 solution exists, so no localized alias appears here.
 */
export const MATCHING_EXPENSES: readonly ParityExpenseRow[] = [
  {
    id: 'm1-receipt-milk',
    description: 'Mlijeko 2,8% masti',
    rawName: 'MLIJEKO 2.8% 1L',
    merchantName: 'Lidl',
    merchantLabel: 'LIDL 1369800',
    categoryName: 'Groceries',
    note: 'za kafu',
  },
  {
    id: 'm2-receipt-chocolate',
    description: 'Čokolada',
    rawName: 'COKOLADA MILKA 100G',
    merchantName: 'Maxi',
    merchantLabel: null,
    categoryName: 'Sweets',
    note: '',
  },
  {
    id: 'm3-cyrillic',
    description: 'Молоко',
    rawName: null,
    merchantName: 'Идея',
    merchantLabel: 'ИДЕЯ 12',
    categoryName: 'Продукты',
    note: 'ёлка',
  },
  {
    id: 'm4-manual-taxi',
    description: 'Taxi ride',
    rawName: null,
    merchantName: null,
    merchantLabel: null,
    categoryName: 'Transport',
    note: 'airport',
  },
  {
    id: 'm5-diacritics',
    description: 'Café latte',
    rawName: 'CAFE LATTE',
    merchantName: 'Kafić',
    merchantLabel: null,
    categoryName: 'Coffee',
    note: '',
  },
  {
    id: 'm6-metacharacters',
    description: '100% juice',
    rawName: 'JUICE 100%',
    merchantName: 'Shop_A',
    merchantLabel: 'SHOP-A',
    categoryName: 'Drinks',
    note: 'a*b (c) [d]',
  },
] as const;

export type MatchingFixture = Readonly<{
  label: string;
  query: string;
}>;

/** Queries whose expected matching ids are generated from the oracle. */
export const MATCHING_FIXTURES: readonly MatchingFixture[] = [
  { label: 'description-substring', query: 'mlijeko' },
  { label: 'description-partial-substring', query: 'ijek' },
  { label: 'raw-item-name', query: 'milka' },
  { label: 'merchant-name', query: 'maxi' },
  { label: 'merchant-label-digits', query: '1369800' },
  { label: 'category-name', query: 'transport' },
  { label: 'note', query: 'airport' },
  { label: 'case-insensitive', query: 'MLIJEKO' },
  { label: 'fullwidth-query', query: 'ＭＬＩＪＥＫＯ' },
  { label: 'latin-diacritics-folded', query: 'cokolada' },
  { label: 'latin-diacritics-composed', query: 'čokolada' },
  { label: 'latin-diacritics-decomposed', query: 'čokolada' },
  { label: 'serbian-c-with-acute', query: 'kafic' },
  { label: 'accented-description', query: 'cafe' },
  { label: 'cyrillic-yo-folded', query: 'елка' },
  { label: 'cyrillic-yo-literal', query: 'ёлка' },
  { label: 'cyrillic-short-i-distinct', query: 'идея' },
  { label: 'cyrillic-short-i-not-folded', query: 'идеа' },
  { label: 'and-tokens-same-field', query: 'mlijeko masti' },
  { label: 'and-tokens-different-fields', query: 'mlijeko lidl' },
  { label: 'and-tokens-across-records', query: 'mlijeko cokolada' },
  { label: 'sql-percent-wildcard-literal', query: '100%' },
  { label: 'sql-underscore-wildcard-literal', query: 'shop_a' },
  { label: 'regex-metacharacters-literal', query: '(c) [d]' },
  { label: 'regex-star-literal', query: 'a*b' },
  { label: 'backslash-literal', query: 'juice\\100' },
  { label: 'no-match', query: 'qqqq' },
  { label: 'blank', query: '' },
  { label: 'whitespace-only', query: '    \t' },
  { label: 'normalizes-to-empty', query: '!!! ---' },
] as const;

const BLANK_EXPENSE: Expense = {
  id: '',
  receiptId: null,
  occurredOn: '2026-12-01',
  description: '',
  rawName: null,
  categoryId: 'category-parity',
  categoryEmoji: '',
  categoryName: '',
  categorySlug: null,
  merchantId: null,
  merchantName: null,
  merchantLabel: null,
  originalAmountCents: 100,
  originalCurrency: 'EUR',
  amountRsdCents: 0,
  amountUsdCents: 0,
  amountEurCents: 100,
  fxRateDate: null,
  note: '',
  createdAt: '2026-12-01T00:00:00+01:00',
};

export function toParityExpense(row: ParityExpenseRow): Expense {
  return {
    ...BLANK_EXPENSE,
    id: row.id,
    description: row.description,
    rawName: row.rawName ?? null,
    merchantName: row.merchantName ?? null,
    merchantLabel: row.merchantLabel ?? null,
    categoryName: row.categoryName ?? '',
    note: row.note ?? '',
  };
}

/**
 * The oracle's normalization, reached through its public contract: with every
 * other searchable field blank, an entry's `searchableText` is exactly the
 * normalized description. No production code is modified to expose internals.
 */
export function oracleNormalize(value: string): string {
  const index = buildExpenseSearchIndex([
    { ...BLANK_EXPENSE, description: value },
  ]);
  return index.entries[0]?.searchableText ?? '';
}

/** Matching ids the oracle returns for a query over `MATCHING_EXPENSES`. */
export function oracleMatchIds(query: string): string[] {
  const index = buildExpenseSearchIndex(
    MATCHING_EXPENSES.map(toParityExpense),
  );
  return searchExpenseIndex(index, query).map((expense) => expense.id);
}

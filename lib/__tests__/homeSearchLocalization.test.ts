import { afterAll, describe, expect, test } from '@jest/globals';

import { i18n, setI18nLocale, type ActiveLocale } from '../i18n';

// These assertions run the REAL i18n dictionaries and pluralization (not the
// mocked `t` used by the Home render tests) so the search strings, their
// parameter interpolation, and the RU/EN plural rules are verified end to end.
// The app selects the locale by setting the active instance locale (see
// LanguageContext), which also decides which plural rule applies, so mirror that
// here rather than relying on the per-call locale option alone.
function translate(
  locale: ActiveLocale,
  key: string,
  params?: Record<string, unknown>,
): string {
  setI18nLocale(locale);
  return i18n.t(key, { ...(params ?? {}), locale });
}

afterAll(() => {
  // The i18n singleton is shared; restore the app default after mutating locale.
  setI18nLocale('ru');
});

describe('Home search localization (real i18n)', () => {
  describe('English', () => {
    test('matching count interpolates both operands', () => {
      expect(
        translate('en', 'home.searchMatchCount', { matched: 2, total: 5 }),
      ).toBe('2 of 5 items match');
    });

    test('show-all interpolates the full item count', () => {
      expect(translate('en', 'home.searchShowAll', { count: 7 })).toBe(
        'Show all 7 items',
      );
    });

    test('show-matching has no parameters', () => {
      expect(translate('en', 'home.searchShowMatching')).toBe(
        'Show matching items',
      );
    });

    test('purchase result count switches singular and plural', () => {
      expect(translate('en', 'home.searchResultCount', { count: 1 })).toBe(
        '1 purchase found',
      );
      expect(translate('en', 'home.searchResultCount', { count: 3 })).toBe(
        '3 purchases found',
      );
    });

    test('item count switches singular and plural', () => {
      expect(translate('en', 'home.itemCount', { count: 1 })).toBe('1 item');
      expect(translate('en', 'home.itemCount', { count: 4 })).toBe('4 items');
    });

    test('historical-search scope, loaded count and amount states are localized', () => {
      expect(translate('en', 'home.searchScopeHistory')).toBe('All history');
      expect(translate('en', 'home.historyLoadedCount', { count: 1 })).toBe(
        '1 purchase loaded',
      );
      expect(translate('en', 'home.historyLoadedCount', { count: 3 })).toBe(
        '3 purchases loaded',
      );
      expect(translate('en', 'home.historyAmountUnavailable')).toBe(
        'Unavailable',
      );
      expect(translate('en', 'home.historyRefreshResults')).toBe(
        'Refresh results',
      );
    });

    test('matching-item accessibility label interpolates the name', () => {
      expect(
        translate('en', 'home.openMatchingItemA11y', { name: 'Oat milk' }),
      ).toBe('Open matching item Oat milk');
    });
  });

  describe('Russian', () => {
    test('matching count interpolates both operands', () => {
      expect(
        translate('ru', 'home.searchMatchCount', { matched: 2, total: 5 }),
      ).toBe('Совпадений: 2 из 5');
    });

    test('show-all interpolates the full item count', () => {
      expect(translate('ru', 'home.searchShowAll', { count: 7 })).toBe(
        'Показать все позиции (7)',
      );
    });

    test('show-matching has no parameters', () => {
      expect(translate('ru', 'home.searchShowMatching')).toBe(
        'Показать совпадения',
      );
    });

    test('purchase result count follows the one/few/many rules', () => {
      expect(translate('ru', 'home.searchResultCount', { count: 1 })).toBe(
        'Найдена 1 покупка',
      );
      expect(translate('ru', 'home.searchResultCount', { count: 3 })).toBe(
        'Найдено 3 покупки',
      );
      expect(translate('ru', 'home.searchResultCount', { count: 5 })).toBe(
        'Найдено 5 покупок',
      );
      // 21 ends in 1 (but not 11), so it is the singular "one" form again.
      expect(translate('ru', 'home.searchResultCount', { count: 21 })).toBe(
        'Найдена 21 покупка',
      );
    });

    test('item count follows the one/few/many rules', () => {
      expect(translate('ru', 'home.itemCount', { count: 1 })).toBe(
        '1 позиция',
      );
      expect(translate('ru', 'home.itemCount', { count: 3 })).toBe(
        '3 позиции',
      );
      expect(translate('ru', 'home.itemCount', { count: 5 })).toBe(
        '5 позиций',
      );
    });

    test('historical-search scope, loaded count and amount states are localized', () => {
      expect(translate('ru', 'home.searchScopeHistory')).toBe('Вся история');
      expect(translate('ru', 'home.historyLoadedCount', { count: 1 })).toBe(
        'Загружена 1 покупка',
      );
      expect(translate('ru', 'home.historyLoadedCount', { count: 3 })).toBe(
        'Загружено 3 покупки',
      );
      expect(translate('ru', 'home.historyLoadedCount', { count: 5 })).toBe(
        'Загружено 5 покупок',
      );
      expect(translate('ru', 'home.historyAmountUnavailable')).toBe(
        'Недоступно',
      );
      expect(translate('ru', 'home.historyRefreshResults')).toBe(
        'Обновить результаты',
      );
    });

    test('matching-item accessibility label interpolates the name', () => {
      expect(
        translate('ru', 'home.openMatchingItemA11y', { name: 'Молоко' }),
      ).toBe('Открыть совпавшую позицию Молоко');
    });
  });

  test('interpolated search strings never leave a raw placeholder', () => {
    const rendered = [
      translate('en', 'home.searchMatchCount', { matched: 1, total: 2 }),
      translate('ru', 'home.searchMatchCount', { matched: 1, total: 2 }),
      translate('en', 'home.searchShowAll', { count: 2 }),
      translate('ru', 'home.searchShowAll', { count: 2 }),
      translate('en', 'home.openMatchingItemA11y', { name: 'X' }),
      translate('ru', 'home.openMatchingItemA11y', { name: 'X' }),
    ];
    for (const value of rendered) {
      expect(value).not.toMatch(/\{\{.*?\}\}/);
    }
  });
});

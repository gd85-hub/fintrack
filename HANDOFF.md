# HANDOFF — Fintrack
_Обновлено: 2026-11-28 · автор витка: Codex · задача: SEARCH-01C_

Это краткая дельта. Долгий контекст и обязательные правила — в `README.md` и `AGENTS.md`.

## Где мы

SEARCH-01A–01C дают чистое matching-ядро, purchase-level result model и пользовательский локальный поиск на Home по выбранному месяцу. Родитель SEARCH-01 остаётся `In progress`: SEARCH-01D (показ совпавших позиций) и SEARCH-01E (итоговый accessibility/performance audit Web/Android) открыты. Принятые DUP-01…DUP-02B.3 сохранены; REPORTS-02.3 всё ещё ждёт ручной browser/OS-проверки после отдельного Web deploy.

## Только что сделано

- Home переиспользует DS `SearchField`, `buildPurchaseSearchIndex()` и `searchPurchaseIndex()`; индекс строится по полному успешно загруженному месяцу, а query evaluation не вызывает повторную загрузку трат или query-dependent FX requests.
- Результаты остаются полными Home purchase units с исходными total/edit/delete identity и хронологической группировкой. Показываются число покупок и отдельное no-results состояние; day totals во время поиска скрыты.
- Поиск временно обходит Needs review, но не меняет его выбор. Обычные и поисковые collapse/expansion/count states разделены, поэтому очистка запроса восстанавливает прежнюю ленту.
- Query переживает смену месяца, вход в редактор и focus refresh. Account-keyed Home boundary сбрасывает query/index/data между аккаунтами; request guards не позволяют старому month/post-delete response заменить новый dataset.
- Primary/secondary monthly totals и наборы нужных FX dates вычисляются по полному месяцу независимо от query. Непереводимые строки не превращаются в нули.
- Добавлены RU/EN строки и 14 Home integration tests на фильтрацию, полную покупку/сумму, Needs review, состояния списка, month/account lifecycle, edit/delete refresh, stale responses и стабильность controlled input.
- Проверки зелёные: targeted search/Home suites — 6 suites / 112 tests, `npm run typecheck`, полный `npm run test:ci` — 59 suites / 1114 tests.

## Состояние origin/main

Baseline: `019aba3331ae9d863fbb2824bb1da85eb0228c48` (SEARCH-01B). SEARCH-01C готовится одним коммитом `feat(search): integrate local expense search into Home`; schema, API, dependencies и deploy не затронуты.

## Следующий шаг

SEARCH-01D: показать внутри найденной полной покупки совпавшие persisted позиции, не меняя полный состав, итог, identity и действия покупки.

## Открытые решения и риски

- Поиск ограничен успешно загруженным выбранным месяцем; all-history retrieval остаётся SEARCH-02.
- SEARCH-01C использует существующую full-purchase presentation: совпавшие позиции отдельно не подсвечиваются и не показываются до SEARCH-01D.
- Безопасные локализованные category aliases не добавлены: текущая text-based provenance не позволяет отличить seeded label от пользовательского совпадения без исправления BUG-5. Оригинальные названия продолжают искаться.
- Amount/currency search, advanced filters и semantic/multilingual providers остаются SEARCH-04/05/03.
- Merge в `main` не означает Web/Android deploy; REPORTS-02.3 manual verification остаётся актуальной.

## Не трогать

- Не фильтровать `purchase.expenses` до `matchingExpenses`: total, edit/delete и expansion работают с полной покупкой.
- Не давать query/Needs review управлять monthly totals или full-month FX dependencies; поиск — только presentation filter.
- Не смешивать обычные и поисковые collapse/expansion states и не переносить query/data через account boundary.
- Не переводить user content по текстовому совпадению, не добавлять global cache, network-per-keystroke, ranking, amount search, semantic dependencies или schema changes без отдельной задачи.
- Сохранять DUP account/session/write guards и Web PDF lazy boundary; не включать `.env`, `supabase/.temp/*` и временные артефакты в коммиты.

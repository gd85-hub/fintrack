# HANDOFF — Fintrack
_Обновлено: 2026-11-30 · автор витка: Claude · задача: SEARCH-01C.1_

Это краткая дельта. Долгий контекст и обязательные правила — в `README.md` и `AGENTS.md`.

## Где мы

SEARCH-01A–01C (matching-ядро, purchase-level result model, локальный поиск на Home) приняты. SEARCH-01C.1 — корректива владения загрузкой Home после удаления покупки (`BUG-14`). Родитель SEARCH-01 остаётся `In progress`: SEARCH-01D (показ совпавших позиций) и SEARCH-01E (итоговый audit) открыты. Принятые DUP-01…DUP-02B.3 сохранены; REPORTS-02.3 всё ещё ждёт ручной browser/OS-проверки после отдельного Web deploy. Merge в `main` не доказывает deploy.

## Только что сделано

- `app/(app)/index.tsx`: единый владелец загрузки трат `loadExpenses(month, options)` для всех триггеров — initial, смена месяца, focus refresh, retry и post-delete refresh.
  - Владение по `requestId` (`expenseRequestRef`): единственный писатель dataset/error/loading — последний запрос для **текущего** месяца на смонтированном экране (`owns()` = mounted && requestId совпадает && `visibleMonthRef.current === month`). Он же всегда снимает `loading` в `finally`. Superseded/stale ответ не перетирает dataset и не оставляет loading залипшим.
  - Focus-эффект вызывает `loadExpenses(visibleMonth)` и в cleanup двигает `expenseRequestRef` → in-flight focus load инвалидируется на blur/unmount.
  - `handlePurchaseDelete`: удаляет полную покупку (все expense id + receipt), затем рефрешит **текущий** месяц `visibleMonthRef.current` через тот же `loadExpenses` (`showLoading:false`), поэтому устаревшее завершение удаления не перебивает запрос нового месяца. Partial/refresh-failure фидбэк сохранён (`failMessage`/`onApplied`).
  - `deleteInFlightRef` — синхронная защита от повторного подтверждения (второго удаления). `mountedRef` — гасит toast/dataset/loading после смены аккаунта/unmount (экран keyed по `user.id`).
- Тесты `lib/__tests__/homeSearch.test.tsx`: +6 сценариев (удаление завершается после смены месяца → рефреш текущего месяца, loading снят, верные данные; post-delete refresh выигрывает у перекрывающегося same-month focus refresh; успешное удаление убирает покупку из активного поиска; удаление найденной покупки удаляет все позиции + чек; повторное подтверждение не запускает второе удаление; смена аккаунта гасит фидбэк/рефреш старого экрана). Усилен финансовый инвариант: non-EUR home currency + детерминированные anchor-курсы, подтверждён факт FX-запроса до поиска, а ввод/очистка запроса не меняют итог и не добавляют FX/expense-запросов. Остальные 14 Home-тестов сохранены (итого 20).

## Состояние origin/main

Baseline `9d41160` (SEARCH-01C). Готовится один атомарный commit `fix(home): prevent stale purchase refreshes from superseding current loads`; затронуты `app/(app)/index.tsx` + его тест + docs. Схема/RLS/матчинг/retrieval/FX/парсинг/дизайн не трогались.

## Следующий шаг

SEARCH-01D: показать внутри найденной полной покупки совпавшие persisted позиции, не меняя полный состав, итог, identity и действия покупки.

## Открытые решения и риски

- Начавшуюся запись/удаление в БД отменить нельзя — защищаются только UI-эффекты и владение загрузкой; удаление доходит до базы.
- Post-delete refresh сознательно грузит текущий месяц: удаление покупки в ноябре во время просмотра октября рефрешит октябрь (ноябрь обновится focus-загрузкой при возврате).
- Поиск ограничен успешно загруженным выбранным месяцем; all-history — SEARCH-02. Совпавшие позиции не выделяются до SEARCH-01D. BUG-5 (локализация user content) не трогался.
- `typecheck` зелёный; `homeSearch` 20/20. Полный `test:ci` — прогнать в коммите. Живой browser/device-verify не делался.
- REPORTS-02.3: фактическое browser/OS-сохранение PDF остаётся manual verification после Web deploy.

## Не трогать

- Не фильтровать `purchase.expenses` до `matchingExpenses`: total, edit/delete и удаление работают с полной покупкой (все expense id + receipt).
- Не давать query/Needs review управлять monthly totals или full-month FX dependencies.
- Единое владение загрузкой: не вводить второй счётчик запросов и не возвращать захват идентичности запроса в удалении после await; post-delete refresh грузит текущий месяц и снимает loading через общий `loadExpenses`.
- Не убирать `deleteInFlightRef` (анти-дабл-удаление), `mountedRef` (гашение обсолетных эффектов) и account-keyed Home boundary.
- Сохранять DUP account/session/write guards и Web PDF lazy boundary; не включать `.env`, `supabase/.temp/*` и временные артефакты в коммиты.

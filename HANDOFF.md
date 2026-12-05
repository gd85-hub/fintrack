# HANDOFF — Fintrack
_Обновлено: 2026-12-05 · автор витка: Codex · задача: SEARCH-02D.2_

Это краткая дельта. Долгий контекст и обязательные правила — в `README.md` и `AGENTS.md`.

## Где мы

SEARCH-02A–02C подготовили серверный фундамент поиска по всей истории, SEARCH-02D.1 — типизированную валидирующую границу, SEARCH-02D.2 — переиспользуемое владение асинхронным lifecycle. Обе search-миграции остаются **не применены** к развёрнутой базе, Home новый lifecycle/RPC ещё не использует, поэтому действующий месячный SEARCH-01 не изменился. Следом: исторический FX (02D.3), Home scope (02E), живая проверка (02F).

## Только что сделано

- Добавлен `createHistoricalSearchLifecycle`: consumer передаёт `accountId`, `accountGeneration`, `active`, исходный `query`; получает независимые discriminated states capability/result и actions `loadMore`, `retry`, `retryCapability`, `refresh`, `reset`, `dispose`.
- Capability различает unknown/checking/available, подтверждённо отсутствующий RPC/foundation и retryable failure. Probe выполняется один раз на активный account generation, не на каждый символ; network/timeout не выключают фичу навсегда.
- Поиск ждёт 300 ms после ввода, но retry/refresh идут сразу. Blank и normalization-empty query не вызывают history search; смена query сразу очищает старый результат/cursor и отменяет timer/transport.
- Ownership включает account generation, active scope, query, invalidation и конкретный request. Каждый success/error/finally проверяет token; AbortSignal передаётся в Supabase RPC как оптимизация, но игнорирующий отмену transport остаётся безопасным.
- Pagination допускает только один load-more, использует неизменённый server cursor, проверяет строгий progress с микросекундами и пересчитывает loaded counts из фактически сохранённых групп. Идентичный повтор группы отбрасывается; конфликт версии или expense id даёт отдельную pagination failure и требует refresh, без misleading merge.
- `AuthContext` экспортирует монотонный `accountGeneration`: genuine A→B→A, sign-out и повторный вход видны даже при React batching; token refresh и metadata update того же user id generation не меняют. Async Supabase calls в auth callback не добавлялись.
- `searchPurchaseHistory` принимает optional `AbortSignal`. `validateMoney` теперь BigInt-сравнением проверяет exact decimal cents против общей `roundHalfUp(Number(value) * 100)` политики и отклоняет строковый counterexample `70368744177664.01`; `mapExpense` и глобальная конвертация не менялись.
- Targeted regressions используют fake timers/deferred promises и покрывают debounce, capability, stale ownership, A→B→A, pagination/retry/conflicts/refresh/unmount и exact money. Home UI, FX, RPC, schema и миграции не тронуты.

## Состояние origin/main

Принятый baseline: `37dc4913ea240b08e3128d350d40a697bcbe36bc` (SEARCH-02D.1.1, 66 suites / 1615 tests). SEARCH-02D.2 поставляется одним коммитом `feat(search): manage historical search request lifecycle`; production access/deploy/migration application не выполнялись.

## Следующий шаг

**SEARCH-02D.3** — исторический display-FX для накопленных результатов. Не начинать Home scope switch до отдельного SEARCH-02E и не включать all-history, пока обе миграции не применены и не проверены владельцем.

## Открытые решения и риски

- Миграции не deployed; lifecycle существует только как библиотечная граница и не делает feature доступной сам по себе.
- Отдельные keyset-вызовы не являются snapshot. При идентичном overlap сохраняется первая версия; любой конфликт требует явного refresh.
- Cancellation best-effort: корректность обеспечивают ownership generations, а не реакция fetch на abort.
- Для JSON numeric точность, потерянную до валидатора при `JSON.parse`, восстановить нельзя; exact-сверка полностью надёжна для строковых `numeric`, которые PostgREST обычно возвращает для этих колонок.
- Capability/result cache не глобальный и не persistent; будущий Home consumer обязан создать один lifecycle на scope, подписаться и вызвать `dispose` в cleanup.
- Category search raw-only до BUG-5. Остаток BUG-15, FX-LATEST-01, REPORTS-02.3 и DUP contributions сохранены.

## Не трогать

- Не интегрировать lifecycle в Home, не добавлять scope UI и исторический FX в этот этап.
- Не менять frozen normalization/RPC migrations, RLS, lexical oracle и day-qualified purchase identity.
- Не пересчитывать server cursor из displayed/deduplicated groups и не склеивать конфликтующие покупки.
- Ошибки не превращать в successful empty; transient capability failure не считать missing infrastructure.
- Не вводить persistent/global result cache, polling, full-history fallback download, offset pagination или новый state framework.
- Не включать `.env`, `supabase/.temp/*`, production credentials и временные artifacts в коммиты.

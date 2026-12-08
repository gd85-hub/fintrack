# HANDOFF — Fintrack
_Обновлено: 2026-12-08 · автор витка: Codex · задача: SEARCH-02D.2.1_

Это краткая дельта. Долгий контекст и обязательные правила — в `README.md` и `AGENTS.md`.

## Где мы

SEARCH-02D.2.1 исправляет две найденные независимым ревью гонки принятого lifecycle SEARCH-02D.2. Обе search-миграции остаются **не применены** к развёрнутой базе; Home lifecycle/RPC ещё не использует, действующий месячный SEARCH-01 не изменился. Следом: исторический FX (02D.3), Home scope (02E), живая проверка (02F).

## Только что сделано

- Capability и search получили раздельные ownership checks: probe зависит только от account id/generation, active scope и собственного request id. Query/reset/blank refresh больше не осиротят `checking`; stale account/scope/retry/dispose ответы по-прежнему игнорируются.
- Успешный probe подготавливает актуальный query. Если query менялся во время probe, применяется обычный 300-ms debounce; blank и normalization-empty остаются idle без history request.
- Pagination `rpc-unavailable`/`foundation-unavailable` теперь переводит capability в unavailable и блокирует обычный continuation retry до явного `retryCapability`; network/timeout сохраняют загруженные страницы и прежний retry по точному cursor.
- Добавлены deferred/fake-timer регрессии на ввод/очистку/reset/refresh/retry во время probe и на infrastructure/transient pagination failures. Home, AuthContext, data access, FX, RPC и миграции не менялись.

## Состояние origin/main

Принятый baseline: `9cacf3b0131a4ba8fa9b8f60a8c19da7e7219b8a` (SEARCH-02D.2, CI 68 suites / 1648 tests). SEARCH-02D.2.1 поставляется одним corrective commit; production access/deploy/migration application не выполнялись.

## Следующий шаг

**SEARCH-02D.3** — исторический display-FX для накопленных результатов. В SEARCH-02E consumer обязан синхронизировать lifecycle input до рендера snapshot: нельзя показывать результат предыдущего query или account generation. Не включать all-history, пока обе миграции не применены и не проверены владельцем.

## Открытые решения и риски

- Миграции не deployed; lifecycle существует только как библиотечная граница и не делает feature доступной сам по себе.
- Отдельные keyset-вызовы не являются snapshot. При идентичном overlap сохраняется первая версия; любой конфликт требует явного refresh.
- Cancellation best-effort: корректность обеспечивают ownership generations, а не реакция fetch на abort.
- Для JSON numeric точность, потерянную до валидатора при `JSON.parse`, восстановить нельзя; exact-сверка полностью надёжна для строковых `numeric`, которые PostgREST обычно возвращает для этих колонок.
- Capability/result cache не глобальный и не persistent; будущий Home consumer обязан создать один lifecycle на scope, синхронизировать input до чтения snapshot, подписаться и вызвать `dispose` в cleanup.
- Category search raw-only до BUG-5. Остаток BUG-15, FX-LATEST-01, REPORTS-02.3 и DUP contributions сохранены.

## Не трогать

- Не интегрировать lifecycle в Home, не добавлять scope UI и исторический FX в этот этап.
- Не менять frozen normalization/RPC migrations, RLS, lexical oracle и day-qualified purchase identity.
- Не пересчитывать server cursor из displayed/deduplicated groups и не склеивать конфликтующие покупки.
- Ошибки не превращать в successful empty; transient capability failure не считать missing infrastructure.
- Не вводить persistent/global result cache, polling, full-history fallback download, offset pagination или новый state framework.
- Не включать `.env`, `supabase/.temp/*`, production credentials и временные artifacts в коммиты.

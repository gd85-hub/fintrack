# HANDOFF — Fintrack
_Обновлено: 2026-12-10 · автор витка: Codex · задача: SEARCH-02E.1_

Это краткая дельта. Долгий контекст и обязательные правила — в `README.md` и `AGENTS.md`.

## Где мы

SEARCH-02E.1 закрыл подтверждённые integration gaps исторического поиска на Home. Архитектура 02E сохранена, `HISTORICAL_SEARCH_UI=false`, действующий месячный SEARCH-01 не изменён. Обе search-миграции по-прежнему **не применены** к развёрнутой базе; пользовательский scope «Вся история» скрыт. Следом — SEARCH-02F после действий владельца.

## Только что сделано

- Historical status изолирован от monthly status: checking/debounce/loading/error больше не проваливаются в месячный zero-count; empty показывается только для owned successful-empty или normalization-empty при доступной capability. Missing infrastructure скрывает retained pages и не выглядит успехом.
- `PurchaseRow` получает explicit historical mode + owned display status. Historical строки никогда не используют monthly `rateAt`/legacy snapshot при отсутствующей projection; failure снимает unresolved spinner, retry возвращает loading только нужным строкам, а complete/partial/unavailable/invalid/zero остаются различимыми.
- Projection принимается только при совпадении current loaded-group object identity и display currency; account/query/scope ownership по-прежнему проверяется до render через composed lifecycle.
- Pagination recovery типизирована по `HistoricalSearchError.kind`: network/timeout повторяет failed cursor с сохранением страниц, `invalid-response` запускает полный refresh, missing RPC/foundation не показывает inert retry и предлагает месячный scope через capability state.
- Mutation completion проверяет текущий historical owner/scope и инвалидирует его сразу, до независимого monthly reload. Смена scope/account не оживляет старый query; edit-return intent очищается при первом focus. BUG-15 membership guards и persisted ids не менялись.
- Исправлен deployment reference: реальные миграции — `20261203000000_search_normalization_v1.sql` и `20261203010000_search_purchases_v1.sql`.

## Состояние origin/main

Принятый baseline: `90baea0c16a9b28ba1d3443b2859ba2cd674d113` (SEARCH-02E, CI 72 suites / 1696 tests, run 48404287891). SEARCH-02E.1 проверен локально: `npm run typecheck` и полный Jest — 72 suites / 1706 tests. Contribution готовится одним commit; production access, deploy и migration application не выполнялись.

## Следующий шаг

**SEARCH-02F** — владелец применяет и проверяет `20261203000000_search_normalization_v1.sql` и `20261203010000_search_purchases_v1.sql`; затем отдельным contribution включить `HISTORICAL_SEARCH_UI=true` и живьём проверить Web/Android: scope/status isolation, years, pagination recovery, FX failure/retry, edit/delete invalidation и capability fallback.

## Открытые решения и риски

- Gate нельзя включать до подтверждения обеих миграций. Даже после включения клиент probe actual capability и безопасно оставляет месячный поиск при missing foundation/RPC.
- Отдельные keyset-вызовы не являются transaction snapshot; `invalid-response` теперь требует refresh. Sparse FX dates сохраняют полный paginated min/max range-read с bounded lookback.
- Category search raw-only до BUG-5. Сохранены residual BUG-15, FX-LATEST-01, REPORTS-02.3 и SEARCH-03–06.
- UI проверен автоматизированно с controlled backend/rate/mutation boundaries; живой Web/Android audit не выполнялся и остаётся обязательным для SEARCH-02F.

## Не трогать

- Не включать `HISTORICAL_SEARCH_UI` и не заявлять production availability до применения/проверки обеих миграций и живого аудита.
- Не менять frozen anchors, monthly/secondary Home FX, migrations/RPC, rate providers или financial rows.
- Missing rate/projection/anchor не превращать в ноль и не пересчитывать через monthly path; partial subtotal не показывать как полный итог.
- Не ослаблять BUG-15 delete protections и не отправлять presentation keys в БД.
- Не включать `.env`, `supabase/.temp/*`, production credentials и временные artifacts в коммиты.

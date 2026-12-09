# HANDOFF — Fintrack
_Обновлено: 2026-12-09 · автор витка: Codex · задача: SEARCH-02E_

Это краткая дельта. Долгий контекст и обязательные правила — в `README.md` и `AGENTS.md`.

## Где мы

SEARCH-02E подключил historical retrieval + display-FX к Home за выключенным `HISTORICAL_SEARCH_UI=false`. Действующий месячный SEARCH-01 не изменён. Обе search-миграции по-прежнему **не применены** к развёрнутой базе, поэтому пользовательский scope «Вся история» скрыт. Следом — SEARCH-02F после действий владельца.

## Только что сделано

- Home показывает compact scope «За месяц / Вся история» только при активном запросе и включённом gate. Месяц остаётся default; query сохраняется между scope, а очистка возвращает обычную месячную ленту.
- `lib/historicalSearchHome.ts` композиционно связывает принятые retrieval/display lifecycle без дублирования логики. Input синхронизируется в layout phase, а render допускает snapshot только с совпавшими account id/generation, scope, query и currency; result generation меняется на reset/refresh/invalidation, но не на append.
- Historical day cards сохраняют серверный порядок, merge новых страниц в существующий день, day-qualified identity и год в заголовке. Matching-позиции видны сразу, full purchase раскрывается, Load more явный, count означает только уже загруженные покупки.
- Historical деньги не используют месячный `rateAt`: full-purchase и item amounts берутся из accepted display lifecycle. `complete`, `awaiting`, `partial`, `unavailable`, `invalid` и настоящий zero различаются; missing не превращается в `0.00`, FX failure/missing имеют явный retry.
- Capability/search/pagination/FX states независимы от monthly loader. Edit-return и mutation completion refresh активный historical owner; delete по-прежнему использует complete hydrated purchase, реальные ids и BUG-15 membership guards.
- Добавлены RU/EN строки и focused integration/lifecycle tests, включая выключенный gate, scope/query ownership, stale-snapshot rejection, currency-only recalculation, missing infrastructure и honest partial/unavailable rendering.

## Состояние origin/main

Принятый baseline: `33b4a39b0cbc1651f7b91894639d0f1c8be61f82` (SEARCH-02D.3, CI 69 suites / 1682 tests, run 48125387741). SEARCH-02E локально: typecheck green, 72 suites / 1696 tests green; поставляется одним commit. Production access, deploy и migration application не выполнялись.

## Следующий шаг

**SEARCH-02F** — владелец применяет и проверяет `20261203000000_search_normalization_v1.sql` и `20261204000000_search_purchases_v1.sql`; затем отдельным contribution включить `HISTORICAL_SEARCH_UI=true` и живьём проверить Web/Android: scope, years, pagination, FX states, edit/delete refresh и capability fallback.

## Открытые решения и риски

- Gate нельзя включать до подтверждения обеих миграций. Даже после включения клиент сначала probe actual capability и безопасно оставляет месячный поиск при missing foundation/RPC.
- Отдельные keyset-вызовы не являются transaction snapshot; conflict требует refresh. Sparse FX dates сохраняют полный paginated min/max range-read с bounded lookback.
- Category search raw-only до BUG-5. Сохранены residual BUG-15, FX-LATEST-01, REPORTS-02.3 и SEARCH-03–06.
- UI проверен автоматизированно с mocked backend/rate boundaries; живой Web/Android audit не выполнялся и остаётся обязательным для SEARCH-02F.

## Не трогать

- Не включать `HISTORICAL_SEARCH_UI` и не заявлять production availability до применения/проверки обеих миграций и живого аудита.
- Не менять frozen anchors, monthly/secondary Home FX, migrations/RPC, rate providers или financial rows.
- Missing rate/anchor не превращать в ноль; partial subtotal не показывать как полный итог.
- Не ослаблять BUG-15 delete protections и не отправлять presentation keys в БД.
- Не включать `.env`, `supabase/.temp/*`, production credentials и временные artifacts в коммиты.

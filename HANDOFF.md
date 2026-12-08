# HANDOFF — Fintrack
_Обновлено: 2026-12-08 · автор витка: Codex · задача: SEARCH-02D.3_

Это краткая дельта. Долгий контекст и обязательные правила — в `README.md` и `AGENTS.md`.

## Где мы

SEARCH-02D.3 подготовил независимый historical display-FX для загруженных complete-purchase результатов. Home его ещё не вызывает; действующий месячный SEARCH-01 не изменился. Обе search-миграции по-прежнему **не применены** к развёрнутой базе. Следом: Home scope/integration (02E), затем живая проверка (02F).

## Только что сделано

- `lib/historicalSearchDisplay.ts` принимает validated historical groups, display currency и ownership identity, сохраняет исходные group/expense references и считает заголовок по всем позициям покупки, включая несовпавшие.
- Денежная политика не менялась: original=display берётся напрямую; EUR — frozen EUR anchor; прочие валюты — тот же исторический EUR-base rate on-or-before через `displayAmountForExpense`. Сначала округляется каждая строка, затем складываются safe integer cents.
- Состояния `complete`, `awaiting-rates`, `partial`, `unavailable` и `invalid` не маскируют missing нулём и не выдают partial subtotal за полный итог. Honest-null anchor не инициирует бесполезный FX-запрос.
- Scope-local coverage дедуплицирует даты и при append страницы запрашивает только новые через `ensureAnchorRatesForRange`; ранее рассчитанные суммы сохраняются. Missing и failure повторяются только явным `retry`.
- FX ownership отделён от lexical lifecycle и привязан к account id/generation, result generation, currency, coverage/request. Stale success/error после query refresh, A→B→A, смены валюты, deactivate или dispose игнорируются.

## Состояние origin/main

Принятый baseline: `64c0ee808d8ba4c903a06a415b08ac58991cd65e` (SEARCH-02D.2.1, CI 68 suites / 1659 tests). SEARCH-02D.3 поставляется одним commit; production access, deploy и migration application не выполнялись.

## Следующий шаг

**SEARCH-02E** — подключить retrieval + display lifecycle к Home и добавить scope switch. Consumer обязан синхронизировать оба input до чтения snapshot, не показывать snapshot прошлого query/account generation и не перезапускать lexical retrieval при смене display currency. All-history нельзя включать до применения и проверки обеих search-миграций владельцем.

## Открытые решения и риски

- Sparse даты на большом промежутке проходят через существующее полное paginated min/max range-read с bounded lookback; отдельный backend API намеренно не добавлен.
- `anchorPurchaseDisplayAmount` в общем Home-коде теряет unavailable count из `aggregateDisplayAmounts`; historical consumer обязан использовать новый контракт, пока отдельный общий refactor не согласован.
- Отдельные keyset-вызовы не являются snapshot; search lifecycle сохраняет принятую conflict/refresh семантику.
- Cancellation не является гарантией: корректность обеспечивают ownership generations/request id.
- Category search raw-only до BUG-5. Сохранены residual BUG-15, FX-LATEST-01, REPORTS-02.3 и SEARCH-03–06.

## Не трогать

- Не интегрировать historical search/FX в Home и не добавлять scope UI до SEARCH-02E.
- Не менять frozen anchors, monthly/secondary Home FX, migrations/RPC, rate providers или financial rows.
- Missing rate/anchor не превращать в ноль; partial subtotal не показывать как полный итог.
- Смена валюты не должна перезапускать lexical retrieval или переиспользовать coverage другой валюты.
- Не включать `.env`, `supabase/.temp/*`, production credentials и временные artifacts в коммиты.

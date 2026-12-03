# HANDOFF — Fintrack
_Обновлено: 2026-12-04 · автор витка: Codex · задача: SEARCH-02C_

Это краткая дельта. Долгий контекст и обязательные правила — в `README.md` и `AGENTS.md`.

## Где мы

SEARCH-02A–02C реализуют утверждённый серверный фундамент поиска по всей истории: версионированная STORED-нормализация и read-only RPC с complete-purchase keyset pagination. Обе миграции существуют только в репозитории и disposable PostgreSQL verification; к развёрнутой базе они **не применялись**, приложение RPC пока не вызывает. SEARCH-01 остаётся `Done*`; DUP contributions, BUG-5, остаток BUG-15, FX-LATEST-01 и REPORTS-02.3 сохранены.

## Только что сделано

- Добавлена миграция `20261203010000_search_purchases_v1.sql`: `search_purchases_v1(query, pageSize=20, cursor)` возвращает один bounded JSONB с полными day-qualified receipt/manual покупками, matching ids, `ExpenseQueryRow` payload, page-local counts, `hasMore` и полным cursor.
- Matching повторяет SEARCH-01: запрос один раз проходит `search_normalize_v1`, literal `strpos`, AND всех токенов внутри одной persisted expense, шесть STORED-полей в oracle order, raw-only category names. Blank/whitespace/punctuation запросы не сканируют историю.
- Group representative и cursor берутся из полной группы в порядке `occurred_on DESC, created_at DESC, id DESC`; страница считает покупки, запрашивает одну лишнюю группу и никогда не режет позиции. Ответ >5000 expense rows/8 MiB и malformed/oversize args падают явно.
- RPC — `STABLE SECURITY INVOKER`, pinned `search_path`, без dynamic SQL/account input. Matching и hydration повторяют `expenses.user_id = auth.uid()` поверх RLS; relation joins ограничены владельцем/NULL-template category. Effective EXECUTE — только `authenticated`; explicit default grants для `anon`/`service_role` снимаются.
- Migration verifier применяет цепочку строго хронологически, RPC — после normalization foundation; rollback сначала удаляет RPC. Новый actual-PostgreSQL harness покрывает corpus parity, hydration, keyset, ACL/RLS/errors и 5000-row performance sanity на non-superuser roles.
- Исправлен runbook: валидный `rows_hint`, combined rewrite/WAL headroom, per-statement timeout vs transaction locks, effective default function grants и dependency-aware rollback. Контракт — `docs/search-historical-rpc.md`.

## Состояние origin/main

SEARCH-02C подготовлен одним коммитом `feat(db): add paginated historical purchase search RPC`. Typecheck/Jest, normalization parity и полный migration/RPC/rollback lifecycle прошли в GitHub Actions на PostgreSQL 15 и 17. Deploy и production database access не выполнялись; обе search-миграции остаются только в репозитории.

## Следующий шаг

После независимого review — SEARCH-02D: typed client wrapper в `lib/db/`, runtime detection RPC + шести колонок и выключение all-history scope при отсутствии фундамента. Не начинать Home switch до отдельного SEARCH-02E.

## Открытые решения и риски

- Миграции не deployed: до решения владельца all-history scope должен оставаться выключен. Нужны production PostgreSQL/ICU inputs и maintenance-window preflight из runbook.
- Keyset полон на стабильном dataset, но отдельные RPC calls не образуют snapshot: конкурентные insert/update/delete могут сдвинуть ещё не прочитанные группы.
- 512 chars / 16 tokens / 50 purchases / 5000 rows / 8 MiB — начальные защитные пределы; менять только по измерениям. Индексов нет; synthetic timing не предсказывает production latency.
- Category search остаётся raw-only до provenance-safe BUG-5. Клиент, исторические FX, UI scope switch и live Web/Android verification остаются 02D–02F.
- Bootstrap с Supabase-style roles/grants/RLS — реальный PostgreSQL, но не hosted Supabase/PostgREST integration.

## Не трогать

- Не менять frozen `search_normalize_v1`/шесть generated columns; policy change — только v2 + rebuild. Не добавлять fallback с read-time normalization.
- Не сужать hydrated purchase до matching rows и не заменять day-qualified `(date, kind, id)` bare `coalesce` identity.
- RPC остаётся `SECURITY INVOKER`, authenticated-only, с explicit owner filter и pinned path; RLS/financial/date/frozen-anchor semantics не менять.
- Не добавлять offset/global count, FTS/ILIKE/trigram/semantic search, indexes/extensions, TypeScript wrapper или Home UI в SEARCH-02C.
- Не включать `.env`, `supabase/.temp/*`, production credentials или временные PostgreSQL artifacts в коммиты.

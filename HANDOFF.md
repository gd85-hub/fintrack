# HANDOFF — Fintrack
_Обновлено: 2026-12-10 · автор витка: Claude · задача: SEARCH-02F.1A (preflight, без изменений кода)_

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

## Preflight SEARCH-02F.1A — backup: BLOCKED

Проверенный восстановимый бэкап production **не создан**: упирается в локальную оснастку, не в доступ. Дальше — факты, чтобы следующая сессия не повторяла проверки.

**Цель подтверждена (read-only, management API):** проект `zxjhhjjetnejpyqxucue` («fintrack»), организация `ugpthmbzuqxlggcspvoo`, регион `eu-central-1`, статус `ACTIVE_HEALTHY`, хост БД `db.zxjhhjjetnejpyqxucue.supabase.co`, **PostgreSQL 17.6.1.147** (engine 17, GA).

**Доступ есть и до БД доходит.** CLI из devDependencies (`supabase` 3.0.0) аутентифицирован в management API, ref лежит в `supabase/.temp/linked-project.json`; dump поднимает временную login-роль и достаёт до session pooler `aws-0-eu-central-1.pooler.supabase.com:5432` — печатает `Dumping roles from remote database...` и падает уже локально.

**Блокер 1 — официальный dump не исполняется.** `supabase db dump` запускает `pg_dump`/`pg_dumpall` в контейнере: `DockerRunError: docker: command not found (podman also not found)`, exit 1, файл 0 байт. Нативной замены нет: `pg_dump`, `pg_dumpall`, `pg_restore`, `psql` отсутствуют.

**Блокер 2 — восстановление нечем проверить.** Для изолированного restore нужен контейнерный рантайм либо локальный сервер: `docker`, `podman`, `initdb`, `psql` отсутствуют, PostgreSQL не установлен. Даже готовый дамп здесь не проверить и не сверить (то же окружение, что фиксировали SEARCH-02B.1/02B.2A).

**Блокер 3 — managed recovery point отсутствует.** `supabase backups list` → `walg_enabled: true`, `pitr_enabled: false`, `backups: []`. Платформа сейчас не отдаёт ни одной точки восстановления; изменить это — платный add-on, вне scope.

**Что было затронуто.** Только чтение: миграции не применялись, restore не делался, код и репозиторий не менялись, артефакты не оставлены. Единственный побочный эффект — неизбежная для официальной процедуры **временная роль `cli_login_postgres.<ref>`**, которую CLI создаёт на каждый вызов с `--remote` (здесь 4 вызова: 3 dry-run + 1 реальная попытка). **Осторожно: `--dry-run` печатает пароль этой роли в открытом виде** — вывод dry-run нельзя вставлять в отчёты, логи и issue.

**Исключения официального дампа (перепроверять не нужно).** Схемный дамп исключает `auth`, `storage`, `supabase_migrations`, `extensions`, `realtime`, `vault`, `cron`, `graphql`, `net`, `pgsodium`, `pgmq`, `_analytics`, `_realtime`, `_supavisor`, `supabase_functions`, `information_schema`, `pg_*` и PostGIS/Timescale-схемы. Дамп данных исключает те же внутренние схемы и таблицы истории миграций, пишет `--column-inserts`. Дамп ролей идёт с `--no-role-passwords` и комментирует зарезервированные роли (`anon`, `authenticated`, `service_role`, `supabase_*`, `pgbouncer`, `postgres`), поэтому секретов не несёт и платформенные роли не пересоздаёт.

**Следствие для требования «сохранить auth data».** Дефолтный логический бэкап сохраняет схему `public`, ограничения, зависимости, RLS-политики (они живут вместе с таблицами) и финансовые данные, но **не `auth`**, не объекты Storage и не конфигурацию проекта. Все `user_id` ссылаются на `auth.users`, поэтому полная точка восстановления требует отдельного прохода `--schema auth` (схема + данные) либо физического бэкапа платформы. Auth-вариант здесь **не проверялся** — чтобы не трогать production лишний раз.

**Что осталось сделать.**

1. Поставить **одно из**: Docker Desktop / Podman (тогда `supabase db dump` работает как есть) либо клиент+сервер PostgreSQL **17** (`pg_dump`, `pg_dumpall`, `psql`, `initdb`). Версия 17 обязательна: более старый `pg_dump` не снимет PG 17 корректно.
2. Снять против `--remote=zxjhhjjetnejpyqxucue` три артефакта — `--role-only`, схемный (по умолчанию), `--data-only --use-copy` — **плюс** отдельный проход `--schema auth`. Хранить вне репозитория в контролируемом владельцем месте (не в session scratchpad: он очищается), зафиксировать SHA-256 по каждому файлу и время снятия в UTC.
3. Проверить восстановление в одноразовом локальном PostgreSQL 17 с выключенными внешними эффектами (без Edge Functions, почты и исходящих вызовов) и сверить со снапшотом: инвентарь таблиц/колонок/ограничений/индексов, включённый RLS и определения политик по таблицам, количество строк по таблицам, финансовые агрегаты (`sum(original_amount)`, `sum(amount_eur)`, число null-анкоров EUR) и гранты на поисковые функции.
4. Требование остаётся: **свежая** проверенная точка восстановления нужна непосредственно перед применением миграций, а не эта.

Три прочих prerequisite из SEARCH-02F.1 не затрагивались: история миграций, runtime compatibility, запас по storage.

## Следующий шаг

**SEARCH-02F.1A** — снять и проверить бэкап по процедуре выше (нужен Docker/Podman либо PostgreSQL 17 локально). До этого применять миграции нельзя. Затем **SEARCH-02F** — владелец применяет и проверяет `20261203000000_search_normalization_v1.sql` и `20261203010000_search_purchases_v1.sql`; затем отдельным contribution включить `HISTORICAL_SEARCH_UI=true` и живьём проверить Web/Android: scope/status isolation, years, pagination recovery, FX failure/retry, edit/delete invalidation и capability fallback.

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

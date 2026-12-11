# HANDOFF — Fintrack
_Обновлено: 2026-12-11 · автор витка: Claude · задача: SEARCH-02F.1A (preflight + recovery tooling, без изменений приложения)_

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

## Preflight SEARCH-02F.1A — backup: PASS

Проверенная точка восстановления application-базы существует. Процедура, переменные окружения, границы и риски — в `scripts/recovery/README.md`; зашифрованный артефакт и манифест лежат вне репозитория, в каталоге владельца (путь в Git не фиксируется).

**Чем снято.** Docker/WSL отпал по решению владельца (без BIOS и Windows-настроек). Поставлен portable PostgreSQL **17.12** (EDB Windows x64 ZIP, SHA-256 сверен с опубликованным EDB), без админских прав, без службы, вне репозитория. Официальные dump-скрипты Supabase CLI 3.0.0 воспроизводятся нативно; production — только чтение, миграции не применялись.

**Консистентность.** Один экспортированный snapshot разделён между проходами auth/storage/schema/data и всеми верификационными запросами к production, поэтому артефакт и сверенные цифры описывают один момент. `pg_dumpall` импортировать snapshot не умеет, но ролевой проход пуст по факту: **не-платформенных ролей в проекте нет** (проверено).

**Шифрование.** Пять проходов идут одним потоком, шифруемым на лету: GnuPG симметрично, AES-256, S2K mode 3 / SHA-512 / 65011712 итераций, MDC, zlib. Plaintext-дамп на диск не попадает. Passphrase вводится локально через pinentry, не хранится в файлах, скриптах и логах; agent и его кэш уничтожаются. Проверено тремя способами: полная расшифровка воспроизводит записанный SHA-256 plaintext, пакеты показывают cipher 9 и mdc_method 2, копия с одним изменённым байтом отвергается. Каждая ступень конвейера проверяется по коду выхода отдельно.

**Что сверено после restore** в изолированный sandbox (loopback-only, нестандартный порт, без preload и archiving, без outbound-способных расширений, артефакт предварительно сканируется на outbound-конструкции): таблицы, колонки с типами/defaults/generated, constraints, индексы, RLS-флаги, политики, функции, ACL, число строк по таблицам, денежные агрегаты **по валютам** для expenses/subscriptions/receipts, счётчики null-анкоров EUR, шаблонные категории — 16 проверок совпали побайтово. Плюс 0 orphan-строк по всем 16 одноколоночным FK и подтверждённое отсутствие outbound-механизмов. Ожидаемые отличия зафиксированы, но не приравнены: patch-версия сервера, libc `datcollate`, недоступный `supabase_vault`. Колонок с не-дефолтной коллацией в `public` нет (0), поэтому различие ICU minor и libc-локали на значения и порядок не влияет.

**Закрытый gap: auth-триггер.** Restore даёт ровно три ошибки: недоступный `supabase_vault`, отсутствующий `publication "supabase_realtime"` (обе платформенные, данных не несут) и `function public.seed_user_categories() does not exist` — auth-часть восстанавливается раньше схемы, потому что public-таблицы ссылаются на `auth.users`. Из-за этого триггер `on_auth_user_created_seed_categories` после обычного restore отсутствует, и восстановленная база не засевала бы категории новым аккаунтам. **Исправленная процедура проверена исполнением**: оператор взят из самого бэкапа, применён после schema и data, определение совпало с бэкапом, состояние `O`; синтетический аккаунт получил все 26 шаблонных категорий и ровно одну персональную `uncategorized`, а `on delete cascade` вернул базу в исходное состояние. Sandbox удалён, кэш passphrase уничтожен.

**Порядок восстановления.** bootstrap платформенных ролей и схем → roles → auth → storage → schema → data → пересоздать триггер `on_auth_user_created_seed_categories` на `auth.users`.

**Границы.** Восстановление application-базы — проверено. Полное восстановление платформы Supabase — **нет**: конфигурация и секреты Auth, содержимое `supabase_vault`, Edge Functions, API-ключи и JWT-секреты, realtime/publication, платформенные event triggers, настройки БД, платформенные расширения, история миграций и PITR вне логического дампа. Storage на момент снятия пуст (0 buckets / 0 objects) — файловый бэкап не нужен. `pitr_enabled: false`, список managed backups пуст: других точек восстановления нет.

**Остаточные риски.** (1) На время верификации production-строки лежат plaintext в каталоге локального кластера на томе, шифрование которого подтвердить нельзя: BitLocker и WMI-провайдер требуют админских прав, непривилегированный индикатор сообщает «том не защищён». Каталог удаляется, но следы могут остаться в свободных блоках; закрывает это только полное шифрование диска. (2) Passphrase — единственный путь к артефакту, место хранения — менеджер паролей владельца. (3) Каталог бэкапов доступен только владельцу и Administrators и лежит вне всех cloud-sync корней (проверено). (4) `--dry-run` CLI печатает пароль временной роли открытым текстом: такой вывод нельзя вставлять в отчёты, логи и issue.

**Требование остаётся:** непосредственно перед применением миграций нужна **свежая** проверенная точка восстановления; эта не переносится.

**Оставшиеся prerequisite SEARCH-02F.1 не закрыты:** история миграций, runtime compatibility, запас по storage.

## Следующий шаг

**SEARCH-02F.1** — закрыть три оставшихся prerequisite: история миграций, runtime compatibility, запас по storage. Backup/recovery закрыт, но непосредственно перед применением нужна свежая точка восстановления. Затем **SEARCH-02F** — владелец применяет и проверяет `20261203000000_search_normalization_v1.sql` и `20261203010000_search_purchases_v1.sql`; затем отдельным contribution включить `HISTORICAL_SEARCH_UI=true` и живьём проверить Web/Android: scope/status isolation, years, pagination recovery, FX failure/retry, edit/delete invalidation и capability fallback.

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

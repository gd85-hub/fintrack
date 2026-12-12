-- Self-test only: synthetic rows. No production data, no real person, no real
-- merchant. Three accounts, three currencies, and one description that contains
-- the exact strings the unsafe-SQL gate looks for, so a passing run proves the
-- gate does not fire on row text.
\set ON_ERROR_STOP on

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000000001', 'u1@example.invalid'),
  ('00000000-0000-4000-8000-000000000002', 'u2@example.invalid'),
  ('00000000-0000-4000-8000-000000000003', 'u3@example.invalid');

insert into storage.buckets (id, name) values ('receipts', 'receipts');

insert into public.merchants (user_id, name) values
  ('00000000-0000-4000-8000-000000000001', 'Synthetic Market'),
  ('00000000-0000-4000-8000-000000000001', 'Synthetic Cafe'),
  ('00000000-0000-4000-8000-000000000002', 'Synthetic Online');

insert into public.receipts (user_id, source, merchant_id, total, currency, parsed_ok, merchant_label)
select u.id, 'fiscal_qr', m.id, 1234.56, 'RSD', true, 'SYNTHETIC MARKET d.o.o.'
  from auth.users u join public.merchants m on m.user_id = u.id and m.name = 'Synthetic Market'
  where u.id = '00000000-0000-4000-8000-000000000001';

insert into public.expenses
  (user_id, occurred_on, description, category_id, merchant_id, original_amount,
   original_currency, amount_eur, amount_rsd, amount_usd, source, raw_name, note, receipt_id)
select u.id, d.occurred_on, d.description, c.id, m.id, d.amount, d.currency,
       d.eur, d.rsd, d.usd, 'manual', d.raw_name, d.note, r.id
  from auth.users u
  cross join (values
    (date '2026-01-15', 'Groceries', 1200.00, 'RSD', 10.25, 1200.00, 11.10, 'MLEKO 2.8%', null),
    (date '2026-02-03', 'Coffee beans', 8.50, 'EUR', 8.50, 995.00, 9.20, 'KAFA 250G', 'monthly'),
    (date '2026-02-20', 'Cloud storage', 5.00, 'USD', 4.60, 538.00, 5.00, null, null),
    (date '2026-03-01', 'dblink pg_read_file COPY x FROM PROGRAM curl plpython3u', 99.99, 'RSD', 0.85, 99.99, 0.92, 'CREATE EVENT TRIGGER', 'gate probe row')
  ) as d(occurred_on, description, amount, currency, eur, rsd, usd, raw_name, note)
  left join public.categories c on c.user_id = u.id and c.slug = 'uncategorized'
  left join public.merchants m on m.user_id = u.id and m.name = 'Synthetic Market'
  left join public.receipts r on r.user_id = u.id
  where u.id = '00000000-0000-4000-8000-000000000001';

insert into public.expenses
  (user_id, occurred_on, description, category_id, original_amount, original_currency,
   amount_eur, source)
select u.id, date '2026-02-14', 'Shared flat', c.id, 450.00, 'EUR', 450.00, 'manual'
  from auth.users u
  join public.categories c on c.user_id = u.id and c.slug = 'uncategorized'
  where u.id = '00000000-0000-4000-8000-000000000002';

insert into public.subscriptions (user_id, name, category_id, amount, currency, period, next_charge_date)
select u.id, 'Synthetic Music', c.id, 4.99, 'EUR', 'monthly', date '2026-04-01'
  from auth.users u
  join public.categories c on c.user_id = u.id and c.slug = 'uncategorized'
  where u.id = '00000000-0000-4000-8000-000000000001';

insert into public.item_category_rules (user_id, normalized_name, category_id, action, hit_count, display_name)
select u.id, 'mleko', c.id, 'categorize', 3, 'Mleko'
  from auth.users u
  join public.categories c on c.user_id = u.id and c.slug = 'uncategorized'
  where u.id = '00000000-0000-4000-8000-000000000001';

insert into public.feedback (user_id, message, app_version, platform)
  values ('00000000-0000-4000-8000-000000000002', 'synthetic feedback', '0.0.0-selftest', 'web');

insert into public.fx_rates (date, base_currency, quote_currency, rate, source) values
  (date '2026-01-15', 'EUR', 'RSD', 117.20000000, 'selftest'),
  (date '2026-02-03', 'EUR', 'RSD', 117.10000000, 'selftest'),
  (date '2026-02-20', 'EUR', 'USD', 1.08700000, 'selftest');

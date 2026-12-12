-- Self-test only: stand-ins for the platform-owned objects the hosted service
-- provides, created before the repository's migrations because public tables
-- carry foreign keys to auth.users. Shapes, not implementations: enough for the
-- migrations, the policies and the auth/storage row counts to be real.
\set ON_ERROR_STOP on

create table if not exists auth.users (
  id         uuid primary key default gen_random_uuid(),
  email      text,
  created_at timestamptz not null default now()
);

-- A platform table with no dependents, so a test can remove one of its rows
-- without breaking a foreign key and still change the auth row counts.
create table if not exists auth.schema_migrations (version text primary key);

create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

create table if not exists storage.buckets (
  id   text primary key,
  name text not null
);
create table if not exists storage.objects (
  id        uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id),
  name      text
);

insert into auth.schema_migrations (version)
  values ('20240101000000'), ('20240202000000'), ('20240303000000')
  on conflict do nothing;

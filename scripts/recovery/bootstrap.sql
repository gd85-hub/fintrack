-- Sandbox prerequisites. The hosted platform owns these objects; the official
-- CLI dumps deliberately omit or comment them out, so a restore target must
-- provide them or every dependent GRANT and FK would fail.
\set ON_ERROR_STOP on

do $bootstrap$
declare r text;
begin
  foreach r in array array[
    'anon','authenticated','service_role','authenticator','dashboard_user',
    'pgbouncer','supabase_admin','supabase_auth_admin','supabase_storage_admin',
    'supabase_functions_admin','supabase_read_only_user','supabase_replication_admin',
    'pgsodium_keyholder','pgsodium_keyiduser','pgsodium_keymaker','pgtle_admin'
  ]
  loop
    if not exists (select 1 from pg_roles where rolname = r) then
      execute format('create role %I nologin noinherit', r);
    end if;
  end loop;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    null;
  end if;
end
$bootstrap$;

alter role service_role bypassrls;
alter role supabase_admin createrole createdb bypassrls;
alter role supabase_auth_admin createrole;
alter role supabase_storage_admin createrole;

create schema if not exists extensions;
create schema if not exists auth;
create schema if not exists storage;
create schema if not exists graphql;
create schema if not exists graphql_public;
create schema if not exists realtime;

create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;
create extension if not exists pg_stat_statements with schema extensions;

grant usage on schema extensions to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;

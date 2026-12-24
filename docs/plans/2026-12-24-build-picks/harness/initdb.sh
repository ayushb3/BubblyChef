#!/usr/bin/env bash
# usage: initdb.sh <dbname> <worktree> [extra.sql|--without <file>]  (re)create a scratch DB from the worktree's migrations
set -euo pipefail
DB=$1 WT=$2; shift 2; SKIP=""; [ "${1:-}" = "--without" ] && SKIP=$2
D=/home/user/harness/pg
if [ ! -d $D ]; then mkdir -p $D; chown postgres $D; su postgres -c "/usr/lib/postgresql/16/bin/initdb -D $D -A trust -U postgres >/dev/null"; fi
su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D $D status" >/dev/null 2>&1 || su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D $D -o '-c listen_addresses=127.0.0.1 -p 54999 -k /tmp -c max_connections=200 -c fsync=off' -l $D/log -w start" >/dev/null
P="psql -h 127.0.0.1 -p 54999 -U postgres -v ON_ERROR_STOP=1 -q"
$P -c "drop database if exists $DB with (force)" -c "create database $DB"
$P -d $DB <<'S'
do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$;
do $$ begin create role supabase_auth_admin nologin; exception when duplicate_object then null; end $$;
create schema auth;
create table auth.users(id uuid primary key default gen_random_uuid(), email text unique, is_anonymous boolean not null default false, raw_user_meta_data jsonb, raw_app_meta_data jsonb, encrypted_password text, created_at timestamptz not null default now(), updated_at timestamptz default now(), last_sign_in_at timestamptz, deleted_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claims',true)::jsonb->>'sub','')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as $$ select current_setting('request.jwt.claims',true)::jsonb $$;
create function auth.role() returns text language sql stable as $$ select current_setting('request.jwt.claims',true)::jsonb->>'role' $$;
grant usage on schema public, auth to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
S
for f in $(ls $WT/supabase/migrations/*.sql | sort); do b=$(basename $f)
  case $b in *guest_cleanup_cron*) continue;; esac
  [ "$b" = "$SKIP" ] && { echo "skipped $b"; continue; }
  $P -d $DB -f $f 2>&1 | grep -v NOTICE || true
done
echo "db $DB ready"

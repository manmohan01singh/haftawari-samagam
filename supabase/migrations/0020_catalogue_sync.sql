-- ═════════════════════════════════════════════════════════════════════
-- Migration 0020 — V2: server-side YouTube catalogue sync (Phase 2, F-29/F-34)
-- ═════════════════════════════════════════════════════════════════════
-- V2 SUPERSEDES the V1 design (never applied; its text is on record
-- in the Phase 2 implementation report, Workstream A). V1 ran the
-- fetcher INSIDE Postgres (PL/pgSQL + pg_net + pg_cron). An external
-- review raised five audit points against it — function EXECUTE
-- permissions, live-sweep coverage, retention scope, quota accounting,
-- and pg_net robustness (the last unverifiable without a live DB).
-- V2 removes the whole class of problems by construction:
--
--   * THE DATABASE HOLDS DATA ONLY. No sync functions, no pg_net, no
--     pg_cron schedules, and NO KEY MATERIAL anywhere in this SQL.
--   * Fetching is done by a proper HTTP client: the Node script
--     scripts/catalogue-sync/sync.mjs, run on a schedule by GitHub
--     Actions (.github/workflows/catalogue-sync.yml). It writes via
--     PostgREST with the service-role key (which bypasses RLS), and
--     reads its YouTube API key from an environment secret.
--   * Tables mirror the 9 registry channels' YouTube catalogue so the
--     client (v125) reads the catalogue from Supabase and NO YouTube
--     API key ships in the app any more.
--   * Discovery is uploads-playlist ONLY: playlistItems.list pages a
--     channel's uploads playlist, videos.list batches the metadata,
--     channels.list refreshes channel metadata. There is deliberately
--     NO use of the quota-capped discovery endpoint anywhere (the
--     verifier greps for it). Every endpoint used costs 1 unit per
--     call; worst case ≈ 1,831 units/day against the 10,000/day pool
--     of the ONE surviving API project (see scripts/verify-sync-v2.mjs).
--   * Retention (YouTube Developer Policies section III.E.4): every
--     row carrying YouTube API data is stamped with fetched_at and is
--     refreshed continuously by the sweeps; the daily `maintain` run
--     DELETES any row in ANY catalogue table whose fetched_at is more
--     than 30 days old (i.e. data no sweep has refreshed within the
--     window). This is a rolling mirror, not an archive. App-owned
--     data (sessions, admin videos, playlists) lives in other tables
--     and is never touched.
--
-- Apply with:  paste into the Supabase Dashboard SQL editor and Run
--         or:  supabase db push        (Supabase CLI, linked project)
-- Free tier only. No extensions are required by V2.
--
-- Re-runnable: tables/policies use IF NOT EXISTS / DROP-IF-EXISTS
-- guards, the one function uses CREATE OR REPLACE, and grants/revokes
-- are naturally idempotent.
-- ═════════════════════════════════════════════════════════════════════

-- ── §0 · V1 cleanup (no-ops when V1 was never applied) ───────────────
-- V1 was prepared but never applied to this project. These drops make
-- the V2 paste safe even on a database where V1 (or part of it) was
-- run: they remove the in-DB fetcher, its cron jobs and its key store.
-- Extensions themselves are left installed (harmless, possibly shared).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname = 'catalogue-live-sweep') then
      perform cron.unschedule('catalogue-live-sweep');
    end if;
    if exists (select 1 from cron.job where jobname = 'catalogue-sweep') then
      perform cron.unschedule('catalogue-sweep');
    end if;
    if exists (select 1 from cron.job where jobname = 'catalogue-daily-maintenance') then
      perform cron.unschedule('catalogue-daily-maintenance');
    end if;
    if exists (select 1 from cron.job where jobname = 'catalogue-weekly-deep') then
      perform cron.unschedule('catalogue-weekly-deep');
    end if;
  end if;
end;
$$;
drop function if exists public.sync_live_sweep();
drop function if exists public.sync_catalogue_sweep();
drop function if exists public.sync_weekly_deep();
drop function if exists public.sync_daily_maintenance();
drop function if exists public.sync_channel_uploads(text, integer);
drop function if exists public.sync_upsert_videos(jsonb);
drop function if exists public.sync_http_get(text);
drop function if exists public.sync_parse_duration(text);
drop table if exists public.sync_config;

-- ── §1 · Tables ──────────────────────────────────────────────────────
create table if not exists public.catalogue_channels (
  youtube_channel_id text primary key,
  title text not null,
  handle text,
  avatar_url text,
  uploads_playlist_id text,
  subscriber_count bigint,
  video_count bigint,
  is_active boolean not null default true,
  fetched_at timestamptz not null default now()
);

create table if not exists public.catalogue_videos (
  youtube_video_id text primary key,
  channel_id text references public.catalogue_channels (youtube_channel_id)
    on delete cascade,
  title text,
  description text,
  thumbnail_url text,
  published_at timestamptz,
  duration_seconds integer,
  view_count bigint,
  like_count bigint,
  live_broadcast_content text not null default 'none',
  live_scheduled_start_at timestamptz,
  live_actual_start_at timestamptz,
  live_actual_end_at timestamptz,
  concurrent_viewers integer,
  embeddable boolean,
  unavailable boolean not null default false,
  fetched_at timestamptz not null default now()
);
create index if not exists catalogue_videos_channel_published_idx
  on public.catalogue_videos (channel_id, published_at desc);
create index if not exists catalogue_videos_fetched_idx
  on public.catalogue_videos (fetched_at);
create index if not exists catalogue_videos_live_idx
  on public.catalogue_videos (live_broadcast_content)
  where live_broadcast_content <> 'none';
create index if not exists catalogue_channels_fetched_idx
  on public.catalogue_channels (fetched_at);

-- One row per fetcher run: mode, exact call/unit accounting, rows
-- upserted, outcome. Written ONLY by the fetcher (service role);
-- clients get NO access at all (RLS below has no policy for it).
create table if not exists public.sync_log (
  id bigint generated always as identity primary key,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  kind text not null,
  calls integer not null default 0,
  units integer not null default 0,
  rows_upserted integer not null default 0,
  status text not null default 'running',
  error text
);
create index if not exists sync_log_started_idx
  on public.sync_log (started_at desc);

-- ── §2 · Row Level Security ──────────────────────────────────────────
alter table public.catalogue_channels enable row level security;
alter table public.catalogue_videos enable row level security;
alter table public.sync_log enable row level security;

-- Catalogue: world-readable (the app renders it before sign-in),
-- writable by NOBODY through the Data API — there are intentionally
-- no write policies; only the service-role fetcher writes (the
-- service role bypasses RLS).
drop policy if exists catalogue_channels_select_all on public.catalogue_channels;
create policy catalogue_channels_select_all on public.catalogue_channels
  for select to anon, authenticated using (true);
drop policy if exists catalogue_videos_select_all on public.catalogue_videos;
create policy catalogue_videos_select_all on public.catalogue_videos
  for select to anon, authenticated using (true);

-- sync_log: NO client policies at all — service-role only. (V1 had an
-- admin SELECT policy; V2 removes it so run history, which includes
-- error text, is never exposed through the API.)

-- ── §3 · Server clock for clients ────────────────────────────────────
-- Precise server-time sampler for the LIVE sync clock-offset
-- estimation (Phase 2 section 6): clock_timestamp() is the actual
-- wall clock, unlike now() which is fixed at transaction start.
-- This is the ONLY executable object V2 creates. Postgres grants
-- EXECUTE to PUBLIC by default, so revoke first, then grant exactly
-- the two API roles.
create or replace function public.server_now()
returns timestamptz
language sql
as $$
  select clock_timestamp();
$$;
revoke execute on function public.server_now() from public;
grant execute on function public.server_now() to anon, authenticated;

-- ═════════════════════════════════════════════════════════════════════
-- END OF MIGRATION 0020 (V2).
-- Check health after the first fetcher runs (SQL editor, or the
-- GitHub Actions run log):
--   select * from public.sync_log order by started_at desc limit 10;
--   select count(*) from public.catalogue_videos;
-- ═════════════════════════════════════════════════════════════════════

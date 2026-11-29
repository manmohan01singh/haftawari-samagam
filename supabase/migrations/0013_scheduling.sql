-- ═════════════════════════════════════════════════════════════════════
-- Migration 0013: derived session status + recurring sessions
-- ═════════════════════════════════════════════════════════════════════
-- STATUS: Phase 6 migration — NOT APPLIED. The user applies it via
-- the Supabase SQL Editor (the paste route used for 0008–0012/0014),
-- after the pg_cron pre-checks in phase6-design.md §B. The §7 pg_cron
-- block below stays guarded exactly as written: it fails soft with a
-- NOTICE if pg_cron is not enabled yet.
--
-- What this does:
--   §1  public.effective_session_status(...) — a SQL mirror of the
--       client's deriveStatus (src/features/sessions/stateMachine.ts),
--       so server-side consumers stop reading the never-advanced
--       stored sessions.status.
--   §2  hosted_rotation_candidates() rewritten to test the EFFECTIVE
--       status (same signature/returns — r2-rotate is untouched).
--   §3  public.video_has_active_session(video_id) — the same question
--       as one RPC, for the Edge Functions (r2-admin / _shared/rotate.ts
--       call this RPC instead of their old PostgREST status=in.(...)
--       filter — that code change ships with Phase 6 and deploys only
--       AFTER this migration is applied; until both land, the Edge
--       Functions fail safe and treat every video as in an active
--       session. Applying §1–§2 alone already unblocks the
--       rotation-candidates path).
--   §4  public.session_templates — recurring broadcast definitions
--       (daily 04:00 Asia/Kolkata Amritvela is the motivating case).
--   §5  sessions gains template_id + occurrence_date (recurrence link
--       + idempotency key). Manual one-off sessions are unaffected.
--   §6  public.materialise_sessions() — idempotent materialiser.
--   §7  pg_cron job (guarded: fails soft with a NOTICE if pg_cron is
--       not enabled yet — enable it in Dashboard → Database →
--       Extensions and re-run §7 alone).
--
-- RLS: no existing policy is changed. session_templates is admin-only.
-- sessions_select_public / sessions_admin_write (0001) still govern
-- the materialised rows.
-- ═════════════════════════════════════════════════════════════════════

-- ── §1 · Effective session status ────────────────────────────────────
-- Mirrors deriveStatus() in stateMachine.ts clause for clause:
--   * stored 'cancelled' / 'completed' win outright;
--   * before the start -> 'upcoming';
--   * effective end = min(window end, start + duration) when both are
--     known, else whichever is known, else start + 4 hours (the same
--     HARD_CAP backstop);
--   * at/past the effective end -> 'completed', else 'now_playing'.
-- Duration comes from videos.duration_seconds — the same column the
-- client passes in (SessionWatchScreen.tsx). Postgres least() ignores
-- NULL arguments, which reproduces the TS min/fallback chain exactly.
-- RULE: any future change to deriveStatus MUST change this function in
-- the same commit, and vice versa.
-- NOTE (Phase 6 §C): the client's deriveStatus additionally accepts an
-- optional admin-control argument (migration 0015: paused_at /
-- accumulated_pause_seconds) that shifts the effective end later by
-- the total pause time, for hosted sessions only. This function
-- mirrors the rule WITHOUT control; migration 0015 adds the
-- pause-aware overload of this function, re-points the by-id wrapper
-- and the §2/§3 consumers at it once the control columns exist, and
-- session_control derives through it. Keep all of them in sync.
create or replace function public.effective_session_status(
  p_stored_status public.session_status,
  p_scheduled_start_at timestamptz,
  p_scheduled_end_at timestamptz,
  p_duration_seconds integer
)
returns public.session_status
language sql
stable
as $$
  select case
    when p_stored_status in ('cancelled', 'completed') then p_stored_status
    when now() < p_scheduled_start_at then 'upcoming'::public.session_status
    when now() >= coalesce(
           least(
             p_scheduled_end_at,
             p_scheduled_start_at + make_interval(secs => p_duration_seconds)
           ),
           p_scheduled_start_at + interval '4 hours'
         )
      then 'completed'::public.session_status
    else 'now_playing'::public.session_status
  end;
$$;

-- By-id convenience wrapper (joins the video for its duration).
create or replace function public.effective_session_status(p_session_id uuid)
returns public.session_status
language sql
stable
as $$
  select public.effective_session_status(
           s.status, s.scheduled_start_at, s.scheduled_end_at,
           v.duration_seconds)
  from public.sessions s
  join public.videos v on v.id = s.video_id
  where s.id = p_session_id;
$$;

-- The stored column's role is now documented where developers will see
-- it: it carries admin-controlled facts (create / cancel) only; the
-- effective status is ALWAYS derived (client deriveStatus, or the SQL
-- mirror above).
comment on column public.sessions.status is
  'Admin-controlled stored status: written only at create (upcoming) and cancel (cancelled). Never advanced by any job. Effective status is derived — see public.effective_session_status / client deriveStatus. Do not filter on this column for liveness.';

-- ── §2 · Rotation candidates on effective status ─────────────────────
-- Identical signature and return table to migration 0006; only the
-- session test changes: stored status -> effective status.
create or replace function public.hosted_rotation_candidates()
returns table (
  asset_id uuid,
  video_id uuid,
  r2_object_key text,
  hls_master_key text,
  expires_at timestamptz,
  replacement_asset_id uuid,
  replacement_video_id uuid
)
language sql
stable
security definer
set search_path = public
as $$
  select
    a.id,
    a.video_id,
    a.r2_object_key,
    a.hls_master_key,
    a.expires_at,
    r.id,
    r.video_id
  from public.hosted_assets a
  join public.hosted_assets r on r.replacement_of = a.id and r.status = 'ready'
  where a.expires_at is not null
    and a.expires_at < now()
    and not exists (
      select 1 from public.sessions s
      join public.videos sv on sv.id = s.video_id
      where s.video_id = a.video_id
        and public.effective_session_status(
              s.status, s.scheduled_start_at, s.scheduled_end_at,
              sv.duration_seconds
            ) in ('upcoming', 'now_playing')
    );
$$;

-- ── §3 · Active-session question as an RPC (for Edge Functions) ──────
-- True when the video has any session whose EFFECTIVE status is
-- upcoming or now_playing (an upcoming session protects its recording
-- exactly as a live one does — same semantics as the old stored test).
create or replace function public.video_has_active_session(p_video_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.sessions s
    join public.videos sv on sv.id = s.video_id
    where s.video_id = p_video_id
      and public.effective_session_status(
            s.status, s.scheduled_start_at, s.scheduled_end_at,
            sv.duration_seconds
          ) in ('upcoming', 'now_playing')
  );
$$;

-- The Edge Functions call with the service-role key; nobody else needs
-- this. (Verify against the live grants on hosted_rotation_candidates
-- before applying — mirror whatever pattern is actually in force.)
revoke execute on function public.video_has_active_session(uuid) from public;
grant execute on function public.video_has_active_session(uuid) to service_role;

-- ── §4 · Session templates (recurring broadcasts) ────────────────────
create table if not exists public.session_templates (
  id uuid primary key default gen_random_uuid(),
  video_id uuid not null references public.videos (id) on delete cascade,
  title text,
  local_time time not null,
  timezone text not null default 'Asia/Kolkata',
  -- Postgres dow numbering: 0 = Sunday … 6 = Saturday. NULL/empty = daily.
  weekdays smallint[],
  -- Fallback window when the video's duration is unknown.
  window_minutes integer check (window_minutes is null or window_minutes > 0),
  active boolean not null default true,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on column public.session_templates.local_time is
  'Wall-clock start time in the template timezone (e.g. 04:00). Never store a UTC-converted time here.';
comment on column public.session_templates.weekdays is
  'Postgres extract(dow) numbering: 0=Sunday … 6=Saturday. NULL or empty array = every day.';

-- Admin-only: sangat members read the materialised sessions (already
-- public), never the templates.
alter table public.session_templates enable row level security;
drop policy if exists session_templates_admin_all on public.session_templates;
create policy session_templates_admin_all on public.session_templates
  for all
  using (public.is_admin())
  with check (public.is_admin());

-- ── §5 · Sessions: recurrence link + idempotency key ─────────────────
alter table public.sessions
  add column if not exists template_id uuid
    references public.session_templates (id) on delete set null,
  add column if not exists occurrence_date date;

-- session_templates (§4) now exists, so the FK below resolves.
create unique index if not exists sessions_template_occurrence_uidx
  on public.sessions (template_id, occurrence_date)
  where template_id is not null;

-- ── §6 · Materialiser ────────────────────────────────────────────────
-- For every active template and every local date from today through
-- the horizon (in the template's own timezone), insert the occurrence
-- unless it is already over. Idempotent: the partial unique index in
-- §5 + ON CONFLICT DO NOTHING make any number of runs produce exactly
-- one row per (template, local date). Returns the number of rows
-- actually inserted (auditable in cron.job_run_details).
--
-- Recovery semantics: stateless. A run after downtime inserts a
-- still-in-progress occurrence (it derives now_playing at the correct
-- offset) and skips occurrences whose effective end has passed.
create or replace function public.materialise_sessions(
  p_horizon interval default interval '48 hours'
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  t record;
  v_title text;
  v_duration integer;
  d date;
  last_date date;
  start_at timestamptz;
  end_at timestamptz;
  n integer;
  inserted integer := 0;
begin
  for t in select * from public.session_templates where active loop
    select title, duration_seconds into v_title, v_duration
      from public.videos where id = t.video_id;
    if not found then
      continue;  -- template whose video is gone (FK cascade normally prevents this)
    end if;

    d := (now() at time zone t.timezone)::date;
    last_date := ((now() + p_horizon) at time zone t.timezone)::date;

    while d <= last_date loop
      if t.weekdays is null
         or cardinality(t.weekdays) = 0
         or extract(dow from d)::smallint = any (t.weekdays) then

        -- Local wall-clock -> instant, resolved by Postgres with the
        -- named zone. No hand UTC conversion anywhere.
        start_at := (d + t.local_time) at time zone t.timezone;
        end_at := case
          when v_duration is not null
            then start_at + make_interval(secs => v_duration)
          when t.window_minutes is not null
            then start_at + make_interval(mins => t.window_minutes)
          else null  -- derivation's 4h hard cap governs
        end;

        -- Within the horizon, and not already over (the coalesce is
        -- the same effective-end rule as §1).
        if start_at <= now() + p_horizon
           and coalesce(end_at, start_at + interval '4 hours') > now() then
          insert into public.sessions (
            video_id, title, scheduled_start_at, scheduled_end_at,
            status, created_by, template_id, occurrence_date
          ) values (
            t.video_id, coalesce(t.title, v_title), start_at, end_at,
            'upcoming', t.created_by, t.id, d
          )
          on conflict do nothing;
          get diagnostics n = row_count;
          inserted := inserted + n;
        end if;
      end if;
      d := d + 1;
    end loop;
  end loop;
  return inserted;
end;
$$;

-- ── §7 · pg_cron schedule (guarded) ──────────────────────────────────
-- Pure-SQL job: no pg_net, no Vault, no secrets (contrast 0006's
-- rotation sketch, which must call an Edge Function over HTTP).
-- Cadence is not load-bearing: 30-minute ticks against a 48-hour
-- horizon give ~96 chances to materialise each occurrence.
--
-- BEFORE THIS IS REAL, VERIFY LIVE (see phase6-design.md §B):
--   * pg_cron enabled on this project / plan;
--   * whether pg_cron runs prevent (or survive) Free-plan pausing;
--   * cron.job_run_details visibility/retention.
-- If the CREATE EXTENSION errors from the SQL editor, enable pg_cron
-- in Dashboard → Database → Extensions and re-run from the DO block.
create extension if not exists pg_cron;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname = 'materialise-sessions') then
      perform cron.unschedule('materialise-sessions');
    end if;
    perform cron.schedule(
      'materialise-sessions',
      '*/30 * * * *',
      'select public.materialise_sessions();'
    );
  else
    raise notice 'pg_cron is not enabled — enable it (Dashboard → Database → Extensions) and re-run §7 of migration 0013.';
  end if;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- END OF MIGRATION 0013. Admin pause/resume/seek (design §C) is NOT
-- in this migration: it lands separately as 0015_session_control.sql
-- (control columns + session_control RPC) with its client work.
-- (0014 was taken by the hosted-assets sha256 column.)
-- ═════════════════════════════════════════════════════════════════════

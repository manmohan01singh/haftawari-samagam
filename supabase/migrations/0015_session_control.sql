-- ═════════════════════════════════════════════════════════════════════
-- Migration 0015: admin live control for hosted sessions (Phase 6 §C)
-- ═════════════════════════════════════════════════════════════════════
-- STATUS: NOT APPLIED. Apply AFTER 0013_scheduling.sql, via the same
-- SQL-editor paste route. (0014 was taken by the hosted-assets sha256
-- column; the Phase 6 design sketched this as "0014" — same content,
-- renumbered.)
--
-- What this does:
--   §1  sessions gains the three admin-control columns (paused_at,
--       accumulated_pause_seconds, seek_offset_seconds). sessions is
--       already in the supabase_realtime publication (0001), so every
--       control change reaches connected clients on the subscription
--       they already hold — no new channel, table, or policy.
--   §2  a pause-aware overload of effective_session_status (the §A
--       rule of 0013 + the control terms), and the by-id wrapper
--       re-pointed at it. The 4-argument original stays untouched for
--       any caller that has no control state to pass.
--   §3  hosted_rotation_candidates() and video_has_active_session()
--       re-defined (identical signatures/returns/grants) to derive
--       through the pause-aware rule: a PAUSED session is still a
--       live broadcast, so its video must stay protected from
--       rotation exactly as 0013 §A intended.
--   §4  public.session_control(...) — the ONLY write path for the
--       control columns. Security definer, is_admin() checked inside,
--       every timestamp is the server's now() (a phone's clock skew
--       must never enter every viewer's position).
--
-- Client mirror: stateMachine.ts deriveStatus / deriveOffsetSeconds
-- accept the same control terms (hosted sessions only). Keep the SQL
-- and TS derivations in sync — see the RULE note in 0013 §1.
-- ═════════════════════════════════════════════════════════════════════

-- ── §1 · Control columns ─────────────────────────────────────────────
alter table public.sessions
  add column if not exists paused_at timestamptz,
  add column if not exists accumulated_pause_seconds integer not null default 0,
  add column if not exists seek_offset_seconds integer not null default 0;

comment on column public.sessions.paused_at is
  'Admin live control (0015): non-null ⇔ the hosted broadcast is currently PAUSED; the server instant the open pause began. Written ONLY by public.session_control.';
comment on column public.sessions.accumulated_pause_seconds is
  'Admin live control (0015): total seconds of all CLOSED pauses. The effective end of the session shifts later by this + the open pause. Written ONLY by public.session_control.';
comment on column public.sessions.seek_offset_seconds is
  'Admin live control (0015): cumulative admin seek shift in seconds (+ forward / − back), clamped by session_control so the effective offset stays within [0, duration]. Written ONLY by public.session_control.';

-- ── §2 · Pause-aware effective status ────────────────────────────────
-- The 0013 §1 rule with ONE addition: the effective end shifts later
-- by the total pause time (closed pauses + the open one). While a
-- pause is open, that shift grows at exactly the rate now() advances,
-- so the 'completed' branch can never fire mid-pause — a session
-- paused across its nominal end stays now_playing and completes that
-- much real playback time after resume. Mirrors the TS deriveStatus
-- control terms clause for clause.
create or replace function public.effective_session_status(
  p_stored_status public.session_status,
  p_scheduled_start_at timestamptz,
  p_scheduled_end_at timestamptz,
  p_duration_seconds integer,
  p_paused_at timestamptz,
  p_accumulated_pause_seconds integer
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
         + make_interval(secs => coalesce(p_accumulated_pause_seconds, 0))
         + case
             when p_paused_at is not null then now() - p_paused_at
             else interval '0 seconds'
           end
      then 'completed'::public.session_status
    else 'now_playing'::public.session_status
  end;
$$;

-- By-id wrapper: same body as 0013's, deriving through the pause-aware
-- overload with the row's own control columns.
create or replace function public.effective_session_status(p_session_id uuid)
returns public.session_status
language sql
stable
as $$
  select public.effective_session_status(
           s.status, s.scheduled_start_at, s.scheduled_end_at,
           v.duration_seconds, s.paused_at, s.accumulated_pause_seconds)
  from public.sessions s
  join public.videos v on v.id = s.video_id
  where s.id = p_session_id;
$$;

-- ── §3 · Consumers re-pointed at the pause-aware rule ────────────────
-- Identical signature and return table to 0013 §2; only the session
-- test changes: 4-argument status -> pause-aware status.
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
              sv.duration_seconds, s.paused_at, s.accumulated_pause_seconds
            ) in ('upcoming', 'now_playing')
    );
$$;

-- Identical contract to 0013 §3; pause-aware session test.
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
            sv.duration_seconds, s.paused_at, s.accumulated_pause_seconds
          ) in ('upcoming', 'now_playing')
  );
$$;

-- Grants re-asserted verbatim from 0013 §3 (create-or-replace keeps
-- them, but the invariant belongs in writing, not in folklore).
revoke execute on function public.video_has_active_session(uuid) from public;
grant execute on function public.video_has_active_session(uuid) to service_role;

-- ── §4 · session_control — the only write path ───────────────────────
-- Actions (each re-derives the session's PAUSE-AWARE effective status
-- first and refuses to act on a session that is not live):
--   'pause'  — requires now_playing and not already paused:
--              paused_at := now().
--   'resume' — requires an open pause: folds now() − paused_at into
--              accumulated_pause_seconds and clears paused_at, in one
--              atomic UPDATE.
--   'seek'   — requires now_playing and p_delta_seconds: adds the
--              delta to seek_offset_seconds, clamped so the resulting
--              effective offset stays within [0, duration] (lower
--              bound only when the duration is unknown).
-- Refusals raise exceptions; the client surfaces the message. Returns
-- void: clients already hold the session row over realtime and see
-- the control change arrive as a normal row update.
create or replace function public.session_control(
  p_session_id uuid,
  p_action text,
  p_delta_seconds integer default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.sessions%rowtype;
  v_duration integer;
  v_status public.session_status;
  v_base integer;
  v_new_seek integer;
begin
  if not public.is_admin() then
    raise exception 'session_control is admin-only'
      using errcode = '42501';
  end if;

  select * into s from public.sessions where id = p_session_id;
  if not found then
    raise exception 'session not found: %', p_session_id;
  end if;
  select duration_seconds into v_duration
    from public.videos where id = s.video_id;

  v_status := public.effective_session_status(
    s.status, s.scheduled_start_at, s.scheduled_end_at, v_duration,
    s.paused_at, s.accumulated_pause_seconds);

  if p_action = 'pause' then
    if v_status <> 'now_playing' then
      raise exception
        'cannot pause a session that is not playing (effective status: %)',
        v_status;
    end if;
    if s.paused_at is not null then
      raise exception 'session is already paused';
    end if;
    update public.sessions
      set paused_at = now(), updated_at = now()
      where id = s.id;

  elsif p_action = 'resume' then
    if s.paused_at is null then
      raise exception 'session is not paused';
    end if;
    update public.sessions
      set accumulated_pause_seconds =
            s.accumulated_pause_seconds
            + floor(extract(epoch from (now() - s.paused_at)))::integer,
          paused_at = null,
          updated_at = now()
      where id = s.id;

  elsif p_action = 'seek' then
    if p_delta_seconds is null then
      raise exception 'seek requires p_delta_seconds';
    end if;
    if v_status <> 'now_playing' then
      raise exception
        'cannot seek a session that is not playing (effective status: %)',
        v_status;
    end if;
    -- The offset viewers are at BEFORE this seek, mirroring the
    -- client's deriveOffsetSeconds WITH control: wall clock since
    -- start, minus all pause time, clamped at 0. (The stored seek
    -- shift is deliberately NOT in v_base: the clamp below solves
    -- for the new cumulative shift directly.)
    v_base := floor(extract(epoch from (now() - s.scheduled_start_at)))::integer
      - s.accumulated_pause_seconds
      - case
          when s.paused_at is not null
            then floor(extract(epoch from (now() - s.paused_at)))::integer
          else 0
        end;
    if v_base < 0 then
      v_base := 0;
    end if;
    v_new_seek := s.seek_offset_seconds + p_delta_seconds;
    if v_base + v_new_seek < 0 then
      v_new_seek := -v_base;
    end if;
    if v_duration is not null and v_base + v_new_seek > v_duration then
      v_new_seek := v_duration - v_base;
    end if;
    update public.sessions
      set seek_offset_seconds = v_new_seek, updated_at = now()
      where id = s.id;

  else
    raise exception 'unknown session_control action: %', p_action;
  end if;
end;
$$;

-- The admin's signed-in client calls this (is_admin() is enforced
-- inside); anonymous callers get nothing.
revoke execute on function public.session_control(uuid, text, integer) from public;
revoke execute on function public.session_control(uuid, text, integer) from anon;
grant execute on function public.session_control(uuid, text, integer) to authenticated;

-- ═════════════════════════════════════════════════════════════════════
-- END OF MIGRATION 0015.
-- ═════════════════════════════════════════════════════════════════════

-- 0019_presenter_avatar_id.sql
-- STATUS: written for the player-system fix (30 Nov 2026) — apply
-- once via the Supabase SQL editor (one-time SETUP migration; the
-- standing exception to the no-SQL-for-daily-work rule).
--
-- Why: the presenter DP must be the presenter's IN-APP avatar,
-- not their Google photo (user order, 30 Nov 2026). A member's
-- DP inside the app is their built-in avatar pick
-- (profiles.avatar_id, migration 0009) when they have one — the
-- admin's row holds avatar_id 'sky-khanda' — and their photo
-- (profiles.avatar_url) otherwise. presenter_avatar (0018)
-- exposes only display_name + avatar_url, so every presenter
-- surface rendered the Google photo while the app header showed
-- the pick. This migration adds avatar_id to the function's
-- result; the client (fetchPresenterProfile) renders the
-- built-in avatar when the id is set, with the photo and the
-- initial fallback exactly as before when it is not. The
-- function still exposes ONLY display fields for one user id —
-- no email, no role, no other columns.
--
-- CREATE OR REPLACE cannot change a function's return type, so
-- the old function is dropped and recreated with the wider
-- table; the grant is re-issued. Idempotent: safe to re-run.

drop function if exists public.presenter_avatar(uuid);

create function public.presenter_avatar(p_user_id uuid)
returns table (display_name text, avatar_url text, avatar_id text)
language sql
stable
security definer
set search_path = public
as $$
  select display_name, avatar_url, avatar_id
  from public.profiles
  where id = p_user_id;
$$;

grant execute on function public.presenter_avatar(uuid) to anon, authenticated;

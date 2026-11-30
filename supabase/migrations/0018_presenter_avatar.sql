-- 0018_presenter_avatar.sql
-- STATUS: written for the APK v3 round (30 Nov 2026) — NOT YET APPLIED.
-- One-time setup migration: apply once via the Supabase SQL editor
-- (setup migrations are the standing exception to the no-SQL rule;
-- no daily work ever needs this).
--
-- Why: an admin-presented video/session (presenter sentinel
-- channel_id 'admin', see src/features/channel/presenter.ts) shows
-- the uploading admin's REAL profile photo. profiles RLS (0001:
-- own-or-admin) lets a viewer read only their OWN profile row, so
-- today other viewers see the initial fallback instead of the
-- admin's photo. This function exposes ONLY the two display fields
-- (display name + avatar URL) for one user id — no email, no role,
-- no other columns — so every viewer can render the real DP.
-- The client (fetchPresenterProfile) keeps its direct profiles
-- select as the first attempt; when this function exists it should
-- be tried as the fallback read.

create or replace function public.presenter_avatar(p_user_id uuid)
returns table (display_name text, avatar_url text)
language sql
stable
security definer
set search_path = public
as $$
  select display_name, avatar_url
  from public.profiles
  where id = p_user_id;
$$;

grant execute on function public.presenter_avatar(uuid) to anon, authenticated;

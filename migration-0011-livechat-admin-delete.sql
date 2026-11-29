-- Haftawari Samagam — 0011_livechat_admin_and_author_flags.sql
-- User orders, 29 Nov 2026 (SW v66 companion):
--
--  A — ADMIN DELETE IN LIVE CHAT: the admin must be able to
--  delete ANYONE's message from the in-context UI, on every
--  surface. Watch comments (0005) and session-chat moderation
--  (0001 admin UPDATE) already allow the admin server-side; the
--  live chat (video_chat_messages) delete policy re-asserted in
--  0010 is OWN-ROW ONLY. This widens it to owner-or-admin, the
--  same pattern as video_comments in 0005.
--
--  B — ADMIN AUTHOR FLAGS: admin-authored comments/messages
--  render HIGHLIGHTED (Admin badge + tint) and admin comments
--  stay PINNED AT THE TOP of the comments list. Clients cannot
--  read other members' profiles (profiles_select_own_or_admin),
--  so the flag must travel inside the same SECURITY DEFINER
--  author payloads that already carry name/avatar (0009). This
--  widens all three with `is_admin` (profiles.role = 'admin'):
--    * video_comment_authors      (0009) → + is_admin
--    * session_participant_names  (0009) → + is_admin
--    * video_chat_authors         (0009) → + is_admin
--  Each function keeps its existing boundary: the flag is exposed
--  ONLY for the same set of users whose names it already exposed.
--
-- APPLY BY HAND, like 0001–0010: paste this file into the Supabase
-- Dashboard SQL editor for project umbdfrjxcxootvshxveg and Run.
-- The app degrades gracefully BEFORE it is applied: author
-- payloads simply lack is_admin (clients read it as false — no
-- highlight, no pin), and an admin's delete of another member's
-- live-chat message fails with the app's clear error instead of
-- pretending to work. Idempotent: safe to re-run.

-- ── A: admins may delete any live-chat message ──────────────────
drop policy if exists "members delete their own chat" on public.video_chat_messages;
create policy "members delete their own chat"
  on public.video_chat_messages for delete
  using (auth.uid() = user_id or public.is_admin());

-- ── B: author payloads carry the admin flag ─────────────────────
-- Changing a function's return table requires DROP + CREATE
-- (Postgres cannot CREATE OR REPLACE a different return type).

drop function if exists public.video_comment_authors(text);
create function public.video_comment_authors(p_youtube_video_id text)
returns table (user_id uuid, display_name text, avatar_id text, avatar_url text, is_admin boolean)
language sql
stable
security definer
set search_path = public
as $$
  select distinct vc.user_id, p.display_name, p.avatar_id, p.avatar_url, (p.role = 'admin') as is_admin
  from public.video_comments vc
  join public.profiles p on p.id = vc.user_id
  where vc.youtube_video_id = p_youtube_video_id
    and not vc.is_removed;
$$;

revoke execute on function public.video_comment_authors(text) from public;
grant execute on function public.video_comment_authors(text) to anon;
grant execute on function public.video_comment_authors(text) to authenticated;

drop function if exists public.session_participant_names(uuid);
create function public.session_participant_names(p_session_id uuid)
returns table (user_id uuid, display_name text, avatar_id text, avatar_url text, is_admin boolean)
language sql
stable
security definer
set search_path = public
as $$
  select sp.user_id, p.display_name, p.avatar_id, p.avatar_url, (p.role = 'admin') as is_admin
  from public.session_participants sp
  join public.profiles p on p.id = sp.user_id
  where sp.session_id = p_session_id
    and (
      public.is_admin()
      or public.is_session_participant(p_session_id)
    );
$$;

revoke execute on function public.session_participant_names(uuid) from public;
revoke execute on function public.session_participant_names(uuid) from anon;
grant execute on function public.session_participant_names(uuid) to authenticated;

drop function if exists public.video_chat_authors(text);
create function public.video_chat_authors(p_youtube_video_id text)
returns table (user_id uuid, display_name text, avatar_id text, avatar_url text, is_admin boolean)
language sql
stable
security definer
set search_path = public
as $$
  select distinct vm.user_id, p.display_name, p.avatar_id, p.avatar_url, (p.role = 'admin') as is_admin
  from public.video_chat_messages vm
  join public.profiles p on p.id = vm.user_id
  where vm.youtube_video_id = p_youtube_video_id;
$$;

revoke execute on function public.video_chat_authors(text) from public;
grant execute on function public.video_chat_authors(text) to anon;
grant execute on function public.video_chat_authors(text) to authenticated;

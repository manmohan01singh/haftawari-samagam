-- Haftawari Samagam — 0009_avatars_and_comment_realtime.sql
-- Three user-reported bugs fixed server-side (29 Nov 2026):
--
--  BUG 1 — Watch comments never live-updated on other devices:
--  `video_comments` (0005) was never added to the supabase_realtime
--  publication (0001 added sessions/chat_messages/session_participants,
--  0008 added video_chat_messages). The client subscription shipped in
--  the same app build simply never fires until this runs.
--
--  BUG 2 — A member's built-in avatar pick was invisible to everyone
--  else: the pick lived only in device storage. This adds
--  `profiles.avatar_id` (the registry id from src/config/avatars.ts —
--  deliberately NOT overloading avatar_url, which stays the member's
--  real Google photo) and widens the author-resolution functions so
--  other clients can render the author's pick:
--    * video_comment_authors      (0005) → + avatar_id, avatar_url
--    * session_participant_names  (0002) → + avatar_id, avatar_url
--    * video_chat_authors         (NEW, mirrors the 0005 pattern for
--                                  the 0008 live-chat table, whose
--                                  authors were previously resolvable
--                                  only through RLS-limited reads)
--  Each function keeps its existing boundary: it exposes avatar data
--  ONLY for the same set of users whose names it already exposed.
--  avatar_url is included so a member with a real photo and no
--  built-in pick keeps photo-first rendering on other devices too.
--
--  BUG 3 — "Comment delete nhi ho rhe": video_comments and
--  video_chat_messages already had own-row DELETE policies, but
--  chat_messages (0001) had NONE (only admin update) — a member could
--  never delete their own session-chat message. This adds the
--  own-row DELETE policy for chat_messages. The matching client fix
--  captures the deleted-row count so an RLS-filtered 0-row delete
--  surfaces a clear error instead of silently restoring the row.
--
-- APPLY BY HAND, like 0001–0008: paste this file into the Supabase
-- Dashboard SQL editor for project umbdfrjxcxootvshxveg and Run.
-- The app degrades gracefully BEFORE it is applied: realtime simply
-- stays silent, avatar payloads arrive without the new fields (the
-- client reads them as "no pick / no photo"), avatar pick writes
-- detect the missing column and stop retrying, and session-chat
-- deletes fail with a clear message instead of pretending to work.

-- ── BUG 2a: the pick lives on the profile row ────────────────────────
alter table public.profiles
  add column if not exists avatar_id text;

-- ── BUG 1: video comments join the realtime publication ─────────────
-- Guarded so re-running is safe (the 0008 pattern).
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'video_comments'
  ) then
    alter publication supabase_realtime add table public.video_comments;
  end if;
end $$;

-- ── BUG 3: members may delete their OWN session-chat messages ───────
drop policy if exists "chat_delete_own" on public.chat_messages;
create policy "chat_delete_own"
  on public.chat_messages for delete
  using (auth.uid() = user_id);

-- ── BUG 2b: author payloads carry the pick + the photo ──────────────
-- Changing a function's return table requires DROP + CREATE (Postgres
-- cannot CREATE OR REPLACE a different return type).

drop function if exists public.video_comment_authors(text);
create function public.video_comment_authors(p_youtube_video_id text)
returns table (user_id uuid, display_name text, avatar_id text, avatar_url text)
language sql
stable
security definer
set search_path = public
as $$
  select distinct vc.user_id, p.display_name, p.avatar_id, p.avatar_url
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
returns table (user_id uuid, display_name text, avatar_id text, avatar_url text)
language sql
stable
security definer
set search_path = public
as $$
  select sp.user_id, p.display_name, p.avatar_id, p.avatar_url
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

-- Live-chat (0008) authors: same pattern as video_comment_authors —
-- names/avatars ONLY for users who actually posted on this broadcast.
-- Video chat is public-read, so anon may call it too.
create or replace function public.video_chat_authors(p_youtube_video_id text)
returns table (user_id uuid, display_name text, avatar_id text, avatar_url text)
language sql
stable
security definer
set search_path = public
as $$
  select distinct vm.user_id, p.display_name, p.avatar_id, p.avatar_url
  from public.video_chat_messages vm
  join public.profiles p on p.id = vm.user_id
  where vm.youtube_video_id = p_youtube_video_id;
$$;

revoke execute on function public.video_chat_authors(text) from public;
grant execute on function public.video_chat_authors(text) to anon;
grant execute on function public.video_chat_authors(text) to authenticated;

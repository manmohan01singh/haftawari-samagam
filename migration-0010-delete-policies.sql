-- Haftawari Samagam — 0010_delete_policies_reassert.sql
-- Deepest-fix companion to the SW v64 delete-confirmation change
-- (29 Nov 2026).
--
-- The v63/v64 client investigation proved the app-side delete path
-- correct (real server id, single eq('id') filter, library sends
-- return=representation), yet the owner's deletes against
-- video_comments returned zero rows on the live project. The one
-- link in that chain that cannot be inspected from the client is
-- the policy state actually in force: migrations 0001–0009 were
-- applied BY HAND via the dashboard SQL editor over several days,
-- so the live pg_policies can silently differ from these files.
-- This migration removes that unknown by re-asserting the three
-- own-row DELETE policies EXACTLY as designed:
--   * video_comments        — 0005: owner or admin
--   * chat_messages         — 0009: owner (0001 had none at all)
--   * video_chat_messages   — 0008: owner
-- Idempotent: every statement drops the policy if present and
-- recreates it with the intended USING clause. Safe to re-run.

drop policy if exists video_comments_delete_own_or_admin on public.video_comments;
create policy video_comments_delete_own_or_admin on public.video_comments
  for delete using (user_id = auth.uid() or public.is_admin());

drop policy if exists "chat_delete_own" on public.chat_messages;
create policy "chat_delete_own"
  on public.chat_messages for delete
  using (auth.uid() = user_id);

drop policy if exists "members delete their own chat" on public.video_chat_messages;
create policy "members delete their own chat"
  on public.video_chat_messages for delete
  using (auth.uid() = user_id);

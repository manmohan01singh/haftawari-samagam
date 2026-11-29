-- Haftawari Samagam — 0012_realtime_repairs.sql
-- Phase 2 realtime repair (29 Nov 2026): remote hard-deletes never
-- reached other devices live.
--
-- ROOT CAUSE: with the DEFAULT replica identity, a DELETE change
-- record's `old` row carries ONLY the primary key. Every realtime
-- DELETE subscription in the app filters on a non-PK column
-- (video_comments / video_chat_messages on youtube_video_id,
-- chat_messages on session_id), and Realtime cannot evaluate that
-- filter against a PK-only old record — so the filtered DELETE
-- events can never fire. On device A a member deletes their own
-- comment; on device B the comment stays visible until some
-- refetch trigger (foreground, remount, resubscribe) converges
-- the list. The client DELETE handlers were effectively dead code.
--
-- FIX: REPLICA IDENTITY FULL makes the change record carry the
-- full old row, so the room filters evaluate and deletes propagate
-- live to every subscribed client. UPDATE/INSERT are unaffected
-- (they already carry the new row); admin moderation via
-- is_removed UPDATEs already propagated and keeps working.
--
-- APPLY BY HAND, like 0001–0011: paste this file into the Supabase
-- Dashboard SQL editor for project umbdfrjxcxootvshxveg and Run.
-- The app degrades gracefully BEFORE it is applied: deletes still
-- work on the deleter's own device (the v64 existence-verify
-- contract) and other devices converge on the next refetch —
-- exactly the pre-0012 behaviour, nothing regresses.
--
-- SAFE TO RE-RUN: REPLICA IDENTITY has no IF NOT EXISTS form, but
-- setting FULL on a table that already has it is a plain no-op
-- re-statement — running this file twice changes nothing.

alter table public.video_comments replica identity full;
alter table public.chat_messages replica identity full;
alter table public.video_chat_messages replica identity full;

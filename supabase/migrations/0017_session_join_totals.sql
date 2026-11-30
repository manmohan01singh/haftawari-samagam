-- 0017_session_join_totals.sql
-- STATUS: written for the APK v3 round (30 Nov 2026) — NOT YET APPLIED.
-- One-time setup migration: apply once via the Supabase SQL editor
-- (setup migrations are the standing exception to the no-SQL rule;
-- no daily work ever needs this).
--
-- Why: session_participants RLS (participants_select, 0001) lets a
-- caller read a session's full roster only if they are an admin or a
-- participant of that session. The app shows a completed session's
-- real total ("N joined") to admins and participants from the raw
-- rows, but a guest / non-participant member cannot read a true
-- total client-side. These two functions expose ONLY aggregate
-- counts (no user ids, no row data) so every viewer can see the same
-- honest total once this is applied and the client switches to the
-- RPC (getSessionTotalJoined / getSessionJoinTotals in
-- src/features/sessions/sessionService.ts).

create or replace function public.session_join_total(p_session_id uuid)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select count(*) from public.session_participants where session_id = p_session_id;
$$;

create or replace function public.session_join_totals(p_session_ids uuid[])
returns table (session_id uuid, total bigint)
language sql
stable
security definer
set search_path = public
as $$
  select sp.session_id, count(*)
  from public.session_participants sp
  where sp.session_id = any (p_session_ids)
  group by sp.session_id;
$$;

grant execute on function public.session_join_total(uuid) to anon, authenticated;
grant execute on function public.session_join_totals(uuid[]) to anon, authenticated;

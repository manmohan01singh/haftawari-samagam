-- 0016 — Sessions must have a KNOWN end (PERMANENT RULE, user 29 Nov 2026)
--
-- A session's end is ALWAYS its start + the recording's real length.
-- Never an estimate, never a cap. The 29 Nov 2026 Haftawari fault — a
-- session demanding a live position past the recording's end, the
-- player starting at 0:00, and a finished recording labelled
-- NOW PLAYING for hours — came from a session created (via SQL) with
-- the video's duration_seconds NULL, so the app fell back to a 4-hour
-- guess. This migration closes that hole at the database, for every
-- path including raw SQL:
--
--   1. Backfill the one catalogue video whose duration was missing
--      (verified against the YouTube Data API: PT2H12M55S = 7,975 s).
--   2. A guard trigger: a session may not be created (or re-pointed)
--      in a state where BOTH its scheduled_end_at is NULL AND its
--      video's duration_seconds is NULL — in that state no real end
--      exists. Sessions with an explicit end, and videos whose real
--      length is known, are unaffected. The app path enforces the
--      same rule earlier and friendlier (createSession auto-fetches
--      the duration from YouTube and refuses if it cannot).

update public.videos
set duration_seconds = 7975
where youtube_video_id = 'DOLlJ6ZPiG0'
  and duration_seconds is null;

create or replace function public.sessions_require_known_end()
returns trigger
language plpgsql
as $$
declare
  v_duration integer;
begin
  if new.scheduled_end_at is not null then
    return new;
  end if;
  select duration_seconds into v_duration
  from public.videos
  where id = new.video_id;
  if v_duration is null then
    raise exception
      'Session not created: this video''s length (duration_seconds) is unknown, so no real end time can be calculated. A session''s end is always its start plus the recording''s real length — set or fetch the video duration first.';
  end if;
  return new;
end;
$$;

drop trigger if exists sessions_require_known_end on public.sessions;

create trigger sessions_require_known_end
before insert or update of video_id, scheduled_end_at on public.sessions
for each row
execute function public.sessions_require_known_end();

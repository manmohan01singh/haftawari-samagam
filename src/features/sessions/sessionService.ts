import type { RealtimeChannel } from '@supabase/supabase-js';
import { requireSupabase } from '../../lib/supabase';
import { isUuid } from '../../lib/uuid';
import { fetchVideoThumbnails, VIDEO_LIST_COLUMNS } from '../../lib/videoThumbnails';
import type { Profile, SamagamSession, Video } from '../../types/database';
import { deriveOffsetSeconds, deriveStatus } from './stateMachine';
import type { SessionPlaybackPosition } from './types';

/** A session row joined with the recording it plays. */
export interface SessionWithVideo {
  session: SamagamSession;
  video: Video | null;
}

type SessionRowWithVideo = SamagamSession & { video: Video | null };

function toSessionWithVideo(row: SessionRowWithVideo): SessionWithVideo {
  const { video, ...session } = row;
  return { session: session as SamagamSession, video: video ?? null };
}

/**
 * Synchronized Samagam session service.
 *
 * Phase 1: real interfaces wired to Supabase queries / Realtime channel
 * names. No mock data is returned anywhere — an unconfigured backend or
 * an empty table surfaces as an error / empty list to the UI, which
 * renders an honest empty state.
 *
 * Design (full detail in docs/ARCHITECTURE.md):
 *  - One Postgres row per session is the source of truth.
 *  - Clients subscribe to `session:<id>` (postgres_changes on the row)
 *    and to the presence channel `session-presence:<id>`.
 *  - Playback position is DERIVED from the scheduled start + server
 *    clock, not streamed per-second — reconnection and late joining are
 *    therefore just "recompute the offset".
 *  - Synchronization with the official embedded YouTube player is
 *    best-effort: seek to the derived offset on join / drift correction.
 */

export async function listSessions(): Promise<SamagamSession[]> {
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('sessions')
    .select('*')
    .order('scheduled_start_at', { ascending: true });
  if (error) throw error;
  return (data ?? []) as SamagamSession[];
}

export async function getSession(sessionId: string): Promise<SamagamSession | null> {
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('sessions')
    .select('*')
    .eq('id', sessionId)
    .maybeSingle();
  if (error) throw error;
  return (data as SamagamSession | null) ?? null;
}

/**
 * One server-time sample (SW v123, Phase 2 workstream E).
 *
 * `precise` marks the sample's resolution: the `server_now()` RPC
 * (migration 0020) answers with ms-precision `clock_timestamp()`;
 * the HTTP Date header it falls back to is truncated to whole
 * seconds, which put a ±500 ms floor under every offset estimate.
 *
 * A FAILED sample is null — never the local clock in disguise.
 * The pre-v123 getServerNow returned Date.now() on failure, and
 * in serverClock's min-RTT burst a fast-failing fetch (tiny RTT)
 * could WIN the burst and silently zero the offset: the failure
 * was indistinguishable from a perfect sample. Callers that
 * sample (serverClock) skip nulls; the one-shot wrapper below
 * keeps the old local-clock fallback for single reads.
 */
export interface ServerNowSample {
  ms: number;
  precise: boolean;
}

export async function getServerNowSample(
  fetchImpl: typeof fetch = fetch,
): Promise<ServerNowSample | null> {
  // 1) The RPC (ms precision). Until the 0020 paste lands, the
  // function does not exist and PostgREST answers 404 — an
  // expected, handled failure that simply falls through to the
  // Date-header estimate below.
  try {
    const supabase = requireSupabase();
    const { data, error } = await supabase.rpc('server_now');
    if (!error && data != null) {
      const ms = typeof data === 'number' ? data : Date.parse(String(data));
      if (Number.isFinite(ms)) return { ms, precise: true };
    }
  } catch {
    // Unconfigured backend / RPC absent — fall through.
  }
  // 2) Date-header fallback (1 s resolution → imprecise).
  try {
    const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
    if (!url) return null;
    const res = await fetchImpl(url, { method: 'HEAD' });
    const dateHeader = res.headers.get('date');
    if (!dateHeader) return null;
    const ms = Date.parse(dateHeader);
    return Number.isFinite(ms) ? { ms, precise: false } : null;
  } catch {
    return null;
  }
}

/**
 * Server clock for one-shot reads, via getServerNowSample. Falls
 * back to the local clock only when no sample could be taken at
 * all (documented best-effort — sampling callers use
 * getServerNowSample directly and skip failures instead).
 */
export async function getServerNow(fetchImpl: typeof fetch = fetch): Promise<number> {
  const sample = await getServerNowSample(fetchImpl);
  return sample ? sample.ms : Date.now();
}

export async function getPlaybackPosition(
  session: SamagamSession,
  durationSeconds: number | null,
): Promise<SessionPlaybackPosition> {
  const nowMs = await getServerNow();
  return {
    sessionId: session.id,
    offsetSeconds: deriveOffsetSeconds({
      scheduledStartAt: session.scheduled_start_at,
      durationSeconds,
      nowMs,
    }),
    durationSeconds,
    status: deriveStatus({
      storedStatus: session.status,
      scheduledStartAt: session.scheduled_start_at,
      scheduledEndAt: session.scheduled_end_at,
      durationSeconds,
      nowMs,
    }),
  };
}

/**
 * All sessions with their recording joined (list screen source).
 *
 * SW v129 (egress cut 1): the embedded video is selected with
 * VIDEO_LIST_COLUMNS — WITHOUT `thumbnail_url` and WITHOUT
 * `description`. A custom thumbnail is a 51–177 KB base64 data
 * URI; embedding it made this one list response measure
 * 1,387,247 bytes (95% thumbnail base64), and every consumer
 * re-fetched it on each refresh. The list payload is now ~25 KB.
 * The thumbnails for exactly the videos listed are merged back
 * from the shared thumbnail store (lib/videoThumbnails) — one
 * narrow id+thumbnail_url query the first time, then served
 * from its session cache, never on a poll path. Cards render
 * the identical custom thumbnail; a video whose thumbnail is
 * not yet known renders the derived YouTube thumbnail, exactly
 * as a video with no custom thumbnail does today. The single-
 * session fetch below (Watch) keeps the full row.
 */
/**
 * SW v151 (egress fix 4): in-flight collapse + a 60 s memo over
 * the fetch below. The 2026-12-05 egress audit measured the
 * (already slim, v129) list fetched 4× per journey — Home
 * mount, focus re-check, Sessions screen, realtime refresh —
 * because every caller ran its own query. Concurrent callers
 * now share ONE in-flight query and repeat mounts inside the
 * window serve the memo. Freshness is NOT weakened: the two
 * paths that exist to surface changes instantly still
 * invalidate first — the realtime subscription
 * (subscribeToSessionList below, and Home's own sessions
 * channel) and Home's focus re-check both call
 * invalidateSessionsListCache() before re-reading, so an admin
 * scheduling / editing / cancelling a session, or a fresh
 * Go LIVE after the app was backgrounded, lands exactly as
 * fast as before this memo existed. Only successes are
 * memoised; a failure throws to every concurrent caller and
 * the next call retries. Callers must not mutate the rows.
 */
const SESSIONS_LIST_MEMO_MS = 60 * 1000;
let sessionsListMemo: { at: number; value: SessionWithVideo[] } | null = null;
let sessionsListInflight: Promise<SessionWithVideo[]> | null = null;

/** Drop the memoised sessions list (see the fix-4 note above):
 *  the next listSessionsWithVideos() re-reads the table. */
export function invalidateSessionsListCache(): void {
  sessionsListMemo = null;
}

export function listSessionsWithVideos(): Promise<SessionWithVideo[]> {
  if (sessionsListInflight) return sessionsListInflight;
  if (
    sessionsListMemo &&
    Date.now() - sessionsListMemo.at < SESSIONS_LIST_MEMO_MS
  ) {
    return Promise.resolve(sessionsListMemo.value);
  }
  const p = fetchSessionsWithVideosUncached()
    .then((rows) => {
      sessionsListMemo = { at: Date.now(), value: rows };
      return rows;
    })
    .finally(() => {
      if (sessionsListInflight === p) sessionsListInflight = null;
    });
  sessionsListInflight = p;
  return p;
}

async function fetchSessionsWithVideosUncached(): Promise<SessionWithVideo[]> {
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('sessions')
    .select(`*, video:videos(${VIDEO_LIST_COLUMNS})`)
    .order('scheduled_start_at', { ascending: true });
  if (error) throw error;
  const rows = ((data ?? []) as SessionRowWithVideo[]).map(toSessionWithVideo);
  const videoIds = rows
    .map((row) => row.video?.id)
    .filter((id): id is string => Boolean(id));
  if (videoIds.length === 0) return rows;
  const thumbs = await fetchVideoThumbnails(videoIds);
  return rows.map((row) =>
    row.video
      ? {
          ...row,
          video: { ...row.video, thumbnail_url: thumbs.get(row.video.id) ?? null },
        }
      : row,
  );
}

/** One session with its recording joined (watch screen source). */
export async function getSessionWithVideo(
  sessionId: string,
): Promise<SessionWithVideo | null> {
  // A malformed id is not a session: return null (friendly "not found")
  // instead of letting PostgREST's raw uuid-syntax error reach the UI.
  if (!isUuid(sessionId)) return null;
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('sessions')
    .select('*, video:videos(*)')
    .eq('id', sessionId)
    .maybeSingle();
  if (error) throw error;
  return data ? toSessionWithVideo(data as SessionRowWithVideo) : null;
}

/**
 * REAL roster count: rows in session_participants currently marked
 * 'joined'. This is a database count of actual join records — never a
 * stored, editable counter on the session row.
 *
 * Staleness guard: a row only counts while it is ALIVE — the watch
 * screen heartbeats `last_seen_at` every 60s for joined viewers and
 * deregisters on unmount / web pagehide, so a row untouched for over
 * 5 minutes belongs to a client that vanished without leaving (tab
 * crash, killed app) and must not inflate the count forever.
 */
const JOINED_ALIVE_WINDOW_MS = 5 * 60 * 1000;

export async function getJoinedParticipantCount(sessionId: string): Promise<number> {
  const supabase = requireSupabase();
  // The alive window is measured on the SERVER clock (audit P2,
  // 28 Nov 2026): last_seen_at is server-written, so a device whose
  // clock runs fast counted every joined viewer as stale ("0
  // joined") and a slow clock kept vanished viewers counted.
  const serverNow = await getServerNow().catch(() => Date.now());
  const aliveSince = new Date(serverNow - JOINED_ALIVE_WINDOW_MS).toISOString();
  const { count, error } = await supabase
    .from('session_participants')
    .select('*', { count: 'exact', head: true })
    .eq('session_id', sessionId)
    .eq('state', 'joined')
    .gte('last_seen_at', aliveSince);
  if (error) throw error;
  return count ?? 0;
}

/**
 * TOTAL joined count for a session (APK v3 item 5, user 30 Nov 2026):
 * every session_participants row for the session, any state — one
 * row per (session, user) by the join upsert, so this is the number
 * of distinct SIGNED-IN sangat who opened/joined the session at any
 * point. It is labelled "N joined" in the UI — never "views":
 * guests are presence-only and leave no row, so a guest-inclusive
 * view count does not exist in the data and is never fabricated.
 *
 * RPC-first (migration 0017, one-time setup): session_join_total is
 * a count-only security-definer function — when it exists, its
 * result is the TRUE total for every viewer, and the result is
 * flagged `verified: true` so callers may display it to anyone.
 * When the RPC is absent the getter falls back to the direct read
 * below and flags `verified: false`:
 *
 * RLS honesty gate for the fallback: participants_select lets a
 * caller read the FULL roster only when they are an admin or a
 * participant of that session; anyone else's count query silently
 * returns just their own rows. Callers must therefore only DISPLAY
 * an unverified total when the viewer is an admin or a participant
 * of the session (see getMyJoinedSessionIds) — a partial count shown
 * as a total would be a fabricated number. Returns null on any error
 * so the UI hides the figure instead of showing a wrong 0.
 */
export interface SessionJoinTotal {
  total: number;
  /** True when the number came from the 0017 definer RPC (a true
   *  total, displayable to every viewer). False = direct-read
   *  fallback, displayable only under the admin/participant gate. */
  verified: boolean;
}

export async function getSessionTotalJoined(
  sessionId: string,
): Promise<SessionJoinTotal | null> {
  try {
    const supabase = requireSupabase();
    const { data, error } = await supabase.rpc('session_join_total', {
      p_session_id: sessionId,
    });
    if (!error && data != null) {
      const n = Number(data as unknown);
      if (Number.isFinite(n)) return { total: n, verified: true };
    }
  } catch {
    // RPC missing — fall through to the direct read.
  }
  try {
    const supabase = requireSupabase();
    const { count, error } = await supabase
      .from('session_participants')
      .select('*', { count: 'exact', head: true })
      .eq('session_id', sessionId);
    if (error || count == null) return null;
    return { total: count, verified: false };
  } catch {
    return null;
  }
}

/**
 * Batch version of getSessionTotalJoined for list surfaces. RPC-first
 * (session_join_totals, migration 0017): one call, TRUE totals,
 * `verified: true`. Fallback: one direct query aggregated
 * client-side, `verified: false` — sessions missing from the map had
 * no readable rows (or the query failed — fail-soft empty map);
 * callers apply the admin/participant display gate to unverified
 * totals.
 */
export async function getSessionJoinTotals(
  sessionIds: string[],
): Promise<{ totals: Map<string, number>; verified: boolean }> {
  const totals = new Map<string, number>();
  if (sessionIds.length === 0) return { totals, verified: false };
  try {
    const supabase = requireSupabase();
    const { data, error } = await supabase.rpc('session_join_totals', {
      p_session_ids: sessionIds,
    });
    if (!error && Array.isArray(data)) {
      for (const row of data as { session_id: string; total: unknown }[]) {
        const n = Number(row.total);
        if (Number.isFinite(n)) totals.set(row.session_id, n);
      }
      return { totals, verified: true };
    }
  } catch {
    // RPC missing — fall through to the direct read.
  }
  try {
    const supabase = requireSupabase();
    const { data, error } = await supabase
      .from('session_participants')
      .select('session_id')
      .in('session_id', sessionIds);
    if (error || !data) return { totals, verified: false };
    for (const row of data as { session_id: string }[]) {
      totals.set(row.session_id, (totals.get(row.session_id) ?? 0) + 1);
    }
    return { totals, verified: false };
  } catch {
    return { totals, verified: false };
  }
}

/** Which of the given sessions the given user has a participant row
 *  for — the display gate for join totals on list surfaces. */
export async function getMyJoinedSessionIds(
  sessionIds: string[],
  userId: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (sessionIds.length === 0) return out;
  try {
    const supabase = requireSupabase();
    const { data, error } = await supabase
      .from('session_participants')
      .select('session_id')
      .eq('user_id', userId)
      .in('session_id', sessionIds);
    if (error || !data) return out;
    for (const row of data as { session_id: string }[]) out.add(row.session_id);
    return out;
  } catch {
    return out;
  }
}

/** The signed-in user + their profile, or null when signed out. */
export async function getCurrentSessionUser(): Promise<{
  userId: string;
  displayName: string | null;
  isAdmin: boolean;
} | null> {
  const supabase = requireSupabase();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', user.id)
    .maybeSingle();
  return {
    userId: user.id,
    displayName: (profile as Profile | null)?.display_name ?? null,
    isAdmin: (profile as Profile | null)?.role === 'admin',
  };
}

/**
 * Realtime channel topics must be UNIQUE per subscription instance
 * (P10 leftover fix — Sessions blank page on second visit).
 *
 * Evidence for the root cause, verified against the installed
 * @supabase/realtime-js source:
 *  - RealtimeClient.channel(topic) returns the EXISTING channel when
 *    a channel with the same topic is already registered — it does
 *    not create a fresh one.
 *  - RealtimeChannel.on() THROWS `cannot add 'postgres_changes'
 *    callbacks for realtime:<topic> after 'subscribe()'` when the
 *    channel is already joined/joining.
 *  - The list screen's cleanup was fire-and-forget
 *    (`void unsubscribe(channel)`), and removeChannel() only tears a
 *    channel down after its async unsubscribe resolves — so a quick
 *    leave-and-return (a SECOND visit within one page load) called
 *    channel('sessions:list') while the first channel was still
 *    registered and subscribed, .on() threw synchronously inside the
 *    effect, and React unmounted the screen to a blank page.
 *
 * A monotonic per-instance suffix makes channel() always create a
 * fresh, unsubscribed channel, so .on() can never hit that throw;
 * unsubscribe() below additionally force-tears-down a channel whose
 * async removal did not complete, so stale channels cannot pile up
 * in the client registry either.
 */
let realtimeChannelSeq = 0;
export function uniqueTopic(base: string): string {
  realtimeChannelSeq += 1;
  return `${base}:${realtimeChannelSeq}`;
}

/** Subscribe to ANY session schedule change (list screen refresh). */
export function subscribeToSessionList(onChange: () => void): RealtimeChannel {
  const supabase = requireSupabase();
  const channel = supabase
    .channel(uniqueTopic('sessions:list'))
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'sessions' },
      () => {
        // SW v151 (egress fix 4): a realtime change is exactly
        // the event the list memo must not outlive — drop it
        // before the caller's refresh re-reads.
        invalidateSessionsListCache();
        onChange();
      },
    )
    .subscribe();
  return channel;
}

/** Subscribe to roster changes for one session (real join/leave rows). */
export function subscribeToParticipants(
  sessionId: string,
  onChange: () => void,
): RealtimeChannel {
  const supabase = requireSupabase();
  const channel = supabase
    .channel(uniqueTopic(`session-participants:${sessionId}`))
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'session_participants',
        filter: `session_id=eq.${sessionId}`,
      },
      () => onChange(),
    )
    .subscribe();
  return channel;
}

/**
 * The signed-in user's own roster state for one session ('joined' /
 * 'left'), or null when they have no participant row. The watch screen
 * uses this to open in the correct Join/Joined state — before this it
 * always opened as "Join Samagam", even for a user who had already
 * joined, and tapping Join then upserted blindly.
 */
export async function getMyParticipantState(
  sessionId: string,
  userId: string,
): Promise<'joined' | 'left' | null> {
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('session_participants')
    .select('state')
    .eq('session_id', sessionId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  const state = (data as { state?: string } | null)?.state;
  return state === 'joined' || state === 'left' ? state : null;
}

/** Record that the signed-in user joined a session (participants table). */
export async function joinSession(sessionId: string, userId: string): Promise<void> {
  const supabase = requireSupabase();
  const { error } = await supabase.from('session_participants').upsert(
    {
      session_id: sessionId,
      user_id: userId,
      state: 'joined',
      last_seen_at: new Date().toISOString(),
    },
    { onConflict: 'session_id,user_id' },
  );
  if (error) throw error;
}

export async function leaveSession(sessionId: string, userId: string): Promise<void> {
  const supabase = requireSupabase();
  const { error } = await supabase
    .from('session_participants')
    .update({ state: 'left', last_seen_at: new Date().toISOString() })
    .eq('session_id', sessionId)
    .eq('user_id', userId);
  if (error) throw error;
}

/** Subscribe to stored-status changes for one session row. */
export function subscribeToSession(
  sessionId: string,
  onChange: (session: SamagamSession) => void,
): RealtimeChannel {
  const supabase = requireSupabase();
  const channel = supabase
    .channel(uniqueTopic(`session:${sessionId}`))
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `id=eq.${sessionId}` },
      (payload) => onChange(payload.new as SamagamSession),
    )
    .subscribe();
  return channel;
}

/**
 * Remove a channel created by the subscribe* helpers. Never throws:
 * removeChannel() only tears a channel down when its async
 * unsubscribe resolves 'ok', so on a timeout/error the channel would
 * otherwise stay registered forever (the reuse hazard above). When
 * it is still registered after the attempt, force teardown() so the
 * registry is clean for the next subscription.
 */
export async function unsubscribe(channel: RealtimeChannel | null): Promise<void> {
  if (!channel) return;
  const supabase = requireSupabase();
  try {
    await supabase.removeChannel(channel);
  } catch {
    // Removal is best-effort — the teardown fallback below still runs.
  }
  try {
    if (supabase.getChannels().includes(channel)) {
      channel.teardown();
    }
  } catch {
    // Teardown is a cleanup fallback only — never break unmount.
  }
}

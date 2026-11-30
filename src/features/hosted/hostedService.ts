import { requireSupabase } from '../../lib/supabase';
import type { HostedAsset } from '../../types/database';

/**
 * Client access to hosted-video playback.
 *
 * Playback URLs are NEVER stored in the database and never public:
 * the r2-playback Edge Function mints a short-lived (<= 15 min)
 * signed URL after checking, server-side, that the video is a
 * published hosted video, its asset is ready, and a content
 * authorization exists. Callers must treat the returned URL as
 * perishable — fetch it when playback starts, not ahead of time.
 *
 * Watch access (standing rule, user 30 Nov 2026): watching is NEVER
 * gated on sign-in — only commenting is. The client therefore mints
 * for guests and members alike. The deployed r2-playback still
 * requires a member JWT (getCaller in _shared/auth.ts); relaxing it
 * to also accept the project's anon key for the mint (its published /
 * ready / authorized checks still apply) is specified in the APK v3
 * report and waits on a Supabase access token to redeploy. Until
 * then a guest mint returns UNAUTHENTICATED and surfaces show a
 * neutral could-not-load + Retry — never a sign-in demand.
 */

export class HostedNotConfiguredError extends Error {
  constructor() {
    super('Hosted playback is not configured yet');
    this.name = 'HostedNotConfiguredError';
  }
}

/**
 * The r2-playback function rejected the caller as unauthenticated.
 * Typed so callers can distinguish it, but it is NOT a "sign in to
 * watch" gate anymore (standing rule, user 30 Nov 2026: watching is
 * never blocked by sign-in — only commenting needs an account).
 * Surfaces render it as a plain could-not-load + Retry state. The
 * message is deliberately neutral for the same reason.
 */
export class HostedSignInRequiredError extends Error {
  constructor() {
    super('This recording could not be loaded right now. Please try again.');
    this.name = 'HostedSignInRequiredError';
  }
}

interface PlaybackResponse {
  url?: string;
  expires_in?: number;
  error?: string;
  detail?: string;
}

/** Mint a fresh signed playback URL for a published hosted video. */
export async function fetchHostedPlaybackUrl(videoId: string): Promise<string> {
  // Direct-file assets (the phone-upload flow): when the asset's
  // playback key is the original file itself rather than an .m3u8
  // playlist, ask r2-playback for a signed URL for that one object —
  // the player streams the MP4/WebM progressively, no HLS transcode
  // step needed. Playlist assets keep the master-playlist flow.
  const asset = await fetchHostedAsset(videoId).catch(() => null);
  const directKey =
    asset?.hls_master_key && !asset.hls_master_key.endsWith('.m3u8')
      ? asset.hls_master_key
      : null;
  const supabase = requireSupabase();
  // AUTH-RESTORE RACE (APK v3 item 11 — the signed-in gate bug):
  // functions.invoke attaches whatever token the Supabase client
  // holds AT CALL TIME. On a cold start / shared-link deep entry the
  // client may not have finished restoring the stored session yet
  // (AsyncStorage on native), so the mint went out with the anon key
  // and r2-playback answered 401 — a SIGNED-IN user was shown the
  // sign-in gate, and no caller retried once auth landed.
  // getSession() resolves only after the initial restore completes,
  // so awaiting it here guarantees the mint carries the member token
  // whenever one exists. Guests resolve to a null session and the
  // invoke proceeds with the anon key, as before.
  const { data: sessionData } = await supabase.auth.getSession().catch(() => ({ data: null }));
  const hasSession = !!sessionData?.session;
  let { data, error } = await supabase.functions.invoke<PlaybackResponse>('r2-playback', {
    body: directKey ? { video_id: videoId, key: directKey } : { video_id: videoId },
  });
  if (error && hasSession) {
    // Belt-and-braces: a 401 while a session EXISTS means the token
    // the invoke carried was stale (restored-then-refreshed between
    // getSession and the request). One retry with the now-current
    // token; a genuine failure surfaces from the second attempt.
    let firstCode: string | undefined;
    try {
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.clone === 'function') {
        const parsed = (await ctx.clone().json()) as PlaybackResponse;
        firstCode = parsed.error;
      }
    } catch {
      // Body unreadable — the status check below still applies.
    }
    if (firstCode === 'UNAUTHENTICATED' || error.message.includes('401')) {
      ({ data, error } = await supabase.functions.invoke<PlaybackResponse>('r2-playback', {
        body: directKey ? { video_id: videoId, key: directKey } : { video_id: videoId },
      }));
    }
  }
  if (error) {
    // supabase-js wraps non-2xx responses; the function's JSON body is
    // available via error.context on web/fetch runtimes. Read it when
    // present so R2_NOT_CONFIGURED maps to the honest message below.
    let code: string | undefined;
    try {
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.clone === 'function') {
        const parsed = (await ctx.clone().json()) as PlaybackResponse;
        code = parsed.error;
      }
    } catch {
      // Body unreadable — fall through to the generic mapping.
    }
    if (code === 'R2_NOT_CONFIGURED' || error.message.includes('R2_NOT_CONFIGURED')) {
      throw new HostedNotConfiguredError();
    }
    if (code === 'UNAUTHENTICATED' || error.message.includes('401')) {
      throw new HostedSignInRequiredError();
    }
    throw new Error('This recording is not available right now. Please try again later.');
  }
  if (data?.error === 'R2_NOT_CONFIGURED') throw new HostedNotConfiguredError();
  if (!data?.url) {
    throw new Error('This recording is not available right now. Please try again later.');
  }
  return data.url;
}

/**
 * Probe-on-first-play self-heal (deep-research session-completion
 * model, 27 Nov 2026): when a player discovers a hosted video's real
 * duration and the catalogue row still has none, an ADMIN viewer's
 * app writes it back — sessions then complete at the true end
 * instead of playing past it or sitting black past the offset.
 * Best-effort and silent: members can't write (RLS), and any failure
 * is swallowed — playback never depends on this.
 */
export async function reportVideoDurationIfMissing(
  videoId: string,
  durationSeconds: number,
): Promise<void> {
  try {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return;
    const supabase = requireSupabase();
    const { data: video } = await supabase
      .from('videos')
      .select('duration_seconds')
      .eq('id', videoId)
      .maybeSingle();
    if (!video || video.duration_seconds != null) return;
    const { data: auth } = await supabase.auth.getUser();
    if (!auth.user) return;
    const { data: profile } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', auth.user.id)
      .maybeSingle();
    if (!profile || profile.role !== 'admin') return;
    await supabase
      .from('videos')
      .update({ duration_seconds: Math.round(durationSeconds) })
      .eq('id', videoId)
      .is('duration_seconds', null);
  } catch {
    // Self-heal only — never surface.
  }
}

/** The hosted asset row for a video (RLS: published-hosted or admin). */
export async function fetchHostedAsset(videoId: string): Promise<HostedAsset | null> {
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('hosted_assets')
    .select('*')
    .eq('video_id', videoId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as HostedAsset | null) ?? null;
}

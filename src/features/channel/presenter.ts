import { requireSupabase } from '../../lib/supabase';

/**
 * Presenter identity (APK v3 items 8 + 10, user 30 Nov 2026).
 *
 * A session/video is presented EITHER under a registry channel OR by
 * the uploading admin. The choice is stored in the EXISTING
 * channel columns (no migration): an admin presenter writes the
 * sentinel channel_id 'admin' with channel_title 'Uploaded by
 * Admin' on the video row (setVideoChannel) and the session row
 * (createSession's channel args). 'admin' can never collide with a
 * real YouTube channel id (those start with 'UC'), and the display
 * layer checks the sentinel BEFORE any channel lookup, so the
 * sentinel never reaches a Channel page or a YouTube API call.
 *
 * DP honesty: the admin's REAL current DP comes from their profiles
 * row — but profiles RLS (0001: own-or-admin) means a direct read
 * only ever returns the viewer's OWN row (or any row, for admins).
 * fetchPresenterProfile therefore tries the presenter_avatar RPC
 * first (migration 0018, one-time setup — a security-definer
 * function exposing only display_name + avatar_url, so the real DP
 * is visible to EVERY viewer once applied) and falls back to the
 * direct read when the RPC is absent. When neither read may see the
 * row it returns null and surfaces use the app's standard initial
 * treatment (the same avatarFallback circle the channel rows use) —
 * never a fake or placeholder photo.
 */
export const ADMIN_PRESENTER_CHANNEL_ID = 'admin';
export const ADMIN_PRESENTER_TITLE = 'Uploaded by Admin';

export function isAdminPresenter(channelId: string | null | undefined): boolean {
  return channelId === ADMIN_PRESENTER_CHANNEL_ID;
}

export interface PresenterProfile {
  displayName: string | null;
  avatarUrl: string | null;
}

/**
 * The uploader's profile (display name + avatar URL), or null when
 * the viewer may not read it (RLS) or it does not exist. Callers
 * treat null as "show the initial fallback", never as an error.
 */
export async function fetchPresenterProfile(
  userId: string | null | undefined,
): Promise<PresenterProfile | null> {
  if (!userId) return null;
  const supabase = requireSupabase();
  // RPC first (migration 0018, one-time setup): presenter_avatar is
  // a security-definer function exposing ONLY display_name +
  // avatar_url, so when it exists EVERY viewer can render the
  // uploader's real DP. When it is absent (the call errors), fall
  // back to the direct profiles read below — RLS limits that read
  // to the viewer's own row (or any row, for admins), so other
  // viewers get null and the initial fallback, never a fake photo.
  try {
    const { data, error } = await supabase.rpc('presenter_avatar', {
      p_user_id: userId,
    });
    if (!error) {
      const rows = data as
        | { display_name?: string | null; avatar_url?: string | null }[]
        | null;
      if (!rows || rows.length === 0) return null;
      return {
        displayName: rows[0].display_name ?? null,
        avatarUrl: rows[0].avatar_url ?? null,
      };
    }
  } catch {
    // RPC missing — fall through to the direct read.
  }
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('display_name, avatar_url')
      .eq('id', userId)
      .maybeSingle();
    if (error || !data) return null;
    const row = data as { display_name?: string | null; avatar_url?: string | null };
    return {
      displayName: row.display_name ?? null,
      avatarUrl: row.avatar_url ?? null,
    };
  } catch {
    return null;
  }
}

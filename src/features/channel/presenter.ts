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
 * row — but profiles RLS (0001: own-or-admin) means a viewer can
 * only read their OWN row (or an admin's, for admins). fetchPresenter
 * Profile attempts that read and returns null when RLS blocks it;
 * surfaces then fall back to the app's standard initial treatment
 * (the same avatarFallback circle the channel rows use) — never a
 * fake or placeholder photo. A small migration (0018, NOT applied)
 * specifies the security-definer function that would make the real
 * DP visible to EVERY viewer.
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
  try {
    const supabase = requireSupabase();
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

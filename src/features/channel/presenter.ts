import { requireSupabase } from '../../lib/supabase';
import { avatarById } from '../../config/avatars';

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
 * DP source of truth (player-system fix item E, 30 Nov 2026): a
 * member's in-app DP is their BUILT-IN AVATAR PICK when they have
 * one — `profiles.avatar_id` (migration 0009), the same value the
 * app header renders from — and their photo (`profiles.avatar_url`,
 * Google-seeded, first-seed only) otherwise. The first presenter
 * build read ONLY avatar_url, so the admin's presenter DP showed
 * his Gmail photo while his header showed his picked cartoon
 * avatar (verified live: avatar_id 'sky-khanda' on the admin row,
 * avatar_url an lh3.googleusercontent.com URL). fetchPresenterProfile
 * therefore resolves BOTH fields with the header's precedence:
 * surfaces render the built-in avatar when avatarId is set, the
 * photo when it is not, the initial fallback when neither is
 * readable — never a fake or placeholder photo.
 *
 * DP honesty: the admin's REAL current DP comes from their profiles
 * row — but profiles RLS (0001: own-or-admin) means a direct read
 * only ever returns the viewer's OWN row (or any row, for admins).
 * fetchPresenterProfile therefore tries the presenter_avatar RPC
 * first (migration 0018, one-time setup — a security-definer
 * function exposing only display fields, so the real DP is visible
 * to EVERY viewer once applied; migration 0019 adds avatar_id to
 * its result) and falls back to the direct read when the RPC is
 * absent. When the RPC predates 0019 (no avatar_id in its result)
 * a direct read still fills the pick for viewers who may read the
 * row (the presenter themself, admins) — everyone else gets the
 * pick once 0019 is applied. When neither read may see the row it
 * returns null and surfaces use the app's standard initial
 * treatment (the same avatarFallback circle the channel rows use).
 */
export const ADMIN_PRESENTER_CHANNEL_ID = 'admin';
export const ADMIN_PRESENTER_TITLE = 'Uploaded by Admin';

export function isAdminPresenter(channelId: string | null | undefined): boolean {
  return channelId === ADMIN_PRESENTER_CHANNEL_ID;
}

export interface PresenterProfile {
  displayName: string | null;
  avatarUrl: string | null;
  /**
   * The presenter's built-in avatar pick (profiles.avatar_id,
   * normalised through the registry — an unknown id reads as
   * null). When set, surfaces render the built-in avatar INSTEAD
   * of avatarUrl: the pick is what the app header shows for this
   * user, and the presenter DP must equal the header DP (item E).
   */
  avatarId: string | null;
}

function normaliseAvatarId(value: unknown): string | null {
  return avatarById(typeof value === 'string' ? value : null) ? (value as string) : null;
}

/**
 * The uploader's profile (display name + photo URL + built-in
 * pick), or null when the viewer may not read it (RLS) or it does
 * not exist. Callers treat null as "show the initial fallback",
 * never as an error.
 */
export async function fetchPresenterProfile(
  userId: string | null | undefined,
): Promise<PresenterProfile | null> {
  if (!userId) return null;
  const supabase = requireSupabase();
  // RPC first (migration 0018, one-time setup): presenter_avatar
  // is a security-definer function exposing ONLY display fields,
  // so when it exists EVERY viewer can render the uploader's real
  // DP. Migration 0019 adds avatar_id to its result; a pre-0019
  // result simply has no avatar_id key, read here as null and
  // then filled by the direct read below when RLS permits.
  // When the RPC is absent (the call errors), the direct profiles
  // read is the whole answer — RLS limits it to the viewer's own
  // row (or any row, for admins), so other viewers get null and
  // the initial fallback, never a fake photo.
  try {
    const { data, error } = await supabase.rpc('presenter_avatar', {
      p_user_id: userId,
    });
    if (!error) {
      const rows = data as
        | {
            display_name?: string | null;
            avatar_url?: string | null;
            avatar_id?: string | null;
          }[]
        | null;
      if (!rows || rows.length === 0) return null;
      const profile: PresenterProfile = {
        displayName: rows[0].display_name ?? null,
        avatarUrl: rows[0].avatar_url ?? null,
        avatarId: normaliseAvatarId(rows[0].avatar_id),
      };
      if (profile.avatarId) return profile;
      // Pre-0019 RPC: try to fill the pick from the direct read
      // (readable for the presenter's own surfaces and for admin
      // viewers). Any failure leaves the RPC answer standing.
      try {
        const { data: row } = await supabase
          .from('profiles')
          .select('avatar_id')
          .eq('id', userId)
          .maybeSingle();
        const filled = normaliseAvatarId(
          (row as { avatar_id?: string | null } | null)?.avatar_id,
        );
        if (filled) return { ...profile, avatarId: filled };
      } catch {
        // The RPC answer stands.
      }
      return profile;
    }
  } catch {
    // RPC missing — fall through to the direct read.
  }
  try {
    const full = await supabase
      .from('profiles')
      .select('display_name, avatar_url, avatar_id')
      .eq('id', userId)
      .maybeSingle();
    if (!full.error && full.data) {
      const row = full.data as {
        display_name?: string | null;
        avatar_url?: string | null;
        avatar_id?: string | null;
      };
      return {
        displayName: row.display_name ?? null,
        avatarUrl: row.avatar_url ?? null,
        avatarId: normaliseAvatarId(row.avatar_id),
      };
    }
    // Retry without avatar_id (the chatService pattern): a
    // pre-0009 database has no such column and the full select
    // fails — names + photo still resolve there.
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
      avatarId: null,
    };
  } catch {
    return null;
  }
}

/**
 * Custom-thumbnail store + the slim video column list
 * (SW v129, egress cut).
 *
 * The measured problem (egress audit, 2026-12-02): a video's
 * custom thumbnail lives in `videos.thumbnail_url` as a base64
 * data URI — 51–177 KB per video. Every list query that embedded
 * or selected the full video row therefore carried those data
 * URIs on EVERY fetch: the sessions list alone measured
 * 1,387,247 bytes per response (95% thumbnail base64), and Home
 * re-ran it every 30 s. On Supabase's 5 GB/cycle free egress
 * quota that is the difference between an app that works and an
 * app whose backend returns 402.
 *
 * The fix splits the thumbnail off the list path entirely:
 *
 *  - List queries select VIDEO_LIST_COLUMNS — every video column
 *    EXCEPT `thumbnail_url` and `description` (the two fat text
 *    columns). A 28-session list drops from ~1.39 MB to ~25 KB.
 *  - The thumbnails for the rows a list actually returned are
 *    fetched separately — ONE query of `id, thumbnail_url` for
 *    just those ids — and held in this module-level cache for
 *    the life of the app session. Repeat list fetches (realtime
 *    refreshes, focus returns, screen revisits) are served from
 *    the cache and cost ZERO thumbnail bytes. A newly created
 *    video's thumbnail is fetched once, the first time a list
 *    containing it is shown.
 *  - The custom-thumbnail feature itself is untouched: admins
 *    still upload/edit thumbnails exactly as before (the editor
 *    paths prime this cache via primeVideoThumbnail), session
 *    cards / admin rows / history rows render the identical
 *    image — it just arrives on its own narrow channel instead
 *    of riding every list payload.
 *
 * Single-row fetches (Watch, the edit form, resolvers) keep
 * selecting the full row and never consult this module.
 *
 * Failure contract: fetchVideoThumbnails NEVER throws. A failed
 * thumbnail query leaves the ids uncached (a later list retries)
 * and returns whatever the cache already holds, so a list render
 * degrades to the derived YouTube thumbnail / poster fallback —
 * never to a broken list.
 */

import { isSupabaseConfigured, requireSupabase } from './supabase';
import { attachVideoThumbnailHq } from './thumbnailHq';

/** Every `videos` column except `thumbnail_url` and
 *  `description` — the column list for ALL list-shaped queries
 *  (PostgREST selects and embedded `videos(...)` alike). A single
 *  literal (not a concatenation) so the typed Supabase client's
 *  select-string parser can resolve the row shape. */
export const VIDEO_LIST_COLUMNS =
  'id,youtube_video_id,source,title,category_id,duration_seconds,channel_id,channel_title,publish_state,is_featured,published_at,created_by,created_at,updated_at' as const;

/** id → thumbnail_url. A cached `null` is a KNOWN answer (the
 *  video has no custom thumbnail / the row is not readable).
 *
 *  SW v136 (APK↔PWA parity fix): the cache used to hold every
 *  answer for the LIFE OF THE PROCESS — fine on the PWA, whose
 *  document reloads constantly, but in the resident APK an
 *  admin's thumbnail change (he sets a fresh custom thumbnail
 *  for the morning and evening samagams most days) never
 *  arrived until a force-stop. Entries now carry their fetch
 *  time and go stale after THUMBNAIL_REVALIDATE_MS: a stale
 *  entry is still SERVED instantly (the egress discipline is
 *  untouched — no list ever waits on thumbnail bytes), and one
 *  deduped background re-read per stale id refreshes it for the
 *  next list. The re-read is the same narrow `id, thumbnail_url`
 *  query, at most once per id per revalidate window per device. */
const thumbnailCache = new Map<string, string | null>();
const thumbnailFetchedAt = new Map<string, number>();
export const THUMBNAIL_REVALIDATE_MS = 10 * 60 * 1000;
const thumbnailRevalidating = new Set<string>();

/** Keep this client's view of a video's thumbnail current after
 *  a local mutation (the admin thumbnail editor), so other
 *  surfaces never re-fetch what this device just wrote. */
export function primeVideoThumbnail(id: string, thumbnailUrl: string | null): void {
  thumbnailCache.set(id, thumbnailUrl);
  thumbnailFetchedAt.set(id, Date.now());
}

/** Forget a cached thumbnail (video deleted, or its thumbnail
 *  cleared elsewhere) so the next list re-reads the truth. */
export function dropVideoThumbnail(id: string): void {
  thumbnailCache.delete(id);
  thumbnailFetchedAt.delete(id);
}

/**
 * Resolve thumbnails for the given video ids. Fetches ONLY the
 * ids the cache does not already hold, in one narrow query.
 * Returns a map of every requested id the cache can answer
 * (after the fetch) — an id absent from the map means "unknown
 * right now" (fetch failed); callers render their fallback for
 * it and a later call retries.
 */
async function queryThumbnails(ids: string[]): Promise<void> {
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('videos')
    .select('id, thumbnail_url')
    .in('id', ids);
  if (error || !data) return;
  const found = new Set<string>();
  for (const row of data as { id: string; thumbnail_url: string | null }[]) {
    thumbnailCache.set(row.id, row.thumbnail_url ?? null);
    thumbnailFetchedAt.set(row.id, Date.now());
    found.add(row.id);
  }
  // Ids the query did not return are deleted or unreadable
  // under this role — record the known-absent answer so a
  // list full of them does not re-query on every refresh.
  for (const id of ids) {
    if (!found.has(id)) {
      thumbnailCache.set(id, null);
      thumbnailFetchedAt.set(id, Date.now());
    }
  }
}

/** SW v136: background re-read for entries past the revalidate
 *  window — deduped per id, never awaited by a list render. */
function revalidateThumbnails(stale: string[]): void {
  const due = stale.filter((id) => !thumbnailRevalidating.has(id));
  if (due.length === 0) return;
  for (const id of due) thumbnailRevalidating.add(id);
  void (async () => {
    try {
      await queryThumbnails(due);
    } catch {
      // Soft-fail by contract: the stale values stand and the
      // next list past the window retries.
    } finally {
      for (const id of due) thumbnailRevalidating.delete(id);
    }
  })();
}

export async function fetchVideoThumbnails(
  ids: readonly string[],
): Promise<Map<string, string | null>> {
  const wanted = [...new Set(ids.filter(Boolean))];
  const missing = wanted.filter((id) => !thumbnailCache.has(id));
  if (isSupabaseConfigured) {
    // SW v136: entries older than the revalidate window are
    // served as-is AND refreshed behind the scenes (see header).
    const now = Date.now();
    const stale = wanted.filter(
      (id) =>
        thumbnailCache.has(id) &&
        now - (thumbnailFetchedAt.get(id) ?? 0) > THUMBNAIL_REVALIDATE_MS,
    );
    if (stale.length > 0) revalidateThumbnails(stale);
  }
  if (missing.length > 0 && isSupabaseConfigured) {
    try {
      await queryThumbnails(missing);
    } catch {
      // Soft-fail by contract (module header): leave the ids
      // uncached so the next list call retries.
    }
  }
  const out = new Map<string, string | null>();
  for (const id of wanted) {
    const value = thumbnailCache.get(id);
    if (value !== undefined) out.set(id, value);
  }
  return out;
}

/**
 * Attach cached/fetched thumbnails onto slim video rows (rows
 * selected with VIDEO_LIST_COLUMNS). Returns NEW row objects —
 * the input rows are never mutated. A row whose thumbnail is
 * unknown keeps `thumbnail_url: null` (renderers then derive
 * the YouTube thumbnail from the video id, exactly as a video
 * with no custom thumbnail renders today).
 */
export async function attachVideoThumbnails<T extends { id: string }>(
  rows: readonly T[],
): Promise<
  (T & {
    thumbnail_url: string | null;
    thumbnail_hq_url: string | null;
    thumbnail_hq_expires_at: string | null;
  })[]
> {
  if (rows.length === 0) return [];
  const thumbs = await fetchVideoThumbnails(rows.map((r) => r.id));
  const withBase = rows.map((row) => ({
    ...row,
    thumbnail_url: thumbs.get(row.id) ?? null,
  }));
  // SW v146: merge the temporary HQ copy's fields from their own
  // store (separate soft-fail query — see thumbnailHq.ts). Rows
  // simply gain two more fields; `thumbnail_url` above remains
  // the permanent base every surface falls back to.
  return attachVideoThumbnailHq(withBase);
}

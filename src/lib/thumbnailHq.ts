/**
 * Temporary high-quality thumbnail store (SW v146) — the R2 side
 * of the custom-thumbnail model (user, 2026-12-04): a samagam
 * card's custom thumbnail ALSO lives in Cloudflare R2 at high
 * quality (1280×720 q0.85) for ~3 days as a presigned GET URL in
 * `videos.thumbnail_hq_url` (+ `thumbnail_hq_expires_at`,
 * migration 0021); surfaces prefer it while it lives and fall
 * back to the permanent base64 in `thumbnail_url` when it
 * expires, errors, or was never stored.
 *
 * Design rules (mirroring videoThumbnails.ts, the v129/v136
 * store this one sits beside):
 *  - SEPARATE narrow query (`id, thumbnail_hq_url,
 *    thumbnail_hq_expires_at`) — never merged into the base
 *    store's query, so until migration 0021 is pasted the failure
 *    here can NEVER break the base thumbnails. On error the
 *    feature latches off for HQ_RETRY_MS and every answer is
 *    "no HQ copy"; lists are never blocked or broken by it.
 *  - NEVER throws. A failed fetch leaves ids uncached (a later
 *    list retries after the latch window).
 *  - Egress: the two columns are a ~700-char URL + a timestamp
 *    per row with an HQ copy (almost always just the current
 *    samagam), fetched once per app session per id and
 *    revalidated on the same 10-minute rhythm as the base store.
 *  - A render-level error on an HQ image (object deleted early)
 *    marks the entry bad for the rest of the session
 *    (markVideoThumbnailHqBad) so the card settles on the base64
 *    instead of retrying a dead URL on every mount.
 */

import { isSupabaseConfigured, requireSupabase } from './supabase';
import {
  parseHqThumbEntry,
  type HqThumbEntry,
} from './thumbnailHqLogic';

export type { HqThumbEntry };

const HQ_REVALIDATE_MS = 10 * 60 * 1000;
/** After a failed HQ query (e.g. migration 0021 not pasted yet),
 *  wait this long before trying again — the feature stays inert
 *  and silent in the meantime, exactly as designed. */
const HQ_RETRY_MS = 10 * 60 * 1000;

const hqCache = new Map<string, HqThumbEntry | null>();
const hqFetchedAt = new Map<string, number>();
const hqBad = new Set<string>();
const hqRevalidating = new Set<string>();
let hqFailedAt = 0;

async function queryThumbnailHq(ids: string[]): Promise<boolean> {
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('videos')
    .select('id, thumbnail_hq_url, thumbnail_hq_expires_at')
    .in('id', ids);
  if (error || !data) return false;
  const found = new Set<string>();
  for (const row of data as {
    id: string;
    thumbnail_hq_url: string | null;
    thumbnail_hq_expires_at: string | null;
  }[]) {
    hqCache.set(row.id, parseHqThumbEntry(row.thumbnail_hq_url, row.thumbnail_hq_expires_at));
    hqFetchedAt.set(row.id, Date.now());
    found.add(row.id);
  }
  for (const id of ids) {
    if (!found.has(id)) {
      hqCache.set(id, null);
      hqFetchedAt.set(id, Date.now());
    }
  }
  return true;
}

function revalidateThumbnailHq(stale: string[]): void {
  const due = stale.filter((id) => !hqRevalidating.has(id));
  if (due.length === 0) return;
  for (const id of due) hqRevalidating.add(id);
  void (async () => {
    try {
      const ok = await queryThumbnailHq(due);
      if (!ok) hqFailedAt = Date.now();
    } catch {
      hqFailedAt = Date.now();
    } finally {
      for (const id of due) hqRevalidating.delete(id);
    }
  })();
}

/**
 * Resolve HQ entries for the given video ids. Returns a map of
 * every id the cache can answer; an id absent from the map (or
 * mapped to null) means "no usable HQ copy known" and callers
 * render the base thumbnail.
 */
export async function fetchVideoThumbnailHq(
  ids: readonly string[],
): Promise<Map<string, HqThumbEntry | null>> {
  const wanted = [...new Set(ids.filter(Boolean))];
  const out = new Map<string, HqThumbEntry | null>();
  if (wanted.length === 0) return out;
  if (isSupabaseConfigured && Date.now() - hqFailedAt > HQ_RETRY_MS) {
    const now = Date.now();
    const stale = wanted.filter(
      (id) => hqCache.has(id) && now - (hqFetchedAt.get(id) ?? 0) > HQ_REVALIDATE_MS,
    );
    if (stale.length > 0) revalidateThumbnailHq(stale);
    const missing = wanted.filter((id) => !hqCache.has(id));
    if (missing.length > 0) {
      try {
        const ok = await queryThumbnailHq(missing);
        if (!ok) hqFailedAt = Date.now();
      } catch {
        hqFailedAt = Date.now();
      }
    }
  }
  for (const id of wanted) {
    if (hqBad.has(id)) {
      out.set(id, null);
      continue;
    }
    const value = hqCache.get(id);
    if (value !== undefined) out.set(id, value);
  }
  return out;
}

/** Keep this client's view current after a local mutation (the
 *  admin thumbnail save / clear), mirroring primeVideoThumbnail. */
export function primeVideoThumbnailHq(id: string, entry: HqThumbEntry | null): void {
  hqCache.set(id, entry);
  hqFetchedAt.set(id, Date.now());
  hqBad.delete(id);
}

export function dropVideoThumbnailHq(id: string): void {
  hqCache.delete(id);
  hqFetchedAt.delete(id);
  hqBad.delete(id);
}

/** An HQ image failed to render on this device (the R2 object is
 *  gone early): stop preferring it for the rest of the session. */
export function markVideoThumbnailHqBad(id: string): void {
  if (id) hqBad.add(id);
}

/**
 * Merge HQ fields onto slim/full video rows (returns NEW row
 * objects). Rows for videos without a usable HQ entry keep
 * null HQ fields — renderers then show the base thumbnail,
 * exactly as before v146.
 */
export async function attachVideoThumbnailHq<T extends { id: string }>(
  rows: readonly (T & { thumbnail_hq_url?: string | null; thumbnail_hq_expires_at?: string | null })[],
): Promise<(T & { thumbnail_hq_url: string | null; thumbnail_hq_expires_at: string | null })[]> {
  if (rows.length === 0) return [];
  const hq = await fetchVideoThumbnailHq(rows.map((r) => r.id));
  return rows.map((row) => {
    const entry = hq.get(row.id) ?? null;
    return {
      ...row,
      thumbnail_hq_url: entry ? entry.url : null,
      thumbnail_hq_expires_at: entry ? new Date(entry.expiresAtMs).toISOString() : null,
    };
  });
}

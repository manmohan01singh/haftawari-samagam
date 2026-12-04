/**
 * Pure logic for the temporary high-quality thumbnail copy
 * (SW v146) — no imports, so the verify harness can exercise it
 * directly. The store/query side lives in thumbnailHq.ts; the
 * model is the user's (2026-12-04): the HQ copy lives in R2 for
 * 2–3 days, then the card falls back to the permanent base64
 * thumbnail in `videos.thumbnail_url`.
 */

export interface HqThumbEntry {
  /** Presigned R2 GET URL (works for guests — no auth involved). */
  url: string;
  /** Epoch ms at which the URL stops being preferred. */
  expiresAtMs: number;
}

/** Stop preferring the HQ copy this long before its stated expiry
 *  (clock skew between the minting server and the device). */
export const HQ_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/** The lifetime the write path mints: the model's 3 days. */
export const HQ_TTL_SECONDS = 259200;

/** Parse the two DB columns into an entry; null when either is
 *  absent or malformed (a malformed expiry must never make a
 *  dead URL look usable). */
export function parseHqThumbEntry(
  url: string | null | undefined,
  expiresAtIso: string | null | undefined,
): HqThumbEntry | null {
  if (!url || typeof url !== 'string' || !url.startsWith('https://')) return null;
  if (!expiresAtIso) return null;
  const expiresAtMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresAtMs)) return null;
  return { url, expiresAtMs };
}

/** Usable = present and not inside the expiry margin. */
export function isHqThumbUsable(entry: HqThumbEntry | null, nowMs: number): boolean {
  return entry != null && entry.expiresAtMs - HQ_EXPIRY_MARGIN_MS > nowMs;
}

/**
 * The display rule every surface follows: the HQ copy while it is
 * usable, otherwise the permanent base value (a base64 data URI, a
 * stored YouTube URL, or null). `base` is returned untouched — the
 * fallback is byte-for-byte what the app showed before v146.
 */
export function resolveThumbnailDisplay(
  base: string | null,
  entry: HqThumbEntry | null,
  nowMs: number,
): string | null {
  return isHqThumbUsable(entry, nowMs) ? entry!.url : base;
}

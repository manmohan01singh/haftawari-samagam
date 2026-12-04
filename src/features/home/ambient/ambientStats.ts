/**
 * Ambient extraction diagnostics (SW v139).
 *
 * Every ambient failure is silent BY DESIGN for the user — a
 * card whose thumbnail cannot be sampled simply gets no tint.
 * But silence with no counters is how the v135 weakness hid:
 * when the user reported "ambience not working", nothing could
 * distinguish "extraction is dead on this device" from "the
 * tint is too weak to see" (audit
 * ambient-not-showing-audit-2026-12-04.md, cause 3). These
 * in-memory counters close that hole: Settings → About shows
 * "Ambient: N tints ready, M failed" for this app run, fed from
 * the resolver (ambientCache) — the one place every extraction
 * outcome passes through.
 *
 * In-memory only, per app run: a relaunch starts from zero,
 * which is exactly the window a diagnostic check cares about.
 *
 * SW v142: counting is PER URL, deduplicated. The v139/v140
 * counters were fed only from the resolver's extraction path,
 * so a tint served from the memory map or the persisted cache
 * — the common case once the feed has been scrolled — never
 * counted, and the About line read "0 tints ready, 0 failed"
 * while tints were visibly rendering (the user's own v140 web
 * check). Now every serve path notes its URL (resolver early
 * return, persisted hit, fresh extraction, and the hook's
 * cache-hit serve in useAmbientTint) and each URL moves a
 * counter at most once per run, so the line reflects how many
 * distinct thumbnails this run can actually paint.
 */

export interface AmbientStats {
  ready: number;
  failed: number;
}

const stats: AmbientStats = { ready: 0, failed: 0 };
const countedReady = new Set<string>();
const countedFailed = new Set<string>();
const listeners = new Set<() => void>();
let snapshot = '';

function refreshSnapshot(): void {
  snapshot = `Ambient: ${stats.ready} tints ready, ${stats.failed} failed`;
}
refreshSnapshot();

/** Record one resolved tint (extraction or any cache serve). */
export function noteAmbientReady(url?: string): void {
  if (url) {
    if (countedReady.has(url)) return;
    countedReady.add(url);
  }
  stats.ready += 1;
  refreshSnapshot();
  for (const listener of listeners) listener();
}

/** Record one thumbnail that produced no tint. */
export function noteAmbientFailed(url?: string): void {
  if (url) {
    if (countedFailed.has(url)) return;
    countedFailed.add(url);
  }
  stats.failed += 1;
  refreshSnapshot();
  for (const listener of listeners) listener();
}

export function getAmbientStats(): AmbientStats {
  return stats;
}

/** useSyncExternalStore contract: subscribe + a stable snapshot
 *  string that changes only when a counter moves. */
export function subscribeAmbientStats(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAmbientStatsSnapshot(): string {
  return snapshot;
}

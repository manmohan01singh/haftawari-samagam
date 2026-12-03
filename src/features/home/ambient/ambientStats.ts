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
 */

export interface AmbientStats {
  ready: number;
  failed: number;
}

const stats: AmbientStats = { ready: 0, failed: 0 };
const listeners = new Set<() => void>();
let snapshot = '';

function refreshSnapshot(): void {
  snapshot = `Ambient: ${stats.ready} tints ready, ${stats.failed} failed`;
}
refreshSnapshot();

/** Record one resolved tint (extraction or persisted cache). */
export function noteAmbientReady(): void {
  stats.ready += 1;
  refreshSnapshot();
  for (const listener of listeners) listener();
}

/** Record one extraction that produced no tint. */
export function noteAmbientFailed(): void {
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

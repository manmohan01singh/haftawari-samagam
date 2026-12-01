import { getServerNowSample } from './sessionService';

/**
 * Server-synced clock.
 *
 * Every participant must derive the same session status and playback
 * offset, so device clocks are never trusted directly: the offset
 * between the Supabase server's clock and the local clock is
 * measured once, then applied to every local reading. Re-sync on
 * app foreground / reconnect keeps the offset honest over a long
 * session.
 *
 * Sample source (SW v123): the `server_now()` RPC (ms precision)
 * with the HTTP Date header (1 s resolution) as the degraded
 * fallback — `isDegraded` says which one the current offset rests
 * on. A failed sample is SKIPPED, never replaced by the local
 * clock: before v123 a fast-failing fetch could win the min-RTT
 * burst with a disguised local timestamp and silently zero the
 * offset.
 */
export class ServerClock {
  private offsetMs = 0;
  private syncedFlag = false;
  private degradedFlag = false;
  private syncing: Promise<void> | null = null;

  /** Measure (or re-measure) the server↔local offset. Safe to call often. */
  async sync(): Promise<void> {
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      try {
        // Burst sampling (audit P2, 28 Nov 2026; the live-sync deep
        // research recommended exactly this): a single sample lets
        // one slow round trip skew every viewer's session offset.
        // Take 5 samples and keep the LOWEST-RTT one — its midpoint
        // estimate carries the least network error.
        let best: { offset: number; rtt: number; precise: boolean } | null = null;
        for (let i = 0; i < 5; i++) {
          const before = Date.now();
          const sample = await getServerNowSample();
          const after = Date.now();
          // A failed sample is not a sample: skip it rather than
          // letting a disguised local timestamp compete on RTT.
          if (!sample) continue;
          const rtt = after - before;
          // Assume the server timestamp corresponds to the midpoint
          // of the round trip — halves the network-latency error.
          const localMid = before + rtt / 2;
          const offset = sample.ms - localMid;
          if (!best || rtt < best.rtt) best = { offset, rtt, precise: sample.precise };
        }
        if (best) {
          this.offsetMs = best.offset;
          this.syncedFlag = true;
          this.degradedFlag = !best.precise;
        } else {
          // No valid sample this round: KEEP the last good offset
          // (never zero it) and mark the estimate degraded.
          this.degradedFlag = true;
        }
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  /** Current time on the server clock (ms since epoch). */
  nowMs(): number {
    return Date.now() + this.offsetMs;
  }

  get isSynced(): boolean {
    return this.syncedFlag;
  }

  /**
   * True when the current offset rests on the 1 s-resolution
   * Date-header fallback, or on a stale value because the last
   * sync round produced no valid sample at all.
   */
  get isDegraded(): boolean {
    return this.degradedFlag;
  }

  get offsetMilliseconds(): number {
    return this.offsetMs;
  }
}

/** Shared instance — one clock for the whole app. */
export const serverClock = new ServerClock();

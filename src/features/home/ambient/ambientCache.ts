/**
 * Ambient tint cache + resolver (SW v135).
 *
 * Extraction happens ONCE per thumbnail URL, ever: results live
 * in a module-level memory map (synchronous reads on re-render,
 * so a recycled list cell paints its tint immediately) backed by
 * a bounded AsyncStorage cache (150 URLs) so a relaunch does not
 * re-extract the whole feed. Failures are remembered for the
 * session only — a thumbnail that could not be sampled today is
 * not retried on every scroll, but may succeed on a later launch.
 *
 * Resolution is concurrency-limited (2 at a time) and always
 * async: extraction never blocks a render or a scroll frame.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import type { AmbientTint, Rgb } from './ambientMath';
import { noteAmbientFailed, noteAmbientReady } from './ambientStats';
import { extractAmbientColours } from './extractAmbient';

const STORAGE_KEY = 'hs.ambient.tints.v1';
const MAX_PERSISTED = 150;
const MAX_CONCURRENT = 2;

/** undefined = unknown, null = sampled-and-failed, else the tint. */
const memory = new Map<string, AmbientTint | null>();
const inFlight = new Map<string, Promise<AmbientTint | null>>();
let persistedLoaded = false;
let activeCount = 0;
const waiters: (() => void)[] = [];

export function getCachedAmbient(url: string): AmbientTint | null | undefined {
  return memory.get(url);
}

interface StoredTint {
  p: [number, number, number];
  s: [number, number, number];
}

function toRgb(triple: [number, number, number]): Rgb {
  return { r: triple[0], g: triple[1], b: triple[2] };
}

async function loadPersistedOnce(): Promise<void> {
  if (persistedLoaded) return;
  persistedLoaded = true;
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, StoredTint>;
    for (const [url, stored] of Object.entries(parsed)) {
      if (!memory.has(url) && stored && Array.isArray(stored.p) && Array.isArray(stored.s)) {
        memory.set(url, { primary: toRgb(stored.p), secondary: toRgb(stored.s) });
      }
    }
  } catch {
    // Unreadable cache: extraction simply re-runs.
  }
}

function persistTint(url: string, tint: AmbientTint): void {
  void (async () => {
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      const parsed = (raw ? (JSON.parse(raw) as Record<string, StoredTint>) : {}) as Record<
        string,
        StoredTint
      >;
      parsed[url] = {
        p: [tint.primary.r, tint.primary.g, tint.primary.b],
        s: [tint.secondary.r, tint.secondary.g, tint.secondary.b],
      };
      const keys = Object.keys(parsed);
      if (keys.length > MAX_PERSISTED) {
        for (const key of keys.slice(0, keys.length - MAX_PERSISTED)) {
          delete parsed[key];
        }
      }
      await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(parsed));
    } catch {
      // A failed cache write costs a re-extraction next launch,
      // never a visible error.
    }
  })();
}

function acquireSlot(): Promise<void> {
  if (activeCount < MAX_CONCURRENT) {
    activeCount += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waiters.push(() => {
      activeCount += 1;
      resolve();
    });
  });
}

function releaseSlot(): void {
  activeCount -= 1;
  const next = waiters.shift();
  if (next) next();
}

/**
 * Resolve the tint for a thumbnail URL: cached value if known,
 * otherwise one shared extraction (deduplicated across cards
 * showing the same thumbnail). Never rejects.
 */
export function resolveAmbient(url: string): Promise<AmbientTint | null> {
  const known = memory.get(url);
  if (known !== undefined) {
    // A memory serve counts for the diagnostics line too (SW
    // v142 — cache hits were invisible to the v139 counters).
    if (known) noteAmbientReady(url);
    else noteAmbientFailed(url);
    return Promise.resolve(known);
  }
  const existing = inFlight.get(url);
  if (existing) return existing;
  const promise = (async () => {
    await loadPersistedOnce();
    const afterLoad = memory.get(url);
    if (afterLoad !== undefined) {
      // A persisted tint counts as ready for the diagnostics
      // line (ambientStats) — it is a tint this run can paint.
      if (afterLoad) noteAmbientReady(url);
      else noteAmbientFailed(url);
      return afterLoad;
    }
    await acquireSlot();
    try {
      const tint = await extractAmbientColours(url);
      memory.set(url, tint);
      if (tint) {
        persistTint(url, tint);
        noteAmbientReady(url);
      } else {
        noteAmbientFailed(url);
      }
      return tint;
    } catch {
      memory.set(url, null);
      noteAmbientFailed(url);
      return null;
    } finally {
      releaseSlot();
      inFlight.delete(url);
    }
  })();
  inFlight.set(url, promise);
  return promise;
}

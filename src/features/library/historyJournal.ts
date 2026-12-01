/**
 * Close-time position journal (history round 3 — the flaky
 * durable close-save, TV Test re-check of SW v121).
 *
 * The defect: a resumed video watched to ≈1:25 persisted 0:40
 * after X-close in the aged profile, while the identical flow
 * minutes later kept everything. The durable store's writes
 * are all ASYNC (the local-history serialization chain): every
 * position tick and every exit flush enqueues a promise-chain
 * link, and the value is durable only when its link's setItem
 * lands. In a healthy renderer the chain drains in well under
 * a second (real-browser aged-condition runs of the v121
 * build: the close value was durable ~0.1–0.5 s after the
 * click, 7/7 runs). But the chain has NO answer for a page
 * whose final moments are cut short — a renderer frozen or
 * killed at teardown (the automation stack's lifecycle, a TV
 * browser reclaiming the tab) takes every queued link with
 * it, and the store keeps whichever early snapshot landed
 * first. A failed write was equally final: the store impls
 * ignored writeAll's failure result, so no retry was ever
 * scheduled and the in-memory surfaces (which read the live
 * item) kept showing a position the store no longer held.
 *
 * This journal is the teardown-proof backstop. Every position
 * the shared history funnel accepts is stamped here FIRST,
 * synchronously on web (a direct localStorage write inside
 * the caller's own task — a click handler, a player message —
 * so the stamp lands while the page is provably alive,
 * before any promise is involved), with a synchronous quota
 * rescue of its own (evict disposable cache keys through the
 * raw storage face and retry — the journal is ~200 bytes and
 * must not be the write that quota kills). The durable chain
 * remains the primary store; the journal is merged back by
 * the read path (localHistory's fetchLocalHistory and the
 * position writers) and a key is consumed only once a durable
 * write covering it has actually landed.
 *
 * Semantics mirror the store's exactly: a journal entry
 * WITHOUT a snapshot can only raise an EXISTING entry's
 * position (the funnel's update-only path); an entry WITH a
 * snapshot may also create the record, at the same ≥5 s
 * threshold the funnel's ensure path uses. Merging takes the
 * furthest position — the same trade the v121 resume floor
 * already endorses (a stored resume point is worth more than
 * one viewing's rewind).
 *
 * On native there is no synchronous storage face; the
 * journal degrades to a serialized AsyncStorage
 * read-modify-write (best effort — native teardown is the
 * AppState flush's world, not a page kill).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isDisposableKey } from '../../lib/quotaPrune';

export const HISTORY_JOURNAL_KEY = 'hs.localHistory.journal.v1';
const MAX_JOURNAL_ENTRIES = 20;
const MAX_JOURNAL_AGE_MS = 7 * 24 * 3600 * 1000;

export interface HistoryJournalSnapshot {
  title: string;
  thumbnailUrl: string | null;
  channelTitle: string | null;
  videoRowId: string | null;
}

export interface HistoryJournalEntry {
  /** Latest position the funnel accepted, whole seconds. */
  p: number;
  /** Duration when the funnel knew it. */
  d: number | null;
  /** Ms epoch of the latest report (age prune + record stamp). */
  t: number;
  /** Present only when the report may create the record. */
  s?: HistoryJournalSnapshot;
}

export type HistoryJournal = Record<string, HistoryJournalEntry>;

interface SyncStorage {
  getItem: (k: string) => string | null;
  setItem: (k: string, v: string) => void;
  removeItem: (k: string) => void;
  key: (i: number) => string | null;
  length: number;
}

function webStorage(): SyncStorage | null {
  try {
    const w = (globalThis as { window?: { localStorage?: SyncStorage } }).window;
    return w?.localStorage ?? null;
  } catch {
    return null;
  }
}

function parseJournal(raw: string | null): HistoryJournal {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as HistoryJournal;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function pruneJournal(journal: HistoryJournal): HistoryJournal {
  const now = Date.now();
  const kept = Object.entries(journal).filter(
    ([, e]) => e && typeof e.p === 'number' && now - e.t < MAX_JOURNAL_AGE_MS,
  );
  kept.sort((a, b) => b[1].t - a[1].t);
  return Object.fromEntries(kept.slice(0, MAX_JOURNAL_ENTRIES));
}

function writeJournalSync(storage: SyncStorage, journal: HistoryJournal): void {
  const value = JSON.stringify(journal);
  try {
    storage.setItem(HISTORY_JOURNAL_KEY, value);
    return;
  } catch {
    // Quota: evict the disposable cache families through the
    // raw face and retry once — the journal is tiny and is
    // the write this whole design exists to protect.
  }
  try {
    const doomed: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && isDisposableKey(k)) doomed.push(k);
    }
    for (const k of doomed) storage.removeItem(k);
    storage.setItem(HISTORY_JOURNAL_KEY, value);
  } catch {
    // Storage is gone or truly full of protected data: the
    // durable chain remains, and this stamp is simply lost —
    // never throw into a playback path over a backstop.
  }
}

// Native fallback: a serialized AsyncStorage RMW chain (the
// journal's own tiny chain — it must never interleave with
// itself, and it never blocks the caller's task).
let nativeJournalChain: Promise<unknown> = Promise.resolve();
function nativeJournalUpdate(mutate: (j: HistoryJournal) => HistoryJournal): void {
  const run = nativeJournalChain.then(async () => {
    try {
      const raw = await AsyncStorage.getItem(HISTORY_JOURNAL_KEY);
      const next = mutate(parseJournal(raw));
      await AsyncStorage.setItem(HISTORY_JOURNAL_KEY, JSON.stringify(next));
    } catch {
      // Best effort on native (see the module note).
    }
  });
  nativeJournalChain = run.then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Stamp the latest accepted position for a history key.
 * Synchronous on web; fire-and-forget on native. Called by
 * the shared history funnel for every write it accepts,
 * BEFORE the async durable writes — ticks, pause edges,
 * transition flushes, the close flush and the pagehide flush
 * all pass through it, so the journal is never staler than
 * the last funnel call the page lived to make.
 */
export function journalHistoryPosition(
  key: string,
  positionSeconds: number,
  durationSeconds: number | null,
  snapshot?: HistoryJournalSnapshot,
): void {
  const entry: HistoryJournalEntry = {
    p: Math.max(0, Math.floor(positionSeconds)),
    d: durationSeconds ?? null,
    t: Date.now(),
    ...(snapshot ? { s: snapshot } : {}),
  };
  const storage = webStorage();
  if (storage) {
    try {
      const journal = parseJournal(storage.getItem(HISTORY_JOURNAL_KEY));
      const prev = journal[key];
      journal[key] = {
        ...entry,
        // A position-only report must not strip an earlier
        // report's create snapshot or known duration.
        d: entry.d ?? prev?.d ?? null,
        s: entry.s ?? prev?.s,
      };
      writeJournalSync(storage, pruneJournal(journal));
    } catch {
      // Never throw into a playback path over a backstop.
    }
    return;
  }
  nativeJournalUpdate((journal) => {
    const prev = journal[key];
    journal[key] = { ...entry, d: entry.d ?? prev?.d ?? null, s: entry.s ?? prev?.s };
    return pruneJournal(journal);
  });
}

/** The whole journal ({} when empty/unreadable). */
export async function readHistoryJournal(): Promise<HistoryJournal> {
  const storage = webStorage();
  if (storage) {
    try {
      return pruneJournal(parseJournal(storage.getItem(HISTORY_JOURNAL_KEY)));
    } catch {
      return {};
    }
  }
  try {
    return pruneJournal(parseJournal(await AsyncStorage.getItem(HISTORY_JOURNAL_KEY)));
  } catch {
    return {};
  }
}

/**
 * Drop keys whose values a durable write has covered. Called
 * only AFTER the covering write reports success — a failed
 * durable write leaves the journal intact as the backstop.
 */
export function consumeHistoryJournalKeys(keys: string[]): void {
  if (keys.length === 0) return;
  const storage = webStorage();
  if (storage) {
    try {
      const journal = parseJournal(storage.getItem(HISTORY_JOURNAL_KEY));
      let changed = false;
      for (const k of keys) {
        if (k in journal) {
          delete journal[k];
          changed = true;
        }
      }
      if (changed) writeJournalSync(storage, journal);
    } catch {
      // Best effort: a lingering entry re-merges the same
      // values on the next read (idempotent, max-based).
    }
    return;
  }
  nativeJournalUpdate((journal) => {
    for (const k of keys) delete journal[k];
    return journal;
  });
}

/** Drop one key (a removed history entry must not resurrect). */
export function dropHistoryJournalKey(key: string): void {
  consumeHistoryJournalKeys([key]);
}

/**
 * Consume exactly the journal entries in `snapshot` (key →
 * the entry as it was read before a durable write). An entry
 * is dropped only when the stored one still carries the same
 * timestamp — a NEWER stamp for the same key (a position
 * reported while the durable write was in flight) is never
 * eaten by the write that raced it.
 */
export function consumeHistoryJournalSnapshot(snapshot: HistoryJournal): void {
  const keys = Object.keys(snapshot);
  if (keys.length === 0) return;
  const matches = (current: HistoryJournal): HistoryJournal => {
    let changed = false;
    for (const k of keys) {
      if (current[k] && current[k].t === snapshot[k].t) {
        delete current[k];
        changed = true;
      }
    }
    return changed ? { ...current } : current;
  };
  const storage = webStorage();
  if (storage) {
    try {
      const journal = parseJournal(storage.getItem(HISTORY_JOURNAL_KEY));
      const next = matches({ ...journal });
      if (next !== journal) writeJournalSync(storage, next);
    } catch {
      // Best effort (a lingering entry re-merges idempotently).
    }
    return;
  }
  nativeJournalUpdate((journal) => matches({ ...journal }));
}

/** Clear the journal (the store's clear path). */
export function clearHistoryJournal(): void {
  const storage = webStorage();
  if (storage) {
    try {
      storage.removeItem(HISTORY_JOURNAL_KEY);
    } catch {
      // Best effort.
    }
    return;
  }
  nativeJournalUpdate(() => ({}));
}

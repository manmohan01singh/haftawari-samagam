/**
 * Device-local watch history for signed-out users (QA issue 78).
 *
 * Signed-in history lives in Supabase `watch_history` (owner-only via
 * RLS) and is untouched by this module. But a signed-out user who
 * watched recordings and then opened History met a bare "Sign in to
 * see your history" — the app had in fact remembered nothing at all.
 * This store keeps the last 50 opened recordings ON THIS DEVICE ONLY
 * (AsyncStorage; on web, localStorage under the app origin), so the
 * History screen and the Library shelf can honestly show "history on
 * this device" with a clear sign-in prompt beside it. Nothing here is
 * uploaded anywhere, and entries are snapshots of what was opened
 * (title/thumbnail as shown at the time) — real local data, never
 * fabricated rows.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchVideosMetadata, subscribeToMetadataUpdates } from '../../lib/youtube';
import { setItemWithQuotaRescue } from '../../lib/quotaPrune';
import { fetchVideoByRowId } from '../../lib/videos';

const STORAGE_KEY = 'hs.localHistory.v1';
const MAX_ENTRIES = 50;

export interface LocalHistoryEntry {
  youtubeVideoId: string;
  /** Supabase catalogue row id when the recording is an archive row. */
  videoRowId: string | null;
  /** The REAL channel that published the recording, captured at
   *  watch time (audit fix, 28 Nov 2026). Entries recorded before
   *  this field existed have none — the UI then shows no channel
   *  line rather than a wrong one. */
  channelTitle?: string | null;
  title: string;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  /** Where playback had reached when the position writer last
   *  ticked (SW v109, catalogue #53) — the History row's progress
   *  bar and "Left at m:ss" read it. Absent on entries recorded
   *  before this field existed, and on entries whose playback
   *  never reported a position; the UI then shows no bar rather
   *  than an invented one. SW v115: a re-record (a fresh viewing
   *  of the same recording) PRESERVES the stored position until
   *  the new viewing's writers overwrite it — the v114 re-check
   *  proved the old replace-and-drop wiped the position the
   *  Continue Watching rail was still showing from the live
   *  item, splitting the surfaces (rail had "Left at" + bar,
   *  /history and the shelf had neither). */
  lastPositionSeconds?: number | null;
  watchedAt: string; // ISO 8601
}

async function readAll(): Promise<LocalHistoryEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as LocalHistoryEntry[];
    if (!Array.isArray(parsed)) return [];
    // Normalise on read (history-recency fix, 29 Nov 2026): ONE
    // entry per recording — if stored data somehow holds the same
    // youtubeVideoId twice, the newest watchedAt wins — and the list
    // is strictly last-watched-first regardless of the order the
    // stored array was left in (older builds, interrupted writes).
    // Every consumer (History screen, Library shelf) therefore sees
    // YouTube's rule: the most recently watched recording is on top.
    const byId = new Map<string, LocalHistoryEntry>();
    for (const e of parsed) {
      if (!e || typeof e.youtubeVideoId !== 'string') continue;
      const prev = byId.get(e.youtubeVideoId);
      if (!prev || e.watchedAt > prev.watchedAt) byId.set(e.youtubeVideoId, e);
    }
    return [...byId.values()].sort((a, b) =>
      a.watchedAt < b.watchedAt ? 1 : a.watchedAt > b.watchedAt ? -1 : 0,
    );
  } catch {
    return [];
  }
}

async function writeAll(entries: LocalHistoryEntry[]): Promise<boolean> {
  // SW v119 (Item 1): the write goes through the quota rescue —
  // in an aged profile whose localStorage is full of re-fetchable
  // caches, a plain setItem throws QuotaExceededError exactly
  // when the value GROWS (a create) while same-size rewrites
  // (updates) still land: the four-round aged-profile asymmetry.
  // The rescue prunes the disposable caches and retries once.
  // Still reports failure so destructive callers (remove / clear)
  // can roll back their optimistic UI instead of pretending it
  // worked.
  return setItemWithQuotaRescue(STORAGE_KEY, JSON.stringify(entries));
}

// SW v121: every read-modify-write cycle on this store runs
// through ONE promise chain. The cycles are async (readAll →
// compute → writeAll, with the quota rescue's prune in between
// on a full store), so two cycles issued back-to-back could
// interleave — the second one's read happening before the
// first one's write landed — and whichever write landed LAST
// carried its cycle's older snapshot of every OTHER field it
// touched. Serializing the cycles makes local-history writes
// land in issue order: a later-issued write's snapshot is
// never older than an earlier-issued one's. (The healing
// fill's long network span stays OUTSIDE the chain — only its
// final fresh-read merge + write takes a link, below.)
let writeChain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Record (or move to the front) an opened recording. Fire-and-forget safe. */
async function recordLocalWatchImpl(entry: Omit<LocalHistoryEntry, 'watchedAt'>): Promise<void> {
  const entries = await readAll();
  // SW v115 (history convergence): a re-record restamps the
  // watch but must not ERASE the position/duration the previous
  // viewing stored — the position writers are update-only and
  // tick seconds later, so the replace-and-drop shape left a
  // window (permanent, when the new viewing's writers were
  // starved) where /history and the shelf showed the entry with
  // no "Left at" and no bar while the rail still showed both
  // from the live item. The stored values carry over until the
  // new viewing's writers land fresher ones.
  const existing = entries.find((e) => e.youtubeVideoId === entry.youtubeVideoId);
  const stamped: LocalHistoryEntry = {
    ...entry,
    // SW v119 (Item 1b): the DISPLAY fields get the same
    // preservation the v115 fix gave position/duration. A
    // re-record can arrive with a provisional snapshot — the
    // v116 bare-id Watch resolution carries title '' and no
    // thumbnail until the metadata lands — and stamping it over
    // a good stored entry blanked the card (the v117 re-check's
    // Baba Budha: white thumbnail, no title/channel after its
    // update, on every surface). A blank incoming field now
    // keeps the stored value; a real incoming value still wins.
    title:
      entry.title && entry.title.trim().length > 0
        ? entry.title
        : (existing?.title ?? entry.title),
    thumbnailUrl: entry.thumbnailUrl ?? existing?.thumbnailUrl ?? null,
    channelTitle: entry.channelTitle ?? existing?.channelTitle ?? null,
    durationSeconds: entry.durationSeconds ?? existing?.durationSeconds ?? null,
    lastPositionSeconds:
      entry.lastPositionSeconds ?? existing?.lastPositionSeconds ?? null,
    watchedAt: new Date().toISOString(),
  };
  const next = [
    stamped,
    ...entries.filter((e) => e.youtubeVideoId !== entry.youtubeVideoId),
  ].slice(0, MAX_ENTRIES);
  // Merge against a FRESH re-read just before writing: with the app
  // open in two tabs, a blind overwrite dropped whatever the other
  // tab recorded in between (seen live as history entries flickering
  // between visits). Entries that appeared meanwhile are kept;
  // youtubeVideoId is the key and the newest watchedAt wins.
  const fresh = await readAll();
  // SW v121: the merge picks the stamped entry wholesale (it owns
  // the newest watchedAt), so a position/duration the store gained
  // BETWEEN this call's first read and its merge — a position
  // writer landing mid-restamp — would be rolled back by the
  // stamped copy's older values. The stamped entry now takes the
  // FRESH store's position when it is further along, and the fresh
  // duration when the stamp still lacks one: a restamp moves an
  // entry to the top and refreshes its display fields; it never
  // moves its progress backwards.
  const freshExisting = fresh.find((e) => e.youtubeVideoId === entry.youtubeVideoId);
  if (
    freshExisting &&
    (freshExisting.lastPositionSeconds ?? -1) > (stamped.lastPositionSeconds ?? -1)
  ) {
    stamped.lastPositionSeconds = freshExisting.lastPositionSeconds;
  }
  if (stamped.durationSeconds == null && freshExisting?.durationSeconds != null) {
    stamped.durationSeconds = freshExisting.durationSeconds;
  }
  const byId = new Map<string, LocalHistoryEntry>();
  for (const e of [...next, ...fresh]) {
    const prev = byId.get(e.youtubeVideoId);
    if (!prev || e.watchedAt > prev.watchedAt) byId.set(e.youtubeVideoId, e);
  }
  const merged = [...byId.values()]
    .sort((a, b) => (a.watchedAt < b.watchedAt ? 1 : a.watchedAt > b.watchedAt ? -1 : 0))
    .slice(0, MAX_ENTRIES);
  await writeAll(merged);
}

export async function recordLocalWatch(
  entry: Omit<LocalHistoryEntry, 'watchedAt'>,
): Promise<void> {
  // SW v121: serialized with every other store mutation (see the
  // chain at writeAll) — this restamp's read→merge→write cycle can
  // no longer interleave with a position writer's cycle.
  return serialized(() => recordLocalWatchImpl(entry));
}

export async function fetchLocalHistory(): Promise<LocalHistoryEntry[]> {
  return readAll();
}

/**
 * Record the live playback position (and, once known, the real
 * duration) onto an EXISTING local entry (SW v109, #53).
 * PlaybackHost's position writer calls this every 5 s while a
 * recording plays. Update-only: it never creates an entry (the
 * 5 s history gate in the host owns creation) and never touches
 * watchedAt — re-stamping on every tick would keep re-ordering
 * History while the user is still watching. No-ops when the
 * entry is absent or nothing changed.
 */
async function updateLocalWatchProgressImpl(
  youtubeVideoId: string,
  positionSeconds: number,
  durationSeconds?: number | null,
): Promise<void> {
  const entries = await readAll();
  const idx = entries.findIndex((e) => e.youtubeVideoId === youtubeVideoId);
  if (idx < 0) return;
  const entry = entries[idx];
  const nextDuration = durationSeconds ?? entry.durationSeconds;
  if (entry.lastPositionSeconds === positionSeconds && entry.durationSeconds === nextDuration) {
    return;
  }
  entries[idx] = { ...entry, lastPositionSeconds: positionSeconds, durationSeconds: nextDuration };
  await writeAll(entries);
}

export async function updateLocalWatchProgress(
  youtubeVideoId: string,
  positionSeconds: number,
  durationSeconds?: number | null,
): Promise<void> {
  // SW v121: serialized (see the chain at writeAll).
  return serialized(() =>
    updateLocalWatchProgressImpl(youtubeVideoId, positionSeconds, durationSeconds),
  );
}

/**
 * Ensure a history record EXISTS for a watch, with its position
 * (SW v115, history convergence). PlaybackHost's exit flushes
 * call this for any item with ≥5 s of observed position: the
 * record gate's write is the normal creation path, but every
 * writer after it is update-only — when the gate's write was the
 * one link that failed in a live flow (the v114 re-check's
 * hosted "Tera Eko Naam": ~60 s watched, present in Continue
 * Watching only via the rail's docked-item synthesis, absent
 * from the shelf and /history entirely), nothing ever created
 * the record and the update-only flushes no-oped forever. An
 * existing entry keeps its watchedAt (this is the same viewing,
 * not a re-watch) and takes the fresher position/duration.
 */
async function ensureLocalWatchImpl(
  entry: Omit<LocalHistoryEntry, 'watchedAt'> & { lastPositionSeconds: number },
): Promise<void> {
  const entries = await readAll();
  const idx = entries.findIndex((e) => e.youtubeVideoId === entry.youtubeVideoId);
  if (idx < 0) {
    // The internal impl, NOT the public export: this function
    // already holds a link of the serialization chain, and
    // enqueueing again from inside would deadlock the chain.
    await recordLocalWatchImpl(entry);
    return;
  }
  const existing = entries[idx];
  const nextDuration = entry.durationSeconds ?? existing.durationSeconds;
  if (
    existing.lastPositionSeconds === entry.lastPositionSeconds &&
    existing.durationSeconds === nextDuration
  ) {
    return;
  }
  entries[idx] = {
    ...existing,
    lastPositionSeconds: entry.lastPositionSeconds,
    durationSeconds: nextDuration,
  };
  await writeAll(entries);
}

export async function ensureLocalWatch(
  entry: Omit<LocalHistoryEntry, 'watchedAt'> & { lastPositionSeconds: number },
): Promise<void> {
  // SW v121: serialized (see the chain at writeAll).
  return serialized(() => ensureLocalWatchImpl(entry));
}

/** Resolves true when the removal was actually persisted. */
export async function removeLocalHistoryEntry(youtubeVideoId: string): Promise<boolean> {
  // SW v121: serialized (see the chain at writeAll).
  return serialized(async () => {
    const entries = await readAll();
    return writeAll(entries.filter((e) => e.youtubeVideoId !== youtubeVideoId));
  });
}

/** Resolves true when the clear was actually persisted. */
export async function clearLocalHistory(): Promise<boolean> {
  // SW v121: serialized (see the chain at writeAll).
  return serialized(() => writeAll([]));
}

/**
 * Fill missing durations from the metadata funnel (SW v112,
 * catalogue #53 remainder) for entries that carry a position —
 * without a duration their progress bar can never render, which
 * is exactly what the TV Test re-check found on the guest shelf
 * and rail. The fill is PERSISTED (writeAll) so it is asked for
 * at most once per entry; failures keep the entries untouched.
 *
 * SW v119 (Item 1b): the same fill now also HEALS blanked display
 * fields. Entries written before the recordLocalWatch
 * preservation fix could be stamped by a provisional snapshot
 * (title '', thumbnail null) — the card rendered white/empty on
 * every surface and nothing ever repaired it. A YouTube-keyed
 * entry with a blank title (or no thumbnail) takes the real
 * values from the same batched metadata fetch; a hosted entry
 * takes them from its catalogue row. Only BLANK fields are
 * filled — a stored real value is never overwritten here.
 */
function isHostedKey(youtubeVideoId: string): boolean {
  return youtubeVideoId.startsWith('hosted:');
}

function needsDisplayFill(e: LocalHistoryEntry): boolean {
  return !e.title || e.title.trim().length === 0 || e.thumbnailUrl == null;
}

export async function fillLocalEntryGaps(
  entries: LocalHistoryEntry[],
): Promise<LocalHistoryEntry[]> {
  const ytIds = [
    ...new Set(
      entries
        .filter(
          (e) =>
            !isHostedKey(e.youtubeVideoId) &&
            ((e.durationSeconds == null && (e.lastPositionSeconds ?? 0) > 0) ||
              needsDisplayFill(e)),
        )
        .map((e) => e.youtubeVideoId),
    ),
  ];
  const metas =
    ytIds.length > 0 ? await fetchVideosMetadata(ytIds).catch(() => []) : [];
  const metaById = new Map(metas.map((m) => [m.youtubeVideoId, m] as const));

  const hostedBlank = entries.filter(
    (e) => isHostedKey(e.youtubeVideoId) && needsDisplayFill(e) && e.videoRowId,
  );
  const rowByKey = new Map<string, Awaited<ReturnType<typeof fetchVideoByRowId>>>();
  for (const e of hostedBlank) {
    const row = await fetchVideoByRowId(e.videoRowId as string).catch(() => null);
    if (row) rowByKey.set(e.youtubeVideoId, row);
  }

  if (metaById.size === 0 && rowByKey.size === 0) return entries;
  let changed = false;
  const filled = entries.map((e) => {
    let next = e;
    const meta = metaById.get(e.youtubeVideoId);
    if (meta) {
      const patch: Partial<LocalHistoryEntry> = {};
      if (next.durationSeconds == null && meta.durationSeconds != null) {
        patch.durationSeconds = meta.durationSeconds;
      }
      if ((!next.title || next.title.trim().length === 0) && meta.title) {
        patch.title = meta.title;
      }
      if (next.thumbnailUrl == null && meta.thumbnailUrl) {
        patch.thumbnailUrl = meta.thumbnailUrl;
      }
      if (next.channelTitle == null && meta.channelTitle) {
        patch.channelTitle = meta.channelTitle;
      }
      if (Object.keys(patch).length > 0) next = { ...next, ...patch };
    }
    const row = rowByKey.get(e.youtubeVideoId);
    if (row) {
      const patch: Partial<LocalHistoryEntry> = {};
      if ((!next.title || next.title.trim().length === 0) && row.title) {
        patch.title = row.title;
      }
      if (next.thumbnailUrl == null) {
        patch.thumbnailUrl =
          row.thumbnail_url ??
          (row.youtube_video_id
            ? `https://i.ytimg.com/vi/${row.youtube_video_id}/mqdefault.jpg`
            : null);
      }
      if (next.durationSeconds == null && row.duration_seconds != null) {
        patch.durationSeconds = row.duration_seconds;
      }
      if (Object.keys(patch).length > 0) next = { ...next, ...patch };
    }
    if (next !== e) changed = true;
    return next;
  });
  if (!changed) return entries;
  // SW v120 (resumed-progress rollback): the array above is a
  // STALE snapshot by construction — it was read before the
  // awaited fetches (one batched metadata call; one Supabase
  // round-trip per hosted gap entry, sequentially), and the
  // playback writers keep advancing positions the whole time.
  // Writing the snapshot back wholesale rolled a resumed
  // video's stored position back to wherever it stood when the
  // fill read (TV Test re-check of v119: resumed at 3:29,
  // watched to 4:04, X-close persisted 3:31 — this fill's
  // early snapshot landed last; fresh from-0 watches, whose
  // fills read late or not at all, saved correctly). It could
  // even resurrect an entry deleted during the span. The fill
  // therefore merges onto a FRESH read at write time: it owns
  // ONLY the fields it fills (blank display fields, missing
  // durations) — lastPositionSeconds and watchedAt always come
  // from the current store, entries deleted meanwhile stay
  // deleted, and entries created meanwhile pass through.
  // SW v121: the fresh-read merge + write runs as one link of
  // the serialization chain (the fetch span above stays
  // outside it) — a position write issued after this fill's
  // merge now lands after it, never interleaved inside it.
  return serialized(async () => {
    const now = await readAll();
    if (now.length === 0) {
      // A suspicious empty read (transient storage error) must
      // never turn the fill into a wipe — leave the store alone.
      return entries;
    }
    const filledById = new Map(filled.map((e) => [e.youtubeVideoId, e]));
    const merged = now.map((cur) => {
      const f = filledById.get(cur.youtubeVideoId);
      if (!f) return cur;
      return {
        ...cur,
        title: cur.title && cur.title.trim().length > 0 ? cur.title : f.title,
        thumbnailUrl: cur.thumbnailUrl ?? f.thumbnailUrl,
        channelTitle: cur.channelTitle ?? f.channelTitle,
        durationSeconds: cur.durationSeconds ?? f.durationSeconds,
      };
    });
    await writeAll(merged).catch(() => undefined);
    return merged;
  });
}

/** Hook form for screens: reload() refetches from storage (call on focus). */
export function useLocalHistory(): {
  entries: LocalHistoryEntry[];
  loading: boolean;
  refreshing: boolean;
  reload: () => void;
  refresh: () => void;
  setEntries: (next: LocalHistoryEntry[]) => void;
} {
  const [entries, setEntries] = useState<LocalHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const reload = useCallback(() => {
    void readAll()
      .then(fillLocalEntryGaps)
      .then(setEntries)
      .finally(() => setLoading(false));
  }, []);

  const refresh = useCallback(() => {
    setRefreshing(true);
    void readAll()
      .then(fillLocalEntryGaps)
      .then(setEntries)
      .finally(() => {
        setLoading(false);
        setRefreshing(false);
      });
  }, []);

  useEffect(() => {
    const t = setTimeout(reload, 0);
    return () => clearTimeout(t);
  }, [reload]);

  // SW v113 (#53a): the duration fill above used to run ONLY on
  // reload/refresh. When its one batched fetch landed nothing
  // (quota, a dropped request), the entries kept their position
  // but no duration — the /history page showed "Left at" with no
  // progress bar while the Library shelf, visited later, showed
  // both. Now, whenever the shared metadata funnel lands fresher
  // copies, entries that still miss a duration re-run the fill
  // (the funnel serves those ids from cache, so the retry is
  // free) and repaint. The fill persists its result, so once an
  // entry has a duration this goes quiet on its own.
  const entriesRef = useRef(entries);
  useEffect(() => {
    entriesRef.current = entries;
  }, [entries]);
  useEffect(() => {
    const off = subscribeToMetadataUpdates(() => {
      const current = entriesRef.current;
      // SW v119: blanked display fields (Item 1b healing) re-run
      // the fill on funnel landings too, not only missing
      // durations — the metadata that heals them arrives through
      // the same funnel.
      const needsFill = current.some(
        (e) =>
          needsDisplayFill(e) ||
          (e.durationSeconds == null &&
            (e.lastPositionSeconds ?? 0) > 0 &&
            !e.youtubeVideoId.startsWith('hosted:')),
      );
      if (!needsFill) return;
      void readAll()
        .then(fillLocalEntryGaps)
        .then((next) => {
          // Only repaint when a fill actually landed —
          // otherwise every funnel landing would churn the list.
          const landed = next.some((e, i) => {
            const before = current[i];
            if (!before) return false;
            return (
              (e.durationSeconds != null && before.durationSeconds == null) ||
              (e.title && (!before.title || before.title.trim().length === 0)) ||
              (e.thumbnailUrl != null && before.thumbnailUrl == null)
            );
          });
          if (landed) setEntries(next);
        })
        .catch(() => undefined);
    });
    return off;
  }, []);

  return { entries, loading, refreshing, reload, refresh, setEntries };
}

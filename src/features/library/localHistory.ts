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
import {
  clearHistoryJournal,
  consumeHistoryJournalSnapshot,
  dropHistoryJournalKey,
  readHistoryJournal,
  type HistoryJournal,
} from './historyJournal';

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

/**
 * Merge the close-time journal (history round 3 — see
 * historyJournal.ts) into a store snapshot: an existing entry
 * takes the journal's position when it is further along (and
 * its duration when the store still lacks one); a missing
 * entry is created from the journal ONLY when the journal
 * carries a create snapshot at the funnel's ≥5 s threshold.
 * Returns the keys this merge covers — a durable write of the
 * merged array consumes exactly those journal entries (by
 * snapshot, so a stamp that landed during the write is never
 * eaten). Pure: the input array is not mutated.
 */
function applyJournalToEntries(
  entries: LocalHistoryEntry[],
  journal: HistoryJournal,
): { entries: LocalHistoryEntry[]; changed: boolean; consumedKeys: string[] } {
  const keys = Object.keys(journal);
  if (keys.length === 0) return { entries, changed: false, consumedKeys: [] };
  let next = entries;
  let changed = false;
  const consumedKeys: string[] = [];
  const ensureCopy = () => {
    if (next === entries) next = [...entries];
  };
  for (const key of keys) {
    const j = journal[key];
    if (!j || typeof j.p !== 'number') continue;
    const idx = next.findIndex((e) => e.youtubeVideoId === key);
    if (idx >= 0) {
      const cur = next[idx];
      const raisedPosition = Math.max(cur.lastPositionSeconds ?? -1, j.p);
      const raisedDuration = cur.durationSeconds ?? j.d;
      if (
        raisedPosition !== (cur.lastPositionSeconds ?? -1) ||
        raisedDuration !== cur.durationSeconds
      ) {
        ensureCopy();
        next[idx] = {
          ...cur,
          lastPositionSeconds: raisedPosition < 0 ? cur.lastPositionSeconds ?? null : raisedPosition,
          durationSeconds: raisedDuration,
        };
        changed = true;
      }
      consumedKeys.push(key);
    } else if (j.s && j.p >= 5) {
      ensureCopy();
      next = [
        {
          youtubeVideoId: key,
          videoRowId: j.s.videoRowId,
          channelTitle: j.s.channelTitle,
          title: j.s.title,
          thumbnailUrl: j.s.thumbnailUrl,
          durationSeconds: j.d,
          lastPositionSeconds: j.p,
          watchedAt: new Date(j.t).toISOString(),
        },
        ...next,
      ]
        .sort((a, b) => (a.watchedAt < b.watchedAt ? 1 : a.watchedAt > b.watchedAt ? -1 : 0))
        .slice(0, MAX_ENTRIES);
      changed = true;
      consumedKeys.push(key);
    }
  }
  return { entries: next, changed, consumedKeys };
}

function journalSnapshotFor(
  journal: HistoryJournal,
  keys: string[],
): HistoryJournal {
  const snapshot: HistoryJournal = {};
  for (const k of keys) {
    if (journal[k]) snapshot[k] = journal[k];
  }
  return snapshot;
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
  // The stamped-entry construction (SW v115 convergence +
  // SW v119 Item 1b display preservation) lives in
  // buildStampedEntry, shared with the position drain's
  // ensure-create so the two create paths can never diverge.
  const stamped: LocalHistoryEntry = buildStampedEntry(entries, entry);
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
  let merged = [...byId.values()]
    .sort((a, b) => (a.watchedAt < b.watchedAt ? 1 : a.watchedAt > b.watchedAt ? -1 : 0))
    .slice(0, MAX_ENTRIES);
  // History round 3: the journal may hold a position for this
  // entry that never reached the store (a teardown-survived
  // stamp) — a restamp must not stamp over it with less.
  const journal = await readHistoryJournal();
  const raised = applyJournalToEntries(merged, journal);
  if (raised.consumedKeys.includes(entry.youtubeVideoId)) {
    merged = raised.entries;
  }
  const ok = await writeAll(merged);
  if (ok && raised.consumedKeys.includes(entry.youtubeVideoId)) {
    consumeHistoryJournalSnapshot(
      journalSnapshotFor(journal, [entry.youtubeVideoId]),
    );
  }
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
  const entries = await readAll();
  // History round 3: fold the close-time journal in. A stamp
  // that survived a teardown (or a stretch of failed durable
  // writes) surfaces here even before it is durable, and a
  // fire-and-forget merge then lands it in the store and
  // consumes the journal entries it covered. The merge is
  // deliberately NOT awaited: a slow or dead storage layer
  // must never hang every surface's history read.
  const journal = await readHistoryJournal();
  const merged = applyJournalToEntries(entries, journal);
  if (!merged.changed) return entries;
  const snapshot = journalSnapshotFor(journal, merged.consumedKeys);
  void serialized(async () => {
    const now = await readAll();
    const again = applyJournalToEntries(now, journal);
    if (!again.changed) {
      consumeHistoryJournalSnapshot(snapshot);
      return;
    }
    const ok = await writeAll(again.entries);
    if (ok) consumeHistoryJournalSnapshot(snapshot);
  }).catch(() => undefined);
  return merged.entries;
}

/**
 * Position writes — COALESCED (history round 3).
 *
 * Through v121 every position tick and every exit flush took
 * its own link of the serialization chain: one read-modify-
 * write per call, each potentially paying the quota rescue's
 * prune on a full store. A 48 s watch enqueues a dozen links,
 * and the close flush — the write that matters most — queues
 * behind all of them; a page whose final moments are cut
 * short (renderer frozen/killed at teardown) loses every
 * link still queued, which is exactly the v121 re-check's
 * flow 1 (watched to ≈1:25, persisted 0:40 — an early tick).
 *
 * Position writes now merge into a pending map (latest report
 * per key wins — the same order the chain imposed) and ONE
 * drain link applies the whole batch in a single
 * read-modify-write. The backlog behind a close flush is
 * therefore never more than the one drain already running
 * plus this one. A drain whose write FAILS restores its
 * batch to the pending map (a failed write is never treated
 * as persisted) and retries with a bounded backoff; whatever
 * still cannot land is held by the close-time journal
 * (historyJournal.ts) and reconciled on read.
 *
 * The exported functions keep their exact contracts:
 * updateLocalWatchProgress stays update-only (never creates,
 * never touches watchedAt); ensureLocalWatch creates with
 * the caller's snapshot when the entry is missing. Both
 * resolve once the batch carrying the write has been
 * ATTEMPTED (success or failure) — callers are fire-and-
 * forget flushes and ticks; durability failure is signalled
 * by retention + the journal, never by a rejection in a
 * playback path.
 */
interface PendingPositionWrite {
  position: number;
  duration?: number | null;
  /** Full ensure snapshot when the write may create the record. */
  ensureEntry?: Omit<LocalHistoryEntry, 'watchedAt'> & { lastPositionSeconds: number };
  waiters: (() => void)[];
}

const pendingPositionWrites = new Map<string, PendingPositionWrite>();
let positionDrainActive = false;
let positionDrainFailures = 0;
let positionRetryTimer: ReturnType<typeof setTimeout> | null = null;

function queuePositionWrite(
  key: string,
  update: {
    position: number;
    duration?: number | null;
    ensureEntry?: PendingPositionWrite['ensureEntry'];
  },
): Promise<void> {
  return new Promise((resolve) => {
    const prev = pendingPositionWrites.get(key);
    pendingPositionWrites.set(key, {
      position: update.position,
      duration: update.duration !== undefined ? update.duration : prev?.duration,
      // An ensure snapshot, once offered, is kept: a later
      // update-only tick must not strip the create path.
      ensureEntry: update.ensureEntry ?? prev?.ensureEntry,
      waiters: [...(prev?.waiters ?? []), resolve],
    });
    pumpPositionWrites();
  });
}

function pumpPositionWrites(): void {
  if (positionDrainActive || pendingPositionWrites.size === 0) return;
  positionDrainActive = true;
  void serialized(drainPositionWrites).then(
    (ok) => onPositionDrainSettled(ok),
    () => onPositionDrainSettled(false),
  );
}

function onPositionDrainSettled(ok: boolean): void {
  positionDrainActive = false;
  if (pendingPositionWrites.size === 0) {
    positionDrainFailures = 0;
    return;
  }
  if (ok) {
    positionDrainFailures = 0;
    pumpPositionWrites();
    return;
  }
  positionDrainFailures += 1;
  if (positionDrainFailures > 5 || positionRetryTimer) {
    // Leave the batch pending (the journal backstops it); the
    // next funnel call re-pumps. Never spin on a dead store.
    return;
  }
  positionRetryTimer = setTimeout(() => {
    positionRetryTimer = null;
    pumpPositionWrites();
  }, 1500);
}

/** The stamped-entry construction of recordLocalWatchImpl,
 *  shared with the drain's ensure-create: display fields and
 *  progress are preserved over blank/stale incoming values. */
function buildStampedEntry(
  entries: LocalHistoryEntry[],
  entry: Omit<LocalHistoryEntry, 'watchedAt'>,
): LocalHistoryEntry {
  const existing = entries.find((e) => e.youtubeVideoId === entry.youtubeVideoId);
  return {
    ...entry,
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
}

async function drainPositionWrites(): Promise<boolean> {
  const batch = new Map(pendingPositionWrites);
  pendingPositionWrites.clear();
  const waiters = [...batch.values()].flatMap((u) => u.waiters);
  try {
    let entries = await readAll();
    // Reconcile the journal opportunistically: a stamp that
    // survived a teardown is folded in here too, and consumed
    // below when this write lands.
    const journal = await readHistoryJournal();
    const merged = applyJournalToEntries(entries, journal);
    entries = merged.entries;
    let changed = merged.changed;
    for (const [key, u] of batch) {
      const idx = entries.findIndex((e) => e.youtubeVideoId === key);
      if (idx < 0) {
        if (u.ensureEntry) {
          const stamped = buildStampedEntry(entries, {
            ...u.ensureEntry,
            durationSeconds: u.duration ?? u.ensureEntry.durationSeconds,
            lastPositionSeconds: u.position,
          });
          entries = [
            stamped,
            ...entries.filter((e) => e.youtubeVideoId !== key),
          ].slice(0, MAX_ENTRIES);
          changed = true;
        }
        continue;
      }
      const existing = entries[idx];
      const nextDuration = u.duration ?? existing.durationSeconds;
      if (
        existing.lastPositionSeconds !== u.position ||
        existing.durationSeconds !== nextDuration
      ) {
        entries[idx] = {
          ...existing,
          lastPositionSeconds: u.position,
          durationSeconds: nextDuration,
        };
        changed = true;
      }
    }
    if (!changed) {
      consumeCoveredJournal(batch, entries, journal, merged.consumedKeys);
      return true;
    }
    const ok = await writeAll(entries);
    if (!ok) {
      // A failed write is never treated as persisted: the
      // batch goes back to the pending map (newer arrivals
      // meanwhile keep their newer values) for the retry.
      for (const [key, u] of batch) {
        if (!pendingPositionWrites.has(key)) {
          pendingPositionWrites.set(key, { ...u, waiters: [] });
        }
      }
      return false;
    }
    consumeCoveredJournal(batch, entries, journal, merged.consumedKeys);
    return true;
  } catch {
    for (const [key, u] of batch) {
      if (!pendingPositionWrites.has(key)) {
        pendingPositionWrites.set(key, { ...u, waiters: [] });
      }
    }
    return false;
  } finally {
    for (const w of waiters) w();
  }
}

/** Consume the journal entries a landed write covers: the
 *  ones the journal merge folded in (by snapshot) and any
 *  batch key whose journaled position the store now meets. */
function consumeCoveredJournal(
  batch: Map<string, PendingPositionWrite>,
  entries: LocalHistoryEntry[],
  journal: HistoryJournal,
  mergedConsumedKeys: string[],
): void {
  const snapshot = journalSnapshotFor(journal, mergedConsumedKeys);
  for (const key of batch.keys()) {
    const j = journal[key];
    if (!j || snapshot[key]) continue;
    const stored = entries.find((e) => e.youtubeVideoId === key);
    if (stored && (stored.lastPositionSeconds ?? -1) >= j.p) {
      snapshot[key] = j;
    }
  }
  consumeHistoryJournalSnapshot(snapshot);
}

/**
 * Record the live playback position (and, once known, the real
 * duration) onto an EXISTING local entry (SW v109, #53).
 * PlaybackHost's position writer calls this every 5 s while a
 * recording plays. Update-only: it never creates an entry (the
 * 5 s history gate in the host owns creation) and never touches
 * watchedAt — re-stamping on every tick would keep re-ordering
 * History while the user is still watching. No-ops when the
 * entry is absent or nothing changed. (History round 3: the
 * write itself is coalesced — see the note above.)
 */
export async function updateLocalWatchProgress(
  youtubeVideoId: string,
  positionSeconds: number,
  durationSeconds?: number | null,
): Promise<void> {
  return queuePositionWrite(youtubeVideoId, {
    position: positionSeconds,
    duration: durationSeconds,
  });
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
export async function ensureLocalWatch(
  entry: Omit<LocalHistoryEntry, 'watchedAt'> & { lastPositionSeconds: number },
): Promise<void> {
  // History round 3: coalesced with every other position
  // write (see the drain above). The drain applies the
  // ensure's exact semantics at batch time: an existing entry
  // keeps its watchedAt and takes the fresher
  // position/duration; a missing one is created through
  // buildStampedEntry, the same construction recordLocalWatch
  // uses.
  return queuePositionWrite(entry.youtubeVideoId, {
    position: entry.lastPositionSeconds,
    duration: entry.durationSeconds,
    ensureEntry: entry,
  });
}

/** Resolves true when the removal was actually persisted. */
export async function removeLocalHistoryEntry(youtubeVideoId: string): Promise<boolean> {
  // History round 3: a journal stamp for the removed entry
  // must not resurrect it at the next reconcile.
  dropHistoryJournalKey(youtubeVideoId);
  // SW v121: serialized (see the chain at writeAll).
  return serialized(async () => {
    const entries = await readAll();
    return writeAll(entries.filter((e) => e.youtubeVideoId !== youtubeVideoId));
  });
}

/** Resolves true when the clear was actually persisted. */
export async function clearLocalHistory(): Promise<boolean> {
  clearHistoryJournal();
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

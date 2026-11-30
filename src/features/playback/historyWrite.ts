import {
  ensureLocalWatch,
  recordLocalWatch,
  updateLocalWatchProgress,
} from '../library/localHistory';
import {
  ensureWatchHistory,
  recordWatchHistory,
  updateWatchHistoryPosition,
} from '../../lib/videos';
import type { PlaybackItem } from './playbackStore';

/**
 * SW v116 (Item 1): the ONE set of history-write entry points
 * every playback path uses — the gate (interval observer AND the
 * event-driven player-time feed), the position writers, and
 * every exit flush in PlaybackHost.
 *
 * Why this module exists: through v115 the CREATE of a history
 * record lived only in the history gate and in ensure-on-flush
 * paths keyed to observed state, while the position writers —
 * the writes that demonstrably land live (the v115 re-check
 * watched pre-existing entries update 0:39 → 2:04) — were
 * update-only: a first-time watch had no record to update, so
 * nothing ever appeared on the rail, the shelf or /history.
 * These helpers make every writer and every flush ensure-create
 * with the item's own snapshot once the watch passes the record
 * threshold, so creation no longer depends on any single
 * observer, effect or timer surviving.
 */

/** The local-history key for an item: the YouTube id, else the
 *  `hosted:<rowId>` sentinel the readers (Library rail, /you
 *  shelf, /history) key hosted entries by. */
export function historyLocalKeyFor(item: PlaybackItem): string | null {
  if (item.youtubeVideoId) return item.youtubeVideoId;
  if (item.kind === 'hosted' && item.videoRowId) return `hosted:${item.videoRowId}`;
  return null;
}

/** True when the item carries a displayable title. A provisional
 *  bare-id snapshot (SW v116's Watch resolution seed) has none
 *  until the metadata converges — recording it would manufacture
 *  the blank card of the v117 re-check's Item 1b, and (SW v119)
 *  no create path may stamp a snapshot that cannot be displayed.
 *  The record is deferred, never lost: PlaybackHost's open effect
 *  re-fires when the title lands, and recordLocalWatch preserves
 *  stored display fields over blank incoming ones regardless. */
export function itemHasDisplayTitle(item: PlaybackItem): boolean {
  return typeof item.title === 'string' && item.title.trim().length > 0;
}

/** The gate's record: a fresh viewing of the item starts (or
 *  restamps) its history record. The stores restamp in place —
 *  one entry per recording, most recent first. */
export async function recordHistoryForItem(
  item: PlaybackItem,
  userId: string | null,
): Promise<void> {
  const key = historyLocalKeyFor(item);
  if (!key) return;
  // SW v119: an untitled provisional snapshot does not create or
  // restamp the LOCAL record (see itemHasDisplayTitle). The
  // account record below stores no title, so it proceeds.
  if (itemHasDisplayTitle(item)) {
    await recordLocalWatch({
      youtubeVideoId: key,
      videoRowId: item.videoRowId ?? null,
      channelTitle: item.channelLine || null,
      title: item.title,
      thumbnailUrl: item.thumbnailUrl,
      durationSeconds: null,
    }).catch(() => undefined);
  }
  if (userId && item.videoRowId) {
    await recordWatchHistory(userId, item.videoRowId, item.channelLine || null).catch(
      () => undefined,
    );
  }
}

/**
 * Progress write with create semantics: at or past the 5 s
 * record threshold the record is ENSURED (created with the
 * item's snapshot when missing, position-updated when present);
 * below it, the write stays update-only so a stray 2 s blip
 * never manufactures an entry. A LIVE session's offset is not a
 * history position — live items return immediately (the
 * session-progress store owns them; a completed session's
 * writers pass sessionLive=false items here).
 */
export async function writeHistoryProgressForItem(
  item: PlaybackItem,
  wholeSeconds: number,
  userId: string | null,
  durationSeconds?: number | null,
): Promise<void> {
  if (item.sessionLive) return;
  const key = historyLocalKeyFor(item);
  if (!key) return;
  const whole = Math.max(0, Math.floor(wholeSeconds));
  if (whole >= 5) {
    // SW v119: the ensure-CREATE half needs a displayable
    // snapshot — an untitled provisional item must not
    // manufacture a blank local entry (Item 1b). Untitled items
    // stay update-only locally (a no-op without a record; the
    // record lands when the title converges via the open path);
    // the account ensure stores no title and proceeds either way.
    if (itemHasDisplayTitle(item)) {
      await ensureLocalWatch({
        youtubeVideoId: key,
        videoRowId: item.videoRowId ?? null,
        channelTitle: item.channelLine || null,
        title: item.title,
        thumbnailUrl: item.thumbnailUrl,
        durationSeconds: durationSeconds ?? null,
        lastPositionSeconds: whole,
      }).catch(() => undefined);
    } else {
      await updateLocalWatchProgress(key, whole, durationSeconds ?? undefined).catch(
        () => undefined,
      );
    }
    if (userId && item.videoRowId) {
      await ensureWatchHistory(userId, item.videoRowId, item.channelLine || null, whole).catch(
        () => undefined,
      );
    }
    return;
  }
  await updateLocalWatchProgress(key, whole, durationSeconds ?? undefined).catch(
    () => undefined,
  );
  if (userId && item.videoRowId) {
    await updateWatchHistoryPosition(userId, item.videoRowId, whole).catch(() => undefined);
  }
}

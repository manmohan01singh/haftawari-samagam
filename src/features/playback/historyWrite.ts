import {
  ensureLocalWatch,
  recordLocalWatch,
  updateLocalWatchProgress,
} from '../library/localHistory';
import { journalHistoryPosition } from '../library/historyJournal';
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
  // SW v121 (resumed-progress, third act): the RESUME FLOOR. An
  // item opened with a deliberate resume point (startSeconds —
  // History / rail "Left at") can never legitimately BE below
  // that point in this viewing: the player is seeked there at
  // ready, and every position source that reports less is
  // reading a DIFFERENT, not-yet-seeked instance — a rescue
  // player whose own seek never landed in a slow environment
  // (its clock sits at ~0 while it buffers), or a remounted
  // host instance in the window before its re-seek applies.
  // The TV Test re-check of v120 watched exactly those values
  // (a ~0:01 hand-back flush, a ~0:06 close) overwrite a
  // 3:31 resume point the real player had advanced to ~4:06:
  // every writer funnels through here, so a below-floor write
  // is dropped at the funnel, whichever caller produced it and
  // whenever it lands. (A deliberate in-player seek BELOW the
  // resume point is the accepted trade: its positions are
  // likewise not recorded until playback passes the floor
  // again — the stored resume point is worth more than that
  // one viewing's rewind, and the next open resumes from it.)
  if ((item.startSeconds ?? 0) > 1 && whole < (item.startSeconds as number) - 2) {
    return;
  }
  // History round 3 (the flaky durable close-save): stamp the
  // close-time journal SYNCHRONOUSLY, before any async store
  // write. Every writer and every exit flush (interval ticks,
  // pause edge, transition flush, the close wrapper, pagehide)
  // funnels through here, so the journal is never staler than
  // the last funnel call the page lived to make — a renderer
  // frozen or killed at teardown takes the async chain with
  // it, but this stamp already landed inside the caller's own
  // task. The snapshot rides along only on the ensure path
  // (≥5 s with a displayable title), mirroring exactly which
  // writes may create the local record; below it the stamp is
  // position-only and can only raise an existing record.
  journalHistoryPosition(
    key,
    whole,
    durationSeconds ?? null,
    whole >= 5 && itemHasDisplayTitle(item)
      ? {
          title: item.title,
          thumbnailUrl: item.thumbnailUrl,
          channelTitle: item.channelLine || null,
          videoRowId: item.videoRowId ?? null,
        }
      : undefined,
  );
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

/**
 * Completed-session resume positions (TV-test catalogue #31,
 * 30 Nov 2026).
 *
 * PlaybackHost's position writer (SW v109) deliberately keeps
 * SESSION items out of the watch-history positions — a session is
 * group playback, not a library recording — so a completed session
 * opened fresh from a card had no honest position to resume from
 * and always started at 0:01, even when the same viewer had
 * watched half of it in the mini player earlier.
 *
 * This store is that missing, honest source: SessionWatchScreen
 * writes the position its own player actually reported (the
 * bridge's playerTimeRef) while a COMPLETED session plays, and
 * reads it back on a fresh open. Device-local only (AsyncStorage;
 * on web, localStorage under the app origin), keyed by sessionId,
 * one small record per session. Nothing is uploaded, nothing is
 * estimated — a session with no record, or a record that is not
 * meaningfully inside the recording, opens at 0 exactly as
 * before.
 *
 * LIVE sessions never touch this store: a now-playing session
 * joins at the derived live offset, and a stored replay position
 * must never pull a live join backwards.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY_PREFIX = 'haftawari.sessionProgress.v1.';

export interface SessionProgress {
  /** Seconds into the recording the viewer had reached. */
  seconds: number;
  /** Wall-clock time of the write (ms since epoch). */
  updatedAt: number;
}

/**
 * Read the stored position for one session. Null when there is no
 * record or the record is not a well-formed {seconds, updatedAt}
 * pair — a corrupt entry reads as "never watched", never as a
 * guessed position.
 */
export async function readSessionProgress(
  sessionId: string,
): Promise<SessionProgress | null> {
  try {
    const raw = await AsyncStorage.getItem(KEY_PREFIX + sessionId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SessionProgress> | null;
    if (
      !parsed ||
      typeof parsed.seconds !== 'number' ||
      !Number.isFinite(parsed.seconds) ||
      parsed.seconds < 0 ||
      typeof parsed.updatedAt !== 'number' ||
      !Number.isFinite(parsed.updatedAt)
    ) {
      return null;
    }
    return { seconds: parsed.seconds, updatedAt: parsed.updatedAt };
  } catch {
    return null;
  }
}

/**
 * Store the position a completed session's player actually
 * reported. Non-positive or non-finite values are dropped: 0 is
 * the fresh-open default anyway, and a broken report must never
 * become a stored "position".
 */
export async function writeSessionProgress(
  sessionId: string,
  seconds: number,
): Promise<void> {
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  try {
    const record: SessionProgress = { seconds, updatedAt: Date.now() };
    await AsyncStorage.setItem(KEY_PREFIX + sessionId, JSON.stringify(record));
  } catch {
    // Best-effort: a failed write only means the next fresh open
    // starts at 0, exactly the pre-#31 behaviour.
  }
}

/**
 * The resume gate (catalogue #31): a stored position is worth
 * resuming only when it sits meaningfully INSIDE the recording —
 * more than 10 s in (a stray open is not a viewing) and, when the
 * duration is known, more than 10 s short of the end (a session
 * watched to its end starts over at 0 next time, like YouTube).
 * With the duration unknown the upper bound cannot be checked;
 * the player's own end handling covers that case.
 */
export function isResumableSessionPosition(
  seconds: number | null | undefined,
  durationSeconds: number | null | undefined,
): boolean {
  if (seconds == null || !Number.isFinite(seconds)) return false;
  if (seconds <= 10) return false;
  if (durationSeconds != null && Number.isFinite(durationSeconds)) {
    if (seconds >= durationSeconds - 10) return false;
  }
  return true;
}

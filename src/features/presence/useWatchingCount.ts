import { useEffect, useState } from 'react';
import { isSupabaseConfigured } from '../../lib/supabase';
import { leavePresence, observePresence, type PresenceHandle } from './presenceService';

/**
 * The REAL watching count for a session, for surfaces that display
 * it without joining (Home live cards, Sessions-list live cards).
 *
 * Returns null until the first presence sync — the caller renders
 * its ordinary label meanwhile, exactly as the session page keeps
 * its count hidden until the first snapshot. Once known, the number
 * is the real flattened presence count, 0 included — never cached
 * across sessions (the snapshot is keyed by sessionId, so a card
 * recycled for a different session shows null again, never the
 * previous session's number) and never padded by the observer
 * itself (observePresence does not track).
 *
 * `keyHint` — the local viewer's own userId when signed in; forwarded
 * to observePresence so a later real join reuses the same channel.
 */
export function useWatchingCount(
  sessionId: string | null,
  keyHint?: string | null,
): number | null {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; count: number } | null>(null);

  useEffect(() => {
    if (!sessionId || !isSupabaseConfigured) return;
    const observedId = sessionId;
    const handle: PresenceHandle = observePresence(
      observedId,
      (count) => setSnapshot({ sessionId: observedId, count }),
      keyHint ?? null,
    );
    return () => {
      void leavePresence(handle);
    };
  }, [sessionId, keyHint]);

  return snapshot && snapshot.sessionId === sessionId ? snapshot.count : null;
}

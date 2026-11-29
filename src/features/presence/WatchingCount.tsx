import React, { useEffect, useState } from 'react';
import { Text, type StyleProp, type TextStyle } from 'react-native';
import { formatStartedAgo } from '../sessions/format';
import { useWatchingCount } from './useWatchingCount';

interface LiveWatchingMetaTextProps {
  sessionId: string;
  /** Local viewer's userId when signed in — see useWatchingCount. */
  presenceKeyHint?: string | null;
  /** Scheduled start (epoch ms) of the session, for "Started … ago". */
  startedAtMs: number | null;
  /** Rendered until the first real count syncs (the card's plain label). */
  fallback: string;
  style?: StyleProp<TextStyle>;
}

/**
 * The live meta line for a NOW PLAYING session card: the REAL
 * watching count ("3 watching · Started 12 min ago") once the first
 * presence sync lands, the card's ordinary fallback label until
 * then. The line is always rendered at the same height, so the card
 * layout never jumps when the number arrives. The count comes from
 * an observer subscription — this component never joins the session
 * and never counts itself.
 */
export function LiveWatchingMetaText({
  sessionId,
  presenceKeyHint,
  startedAtMs,
  fallback,
  style,
}: LiveWatchingMetaTextProps) {
  const count = useWatchingCount(sessionId, presenceKeyHint);
  // Minute-fresh "Started … ago": set from a promise callback on
  // mount (the codebase's no-sync-setState-in-effect pattern), then
  // a slow interval — the label is minute-granular, nothing faster
  // is needed. Until the first set, the fallback is what renders
  // anyway (the count has not synced yet either).
  const [nowMs, setNowMs] = useState(0);
  useEffect(() => {
    if (startedAtMs == null) return;
    let active = true;
    void Promise.resolve().then(() => {
      if (active) setNowMs(Date.now());
    });
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [startedAtMs]);

  const text =
    count == null
      ? fallback
      : startedAtMs != null && nowMs > 0
        ? `${count} watching · ${formatStartedAgo(new Date(startedAtMs).toISOString(), nowMs)}`
        : `${count} watching`;

  return (
    <Text style={style} numberOfLines={1} ellipsizeMode="tail">
      {text}
    </Text>
  );
}

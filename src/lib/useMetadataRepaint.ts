/**
 * Funnel repaint hook (SW v112, TV-test re-check #12/#41/#45).
 *
 * Card builders read the shared metadata funnel (lib/youtube) at
 * build time, but a screen's card data is memoised — a fresher
 * funnel figure landing in the background changed nothing on
 * screen until some unrelated state moved. This hook closes that
 * half of the one-number rule: it subscribes to funnel updates
 * and returns a tick that increments whenever one of the given
 * ids (or any id, when none are given) receives a newer funnel
 * copy. Screens put the tick in their card-data memo deps (or
 * simply call the hook so the re-render recomputes render-time
 * builders), and the card repaints with the funnel's newest
 * figure — the same figure every other surface paints.
 */
import { useEffect, useRef, useState } from 'react';
import { subscribeToMetadataUpdates } from './youtube';

export function useMetadataRepaint(ids?: readonly string[]): number {
  const [tick, setTick] = useState(0);
  const idsRef = useRef(ids);
  useEffect(() => {
    idsRef.current = ids;
  }, [ids]);
  useEffect(
    () =>
      subscribeToMetadataUpdates((updated) => {
        const wanted = idsRef.current;
        if (!wanted || wanted.length === 0) {
          setTick((t) => t + 1);
          return;
        }
        const set = new Set(wanted);
        if (updated.some((id) => set.has(id))) setTick((t) => t + 1);
      }),
    [],
  );
  return tick;
}

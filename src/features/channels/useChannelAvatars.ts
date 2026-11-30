/**
 * Presenter-logo fallback for channels OUTSIDE the app panel
 * (presenter-DP fix, 30 Nov 2026).
 *
 * The panel avatar map (fetchActiveChannels → avatarByChannelId on
 * Home, resolvedAvatarById in the admin screens) covers only the
 * registry ∪ DB channels. A recording added by fetch-and-add keeps
 * its OWN channel, which is often outside the panel — BHSKhalsa,
 * "Maharaj Ji De Anmol Bachan" — and no surface ever fetched a logo
 * for such an id, so a live session presented under one rendered
 * with the grey initial-letter circle on Home while the channel has
 * a real YouTube DP (user phone screenshot, 30 Nov 2026).
 *
 * This hook resolves exactly those uncovered ids through the SAME
 * cached batch path the panel uses (getChannelAvatarsCached:
 * channels.list via the key pool — never search.list — 6h
 * AsyncStorage cache, stale-served on failure, failures never
 * cached as truth). Callers pass only the ids their panel map does
 * not already cover with a real logo; the admin sentinel is never
 * a channel id and is filtered out here as a backstop.
 */
import { useEffect, useRef, useState } from 'react';

import { getChannelAvatarsCached } from './channelCache';
import { isAdminPresenter } from '../channel/presenter';

export function useChannelAvatars(
  channelIds: readonly (string | null | undefined)[],
): Map<string, string | null> {
  const [avatars, setAvatars] = useState<Map<string, string | null>>(new Map());
  const askedRef = useRef(new Set<string>());
  // Stable dependency: the caller's array identity changes per
  // render, its CONTENT is what matters.
  const idsKey = [...new Set(channelIds.filter((id): id is string => !!id && !isAdminPresenter(id)))]
    .sort()
    .join(',');
  useEffect(() => {
    if (!idsKey) return;
    const missing = idsKey.split(',').filter((id) => !askedRef.current.has(id));
    if (missing.length === 0) return;
    for (const id of missing) askedRef.current.add(id);
    // No active-flag gate (the HomeScreen presenterAvatars pattern):
    // the merge is a pure keyed cache fill, and dropping an
    // in-flight result would strand the id in the asked set.
    void getChannelAvatarsCached(missing)
      .then((resolved) => {
        setAvatars((prev) => {
          const next = new Map(prev);
          for (const id of missing) {
            if (!next.has(id)) next.set(id, resolved.get(id) ?? null);
          }
          return next;
        });
      })
      .catch(() => undefined);
  }, [idsKey]);
  return avatars;
}

/**
 * useAmbientTint (SW v135) — the gate + the subscription.
 *
 * A card gets a tint only when ALL of these hold:
 * - the card opted in (Home cards pass `ambient`),
 * - the user turned "Ambient background (Home)" ON in Settings
 *   (default OFF — with it off this hook is inert and the card
 *   renders exactly as SW v134),
 * - the resolved theme is a LIGHT one. `isDark` from the theme
 *   provider is false for both light palettes — the standard
 *   light UI and the Advanced cream UI — and true only for the
 *   dark palette, which is exactly the user's "light mode only"
 *   rule: in dark mode the effect never renders, toggle or not.
 *
 * The tint arrives asynchronously (extraction runs after the
 * card has painted) and the backdrop fades it in. The returned
 * value is DERIVED at render from the shared cache, so a
 * recycled cell paints its tint on the first frame and a card
 * whose extraction lands re-renders with it — no state is ever
 * cleared inside an effect.
 */
import { useEffect, useState } from 'react';

import { useTheme } from '../../../theme';
import { usePreferencesStore } from '../../settings/preferencesStore';
import type { AmbientTint } from './ambientMath';
import { getCachedAmbient, resolveAmbient } from './ambientCache';

export function useAmbientTint(thumbnailUrl: string | null): AmbientTint | null {
  const ambientOn = usePreferencesStore((s) => s.ambientHome);
  const { isDark } = useTheme();
  const active = ambientOn && !isDark && !!thumbnailUrl;
  const url = active ? thumbnailUrl : null;

  // The async leg's result, keyed by the URL it belongs to (a
  // recycled cell must never show another card's tint).
  const [asyncResult, setAsyncResult] = useState<{ url: string; tint: AmbientTint | null } | null>(
    null,
  );

  useEffect(() => {
    if (!url) return;
    if (getCachedAmbient(url) !== undefined) return;
    let cancelled = false;
    void resolveAmbient(url).then((resolved) => {
      if (!cancelled) setAsyncResult({ url, tint: resolved });
    });
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (!url) return null;
  const cached = getCachedAmbient(url);
  if (cached !== undefined) return cached;
  return asyncResult && asyncResult.url === url ? asyncResult.tint : null;
}

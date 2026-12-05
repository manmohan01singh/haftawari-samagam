/**
 * useAmbientTint / useAmbientEnabled (SW v135; glow gate
 * split out SW v142) — the gate + the subscription.
 *
 * A card gets ambient only when ALL of these hold:
 * - the card opted in (Home cards pass `ambient`),
 * - the user turned "Ambient background (Home)" ON in Settings
 *   (default OFF — with it off these hooks are inert and the
 *   card renders exactly as SW v134),
 * - the resolved theme is a LIGHT one. `isDark` from the theme
 *   provider is false for both light palettes — the standard
 *   light UI and the Advanced cream UI — and true only for the
 *   dark palette, which is exactly the user's "light mode only"
 *   rule: in dark mode the effect never renders, toggle or not.
 *
 * SW v142 split the gate from the tint: the GLOW renders on
 * the gate alone (its source is the thumbnail image, which
 * needs no extraction), while the extracted tint is now only
 * the glow's FALLBACK (and the diagnostics subject). The tint
 * still arrives asynchronously and a recycled cell derives it
 * from the shared cache at render — no state is ever cleared
 * inside an effect.
 *
 * Diagnostics (SW v142): a tint served from the memory cache
 * is noted to ambientStats from this hook's effect — the serve
 * path the v139 counters never saw (About read "0 tints
 * ready" while tints rendered). Counting is per-URL deduped
 * in ambientStats, so repeat serves are free.
 */
import { useEffect, useState } from 'react';

import { useTheme } from '../../../theme';
import { usePreferencesStore } from '../../settings/preferencesStore';
import type { AmbientField, AmbientTint } from './ambientMath';
import {
  getCachedAmbient,
  getCachedAmbientField,
  resolveAmbient,
  resolveAmbientField,
} from './ambientCache';
import { noteAmbientFailed, noteAmbientReady } from './ambientStats';

/** The ambient gate alone: Settings toggle ON + light theme. */
export function useAmbientEnabled(): boolean {
  const ambientOn = usePreferencesStore((s) => s.ambientHome);
  const { isDark } = useTheme();
  return ambientOn && !isDark;
}

export function useAmbientTint(thumbnailUrl: string | null): AmbientTint | null {
  const active = useAmbientEnabled() && !!thumbnailUrl;
  const url = active ? thumbnailUrl : null;

  // The async leg's result, keyed by the URL it belongs to (a
  // recycled cell must never show another card's tint).
  const [asyncResult, setAsyncResult] = useState<{ url: string; tint: AmbientTint | null } | null>(
    null,
  );

  useEffect(() => {
    if (!url) return;
    const cached = getCachedAmbient(url);
    if (cached !== undefined) {
      // Cache serve: count it (deduped per URL) and skip the
      // resolver entirely — the render below derives the tint.
      if (cached) noteAmbientReady(url);
      else noteAmbientFailed(url);
      return;
    }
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

/**
 * The colour FIELD for a thumbnail (SW v152) — the glow's
 * actual source, resolved through the same gate and the
 * same shared extraction as the tint. Same derivation
 * discipline as useAmbientTint: cache-first at render, the
 * async leg keyed by its URL so a recycled cell never shows
 * another card's field.
 */
export function useAmbientField(thumbnailUrl: string | null): AmbientField | null {
  const active = useAmbientEnabled() && !!thumbnailUrl;
  const url = active ? thumbnailUrl : null;

  const [asyncResult, setAsyncResult] = useState<{
    url: string;
    field: AmbientField | null;
  } | null>(null);

  useEffect(() => {
    if (!url) return;
    if (getCachedAmbientField(url) !== undefined) return;
    let cancelled = false;
    void resolveAmbientField(url).then((resolved) => {
      if (!cancelled) setAsyncResult({ url, field: resolved });
    });
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (!url) return null;
  const cached = getCachedAmbientField(url);
  if (cached !== undefined) return cached;
  return asyncResult && asyncResult.url === url ? asyncResult.field : null;
}

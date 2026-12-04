import React, { memo, useMemo } from 'react';
import { StyleSheet } from 'react-native';
import { BlurView } from 'expo-blur';

import { useTheme } from '../../theme';

/**
 * Translucent blur material for the app bars (user request, 27 Nov
 * 2026: the real YouTube bars are not solid — content softly blurs
 * behind them while scrolling).
 *
 * One implementation, all platforms, via expo-blur's BlurView:
 * - Web/PWA: BlurView compiles to a CSS `backdrop-filter: blur()`
 *   element — the scrolling content behind the bar blurs for real.
 * - iOS: system UIVisualEffectView blur.
 * - Android: `experimentalBlurMethod="dimezisBlurView"` gives a real
 *   RenderEffect blur; without it Android would show only the tint.
 *
 * LAYERING LESSON (found by on-device QA, 27 Nov 2026): a backdrop
 * blur samples EVERYTHING painted beneath the blur element. A
 * near-opaque "fallback" layer UNDER the BlurView makes the blur
 * sample that layer instead of the scrolling content, and the bar
 * renders as a uniform solid slab. There must be NO backing layer
 * under the blur: the translucency lives in the BlurView's own
 * tint + background, which on web sits in the SAME element as the
 * backdrop-filter, so content colour genuinely washes through.
 * Where backdrop-filter is unsupported, the bar degrades to that
 * translucent tint with unblurred content showing through — still
 * glassy, never a solid slab and never fully transparent.
 *
 * Performance: the blur is STATIC (fixed intensity, no animation,
 * no scroll-linked updates) — but a backdrop-filter must still be
 * re-composited for every scroll frame under the bar, and cost
 * grows steeply with radius. Intensity 48 (perf3) keeps the same
 * milky look at materially lower cost. The bottom nav — the one
 * bar content actually scrolls UNDER — runs lighter still
 * (NAV_BLUR_INTENSITY, SW v144): the v144 ablation profile put
 * the bars' combined backdrop cost at ~0 once the ambient glow
 * stopped repainting beneath them, but the radius cut is also
 * the user's own readability order (below).
 *
 * Phase 12: the material is theme-aware — in dark mode the tint is
 * near-black (#0F0F0F, the dark background token) and the BlurView
 * tint flips to 'dark', so the bars read as dark glass.
 *
 * Phase 13 (user order): the blur is UNCONDITIONAL. The Phase 12
 * "Blur effects" switch and the low-core-web plain-tint fallback
 * are removed — the glass is always there, on every bar, on every
 * device class, and never disappears. The dark tint alpha rises
 * 0.68 → 0.85: at 0.68 nearly a third of whatever bright thumbnail
 * sat under the bar bled through the dark glass and washed it a
 * muddy grey-brown (the user's "dark mode ganda lagda" report);
 * at 0.85 the bars read as dark glass — content still visibly
 * washes through, but the bar's own tone wins. Light stays at the
 * measured 0.68, pixel-identical to before.
 */
/**
 * Blur intensities (expo-blur units; on web the radius is
 * intensity × 0.2 px). The header keeps 48. The NAV runs at 26
 * (SW v144, the user's direct order on the v143 glass: "it
 * should not be that much blur… the text on the nav bar should
 * also be visible") — a light frost: content still washes
 * through softly, but the smear that made the bar read foggy
 * is gone, and with the tint below unchanged the labels —
 * siblings painted ABOVE this layer, never blurred themselves
 * — sit crisp on the bar's own tone.
 */
export const BAR_BLUR_INTENSITY = 48;
export const NAV_BLUR_INTENSITY = 26;

export const BarBlurBackground = memo(function BarBlurBackground({
  variant = 'bar',
}: {
  /**
   * 'nav' = the bottom navigation bar: it carries TEXT labels
   * (28 Nov 2026), and at the header's alphas those labels washed
   * out over bright thumbnails and on Shorts' black stage (fault
   * N7). The nav tint is therefore raised until label contrast
   * holds over any content — the glass is still there, a whisper
   * of content still washes through, but the bar's own tone wins
   * decisively. The header keeps the lighter glass.
   */
  variant?: 'bar' | 'nav';
}) {
  const { isDark, uiMode, colors } = useTheme();

  // Advanced cream (deepest-audit fix, 29 Nov 2026): ThemeContext
  // forces isDark=false in Advanced mode, so keying only off
  // isDark painted the bars pure white over the cream page. The
  // cream tokens carry their own bar tones — headerBlockBackground
  // for the glass header, the cream background for the solid nav.
  const advanced = uiMode === 'advanced';

  const tintStyle = useMemo(
    () => ({
      backgroundColor:
        variant === 'nav'
          ? // SW v143 (user re-confirmed twice, 4 Dec 2026): the
            // bottom nav is GLASS again — the fix-round-4 solid slab
            // is reversed on his explicit word. Readability, the
            // reason round 4 went solid, is protected by the tint:
            // the theme's bar tone (headerBlockBackground — 0.88
            // light/dark, 0.92 cream) instead of the header's
            // lighter 0.68, so the labels sit on a decisively-toned
            // frost while content still washes through softly
            // behind them ("not much but blur").
            colors.headerBlockBackground
          : advanced
            ? colors.headerBlockBackground
            : isDark
              ? 'rgba(15,15,15,0.85)'
              : 'rgba(255,255,255,0.68)',
    }),
    [advanced, colors, isDark, variant],
  );

  return (
    <BlurView
      intensity={variant === 'nav' ? NAV_BLUR_INTENSITY : BAR_BLUR_INTENSITY}
      tint={isDark ? 'dark' : 'light'}
      experimentalBlurMethod="dimezisBlurView"
      style={[StyleSheet.absoluteFill, tintStyle]}
      pointerEvents="none"
    />
  );
});

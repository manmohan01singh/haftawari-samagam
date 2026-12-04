import React, { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { useTheme } from '../../theme';

/**
 * SOLID bar material for the app bars (AppHeader, BottomNav,
 * StackHeader, the Subscriptions header zone).
 *
 * HISTORY — the name is a fossil. This component carried the
 * frosted-glass material from 27 Nov 2026 (the user's YouTube-parity
 * order: the real bars are not solid, content blurs behind them):
 * expo-blur's BlurView — CSS backdrop-filter on web, system blur on
 * iOS, dimezis RenderEffect on Android — with theme-aware tints.
 * The glass era ran v143 (nav joined the header as glass) and v144
 * (nav intensity lightened 48 → 26 on his readability order).
 *
 * SW v147 (user reversal, 4 Dec 2026, confirmed via options widget):
 * "Header / nav bar — blur hata ke solid white kar de." The blur is
 * REMOVED from both bars. Every bar now renders the theme's SOLID
 * background tone — `colors.background`: #FFFFFF in light, #0F0F0F
 * in dark, #FDFBF6 in the Advanced cream UI — as a plain opaque
 * layer. No BlurView, no backdrop-filter, no translucency on any
 * platform: nothing shows through either bar, icons and labels sit
 * on the solid tone, and the bars cost zero backdrop compositing
 * per scroll frame (the v144 ablation had already shown the glass
 * was the bars' only scroll cost; solid removes it entirely).
 *
 * The v143 hide-on-scroll behaviour is NOT part of this material
 * and is untouched: Home's header block still collapses on a deep
 * scroll and returns on scroll-up (static on wide/TV) — only the
 * bars' fill changed.
 *
 * The `variant` prop is retained for call-site compatibility
 * (BottomNav passes 'nav'); both variants are the same solid tone
 * now — on a solid bar the old nav/header readability split (the
 * reason the tints differed) no longer exists.
 */
export const BarBlurBackground = memo(function BarBlurBackground({
  variant = 'bar',
}: {
  variant?: 'bar' | 'nav';
}) {
  const { colors } = useTheme();
  // variant no longer selects a material (see header note) — it is
  // accepted so the four call sites stay untouched.
  void variant;
  return (
    <View
      style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]}
      pointerEvents="none"
    />
  );
});

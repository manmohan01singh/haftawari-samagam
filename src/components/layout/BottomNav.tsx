import React, { memo, useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import Svg, { Path, Rect } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { layout, useTheme, type ThemeColors } from '../../theme';
import { BarBlurBackground } from './BarBlurBackground';
import { useOwnBuiltInAvatarSource } from '../../features/avatar/useOwnBuiltInAvatar';

export interface BottomNavItem {
  key: string;
  /** Rendered under the icon (labels ON — user decision 28 Nov 2026) and used for accessibility. */
  label: string;
  /** MaterialIcons glyph name for icon slots. */
  icon?: string;
  /**
   * Optional glyph shown instead of `icon` while the slot is active
   * (filled/outline state pair). NOTE: MaterialIcons' glyphMap has NO
   * 'home-outline' and NO 'subscriptions-outline' (verified against
   * @expo/vector-icons glyphmaps, Phase 9) — the pairs this app's
   * slots would need do not exist in this icon family, so no caller
   * currently passes activeIcon; the active cue stays colour (full
   * text colour vs textSecondary) + the avatar slot's ring. The prop
   * exists so a future pair can be wired without another API change.
   * Do NOT switch icon libraries for this.
   */
  activeIcon?: string;
  /** 'create' renders the circled-+ glyph in reference proportions (the slot opens the official channel in this app — destination unchanged, glyph matched to ref in round 2); 'avatar' renders the profile slot; 'shorts' renders the Shorts glyph (a rounded frame with a play triangle — no icon font carries YouTube's Shorts mark, so it is drawn as SVG). */
  kind?: 'icon' | 'create' | 'avatar' | 'shorts';
  avatarUrl?: string | null;
  avatarInitial?: string | null;
}

interface BottomNavProps {
  items: BottomNavItem[];
  activeKey: string;
  onPress: (key: string) => void;
  /**
   * Overlay mode (used by MainTabs): the bar is positioned absolutely
   * over the screen content. (Historically this existed so the blur
   * material had content under it to blur; SW v147 made the bars
   * SOLID on the user's order, so overlay mode now only fixes the
   * bar's placement — content no longer shows through it either
   * way.) Callers in overlay mode must give their scroll content
   * bottom padding ≥ the bar height. Non-overlay callers
   * (StackTabBar, Search) keep the in-flow layout with the same
   * solid material.
   */
  overlay?: boolean;
}

/**
 * Bottom navigation: 4 slots WITH visible text labels — Home,
 * Shorts, Subscriptions, You (avatar). Labels were icon-only by the
 * user's 26/27 Nov 2026 decision; the strict first-time-user fault
 * hunt (Chat 2, 28 Nov 2026) found unlabeled icons unreadable, and
 * the user reversed the decision the same day ("readability
 * pehle"). Bar applies the bottom safe-area inset itself (below).
 */
export const BottomNav = memo(function BottomNav({ items, activeKey, onPress, overlay }: BottomNavProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // The bar must clear the device gesture/home area itself — the old
  // comment claimed "the caller applies safe-area padding", but no
  // caller did, so on gesture-nav Android the slots sat under the
  // system gesture pill and taps near the bottom felt swallowed.
  const insets = useSafeAreaInsets();
  // Floor the inset: some gesture-nav devices report a near-zero
  // bottom inset, which left the slots visually colliding with the
  // system gesture pill in the first APK (user report, 27 Nov 2026).
  const bottomInset = Math.max(insets.bottom, 12);
  // The 'avatar' slot is the signed-in user's own DP: a built-in
  // avatar pick, when set, shows there too (user order, 29 Nov
  // 2026). No pick → the photo/initial behaviour below, unchanged.
  const builtInSource = useOwnBuiltInAvatarSource();
  return (
    <View
      style={[
        styles.bar,
        { height: layout.bottomNavHeight + bottomInset },
        overlay && styles.barOverlay,
      ]}
    >
      <BarBlurBackground variant="nav" />
      <View style={[styles.row, { paddingBottom: bottomInset }]}>
      {items.map((item) => {
        const active = item.key === activeKey;
        return (
          <Pressable
            key={item.key}
            style={({ pressed }) => [styles.item, pressed && styles.itemPressed]}
            onPress={() => onPress(item.key)}
            accessibilityRole="button"
            accessibilityLabel={item.label}
            accessibilityState={{ selected: active }}
          >
            {item.kind === 'create' ? (
              // Round-2 pixel pass: the reference centre slot is a
              // circled + (thin circle ~28dp, plus glyph ~20dp) — the
              // merged build's play-arrow circle read wrong at a
              // glance. The slot's DESTINATION is unchanged (it still
              // opens the official channel; only the glyph matches
              // the reference geometry now).
              <View style={styles.createCircle}>
                <MaterialIcons name="add" size={20} color={colors.text} />
              </View>
            ) : item.kind === 'shorts' ? (
              <Svg width={24} height={24} viewBox="0 0 24 24">
                {active ? (
                  <>
                    <Rect x={4} y={3} width={16} height={18} rx={5} fill={colors.text} />
                    <Path d="M10.2 8.6v6.8L15.8 12z" fill={colors.background} />
                  </>
                ) : (
                  <>
                    <Rect
                      x={4.9}
                      y={3.9}
                      width={14.2}
                      height={16.2}
                      rx={4.2}
                      fill="none"
                      stroke={colors.textSecondary}
                      strokeWidth={1.8}
                    />
                    <Path d="M10.2 8.6v6.8L15.8 12z" fill={colors.textSecondary} />
                  </>
                )}
              </Svg>
            ) : item.kind === 'avatar' ? (
              builtInSource ? (
                <View style={[styles.avatar, styles.avatarFallback, styles.builtInDisc, active && styles.avatarActive]}>
                  <Image
                    source={builtInSource}
                    style={styles.avatar}
                    contentFit="cover"
                    contentPosition="top"
                  />
                </View>
              ) : item.avatarUrl ? (
                <NavAvatarImage
                  uri={item.avatarUrl}
                  style={[styles.avatar, active && styles.avatarActive]}
                  fallback={
                    item.avatarInitial ? (
                      <View style={[styles.avatar, styles.avatarFallback, active && styles.avatarActive]}>
                        <Text style={styles.avatarInitial}>{item.avatarInitial}</Text>
                      </View>
                    ) : (
                      <View style={[styles.avatar, styles.avatarFallback, active && styles.avatarActive]}>
                        <MaterialIcons name="person" size={18} color={colors.textSecondary} />
                      </View>
                    )
                  }
                />
              ) : item.avatarInitial ? (
                <View style={[styles.avatar, styles.avatarFallback, active && styles.avatarActive]}>
                  <Text style={styles.avatarInitial}>{item.avatarInitial}</Text>
                </View>
              ) : (
                // Signed out (QA issues 19/46/50): no "?" placeholder —
                // a person glyph inside the avatar circle, the same
                // treatment the header account slot uses, app-wide.
                <View style={[styles.avatar, styles.avatarFallback, active && styles.avatarActive]}>
                  <MaterialIcons name="person" size={18} color={colors.textSecondary} />
                </View>
              )
            ) : (
              // Round-2 pixel pass: the reference has NO pill behind
              // the active icon (that was a QA-21 addition; the
              // round-2 master prompt's selected-state-as-in-ref
              // instruction overrides it). Active = full-strength
              // black glyph, inactive = dimmed glyph, both 24dp,
              // no background shape — exactly the ref-1 bottom bar.
              <MaterialIcons
                name={((active && item.activeIcon) || item.icon || 'home') as keyof typeof MaterialIcons.glyphMap}
                size={24}
                color={active ? colors.text : colors.textSecondary}
              />
            )}
            <Text
              style={[styles.itemLabel, { color: active ? colors.text : colors.textSecondary }, active && styles.itemLabelActive]}
              numberOfLines={1}
            >
              {item.label}
            </Text>
          </Pressable>
        );
      })}
      </View>
    </View>
  );
});

/**
 * Avatar photo with an honest fallback: if the URL fails to load
 * (stale Google DP URL, no network) the slot falls back to the
 * initial/person treatment instead of a broken-image circle.
 */
function NavAvatarImage({
  uri,
  style,
  fallback,
}: {
  uri: string;
  style: React.ComponentProps<typeof Image>['style'];
  fallback: React.ReactNode;
}) {
  // Remember WHICH uri failed so a changed uri gets a fresh try.
  const [failedUri, setFailedUri] = React.useState<string | null>(null);
  if (failedUri === uri) return <>{fallback}</>;
  return (
    <Image
      source={{ uri }}
      style={style}
      contentFit="cover"
      cachePolicy="memory-disk"
      onError={() => setFailedUri(uri)}
    />
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  bar: {
    height: layout.bottomNavHeight,
    // BarBlurBackground (despite the historical name) is the bar's
    // SOLID background layer — the theme's background tone (SW
    // v147; the blur era ended on the user's order, 4 Dec 2026).
    // Geometry from round 2 is unchanged.
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    overflow: 'hidden',
  },
  barOverlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 10,
    elevation: 10,
  },
  row: { flex: 1, flexDirection: 'row' },
  item: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  // Pressed feedback (Phase 9): the bar previously gave NO visual
  // response to a tap. Opacity dip, matching StackHeader's back.
  itemPressed: { opacity: 0.6 },
  itemLabel: { fontSize: 11, fontWeight: '500', marginTop: 2 },
  itemLabelActive: { fontWeight: '700' },
  createCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1.5,
    borderColor: colors.text,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatar: { width: 28, height: 28, borderRadius: 14 },
  // Active-state cue for the avatar slot (QA 50): a 2px ring in the
  // primary text colour; icon slots cue by glyph colour only (full
  // text colour active vs textSecondary inactive — NO pill, per ref).
  avatarActive: { borderWidth: 2, borderColor: colors.text },
  avatarFallback: {
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitial: { fontSize: 13, fontWeight: '600', color: colors.textSecondary },
  // Built-in renders are transparent busts: clip to the circle on
  // the surface-variant disc (same treatment as UserAvatar).
  builtInDisc: { overflow: 'hidden' },
});

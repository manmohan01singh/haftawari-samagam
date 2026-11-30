import React, { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Image, type ImageSource } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useTheme, type ThemeColors } from '../../theme';
import { AdminAvatarRing } from './AdminAvatarRing';

interface UserAvatarProps {
  /** Real profile photo URL (e.g. the synced Google DP), when one exists. */
  avatarUrl?: string | null;
  /**
   * The user's chosen built-in avatar (src/config/avatars.ts), when
   * one is selected. It wins over the photo/initial on the surfaces
   * that pass it (Profile hero, Settings account row, Account,
   * Edit profile — and, via ChatAvatar's twin prop, every comment/
   * chat surface and the header/nav slots): picking an avatar is
   * an explicit act, so what the user picked is what they see
   * wherever their own DP appears (user order, 29 Nov 2026).
   * Surfaces that do not pass it keep the photo/initial rule.
   */
  builtInSource?: ImageSource | null;
  /** Fallback initial (display name / email first letter). */
  initial?: string | null;
  size?: number;
  /** Font size of the fallback initial; defaults to ~40% of size. */
  initialFontSize?: number;
  /**
   * The ADMIN's DP (user order, 30 Nov 2026): renders inside the
   * red-and-white AdminAvatarRing so the admin reads as special.
   * Callers pass the profile's own admin flag (profiles.role via
   * useAuth / the author payloads) — never a guess. Everyone else
   * renders exactly as before.
   */
  isAdmin?: boolean;
}

/**
 * The signed-in user's avatar for the surfaces that render it by
 * hand (Library/You header, Account, Settings): the real photo when
 * one exists, the coloured-initial treatment otherwise. If the photo
 * URL fails to load (a stale Google URL, no network), it falls back
 * to the initial instead of leaving a broken-image circle — the
 * header/nav components (AppHeader, BottomNav) apply the same rule
 * in their own avatar slots.
 */
export function UserAvatar({ avatarUrl, builtInSource, initial, size = 40, initialFontSize, isAdmin }: UserAvatarProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // Remember WHICH url failed: a new URL (sign-in as someone else,
  // DP changed) automatically gets a fresh try, no effect needed.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  // The avatar itself at a given render size — the admin ring
  // (below) re-renders this at its inner size, so the picture,
  // photo and initial all shrink together inside the frame.
  const renderCircle = (renderSize: number) => {
    const circle = { width: renderSize, height: renderSize, borderRadius: renderSize / 2 };
    if (builtInSource) {
      // The built-in renders are transparent busts, not square photos:
      // they sit on the surface-variant disc, framed from the top so
      // the face — not the chest — fills the circle.
      return (
        <View style={[styles.builtInDisc, circle]}>
          <Image
            source={builtInSource}
            style={{ width: renderSize, height: renderSize }}
            contentFit="cover"
            contentPosition="top"
          />
        </View>
      );
    }
    if (avatarUrl && failedUrl !== avatarUrl) {
      return (
        <Image
          source={{ uri: avatarUrl }}
          style={circle}
          contentFit="cover"
          cachePolicy="memory-disk"
          onError={() => setFailedUrl(avatarUrl)}
        />
      );
    }
    return (
      <View style={[styles.fallback, circle]}>
        {initial ? (
          <Text style={[styles.initial, { fontSize: initialFontSize ?? Math.round(renderSize * 0.4) }]}>
            {initial}
          </Text>
        ) : (
          <MaterialIcons name="person" size={Math.round(renderSize * 0.6)} color={colors.subscribeText} />
        )}
      </View>
    );
  };

  if (isAdmin) {
    return <AdminAvatarRing size={size}>{(inner) => renderCircle(inner)}</AdminAvatarRing>;
  }
  return renderCircle(size);
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  builtInDisc: {
    backgroundColor: colors.surfaceVariant,
    overflow: 'hidden',
  },
  fallback: {
    backgroundColor: colors.subscribeBackground,
    alignItems: 'center',
    justifyContent: 'center',
  },
  initial: { fontWeight: '600', color: colors.subscribeText },
});

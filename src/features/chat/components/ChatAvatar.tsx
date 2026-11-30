import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Image, type ImageSource } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { nativeApp, useTheme } from '../../../theme';
import { AdminAvatarRing } from '../../../components/common/AdminAvatarRing';

interface ChatAvatarProps {
  userId: string;
  /** Real display name, or null when not knowable under RLS. */
  displayName: string | null;
  /**
   * Real profile photo URL when one is knowable for this row. Today
   * that is only ever the signed-in user's OWN photo (their synced
   * Google DP): participant data carries names only, so other rows
   * pass nothing here and keep the coloured initial.
   */
  avatarUrl?: string | null;
  /**
   * A BUILT-IN avatar (src/config/avatars.ts) to render for this
   * row. For the signed-in user's own rows/composer the hosts pass
   * the device pick (user order, 29 Nov 2026: "Ethe v dp auni chahidi
   * a" — the DP should come in comments too); since migration 0009
   * the author payloads also carry OTHER members' picks, and their
   * rows pass those the same way. Picking an avatar is an explicit
   * act, so it wins over the photo/initial — the same rule as
   * UserAvatar on the Profile surfaces.
   */
  builtInSource?: ImageSource | null;
  size?: number;
  /**
   * The row's author is the ADMIN (user order, 30 Nov 2026): the
   * avatar renders inside the red-and-white AdminAvatarRing.
   * Callers pass the author payload's own isAdmin flag — the same
   * flag that drives the Admin badge/highlight on the row.
   */
  isAdmin?: boolean;
}

/**
 * Fill colours seen in the reference chat (screenshot 07): teal, green,
 * magenta, purple, orange… The colour is chosen by a stable hash of the
 * REAL user id, so a member keeps one colour everywhere — the colour is
 * decoration, never identity data.
 */
const AVATAR_COLORS = [
  '#00897B',
  '#43A047',
  '#C2185B',
  '#5E35B1',
  '#E64A19',
  '#00695C',
  '#7B1FA2',
  '#2E7D32',
] as const;

export function avatarColorFor(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

/**
 * Circular chat avatar (36px per the reference). With a known name it
 * shows the member's real first initial on their colour; with an
 * unknown name it shows a neutral person glyph — never a made-up
 * initial.
 */
export function ChatAvatar({
  userId,
  displayName,
  avatarUrl,
  builtInSource,
  size = nativeApp.chatSheet.avatarSize,
  isAdmin,
}: ChatAvatarProps) {
  const { colors } = useTheme();
  const initial = displayName?.trim().charAt(0).toUpperCase();
  // Remember WHICH url failed so a changed URL gets a fresh try.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  // The avatar itself at a given render size — the admin ring
  // re-renders this at its inner size (see UserAvatar).
  const renderCircle = (renderSize: number) => {
    if (builtInSource) {
      // Same rendering as UserAvatar's built-in path: the renders are
      // transparent busts, so they sit on the surface-variant disc,
      // framed from the top so the face fills the circle.
      return (
        <View
          style={[
            styles.circle,
            {
              width: renderSize,
              height: renderSize,
              borderRadius: renderSize / 2,
              backgroundColor: colors.surfaceVariant,
              overflow: 'hidden',
            },
          ]}
        >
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
          style={{ width: renderSize, height: renderSize, borderRadius: renderSize / 2, flexShrink: 0 }}
          contentFit="cover"
          cachePolicy="memory-disk"
          onError={() => setFailedUrl(avatarUrl)}
        />
      );
    }
    return (
      <View
        style={[
          styles.circle,
          { width: renderSize, height: renderSize, borderRadius: renderSize / 2, backgroundColor: avatarColorFor(userId) },
        ]}
      >
        {initial ? (
          <Text style={[styles.initial, { fontSize: renderSize * 0.45 }]}>{initial}</Text>
        ) : (
          <MaterialIcons name="person" size={renderSize * 0.6} color="#FFFFFF" />
        )}
      </View>
    );
  };

  if (isAdmin) {
    return <AdminAvatarRing size={size}>{(inner) => renderCircle(inner)}</AdminAvatarRing>;
  }
  return renderCircle(size);
}

const styles = StyleSheet.create({
  circle: {
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  initial: {
    color: '#FFFFFF',
    fontWeight: '600',
  },
});

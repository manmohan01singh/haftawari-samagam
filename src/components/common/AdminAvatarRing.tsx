import React, { type ReactNode } from 'react';
import { View } from 'react-native';

/**
 * The admin's special ring (user order, 30 Nov 2026): wherever
 * the ADMIN's DP renders, it carries a red-and-white mixed ring
 * so he reads as special at a glance. The treatment is a crisp
 * BORDER only — a 2px red outer edge with a 2px white band
 * between the edge and the picture (the frame's white background
 * showing through). No shadow, no glow, no orb — the standing
 * no-glow rule (29 Nov 2026) is untouched.
 *
 * The frame's footprint is EXACTLY the avatar's `size`: the
 * picture inside renders at the inner size (size − 2×(2+2)), so
 * wrapping an avatar in the ring never moves any layout. The
 * child is a render function receiving that inner size, because
 * every avatar surface sizes its own image/disc.
 *
 * Centralised here and in the two shared avatar components
 * (UserAvatar, ChatAvatar): surfaces pass `isAdmin` (from the
 * profile/author payload's admin flag — profiles.role, the same
 * value RLS checks) and get the ring from this one place.
 */
const RING_EDGE_PX = 2;
const RING_BAND_PX = 2;

export const ADMIN_RING_RED = '#FF0000';

/** The size the picture renders at inside a `size` ring frame. */
export function adminRingInnerSize(size: number): number {
  return Math.max(0, size - 2 * (RING_EDGE_PX + RING_BAND_PX));
}

export function AdminAvatarRing({
  size,
  children,
}: {
  size: number;
  children: (innerSize: number) => ReactNode;
}) {
  const inner = adminRingInnerSize(size);
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        borderWidth: RING_EDGE_PX,
        borderColor: ADMIN_RING_RED,
        backgroundColor: '#FFFFFF',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      {children(inner)}
    </View>
  );
}

import React from 'react';
import { Image } from 'expo-image';
import { StyleSheet } from 'react-native';

/**
 * The plush icon set (Phase 4, 29 Nov 2026): soft 3D clay-render
 * artwork the user chose (Muse-app-style icons, cream tones),
 * generated for this app and downscaled to 288px (~2–7 KB each).
 * Used for warm surfaces — empty states, help, the advanced UI —
 * never as a replacement for tiny functional glyphs (play, pause,
 * close, send stay vector, per the approved plan).
 */
const SOURCES = {
  harmonium: require('../../../assets/plush/harmonium.webp'),
  mic: require('../../../assets/plush/mic.webp'),
  tabla: require('../../../assets/plush/tabla.webp'),
} as const;

export type PlushIconName = keyof typeof SOURCES;

interface PlushIconProps {
  name: PlushIconName;
  size?: number;
}

export function PlushIcon({ name, size = 84 }: PlushIconProps) {
  return (
    <Image
      source={SOURCES[name]}
      style={[styles.icon, { width: size, height: size, borderRadius: size * 0.24 }]}
      contentFit="cover"
      accessibilityIgnoresInvertColors
    />
  );
}

const styles = StyleSheet.create({
  icon: { backgroundColor: '#F5EFE4' },
});

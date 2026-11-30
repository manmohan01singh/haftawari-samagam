import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { radii, spacing, useTheme, type ThemeColors } from '../../../theme';
import type { SessionStatus } from '../../../types/database';
import { SESSION_LABELS } from '../types';

interface SessionStatusBadgeProps {
  status: Exclude<SessionStatus, 'cancelled'>;
  /**
   * Catalogue #9 (SW v111): a COMPLETED session whose effective end
   * was within the last 30 minutes (stateMachine.isJustEnded, judged
   * by the caller) reads "JUST ENDED" instead of "COMPLETED", so the
   * flip minutes after it was live is not silent. The status itself
   * stays 'completed' — this is a label layer only.
   */
  justEnded?: boolean;
}

/**
 * Truthful session badge. NOW PLAYING uses the red badge styling (per
 * the reference live UI) but the WORDS stay truthful — a session plays a
 * prerecorded recording together and is never labelled "LIVE".
 */
export function SessionStatusBadge({ status, justEnded }: SessionStatusBadgeProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // Catalogue #9: the just-ended label only ever replaces COMPLETED.
  const showJustEnded = justEnded === true && status === 'completed';
  return (
    <View
      style={[
        styles.badge,
        status === 'now_playing'
          ? styles.badgePlaying
          : status === 'upcoming'
            ? styles.badgeUpcoming
            : showJustEnded
              ? styles.badgeJustEnded
              : styles.badgeCompleted,
      ]}
    >
      {status === 'now_playing' ? <View style={styles.dot} /> : null}
      <Text style={status === 'now_playing' ? styles.textOnAccent : styles.textMuted}>
        {showJustEnded ? 'JUST ENDED' : SESSION_LABELS[status]}
      </Text>
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    borderRadius: radii.badge + 2,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
  },
  badgePlaying: { backgroundColor: colors.accent },
  badgeUpcoming: { backgroundColor: 'rgba(0,0,0,0.8)' },
  badgeCompleted: { backgroundColor: 'rgba(0,0,0,0.8)' },
  // Catalogue #9: just-ended keeps the dark pill but with the accent
  // edge, so a freshly finished session reads as a distinct state at
  // a glance without claiming it is still playing.
  badgeJustEnded: { backgroundColor: 'rgba(0,0,0,0.8)', borderWidth: 1, borderColor: colors.accent },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: colors.onAccent,
  },
  textOnAccent: { color: colors.onAccent, fontSize: 11, fontWeight: '700', letterSpacing: 0.4 },
  textMuted: { color: '#FFFFFF', fontSize: 11, fontWeight: '700', letterSpacing: 0.4 },
});

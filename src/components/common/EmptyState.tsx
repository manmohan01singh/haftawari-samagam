import React, { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../theme';
import { PlushIcon, type PlushIconName } from '../ui/PlushIcon';

interface EmptyStateProps {
  title: string;
  message?: string;
  /** Optional action button (e.g. "Try again", "Sign in") — an error or
   * signed-out state with no action on screen is a dead end. */
  actionLabel?: string;
  onAction?: () => void;
  /** Optional plush artwork above the title (Phase 4 icon set). */
  plush?: PlushIconName;
}

/**
 * Honest empty state. Every list screen renders this when the backend
 * returns nothing (or is not configured yet) — never placeholder content.
 */
export function EmptyState({ title, message, actionLabel, onAction, plush }: EmptyStateProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  return (
    <View style={styles.container}>
      {plush ? (
        <View style={styles.plushWrap}>
          <PlushIcon name={plush} size={88} />
        </View>
      ) : null}
      <Text style={styles.title}>{title}</Text>
      {message ? <Text style={styles.message}>{message}</Text> : null}
      {actionLabel && onAction ? (
        <Pressable style={styles.button} onPress={onAction} accessibilityRole="button">
          <Text style={styles.buttonText}>{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
    // Transparent: the host screen owns the page ground (Home's feed
    // ground is light grey; a hard-coded white here painted a white
    // box over it).
    backgroundColor: 'transparent',
  },
  plushWrap: { marginBottom: spacing.lg },
  title: {
    ...typography.sectionTitle,
    color: colors.text,
    textAlign: 'center',
  },
  message: {
    ...typography.body,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.sm,
  },
  button: {
    backgroundColor: colors.subscribeBackground,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl,
    paddingVertical: 11,
    // 48dp: this is the recovery action on error/empty screens
    // app-wide (audit C7) — it must meet the tap minimum.
    minHeight: 48,
    justifyContent: 'center',
    marginTop: spacing.lg,
  },
  buttonText: { fontSize: 15, fontWeight: '600', color: colors.subscribeText },
});

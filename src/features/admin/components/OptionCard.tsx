import React, { useMemo } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';

/**
 * One big radio-style choice card — the admin's decision widget
 * (source cards, presenter options, outcome cards). Extracted from
 * AdminAddVideoScreen so the wizard and the shared
 * PresenterPickerSheet render the identical card.
 */
export function OptionCard({
  selected,
  icon,
  avatarUrl,
  avatarLetter,
  title,
  sub,
  onPress,
  disabled,
}: {
  selected: boolean;
  icon?: string;
  avatarUrl?: string | null;
  avatarLetter?: string;
  title: string;
  sub?: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  return (
    <Pressable
      style={[styles.optionCard, selected && styles.optionCardOn, disabled && styles.optionDisabled]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="radio"
      accessibilityState={{ selected, disabled: !!disabled }}
      accessibilityLabel={sub ? `${title}. ${sub}` : title}
    >
      {avatarUrl ? (
        <Image source={{ uri: avatarUrl }} style={styles.optionAvatar} />
      ) : avatarLetter ? (
        <View style={[styles.optionAvatar, styles.optionAvatarFallback]}>
          <Text style={styles.optionAvatarLetter}>{avatarLetter}</Text>
        </View>
      ) : icon ? (
        <MaterialIcons
          name={icon as never}
          size={28}
          color={selected ? colors.accent : colors.textSecondary}
        />
      ) : null}
      <View style={styles.optionText}>
        <Text style={styles.optionTitle}>{title}</Text>
        {sub ? <Text style={styles.optionSub}>{sub}</Text> : null}
      </View>
      <MaterialIcons
        name={selected ? 'radio-button-checked' : 'radio-button-unchecked'}
        size={22}
        color={selected ? colors.accent : colors.textSecondary}
      />
    </Pressable>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    optionCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      minHeight: 72,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.surface,
    },
    optionCardOn: { borderColor: colors.accent, backgroundColor: colors.surfaceVariant },
    optionDisabled: { opacity: 0.45 },
    optionAvatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: colors.surfaceVariant },
    optionAvatarFallback: { alignItems: 'center', justifyContent: 'center' },
    optionAvatarLetter: { ...typography.cardTitle, color: colors.textSecondary },
    optionText: { flex: 1, gap: spacing.xs },
    optionTitle: { ...typography.cardTitle, color: colors.text },
    optionSub: { ...typography.metadata, color: colors.textSecondary },
  });

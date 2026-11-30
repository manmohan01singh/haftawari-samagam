import React, { useMemo } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { Image as ExpoImage, type ImageSource } from 'expo-image';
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
  avatarBuiltInSource,
  avatarLetter,
  title,
  sub,
  onPress,
  disabled,
}: {
  selected: boolean;
  icon?: string;
  avatarUrl?: string | null;
  /**
   * A picked built-in avatar (src/config/avatars.ts) as an image
   * source. When present it wins over avatarUrl — the same
   * precedence UserAvatar applies everywhere the admin's own DP
   * renders (item E): what the admin picked is what they see.
   */
  avatarBuiltInSource?: ImageSource | null;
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
      {avatarBuiltInSource ? (
        <View style={[styles.optionAvatar, styles.optionAvatarBuiltInClip]}>
          <ExpoImage
            source={avatarBuiltInSource}
            style={styles.optionAvatarFill}
            contentFit="cover"
            contentPosition="top"
          />
        </View>
      ) : avatarUrl ? (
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
    optionAvatarBuiltInClip: { overflow: 'hidden' },
    optionAvatarFill: { width: 40, height: 40 },
    optionAvatarFallback: { alignItems: 'center', justifyContent: 'center' },
    optionAvatarLetter: { ...typography.cardTitle, color: colors.textSecondary },
    optionText: { flex: 1, gap: spacing.xs },
    optionTitle: { ...typography.cardTitle, color: colors.text },
    optionSub: { ...typography.metadata, color: colors.textSecondary },
  });

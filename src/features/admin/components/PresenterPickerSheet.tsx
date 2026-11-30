import React, { useMemo } from 'react';
import { Image, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Image as ExpoImage, type ImageSource } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import type { Video } from '../../../types/database';
import { APP_REGISTRY_CHANNELS, useActiveChannels, type AppChannel } from '../../channels/channelsService';
import { useChannelAvatars } from '../../channels/useChannelAvatars';
import {
  ADMIN_PRESENTER_CHANNEL_ID,
  ADMIN_PRESENTER_TITLE,
  isAdminPresenter,
} from '../../channel/presenter';
import { OptionCard } from './OptionCard';

/**
 * The ONE presenter picker (spec P0-4): before this round the same
 * 11-option list existed in four copies (wizard cards, Videos
 * wrap-buttons, Sessions radio rows, Hosted radio rows). Every
 * surface now opens this bottom sheet, and every closed surface
 * shows the pick through PresenterRow.
 *
 * A pick is a string: 'admin' (the sentinel), 'original' (the
 * channel recorded on the recording), or a registry channel's
 * YouTube id. Resolution to the {channelId, channelTitle} pair the
 * service layer wants lives in resolvePresenterPick — the one copy.
 */
export const PRESENTER_PICK_ADMIN = ADMIN_PRESENTER_CHANNEL_ID;
export const PRESENTER_PICK_ORIGINAL = 'original';

/** The pick a video row currently represents. */
export function presenterPickForVideo(video: Video): string {
  if (isAdminPresenter(video.channel_id)) return PRESENTER_PICK_ADMIN;
  if (
    video.channel_id &&
    APP_REGISTRY_CHANNELS.some((c) => c.youtubeChannelId === video.channel_id)
  ) {
    return video.channel_id;
  }
  return PRESENTER_PICK_ORIGINAL;
}

/** Pick → the channel columns a session/video should carry. */
export function resolvePresenterPick(
  pick: string,
  video: Video,
): { channelId: string | null; channelTitle: string | null } {
  if (pick === PRESENTER_PICK_ADMIN) {
    return { channelId: ADMIN_PRESENTER_CHANNEL_ID, channelTitle: ADMIN_PRESENTER_TITLE };
  }
  if (pick === PRESENTER_PICK_ORIGINAL) {
    return { channelId: video.channel_id ?? null, channelTitle: video.channel_title ?? null };
  }
  const found = APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === pick);
  return found
    ? { channelId: found.youtubeChannelId, channelTitle: found.title }
    : { channelId: video.channel_id ?? null, channelTitle: video.channel_title ?? null };
}

/** Pick → the words the admin reads ("Uploaded by Admin", a channel name…). */
export function presenterPickLabel(pick: string, video: Video | null): string {
  if (pick === PRESENTER_PICK_ADMIN) return ADMIN_PRESENTER_TITLE;
  if (pick === PRESENTER_PICK_ORIGINAL) {
    return video?.channel_title
      ? `Original channel — ${video.channel_title}`
      : 'Original channel';
  }
  return (
    APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === pick)?.title ?? 'Original channel'
  );
}

/**
 * Pick → avatar URL (admin DP or channel logo); null = letter/icon fallback.
 *
 * Channel logos come from the RESOLVED channel list (the optional
 * `channels` argument — fetchActiveChannels output, whose registry
 * entries carry the real YouTube DP filled in from the API) whenever
 * the caller has it. The static registry alone is NOT a logo source:
 * 7 of its 9 entries ship avatarUrl: null by design (only the two
 * Amritvela entries carry hard-coded URLs), so a surface that reads
 * the constant directly shows initial letters for the rest — the
 * missing-DP fault the user screenshotted on 30 Nov 2026.
 */
export function presenterPickAvatarUrl(
  pick: string,
  adminAvatarUrl: string | null,
  channels?: AppChannel[],
  originalAvatarUrl?: string | null,
): string | null {
  if (pick === PRESENTER_PICK_ADMIN) return adminAvatarUrl;
  if (pick === PRESENTER_PICK_ORIGINAL) return originalAvatarUrl ?? null;
  const resolved = channels?.find((c) => c.youtubeChannelId === pick)?.avatarUrl;
  if (resolved) return resolved;
  return APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === pick)?.avatarUrl ?? null;
}

/**
 * The closed-state row: "Presented by — X ›" with the pick's
 * avatar. Tapping opens the sheet.
 */
export function PresenterRow({
  pick,
  video,
  adminAvatarUrl,
  adminBuiltInSource,
  onPress,
  label = 'Presented by',
}: {
  pick: string;
  video: Video | null;
  adminAvatarUrl: string | null;
  /**
   * The admin's picked built-in avatar (item E precedence): when
   * the pick is the admin and a built-in pick exists, it renders
   * instead of the profile photo — the same DP the sangat sees.
   */
  adminBuiltInSource?: ImageSource | null;
  onPress: () => void;
  label?: string;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // Resolved channels (registry ∪ DB with API-filled logos) — the
  // row's channel DP comes from here, never the static registry
  // alone (see presenterPickAvatarUrl).
  const { channels } = useActiveChannels();
  // Original-channel DP (presenter-DP fix, 30 Nov 2026): the
  // recording's own channel is often OUTSIDE the panel (a
  // fetch-and-add channel), so its logo comes from the by-id
  // fallback hook — the row shows the channel's real DP instead
  // of the generic icon when one resolves.
  const originalAvatars = useChannelAvatars([
    pick === PRESENTER_PICK_ORIGINAL ? video?.channel_id : null,
  ]);
  const avatarUrl = presenterPickAvatarUrl(
    pick,
    adminAvatarUrl,
    channels,
    video?.channel_id ? (originalAvatars.get(video.channel_id) ?? null) : null,
  );
  const showBuiltIn = pick === PRESENTER_PICK_ADMIN && adminBuiltInSource != null;
  const text = presenterPickLabel(pick, video);
  return (
    <View>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Pressable
        style={styles.row}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${text}. Tap to change.`}
      >
        {showBuiltIn ? (
          <View style={[styles.rowAvatar, styles.rowAvatarBuiltInClip]}>
            <ExpoImage
              source={adminBuiltInSource}
              style={styles.rowAvatarFill}
              contentFit="cover"
              contentPosition="top"
            />
          </View>
        ) : avatarUrl ? (
          <Image source={{ uri: avatarUrl }} style={styles.rowAvatar} />
        ) : pick === PRESENTER_PICK_ADMIN ? (
          <View style={[styles.rowAvatar, styles.rowAvatarFallback]}>
            <Text style={styles.rowAvatarLetter}>A</Text>
          </View>
        ) : (
          <MaterialIcons name="smart-display" size={24} color={colors.textSecondary} />
        )}
        <Text style={styles.rowText}>{text}</Text>
        <MaterialIcons name="chevron-right" size={20} color={colors.textSecondary} />
      </Pressable>
    </View>
  );
}

/**
 * The bottom sheet itself. Picking an option calls onPick and
 * closes — what the pick DOES (set state, write the video row,
 * arm a go-live) is the caller's business.
 */
export function PresenterPickerSheet({
  visible,
  onClose,
  value,
  onPick,
  adminAvatarUrl,
  adminBuiltInSource,
  originalTitle,
  showOriginal = true,
}: {
  visible: boolean;
  onClose: () => void;
  value: string;
  onPick: (pick: string) => void;
  adminAvatarUrl: string | null;
  /** The admin's picked built-in avatar — wins over the photo (item E). */
  adminBuiltInSource?: ImageSource | null;
  originalTitle: string | null;
  showOriginal?: boolean;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // The option list stays the frozen registry 9 (pick semantics —
  // resolvePresenterPick resolves ids against the registry), but
  // each option's LOGO is overlaid from the resolved channel list:
  // the registry constant itself carries avatarUrl: null for 7 of
  // the 9, which is exactly why this sheet showed initial letters
  // for every channel except the two Amritvela entries (user
  // screenshot, 30 Nov 2026). The resolved list is module-cached
  // and deduped, so opening the sheet costs no extra API call.
  const { channels } = useActiveChannels();
  const resolvedAvatarById = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const c of channels) map.set(c.youtubeChannelId, c.avatarUrl);
    return map;
  }, [channels]);
  const choose = (pick: string) => {
    onPick(pick);
    onClose();
  };
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable
          style={styles.backdropFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close presenter picker"
        />
        <View style={styles.sheet}>
          <View style={styles.handle} />
          <Text style={styles.sheetTitle}>Presented by</Text>
          <ScrollView style={styles.sheetScroll} contentContainerStyle={styles.sheetBody}>
            <OptionCard
              avatarUrl={adminAvatarUrl}
              avatarBuiltInSource={adminBuiltInSource}
              avatarLetter="A"
              title={ADMIN_PRESENTER_TITLE}
              sub="Your profile photo with this label, instead of a channel."
              selected={value === PRESENTER_PICK_ADMIN}
              onPress={() => choose(PRESENTER_PICK_ADMIN)}
            />
            {showOriginal ? (
              <OptionCard
                icon="smart-display"
                title={originalTitle ? `Original channel — ${originalTitle}` : 'Original channel'}
                sub="The channel this recording originally came from."
                selected={value === PRESENTER_PICK_ORIGINAL}
                onPress={() => choose(PRESENTER_PICK_ORIGINAL)}
              />
            ) : null}
            {APP_REGISTRY_CHANNELS.filter((c) => c.youtubeChannelId).map((c) => (
              <OptionCard
                key={c.youtubeChannelId}
                avatarUrl={resolvedAvatarById.get(c.youtubeChannelId) ?? c.avatarUrl}
                avatarLetter={c.title.charAt(0)}
                title={c.title}
                sub={c.handle ?? undefined}
                selected={value === c.youtubeChannelId}
                onPress={() => choose(c.youtubeChannelId as string)}
              />
            ))}
            <Pressable style={styles.cancelRow} onPress={onClose} accessibilityRole="button">
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    fieldLabel: {
      ...typography.metadata,
      color: colors.textSecondary,
      marginBottom: spacing.xs,
      textTransform: 'uppercase',
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
      minHeight: 48,
      backgroundColor: colors.surface,
    },
    rowAvatar: { width: 28, height: 28, borderRadius: 14, backgroundColor: colors.surfaceVariant },
    rowAvatarBuiltInClip: { overflow: 'hidden' },
    rowAvatarFill: { width: 28, height: 28 },
    rowAvatarFallback: { alignItems: 'center', justifyContent: 'center' },
    rowAvatarLetter: { ...typography.chip, color: colors.textSecondary },
    rowText: { ...typography.body, color: colors.text, flex: 1 },
    backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
    backdropFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
    sheet: {
      zIndex: 1,
      backgroundColor: colors.surface,
      borderTopLeftRadius: radii.card,
      borderTopRightRadius: radii.card,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.sm,
      maxHeight: '82%',
      // Wide screens (SW v108, TV): cap and centre the sheet — see
      // CardActionSheet. Never binds at phone widths.
      width: '100%',
      maxWidth: 560,
      alignSelf: 'center',
    },
    handle: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      borderRadius: radii.pill,
      backgroundColor: colors.border,
      marginBottom: spacing.md,
    },
    sheetTitle: { ...typography.sectionTitle, color: colors.text, marginBottom: spacing.md },
    sheetScroll: { flexShrink: 1 },
    sheetBody: { gap: spacing.sm, paddingBottom: spacing.xxl },
    cancelRow: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
    cancelText: { ...typography.chip, color: colors.textSecondary },
  });

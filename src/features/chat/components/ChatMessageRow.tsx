import React, { useMemo, useState } from 'react';
import type { ImageSource } from 'expo-image';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { spacing, useTheme, type ThemeColors } from '../../../theme';
import { formatChatTime } from '../../../lib/format';
import { SMALL_ICON_HIT_SLOP } from '../../../lib/touch';
import { avatarById } from '../../../config/avatars';
import type { ChatMessageWithAuthor } from '../types';
import { ChatAvatar } from './ChatAvatar';

interface ChatMessageRowProps {
  message: ChatMessageWithAuthor;
  /** True when this row is the signed-in user's own message. */
  isOwn?: boolean;
  /**
   * The signed-in user's own profile photo, passed by the host ONLY
   * for the user's own rows.
   */
  ownAvatarUrl?: string | null;
  /**
   * The user's chosen built-in avatar, passed by the host ONLY for
   * the user's own rows (same rule as ownAvatarUrl): when a pick
   * exists it is what their own rows show (user order, 29 Nov 2026).
   * OTHER authors' picks arrive inside the message's author payload
   * (migration 0009) and are resolved by the row itself — every
   * member's chosen avatar renders, not just the viewer's own.
   */
  ownBuiltInSource?: ImageSource | null;
  /** Retry a failed optimistic send (own rows only). */
  onRetry?: (messageId: string) => void;
  /** Delete this stored message (own rows only, host-gated). */
  onDelete?: (messageId: string) => void;
  /**
   * Admin moderation: remove SOMEONE ELSE's message (host passes
   * this only when the viewer is an admin and the row is not
   * theirs). Wired to the is_removed moderation path.
   */
  onAdminRemove?: (messageId: string) => void;
}

/** Honest fallback when a member's name is not knowable to the caller. */
export const UNKNOWN_AUTHOR_LABEL = 'Sangat member';

/**
 * One chat row, per screenshot 07: 36px avatar at left; beside it one
 * flowing text block — the author's name in bold, then the message in
 * regular text, wrapping within the text block (continuation lines
 * align with the name, not the avatar). Vertical rhythm ≈11px between
 * rows. Emoji in the body render inline at text size (plain Text).
 */
export const ChatMessageRow = React.memo(function ChatMessageRow({
  message,
  isOwn = false,
  ownAvatarUrl,
  ownBuiltInSource,
  onRetry,
  onDelete,
  onAdminRemove,
}: ChatMessageRowProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  // Admin highlight (user order, 29 Nov 2026): an admin author's
  // rows carry a subtle full-bleed tint + an "Admin" badge, in
  // every theme (the tint is the theme's own surfaceVariant).
  const admin = Boolean(message.author.isAdmin);
  const canAdminRemove =
    !isOwn && Boolean(onAdminRemove) && message.delivery !== 'pending' && message.delivery !== 'failed';
  const name = message.author.displayName?.trim() ? message.author.displayName : UNKNOWN_AUTHOR_LABEL;
  const time = formatChatTime(message.created_at);
  const pending = message.delivery === 'pending';
  const failed = message.delivery === 'failed';
  // Identity resolution: own rows use the host-passed device pick /
  // photo (freshest); other authors use THEIR payload — their
  // built-in pick when they made one, else their real photo, else
  // the coloured initial (ChatAvatar's own precedence).
  const authorBuiltInSource = avatarById(message.author.avatarId)?.image ?? null;
  const canDelete = isOwn && Boolean(onDelete) && !pending && !failed;
  return (
    <View style={[styles.row, admin ? styles.rowAdmin : null, pending ? styles.rowPending : null]}>
      <ChatAvatar
        userId={message.user_id}
        displayName={message.author.displayName}
        avatarUrl={isOwn ? (ownAvatarUrl ?? null) : (message.author.avatarUrl ?? null)}
        builtInSource={isOwn ? (ownBuiltInSource ?? null) : authorBuiltInSource}
        isAdmin={admin}
      />
      <View style={styles.textWrap}>
        {admin ? (
          <View style={styles.adminBadge}>
            <Text style={styles.adminBadgeText}>Admin</Text>
          </View>
        ) : null}
        <Text style={styles.textBlock}>
          <Text style={styles.name}>{name}</Text>
          {time ? (
            <>
              <Text style={styles.gap}>{'  '}</Text>
              <Text style={styles.time}>{time}</Text>
            </>
          ) : null}
          <Text style={styles.gap}>{'  '}</Text>
          <Text style={styles.body}>{message.body}</Text>
        </Text>
        {failed ? (
          <Pressable
            onPress={() => onRetry?.(message.id)}
            accessibilityRole="button"
            accessibilityLabel="Retry sending this message"
            hitSlop={6}
          >
            <Text style={styles.failedText}>Not sent — tap to retry</Text>
          </Pressable>
        ) : null}
        {canDelete ? (
          <Pressable
            onPress={() => {
              if (confirmingDelete) {
                setConfirmingDelete(false);
                onDelete?.(message.id);
              } else {
                setConfirmingDelete(true);
              }
            }}
            hitSlop={SMALL_ICON_HIT_SLOP}
            accessibilityRole="button"
            accessibilityLabel={
              confirmingDelete ? 'Tap again to delete your message' : 'Delete your message'
            }
            style={styles.deleteRow}
          >
            <MaterialIcons
              name="delete-outline"
              size={16}
              color={confirmingDelete ? colors.accent : colors.textSecondary}
            />
            <Text style={[styles.deleteText, confirmingDelete && styles.deleteTextConfirm]}>
              {confirmingDelete ? 'Tap again to delete' : 'Delete'}
            </Text>
          </Pressable>
        ) : null}
        {canAdminRemove ? (
          <Pressable
            onPress={() => {
              if (confirmingRemove) {
                setConfirmingRemove(false);
                onAdminRemove?.(message.id);
              } else {
                setConfirmingRemove(true);
              }
            }}
            hitSlop={SMALL_ICON_HIT_SLOP}
            accessibilityRole="button"
            accessibilityLabel={
              confirmingRemove ? 'Tap again to remove this message' : 'Remove this message (admin)'
            }
            style={styles.deleteRow}
          >
            <MaterialIcons
              name="delete-outline"
              size={16}
              color={confirmingRemove ? colors.accent : colors.textSecondary}
            />
            <Text style={[styles.deleteText, confirmingRemove && styles.deleteTextConfirm]}>
              {confirmingRemove ? 'Tap again to remove' : 'Remove'}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: spacing.lg,
    paddingVertical: 5.5, // ≈11px rhythm between rows
  },
  rowPending: { opacity: 0.6 },
  // Admin highlight tint: the theme's own raised surface — subtle
  // in dark, light and Advanced cream themes alike.
  rowAdmin: { backgroundColor: colors.surfaceVariant },
  adminBadge: {
    alignSelf: 'flex-start',
    backgroundColor: colors.subscribeBackground,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    marginBottom: 2,
  },
  adminBadgeText: {
    fontSize: 10,
    lineHeight: 13,
    fontWeight: '700',
    letterSpacing: 0.4,
    color: colors.subscribeText,
  },
  textWrap: {
    flex: 1,
    marginLeft: spacing.md,
  },
  textBlock: {
    fontSize: 14,
    lineHeight: 20,
  },
  time: {
    fontSize: 12,
    lineHeight: 20,
    color: colors.textSecondary,
  },
  failedText: {
    fontSize: 12,
    lineHeight: 16,
    color: colors.danger,
    fontWeight: '600',
    marginTop: 2,
  },
  deleteRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: spacing.xs,
    alignSelf: 'flex-start',
  },
  deleteText: { fontSize: 12, color: colors.textSecondary },
  deleteTextConfirm: { color: colors.danger, fontWeight: '600' },
  name: {
    fontSize: 14,
    lineHeight: 20,
    // YouTube renders chat author names semibold grey, not bold.
    fontWeight: '600',
    color: colors.textSecondary,
  },
  gap: {
    fontSize: 14,
  },
  body: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '400',
    color: colors.text,
  },
});

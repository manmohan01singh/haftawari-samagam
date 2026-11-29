import React, { useMemo } from 'react';
import type { ImageSource } from 'expo-image';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { spacing, useTheme, type ThemeColors } from '../../../theme';
import { formatChatTime } from '../../../lib/format';
import type { ChatMessageWithAuthor } from '../types';
import { ChatAvatar } from './ChatAvatar';

interface ChatMessageRowProps {
  message: ChatMessageWithAuthor;
  /**
   * The signed-in user's own profile photo, passed by the host ONLY
   * for the user's own rows. Other participants' avatar data does
   * not exist in the chat payload (names only), so their rows keep
   * the coloured initial — never a fabricated photo.
   */
  ownAvatarUrl?: string | null;
  /**
   * The user's chosen built-in avatar, passed by the host ONLY for
   * the user's own rows (same rule as ownAvatarUrl): when a pick
   * exists it is what their own rows show (user order, 29 Nov 2026).
   */
  ownBuiltInSource?: ImageSource | null;
  /** Retry a failed optimistic send (own rows only). */
  onRetry?: (messageId: string) => void;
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
  ownAvatarUrl,
  ownBuiltInSource,
  onRetry,
}: ChatMessageRowProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const name = message.author.displayName?.trim() ? message.author.displayName : UNKNOWN_AUTHOR_LABEL;
  const time = formatChatTime(message.created_at);
  const pending = message.delivery === 'pending';
  const failed = message.delivery === 'failed';
  return (
    <View style={[styles.row, pending ? styles.rowPending : null]}>
      <ChatAvatar
        userId={message.user_id}
        displayName={message.author.displayName}
        avatarUrl={ownAvatarUrl ?? null}
        builtInSource={ownBuiltInSource ?? null}
      />
      <View style={styles.textWrap}>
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

import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  FlatList,
  KeyboardAvoidingView,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import {
  nativeApp,
  radii,
  spacing,
  typography,
  useTheme,
  type ThemeColors,
} from '../../../theme';
import { formatCount, timeAgo } from '../../../lib/format';
import { ICON_HIT_SLOP, SMALL_ICON_HIT_SLOP } from '../../../lib/touch';
import type { ImageSource } from 'expo-image';
import { ChatAvatar } from '../../chat/components/ChatAvatar';
import { UNKNOWN_AUTHOR_LABEL } from '../../chat/components/ChatMessageRow';
import { avatarById } from '../../../config/avatars';
import { useOwnBuiltInAvatarSource } from '../../avatar/useOwnBuiltInAvatar';
import type { useVideoEngagement } from '../useVideoEngagement';
import type { VideoCommentWithAuthor } from '../videoEngagementService';

type Engagement = ReturnType<typeof useVideoEngagement>;

export interface VideoCommentsSheetProps {
  engagement: Engagement;
  /** Signed-in user (id + real display name), or null when signed out. */
  user: { id: string; displayName: string | null; avatarUrl: string | null } | null;
  onClose?: () => void;
  /** Tapping the sign-in prompt (signed-out composer). */
  onSignInPress?: () => void;
  /**
   * Presentation variant. 'sheet' (default): the stable HALF-screen
   * sheet the user ordered for recordings. 'livePanel': the panel
   * fills its host edge-to-edge — Watch hosts it inline directly
   * under the player for LIVE broadcasts, so it spans player-bottom
   * → screen-bottom like YouTube's live chat (user order, 29 Nov
   * 2026); the 50% cap does NOT apply to this presentation.
   */
  variant?: 'sheet' | 'livePanel';
  /**
   * The video is LIVE: the surface is presented as the broadcast's
   * live chat — header reads "Live chat", not "Sangat comments"
   * (user order, 29 Nov 2026). Presentation only; the data is the
   * same Sangat comments stream, realtime since v63.
   */
  live?: boolean;
  /**
   * The viewer is an admin: they can delete ANY comment in context
   * (RLS has allowed owner-or-admin since 0005), and admin-authored
   * comments render highlighted + pinned at the top.
   */
  viewerIsAdmin?: boolean;
}

const MAX_COMMENT_LENGTH = 1000;

// The sheet root needs an animated transform (drag-to-dismiss) —
// KeyboardAvoidingView's own style typing rejects Animated values,
// so wrap it once (same pattern as SessionChat).
const AnimatedKeyboardAvoidingView = Animated.createAnimatedComponent(KeyboardAvoidingView);

/** One comment row: avatar, name + relative time, body; own rows get a delete affordance. */
const VideoCommentRow = React.memo(function VideoCommentRow({
  comment,
  isOwn,
  viewerIsAdmin,
  ownAvatarUrl,
  ownBuiltInSource,
  onDelete,
}: {
  comment: VideoCommentWithAuthor;
  isOwn: boolean;
  /** The viewer is an admin — they may delete ANY row (RLS 0005). */
  viewerIsAdmin: boolean;
  ownAvatarUrl: string | null;
  /** The user's built-in avatar pick, for their OWN rows only. */
  ownBuiltInSource: ImageSource | null;
  onDelete: (commentId: string) => void;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [confirming, setConfirming] = useState(false);
  const name = comment.author.displayName?.trim()
    ? comment.author.displayName
    : UNKNOWN_AUTHOR_LABEL;
  // Admin highlight (user order, 29 Nov 2026): the author's admin
  // flag comes from the author payload (migration 0011); the
  // viewer's OWN rows also honour the viewer's known admin state,
  // so their fresh comments highlight even before a refetch.
  const admin = comment.author.isAdmin || (isOwn && viewerIsAdmin);
  const canDelete = isOwn || viewerIsAdmin;
  // Every author's identity renders, not just the viewer's own
  // (migration 0009): another member's built-in pick comes from the
  // author payload, and a member with a real photo and no pick
  // keeps photo-first. Own rows keep the device pick/photo exactly
  // as before (it is fresher than any payload).
  const authorBuiltInSource = avatarById(comment.author.avatarId)?.image ?? null;
  return (
    <View style={[styles.row, admin ? styles.rowAdmin : null]}>
      <ChatAvatar
        userId={comment.user_id}
        displayName={comment.author.displayName}
        avatarUrl={isOwn ? ownAvatarUrl : comment.author.avatarUrl}
        builtInSource={isOwn ? ownBuiltInSource : authorBuiltInSource}
      />
      <View style={styles.rowMain}>
        {admin ? (
          <View style={styles.adminBadge}>
            <Text style={styles.adminBadgeText}>Admin</Text>
          </View>
        ) : null}
        <Text style={styles.rowMeta}>
          <Text style={styles.rowName}>{name}</Text>
          <Text style={styles.rowTime}>{`  ·  ${timeAgo(comment.created_at)}`}</Text>
        </Text>
        <Text style={styles.rowBody}>{comment.body}</Text>
        {canDelete ? (
          <Pressable
            onPress={() => {
              if (confirming) {
                setConfirming(false);
                onDelete(comment.id);
              } else {
                setConfirming(true);
              }
            }}
            hitSlop={SMALL_ICON_HIT_SLOP}
            accessibilityRole="button"
            accessibilityLabel={
              confirming
                ? 'Tap again to delete'
                : isOwn
                  ? 'Delete your comment'
                  : 'Delete this comment (admin)'
            }
            style={styles.deleteRow}
          >
            <MaterialIcons
              name="delete-outline"
              size={16}
              color={confirming ? colors.accent : colors.textSecondary}
            />
            <Text style={[styles.deleteText, confirming && styles.deleteTextConfirm]}>
              {confirming ? 'Tap again to delete' : 'Delete'}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});

/**
 * Comments sheet for a RECORDED video (Phase 13) — the full list +
 * composer behind the Watch page's Comments preview row. Chrome
 * follows SessionChat (drag handle, bold header, close ×, input
 * pill) so the two sheets feel like one app; the data is entirely
 * separate (video_comments, public-read, no join gate).
 *
 * States are honest: signed-out → a sign-in prompt instead of a
 * composer (no fake posting); backend missing (migration 0005 not
 * applied yet) → a clear "not available yet" state; empty → an
 * explicit no-comments state. Only real rows are ever listed.
 */
export function VideoCommentsSheet({
  engagement,
  user,
  onClose,
  onSignInPress,
  variant = 'sheet',
  live = false,
  viewerIsAdmin = false,
}: VideoCommentsSheetProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const isPanel = variant === 'livePanel';
  const { height: windowHeight } = useWindowDimensions();
  // HEIGHT — HALF SCREEN, FIXED (user order, 29 Nov 2026: the
  // comments popup "full screen te na jave, hun half nalo vadd ho
  // reha hai" — it was 85%). The height is captured ONCE when the
  // sheet mounts (the hosts mount it on open) at the token ratio
  // and never recomputed while it is open: the keyboard opening,
  // typing, posting and realtime arrivals must not resize, jump or
  // shift the sheet ("stable hon comment krna"). The keyboard's
  // room comes out of the LIST area instead — KeyboardAvoidingView
  // below uses behavior="padding", which pads INSIDE this fixed
  // height, so the composer stays pinned and visible above the
  // keyboard while the list shrinks; the sheet neither grows past
  // the cap nor collapses.
  const [sheetHeight] = useState(() =>
    Math.round(windowHeight * nativeApp.watchSheet.commentsHeightRatio),
  );
  // Drag-to-dismiss within the cap: drag the handle/header region
  // down past the snap threshold to close; a shorter drag springs
  // back. Move-based claiming (like SessionChat) so taps on the
  // close × still land, and the list scrolls independently. The
  // Animated.Value is held in state, not a ref: this repo's hooks
  // lint bars ref reads during render (the AvatarPickerSheet
  // pattern), and the value is read during render for the style.
  const [dragY] = useState(() => new Animated.Value(0));
  const dragResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_evt, gesture) => gesture.dy > 4,
        onPanResponderMove: (_evt, gesture) => {
          dragY.setValue(Math.max(0, gesture.dy));
        },
        onPanResponderRelease: (_evt, gesture) => {
          if (gesture.dy > nativeApp.chatSheet.dragSnapThreshold) {
            dragY.setValue(0);
            onClose?.();
          } else {
            Animated.spring(dragY, {
              toValue: 0,
              damping: 26,
              stiffness: 260,
              useNativeDriver: false,
            }).start();
          }
        },
        onPanResponderTerminate: () => {
          Animated.spring(dragY, {
            toValue: 0,
            damping: 26,
            stiffness: 260,
            useNativeDriver: false,
          }).start();
        },
      }),
    [dragY, onClose],
  );
  const [draft, setDraft] = useState('');
  const inputRef = useRef<React.ElementRef<typeof TextInput>>(null);
  const {
    commentsStatus,
    comments,
    commentCount,
    commentsHasMore,
    loadingMore,
    loadMoreComments,
    posting,
    postError,
    postComment,
    deleteComment,
    deleteError,
    retryLoad,
  } = engagement;

  // The user's chosen built-in avatar (device-local pick): their
  // OWN comment rows and the composer identity row show it when
  // one is picked (user order, 29 Nov 2026 — the screenshot showed
  // the purple initial in exactly these two spots).
  const ownBuiltInSource = useOwnBuiltInAvatarSource();

  // ADMIN PINNING (user order, 29 Nov 2026: "admin da comment
  // upar rehna chahida"): admin-authored comments float above
  // ordinary comments — newest admin first within the pinned
  // block (the list is newest-first, and this is a stable
  // partition, so relative order inside each block is preserved)
  // — while ordinary comments keep their order below. Applied to
  // the LOADED window: pages fetched later join the partition on
  // arrival. The viewer's own rows count as admin rows when the
  // viewer is an admin (their payload flag can lag a refetch).
  const displayComments = useMemo(() => {
    const pinned: VideoCommentWithAuthor[] = [];
    const rest: VideoCommentWithAuthor[] = [];
    for (const c of comments) {
      const adminAuthor =
        c.author.isAdmin || (viewerIsAdmin && Boolean(user) && c.user_id === user?.id);
      (adminAuthor ? pinned : rest).push(c);
    }
    return pinned.length > 0 ? [...pinned, ...rest] : comments;
  }, [comments, viewerIsAdmin, user]);

  const renderItem = useCallback(
    ({ item }: { item: VideoCommentWithAuthor }) => (
      <VideoCommentRow
        comment={item}
        isOwn={Boolean(user) && item.user_id === user?.id}
        viewerIsAdmin={viewerIsAdmin}
        ownAvatarUrl={user?.avatarUrl ?? null}
        ownBuiltInSource={ownBuiltInSource}
        onDelete={(id) => void deleteComment(id)}
      />
    ),
    [user, viewerIsAdmin, deleteComment, ownBuiltInSource],
  );
  const keyExtractor = useCallback((item: VideoCommentWithAuthor) => item.id, []);

  const handleSend = useCallback(async () => {
    if (!draft.trim() || posting) return;
    const sent = await postComment(draft);
    if (sent) {
      setDraft('');
      inputRef.current?.focus();
    }
  }, [draft, posting, postComment]);

  let body: React.ReactNode;
  if (commentsStatus === 'loading') {
    body = (
      <View style={styles.centerState}>
        <ActivityIndicator color={colors.textSecondary} />
      </View>
    );
  } else if (commentsStatus === 'unavailable') {
    body = (
      <View style={styles.centerState}>
        <Text style={styles.stateTitle}>Comments are not available yet</Text>
        <Text style={styles.stateMessage}>
          Comments for recordings are still being set up. Please check back soon.
        </Text>
      </View>
    );
  } else if (commentsStatus === 'error') {
    body = (
      <View style={styles.centerState}>
        <Text style={styles.stateTitle}>Comments could not be loaded</Text>
        <Text style={styles.stateMessage}>Something went wrong while loading comments.</Text>
        <Pressable style={styles.stateButton} onPress={() => void retryLoad()} accessibilityRole="button">
          <Text style={styles.stateButtonText}>Retry</Text>
        </Pressable>
      </View>
    );
  } else if (comments.length === 0) {
    body = (
      <View style={styles.centerState}>
        <Text style={styles.stateTitle}>No comments yet</Text>
        <Text style={styles.stateMessage}>
          {live
            ? 'Be the first to share in the live chat.'
            : 'Be the first to share about this recording.'}
        </Text>
      </View>
    );
  } else {
    body = (
      <FlatList
        data={displayComments}
        // Pin re-ordering and realtime prepends must not yank a
        // reader who has scrolled down: the viewport stays
        // anchored to the row they are reading.
        maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        onEndReached={commentsHasMore ? () => void loadMoreComments() : undefined}
        onEndReachedThreshold={0.4}
        ListFooterComponent={
          loadingMore ? (
            <View style={styles.loadingMore}>
              <ActivityIndicator size="small" color={colors.textSecondary} />
            </View>
          ) : undefined
        }
        contentContainerStyle={styles.listContent}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={20}
        maxToRenderPerBatch={20}
        windowSize={11}
        style={styles.list}
      />
    );
  }

  const identityName = user?.displayName?.trim() ? user.displayName : null;

  return (
    <AnimatedKeyboardAvoidingView
      style={
        isPanel
          ? // Live panel: fill the host (Watch places it directly
            // under the player, flex:1 to the screen bottom) — no
            // fixed height, no drag transform.
            [styles.sheet, styles.panelFill]
          : [styles.sheet, { height: sheetHeight, transform: [{ translateY: dragY }] }]
      }
      behavior="padding"
    >
      {/* Drag region: handle + header. In sheet hosting, dragging
          down past the snap threshold dismisses; the list below
          scrolls on its own. In live-panel hosting the frame is
          fixed by the layout, so no drag handlers attach — the
          handle stays as the visual anchor the reference shows. */}
      <View {...(isPanel ? {} : dragResponder.panHandlers)}>
        <View style={styles.handleRow}>
          <View style={styles.dragHandle} />
        </View>
        <View style={styles.headerRow}>
          <Text style={styles.title}>{live ? 'Live chat' : 'Sangat comments'}</Text>
          {commentsStatus === 'ready' && commentCount != null ? (
            <Text style={styles.headerCount}>{formatCount(commentCount)}</Text>
          ) : null}
          <View style={styles.headerSpacer} />
          {onClose ? (
            <Pressable
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Close comments"
              hitSlop={ICON_HIT_SLOP}
            >
              <MaterialIcons name="close" size={24} color={colors.text} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <View style={styles.listArea}>{body}</View>

      {commentsStatus !== 'unavailable' ? (
        user ? (
          <>
            <View style={styles.identityRow}>
              <ChatAvatar
                userId={user.id}
                displayName={identityName}
                avatarUrl={user.avatarUrl ?? null}
                builtInSource={ownBuiltInSource}
                size={24}
              />
              <Text style={styles.identityText}>
                {identityName
                  ? `Comment publicly as ${identityName}`
                  : 'Comment publicly — no display name is set on your profile.'}
              </Text>
            </View>
            {postError ? (
              <Text style={styles.errorText} accessibilityRole="alert">
                {postError} Your draft is kept below — tap Send to retry.
              </Text>
            ) : null}
            {deleteError ? (
              <Text style={styles.errorText} accessibilityRole="alert">
                {deleteError}
              </Text>
            ) : null}
            <View style={styles.inputRow}>
              <View style={styles.inputPill}>
                <TextInput
                  ref={inputRef}
                  style={styles.input}
                  value={draft}
                  onChangeText={setDraft}
                  placeholder="Add a comment…"
                  placeholderTextColor={colors.textSecondary}
                  maxLength={MAX_COMMENT_LENGTH}
                  multiline
                  returnKeyType="send"
                  onSubmitEditing={() => void handleSend()}
                  blurOnSubmit={false}
                  enterKeyHint="send"
                />
                <Pressable
                  onPress={() => void handleSend()}
                  disabled={!draft.trim() || posting}
                  accessibilityRole="button"
                  accessibilityLabel="Post comment"
                  accessibilityState={{ disabled: !draft.trim() || posting }}
                  hitSlop={SMALL_ICON_HIT_SLOP}
                  style={!draft.trim() ? styles.sendDisabled : undefined}
                >
                  {posting ? (
                    <ActivityIndicator size="small" color={colors.accent} />
                  ) : (
                    <MaterialIcons
                      name="send"
                      size={22}
                      color={draft.trim() ? colors.accent : colors.textSecondary}
                    />
                  )}
                </Pressable>
              </View>
            </View>
          </>
        ) : (
          <View style={styles.signInRow}>
            <Pressable
              style={styles.stateButton}
              onPress={onSignInPress}
              accessibilityRole="button"
            >
              <Text style={styles.stateButtonText}>Sign in to comment</Text>
            </Pressable>
          </View>
        )
      ) : null}
    </AnimatedKeyboardAvoidingView>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: nativeApp.watchSheet.topRadius,
    borderTopRightRadius: nativeApp.watchSheet.topRadius,
    overflow: 'hidden',
  },
  handleRow: { alignItems: 'center', paddingTop: spacing.sm, paddingBottom: spacing.xs },
  dragHandle: {
    width: nativeApp.watchSheet.dragHandleWidth,
    height: nativeApp.watchSheet.dragHandleHeight,
    borderRadius: radii.pill,
    backgroundColor: colors.border,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.sm,
    gap: spacing.sm,
  },
  // Sheet-title parity (deepest-audit fix): matches SessionChat's
  // "Live chat" header exactly — the two sheets share a gesture
  // and a screen, and YouTube's sheet titles are compact
  // semibold, not page headlines (this was 24/30/700).
  title: { fontSize: 18, lineHeight: 24, fontWeight: '600', color: colors.text },
  headerCount: { ...typography.body, color: colors.textSecondary },
  headerSpacer: { flex: 1 },
  listArea: { flex: 1, minHeight: 0 },
  list: { flex: 1 },
  listContent: { paddingVertical: spacing.sm },
  loadingMore: { paddingVertical: spacing.md, alignItems: 'center' },
  // Live-panel hosting: fill the host region exactly (Watch puts
  // this directly under the player, flex:1 to the screen bottom).
  panelFill: { flex: 1 },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  // Admin highlight tint (same treatment as the chat rows).
  rowAdmin: { backgroundColor: colors.surfaceVariant },
  adminBadge: {
    alignSelf: 'flex-start',
    backgroundColor: colors.subscribeBackground,
    borderRadius: radii.pill,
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
  rowMain: { flex: 1, marginLeft: spacing.md },
  rowMeta: { fontSize: 13, lineHeight: 18 },
  rowName: { fontWeight: '700', color: colors.textSecondary },
  rowTime: { color: colors.textSecondary },
  rowBody: { fontSize: 14, lineHeight: 20, color: colors.text, marginTop: 1 },
  deleteRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: spacing.xs,
    alignSelf: 'flex-start',
  },
  deleteText: { fontSize: 12, color: colors.textSecondary },
  deleteTextConfirm: { color: colors.danger, fontWeight: '600' },
  centerState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
  },
  stateTitle: { ...typography.sectionTitle, color: colors.text, textAlign: 'center' },
  stateMessage: {
    ...typography.body,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.sm,
  },
  stateButton: {
    marginTop: spacing.lg,
    backgroundColor: colors.subscribeBackground,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
  },
  stateButtonText: { ...typography.chip, color: colors.subscribeText },
  identityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
  },
  identityText: { ...typography.metadata, color: colors.textSecondary, flex: 1 },
  errorText: {
    ...typography.metadata,
    color: colors.danger,
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
  },
  inputRow: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.md,
  },
  inputPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    minHeight: 44,
    gap: spacing.sm,
  },
  input: { flex: 1, ...typography.body, color: colors.text, maxHeight: 100, paddingVertical: 2 },
  sendDisabled: { opacity: 0.5 },
  signInRow: { alignItems: 'center', paddingBottom: spacing.lg },
});

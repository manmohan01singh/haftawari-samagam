import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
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
   * 2026); the 50% cap does NOT apply to this presentation. The
   * panel presents the stream as a CHRONOLOGICAL CHAT — oldest at
   * the top, new messages at the BOTTOM, view following the tail
   * (user correction, 29 Nov 2026: "nava comment thale aunge") —
   * with the removed LiveChatCard's UI language (chat header,
   * DP + pill + send-arrow composer, "New messages" pill). The
   * sheet keeps the comments order (newest first) + admin pin.
   */
  variant?: 'sheet' | 'livePanel';
  /**
   * Window-Y of the livePanel host's top edge (APK v3 item 4):
   * KeyboardAvoidingView's padding math assumes its frame fills the
   * window; a panel hosted BELOW the player under-pads by exactly
   * the host's top offset, leaving the composer under the keyboard.
   * The host measures itself (measureInWindow) and passes it here.
   * Applied ONLY to the livePanel variant — the sheet is
   * Modal-hosted and bottom-anchored, where the offset must stay 0
   * (v69 geometry lock). Web ignores it (plain-View root there).
   */
  keyboardVerticalOffset?: number;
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

/** One comment row: avatar, name + relative time, body; own rows get a delete affordance. */
const VideoCommentRow = React.memo(function VideoCommentRow({
  comment,
  isOwn,
  viewerIsAdmin,
  ownAvatarUrl,
  ownBuiltInSource,
  onRequestDelete,
}: {
  comment: VideoCommentWithAuthor;
  isOwn: boolean;
  /** The viewer is an admin — they may delete ANY row (RLS 0005). */
  viewerIsAdmin: boolean;
  ownAvatarUrl: string | null;
  /** The user's built-in avatar pick, for their OWN rows only. */
  ownBuiltInSource: ImageSource | null;
  /**
   * Ask the sheet to confirm deleting this comment. The confirm
   * itself is a bar PINNED above the list (see pendingDelete in
   * the sheet) — deliberately NOT a second tap on this row: the
   * row-local arm lived on a small target inside a list that
   * re-renders on every arrival and, in the live panel,
   * auto-scrolls to follow the tail, so rows moved under the
   * user's finger between the two taps and deletes landed only
   * intermittently (user report, 29 Nov 2026 — the server path
   * was verified correct; one of four stuck comments did land).
   */
  onRequestDelete: (comment: VideoCommentWithAuthor) => void;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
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
        isAdmin={admin}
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
            onPress={() => onRequestDelete(comment)}
            hitSlop={SMALL_ICON_HIT_SLOP}
            accessibilityRole="button"
            accessibilityLabel={isOwn ? 'Delete your comment' : 'Delete this comment (admin)'}
            style={styles.deleteRow}
          >
            <MaterialIcons name="delete-outline" size={16} color={colors.textSecondary} />
            <Text style={styles.deleteText}>Delete</Text>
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
  keyboardVerticalOffset = 0,
}: VideoCommentsSheetProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const isPanel = variant === 'livePanel';
  const { height: windowHeight, width: windowWidth } = useWindowDimensions();
  // Wide screens (SW v111, catalogue #18): at TV width the sheet
  // stretched into a huge empty white sheet. At >=1024 the SHEET
  // variant caps its width and centres (the SW v108 pattern the
  // other sheets use — 560 centred), keeping its bottom anchor
  // and its locked height exactly as they are. Below 1024 nothing
  // changes: the locked phone geometry (50% height, keyboard
  // never moving the page) is untouched, and the livePanel
  // variant — which must fill its host edge-to-edge — is exempt.
  const wideSheet = !isPanel && windowWidth >= 1024;
  // GEOMETRY — HALF SCREEN, LOCKED AT OPEN (user orders, 29 Nov
  // 2026: the comments popup stays half screen — it was 85% — and
  // "stable hon comment krna": no resize, jump or shift while
  // open). The sheet height AND the window height it was derived
  // from are captured ONCE when the sheet mounts (the hosts mount
  // it on open) and never recomputed: Chrome mutates the live
  // window height both when its URL bar shows/hides DURING a
  // scroll and when the keyboard opens, and everything in this
  // sheet's world that kept reading the live window (the host
  // backdrop, the page behind, this frame) reflowed with it —
  // the list lost scroll range mid-gesture ("pura comment uper
  // tk nhi ja reha, mid tk ruk janda") and the whole page moved
  // with the keyboard ("page pura na hille"). The hosts now lock
  // their backdrop (and Watch locks its page) at open too; this
  // component locks its own frame and takes the keyboard's room
  // out of the LIST area only (see kbInset below).
  const [sheetGeom] = useState(() => ({
    height: Math.round(windowHeight * nativeApp.watchSheet.commentsHeightRatio),
    windowHeight,
  }));
  const sheetHeight = sheetGeom.height;
  // NO drag-to-dismiss any more (removed in the stability pass,
  // 29 Nov 2026): the PanResponder claimed downward moves on the
  // header and wrote an animated translateY onto the sheet root —
  // a transformed ancestor over the list's scroll container, with
  // a spring that could fire while the reader was scrolling. The
  // sheet now never translates: it closes via the header ✕ and
  // the hosts' backdrop tap, exactly like before otherwise.
  //
  // WEB KEYBOARD INSET: react-native-web's KeyboardAvoidingView
  // is a no-op (its onKeyboardChange is an empty function — the
  // v63 "padding inside the fixed height" never engaged on the
  // PWA, so the keyboard was accommodated ONLY by the window
  // itself shrinking, which is what moved the page). On web the
  // sheet therefore measures the keyboard itself from
  // visualViewport while its input is focused — the visual
  // viewport's bottom edge is where the keyboard's top edge sits
  // — and applies the gap as bottom padding INSIDE this locked
  // frame: the composer rides directly above the keyboard, the
  // list area shrinks to fit, and neither the frame nor the page
  // behind moves. On native, KeyboardAvoidingView (below) does
  // the same job for real, so the inset stays 0 there.
  const isWeb = Platform.OS === 'web';
  const [inputFocused, setInputFocused] = useState(false);
  const [rawKbInset, setRawKbInset] = useState(0);
  useEffect(() => {
    if (!isWeb || isPanel || !inputFocused) return;
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;
    const update = () => {
      const inset = Math.round(sheetGeom.windowHeight - vv.height - vv.offsetTop);
      setRawKbInset(Math.max(0, inset));
    };
    // One deferred measure (the keyboard may already be up when
    // focus lands) + the live events; state is only ever written
    // from these callbacks, never synchronously from the effect.
    const raf = requestAnimationFrame(update);
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      cancelAnimationFrame(raf);
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [isWeb, isPanel, inputFocused, sheetGeom]);
  // The inset applies only while the sheet's own input holds
  // focus — derived at render, so blur releases it in the same
  // frame without an effect having to reset state.
  const kbInset = isWeb && !isPanel && inputFocused ? rawKbInset : 0;
  // The comment a row's Delete has named for deletion, or null.
  // While set, a confirm bar is pinned above the list (rendered
  // below the header) — it never scrolls with the list, so the
  // confirm tap lands on a still target in BOTH variants. See
  // the row's onRequestDelete for why the per-row second tap it
  // replaces failed intermittently.
  const [pendingDelete, setPendingDelete] = useState<VideoCommentWithAuthor | null>(null);
  // Every in-component close path clears a pending confirm
  // first: a stale "Delete this comment?" must never greet the
  // next open. (Both hosts also unmount this component on
  // close, which clears the state with it.)
  const handleClose = useCallback(() => {
    setPendingDelete(null);
    onClose?.();
  }, [onClose]);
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

  // ── Pinned delete-confirm bar (see pendingDelete above) ──
  // Another row's Delete simply replaces the pending comment.
  const requestDelete = useCallback((comment: VideoCommentWithAuthor) => {
    setPendingDelete(comment);
  }, []);
  // A pending confirm must never outlive its comment: if the row
  // leaves the loaded list — deleted on another device, or the
  // list reset because the video changed — the bar goes with it.
  // Derived at render (not an effect) from the same list the
  // rows render from, so the bar and the row vanish together.
  const visiblePendingDelete =
    pendingDelete && comments.some((c) => c.id === pendingDelete.id)
      ? pendingDelete
      : null;
  const confirmDelete = useCallback(() => {
    if (!visiblePendingDelete) return;
    const id = visiblePendingDelete.id;
    // Clear regardless of outcome: the hook's delete flow
    // surfaces failures itself (deleteError line + the row is
    // restored), so the bar never needs to linger for a retry.
    setPendingDelete(null);
    void deleteComment(id);
  }, [visiblePendingDelete, deleteComment]);
  const cancelDelete = useCallback(() => setPendingDelete(null), []);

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
    if (isPanel) {
      // LIVE PANEL — chronological chat flow (user correction,
      // 29 Nov 2026): the hook holds the stream newest-first; the
      // panel presents it oldest → newest so new messages land at
      // the BOTTOM and the view follows the tail, exactly like a
      // live chat. NO admin pinning in this presentation — a pin
      // fights the tail flow (the same reasoning that kept session
      // chat unpinned in v66); the Admin badge + highlight on the
      // rows themselves stay.
      return [...comments].reverse();
    }
    const pinned: VideoCommentWithAuthor[] = [];
    const rest: VideoCommentWithAuthor[] = [];
    for (const c of comments) {
      const adminAuthor =
        c.author.isAdmin || (viewerIsAdmin && Boolean(user) && c.user_id === user?.id);
      (adminAuthor ? pinned : rest).push(c);
    }
    return pinned.length > 0 ? [...pinned, ...rest] : comments;
  }, [comments, viewerIsAdmin, user, isPanel]);

  const renderItem = useCallback(
    ({ item }: { item: VideoCommentWithAuthor }) => (
      <VideoCommentRow
        comment={item}
        isOwn={Boolean(user) && item.user_id === user?.id}
        viewerIsAdmin={viewerIsAdmin}
        ownAvatarUrl={user?.avatarUrl ?? null}
        ownBuiltInSource={ownBuiltInSource}
        onRequestDelete={requestDelete}
      />
    ),
    [user, viewerIsAdmin, requestDelete, ownBuiltInSource],
  );
  const keyExtractor = useCallback((item: VideoCommentWithAuthor) => item.id, []);

  // ── Live-panel tail following (LiveChatCard's Phase-2 behaviour,
  // carried over with its UI): the panel scrolls to the newest
  // message ONLY when the reader is already at/near the bottom —
  // or has just posted — and otherwise offers a "New messages"
  // pill instead of yanking the scroll. Sheet hosting never uses
  // any of this (its list is newest-first with MVCP anchoring).
  const listRef = useRef<FlatList<VideoCommentWithAuthor>>(null);
  const atBottomRef = useRef(true);
  const panelCountRef = useRef(0);
  const [showNewPill, setShowNewPill] = useState(false);
  const panelCount = displayComments.length;
  useEffect(() => {
    if (!isPanel) return;
    if (panelCount > panelCountRef.current) {
      if (atBottomRef.current) {
        requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
      } else if (panelCountRef.current > 0) {
        setShowNewPill(true);
      }
    }
    panelCountRef.current = panelCount;
  }, [isPanel, panelCount]);
  const handlePanelScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
      const distance = contentSize.height - layoutMeasurement.height - contentOffset.y;
      const atBottom = distance < 80;
      atBottomRef.current = atBottom;
      if (atBottom) setShowNewPill(false);
    },
    [],
  );
  const jumpToLatest = useCallback(() => {
    setShowNewPill(false);
    atBottomRef.current = true;
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  const handleSend = useCallback(async () => {
    if (!draft.trim() || posting) return;
    const sent = await postComment(draft);
    if (sent) {
      setDraft('');
      if (isPanel) {
        // The sender always lands on their own message (chat
        // behaviour): force the tail follow for this arrival.
        atBottomRef.current = true;
        setShowNewPill(false);
        requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
      }
      inputRef.current?.focus();
    }
  }, [draft, posting, postComment, isPanel]);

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
        {isPanel ? null : <Text style={styles.stateTitle}>No comments yet</Text>}
        <Text style={styles.stateMessage}>
          {isPanel
            ? // The removed LiveChatCard's empty line, verbatim —
              // the panel inherits its UI language.
              'No messages yet — the sangat is listening.'
            : live
              ? 'Be the first to share in the live chat.'
              : 'Be the first to share about this recording.'}
        </Text>
      </View>
    );
  } else {
    body = (
      <FlatList
        ref={isPanel ? listRef : undefined}
        data={displayComments}
        // SHEET: pin re-ordering and realtime prepends must not
        // yank a reader who has scrolled down — the viewport stays
        // anchored to the row they are reading (MVCP). PANEL: no
        // MVCP — the list is chronological and the tail-follow
        // machinery above owns the scroll.
        maintainVisibleContentPosition={isPanel ? undefined : { minIndexForVisible: 0 }}
        onScroll={isPanel ? handlePanelScroll : undefined}
        scrollEventThrottle={isPanel ? 100 : undefined}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        // Paging older comments is a SHEET behaviour: in the panel
        // the list end IS the newest message, so onEndReached must
        // never fire a history page there (the panel works within
        // the hook's newest-300 window, like the old card's 100).
        onEndReached={!isPanel && commentsHasMore ? () => void loadMoreComments() : undefined}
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

  const content = (
    <>
      {/* Handle + header. The handle is a visual anchor only —
          the sheet no longer drags (see the geometry note at the
          top of the component); it closes via the ✕ here and the
          hosts' backdrop tap. */}
      <View>
        <View style={styles.handleRow}>
          <View style={styles.dragHandle} />
        </View>
        <View style={styles.headerRow}>
          {isPanel ? <MaterialIcons name="chat" size={18} color={colors.text} /> : null}
          <Text style={styles.title}>{live ? 'Live chat' : 'Sangat comments'}</Text>
          {commentsStatus === 'ready' && commentCount != null ? (
            <Text style={styles.headerCount}>{formatCount(commentCount)}</Text>
          ) : null}
          <View style={styles.headerSpacer} />
          {/* This ✕ is the sheet's ONE labelled close control
              (catalogue #18): the modal hosts' backdrop tap areas
              must stay UNLABELLED dismiss gestures — when they
              also carried accessibilityLabel="Close comments" the
              DOM held two identical close buttons. */}
          {onClose ? (
            <Pressable
              onPress={handleClose}
              accessibilityRole="button"
              accessibilityLabel="Close comments"
              hitSlop={ICON_HIT_SLOP}
            >
              <MaterialIcons name="close" size={24} color={colors.text} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <View style={styles.listArea}>
        {visiblePendingDelete ? (
          // Pinned confirm bar: a sibling ABOVE the list (never
          // inside the FlatList), so it holds still while the
          // list scrolls or follows the tail beneath it.
          <View style={styles.confirmBar}>
            <View style={styles.confirmTextWrap}>
              <Text style={styles.confirmTitle}>Delete this comment?</Text>
              <Text style={styles.confirmBody} numberOfLines={1}>
                {visiblePendingDelete.body}
              </Text>
            </View>
            <Pressable
              onPress={confirmDelete}
              accessibilityRole="button"
              accessibilityLabel="Delete comment"
              hitSlop={SMALL_ICON_HIT_SLOP}
              style={styles.confirmAction}
            >
              <Text style={styles.confirmDeleteText}>Delete</Text>
            </Pressable>
            <Pressable
              onPress={cancelDelete}
              accessibilityRole="button"
              accessibilityLabel="Cancel delete"
              hitSlop={SMALL_ICON_HIT_SLOP}
              style={styles.confirmAction}
            >
              <Text style={styles.confirmCancelText}>Cancel</Text>
            </Pressable>
          </View>
        ) : null}
        {body}
        {isPanel && showNewPill ? (
          <Pressable
            style={styles.newPill}
            onPress={jumpToLatest}
            accessibilityRole="button"
            accessibilityLabel="Jump to the newest messages"
          >
            <MaterialIcons name="arrow-downward" size={14} color={colors.subscribeText} />
            <Text style={styles.newPillText}>New messages</Text>
          </Pressable>
        ) : null}
      </View>

      {commentsStatus !== 'unavailable' ? (
        user ? (
          <>
            {isPanel ? null : (
              <View style={styles.identityRow}>
                <ChatAvatar
                  userId={user.id}
                  displayName={identityName}
                  avatarUrl={user.avatarUrl ?? null}
                  builtInSource={ownBuiltInSource}
                  size={24}
                  isAdmin={viewerIsAdmin}
                />
                <Text style={styles.identityText}>
                  {identityName
                    ? `Comment publicly as ${identityName}`
                    : 'Comment publicly — no display name is set on your profile.'}
                </Text>
              </View>
            )}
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
            {isPanel ? (
              // The removed LiveChatCard's composer, verbatim in
              // shape: the viewer's own DP, a pill input ("Chat…"),
              // and a send arrow OUTSIDE the pill — over the same
              // working comments stream underneath.
              <View style={styles.chatComposerRow}>
                <ChatAvatar
                  userId={user.id}
                  displayName={identityName}
                  avatarUrl={user.avatarUrl ?? null}
                  builtInSource={ownBuiltInSource}
                  size={32}
                  isAdmin={viewerIsAdmin}
                />
                <View style={styles.chatInputPill}>
                  <TextInput
                    ref={inputRef}
                    style={styles.chatInput}
                    value={draft}
                    onChangeText={setDraft}
                    onFocus={() => setInputFocused(true)}
                    onBlur={() => setInputFocused(false)}
                    placeholder="Chat…"
                    placeholderTextColor={colors.textSecondary}
                    maxLength={MAX_COMMENT_LENGTH}
                    returnKeyType="send"
                    onSubmitEditing={() => void handleSend()}
                    blurOnSubmit={false}
                    enterKeyHint="send"
                  />
                </View>
                <Pressable
                  onPress={() => void handleSend()}
                  disabled={!draft.trim() || posting}
                  accessibilityRole="button"
                  accessibilityLabel="Send message"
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
            ) : (
              <View style={styles.inputRow}>
                <View style={styles.inputPill}>
                  <TextInput
                    ref={inputRef}
                    style={styles.input}
                    value={draft}
                    onChangeText={setDraft}
                    onFocus={() => setInputFocused(true)}
                    onBlur={() => setInputFocused(false)}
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
            )}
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
    </>
  );

  // Root: on web a plain View — react-native-web's
  // KeyboardAvoidingView is a no-op there, so the keyboard inset
  // is applied manually as paddingBottom inside the locked frame
  // (see kbInset at the top of the component). On native,
  // KeyboardAvoidingView's padding behaviour does that job for
  // real and the manual inset stays 0.
  const rootStyle = isPanel
    ? // Live panel: fill the host (Watch places it directly
      // under the player, flex:1 to the screen bottom) — no
      // fixed height.
      [styles.sheet, styles.panelFill]
    : [
        styles.sheet,
        { height: sheetHeight, paddingBottom: isWeb ? kbInset : 0 },
        // Wide-screen cap only (see wideSheet above): width and
        // centring — height stays the locked sheetHeight.
        wideSheet ? styles.sheetWide : null,
      ];
  if (isWeb) {
    return <View style={rootStyle}>{content}</View>;
  }
  return (
    <KeyboardAvoidingView
      style={rootStyle}
      behavior="padding"
      keyboardVerticalOffset={isPanel ? keyboardVerticalOffset : 0}
    >
      {content}
    </KeyboardAvoidingView>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: nativeApp.watchSheet.topRadius,
    borderTopRightRadius: nativeApp.watchSheet.topRadius,
    overflow: 'hidden',
  },
  // Wide-screen cap (SW v111, catalogue #18): applied only at
  // >=1024 (see wideSheet) — the same 560 centred cap the other
  // sheets took in SW v108. Width/centring only; never height.
  sheetWide: { width: '100%', maxWidth: 560, alignSelf: 'center' },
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
    // A real tap target, not just the 12px label (the affordance
    // must be easy to hit on a phone, in both presentations).
    paddingVertical: spacing.xs,
    alignSelf: 'flex-start',
  },
  deleteText: { fontSize: 12, color: colors.textSecondary },
  // Pinned delete-confirm bar (see pendingDelete): sits on the
  // danger surface at the top of the list area in both variants;
  // the Delete action is danger-coloured text, Cancel secondary.
  confirmBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    backgroundColor: colors.dangerSurface,
    borderRadius: radii.card,
  },
  confirmTextWrap: { flex: 1, minWidth: 0 },
  confirmTitle: { fontSize: 13, lineHeight: 18, fontWeight: '700', color: colors.text },
  confirmBody: { fontSize: 12, lineHeight: 16, color: colors.textSecondary },
  confirmAction: { paddingHorizontal: spacing.sm, paddingVertical: spacing.xs },
  confirmDeleteText: { fontSize: 13, fontWeight: '700', color: colors.danger },
  confirmCancelText: { fontSize: 13, fontWeight: '600', color: colors.textSecondary },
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
    fontWeight: '600',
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
  // Live-panel composer (the removed LiveChatCard's): own DP +
  // pill input + send arrow, under a hairline, mirroring the
  // card's inputRow — surfaceVariant pill on the panel's surface
  // ground, the same relationship the sheet's pill uses.
  chatComposerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    paddingTop: spacing.sm,
    paddingBottom: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  chatInputPill: {
    flex: 1,
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    minHeight: 40,
    justifyContent: 'center',
  },
  chatInput: { ...typography.body, color: colors.text, paddingVertical: 8 },
  // "New messages" pill (LiveChatCard's, same tokens): floats over
  // the panel's list bottom when the reader has scrolled up and
  // new messages land below.
  newPill: {
    position: 'absolute',
    bottom: spacing.sm,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.subscribeBackground,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  newPillText: { ...typography.chip, color: colors.subscribeText },
  sendDisabled: { opacity: 0.5 },
  signInRow: { alignItems: 'center', paddingBottom: spacing.lg },
});

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';

import { nativeApp, radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import { formatChatTime } from '../../../lib/format';
import {
  deleteVideoChatMessage,
  fetchVideoChatMessages,
  isVideoChatUnavailable,
  postVideoChatMessage,
  subscribeVideoChat,
  type VideoChatMessage,
} from '../videoChatService';
import { ChatAvatar } from './ChatAvatar';
import { useOwnBuiltInAvatarSource } from '../../avatar/useOwnBuiltInAvatar';
import { subscribeAvatarChanges } from '../../avatar/profileBroadcast';
import { profileAvatarId } from '../../../config/avatars';

interface Props {
  youtubeVideoId: string;
  user: { id: string; displayName: string | null; avatarUrl?: string | null } | null;
  onSignIn: () => void;
  /**
   * The viewer is an admin: admin authors' rows are highlighted
   * (with the payload flag) and the viewer can delete ANY row —
   * the delete policy for that arrives with migration 0011; until
   * it is applied an admin delete of another member's message
   * fails with the service's clear error (fail-soft, never silent).
   */
  viewerIsAdmin?: boolean;
}

/** A server row, or the sender's own optimistic row (Phase 2). */
type LocalMessage = VideoChatMessage & { delivery?: 'pending' | 'failed' };

/**
 * Drop at most ONE pending temp for a stored row (Phase 2 dedupe
 * hardening). The previous rule dropped EVERY temp whose
 * (userId, body) matched ANY stored row: in a sangat chat the same
 * short text ("Waheguru") is posted constantly, so one stored row
 * could erase two of the sender's pending copies — or the sender's
 * temp could be consumed by ANOTHER user's identical row landing
 * first, leaving the sender's own stored row to appear as a
 * duplicate. Matching is one-to-one: a stored row consumes exactly
 * one temp, the one whose local timestamp sits closest to the
 * row's server timestamp (the sender's own copy, not a stranger's
 * identical text).
 */
function dropOneMatchingTemp(
  temps: LocalMessage[],
  stored: VideoChatMessage,
): LocalMessage[] {
  let bestIndex = -1;
  let bestDiff = Number.POSITIVE_INFINITY;
  const storedTime = new Date(stored.createdAt).getTime();
  temps.forEach((temp, index) => {
    if (temp.userId !== stored.userId || temp.body !== stored.body) return;
    const diff = Math.abs(new Date(temp.createdAt).getTime() - storedTime);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIndex = index;
    }
  });
  if (bestIndex < 0) return temps;
  return temps.filter((_, index) => index !== bestIndex);
}

/**
 * Live chat card for a YouTube LIVE broadcast on the Watch page
 * (fault 42). Session chat covers the app's own Samagam Sessions;
 * this is the sangat's chat for a channel's live broadcast, keyed
 * by the broadcast's YouTube id (migration 0008).
 *
 * Until 0008 is applied the card renders NOTHING (the service
 * detects the missing table) — the comments section below remains
 * the conversation surface, and no fake chat is ever shown.
 *
 * Phase 2 behaviour: every message shows the time it was made; the
 * sender's message appears instantly (optimistic) and a failed one
 * stays with tap-to-retry; the list only follows new messages when
 * the reader is already at the bottom — otherwise a "New messages"
 * pill offers the jump instead of yanking the scroll.
 */
export function LiveChatCard({ youtubeVideoId, user, onSignIn, viewerIsAdmin = false }: Props) {
  const { colors } = useTheme();
  const styles = React.useMemo(() => createStyles(colors), [colors]);
  // The composer's left circle is the user's OWN avatar (user's
  // YouTube reference, 29 Nov 2026: with the keyboard open the
  // composer row carries the member's own avatar beside the pill) —
  // their built-in pick when one is set, else their photo/initial.
  const ownBuiltInSource = useOwnBuiltInAvatarSource();
  const [messages, setMessages] = useState<VideoChatMessage[]>([]);
  const [temps, setTemps] = useState<LocalMessage[]>([]);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'hidden' | 'error'>('loading');
  const [draft, setDraft] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const listRef = useRef<FlatList<LocalMessage>>(null);
  const countRef = useRef(0);
  const atBottomRef = useRef(true);
  const [showNewPill, setShowNewPill] = useState(false);
  const tempCounterRef = useRef(0);

  useEffect(() => {
    let active = true;
    const run = async () => {
      try {
        const rows = await fetchVideoChatMessages(youtubeVideoId);
        if (active) {
          setMessages(rows);
          // A temp whose real row has landed (the sender's own
          // refetch after the insert, or the realtime echo) is
          // dropped — the server copy takes its place, never both.
          // One-to-one: each stored row consumes at most one temp
          // (see dropOneMatchingTemp), so identical texts posted
          // twice keep exactly one temp per unlanded copy.
          setTemps((prev) => rows.reduce(dropOneMatchingTemp, prev));
          setState('ready');
        }
      } catch (e) {
        if (active) setState(isVideoChatUnavailable(e) ? 'hidden' : 'error');
      }
    };
    void run();
    // Incremental realtime (deepest-audit fix): an INSERT appends
    // its one row — the whole 100-message list is no longer
    // re-fetched and re-rendered on every incoming message. A
    // (re)subscription still refetches everything, so messages
    // missed during a reconnect gap are recovered.
    const unsubscribe = subscribeVideoChat(youtubeVideoId, {
      onInsert: (message) => {
        if (!active) return;
        setMessages((prev) =>
          prev.some((m) => m.id === message.id) ? prev : [...prev, message].slice(-100),
        );
        setTemps((prev) => dropOneMatchingTemp(prev, message));
        setState('ready');
      },
      onDelete: (messageId) => {
        if (!active) return;
        setMessages((prev) => prev.filter((m) => m.id !== messageId));
      },
      onResubscribed: () => {
        void run();
      },
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [youtubeVideoId, reloadKey]);

  // DP changes: patch the changed author's rows in place (Phase 2)
  // — no refetch, the loaded list keeps its scroll and order. A
  // null avatarUrl in the event means "no photo change".
  useEffect(
    () =>
      subscribeAvatarChanges((change) => {
        const patch = (list: LocalMessage[]) =>
          list.map((m) =>
            m.userId === change.userId
              ? {
                  ...m,
                  // Admin-exclusivity guard (see config/avatars):
                  // the admin-only pick only lands for admin rows.
                  authorAvatarId: profileAvatarId(change.avatarId, m.authorIsAdmin),
                  authorAvatarUrl: change.avatarUrl ?? m.authorAvatarUrl,
                }
              : m,
          );
        setMessages((prev) => patch(prev));
        setTemps((prev) => patch(prev));
      }),
    [],
  );

  const load = useCallback(() => setReloadKey((k) => k + 1), []);

  const totalCount = messages.length + temps.length;
  const allMessages = React.useMemo<LocalMessage[]>(
    () => [...messages, ...temps],
    [messages, temps],
  );

  // Follow new messages ONLY when the reader is at the bottom;
  // otherwise offer the pill — never yank the scroll (Phase 2).
  useEffect(() => {
    if (totalCount > countRef.current) {
      if (atBottomRef.current) {
        requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
      } else if (countRef.current > 0) {
        setShowNewPill(true);
      }
    }
    countRef.current = totalCount;
  }, [totalCount]);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distance = contentSize.height - layoutMeasurement.height - contentOffset.y;
    const atBottom = distance < 60;
    atBottomRef.current = atBottom;
    if (atBottom) setShowNewPill(false);
  }, []);

  const jumpToLatest = useCallback(() => {
    setShowNewPill(false);
    atBottomRef.current = true;
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  if (state === 'hidden') return null;

  const deliver = async (tempId: string, body: string) => {
    if (!user) return;
    try {
      const stored = await postVideoChatMessage(youtubeVideoId, user.id, body);
      setTemps((prev) => prev.filter((t) => t.id !== tempId));
      setMessages((prev) =>
        prev.some((m) => m.id === stored.id) ? prev : [...prev, stored].slice(-100),
      );
    } catch {
      setTemps((prev) =>
        prev.map((t) => (t.id === tempId ? { ...t, delivery: 'failed' as const } : t)),
      );
    }
  };

  const send = () => {
    const body = draft.trim();
    if (!body || !user) return;
    tempCounterRef.current += 1;
    const tempId = `pending:${Date.now()}:${tempCounterRef.current}`;
    const temp: LocalMessage = {
      id: tempId,
      userId: user.id,
      authorName: user.displayName,
      authorAvatarId: null,
      authorAvatarUrl: null,
      authorIsAdmin: viewerIsAdmin,
      body,
      createdAt: new Date().toISOString(),
      delivery: 'pending',
    };
    setTemps((prev) => [...prev, temp]);
    setDraft('');
    atBottomRef.current = true;
    void deliver(tempId, body);
  };

  const retryTemp = (temp: LocalMessage) => {
    setTemps((prev) =>
      prev.map((t) => (t.id === temp.id ? { ...t, delivery: 'pending' as const } : t)),
    );
    void deliver(temp.id, temp.body);
  };

  // Delete one of the user's OWN stored messages (bug fix, 29 Nov
  // 2026: live chat had no delete path at all). Two-tap confirm, the
  // same pattern as Watch comments; optimistic remove, restored with
  // a visible reason when the delete fails.
  const deleteOwn = async (m: LocalMessage) => {
    setDeleteError(null);
    setMessages((prev) => prev.filter((x) => x.id !== m.id));
    try {
      await deleteVideoChatMessage(m.id);
    } catch (e) {
      setMessages((prev) =>
        prev.some((x) => x.id === m.id)
          ? prev
          : [...prev, m].sort((a, b) => {
              // Oldest-first, with the (created_at, id) pair
              // tiebreak the fetch itself uses.
              if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
              return a.id < b.id ? -1 : 1;
            }),
      );
      setDeleteError(
        e instanceof Error && e.message
          ? e.message
          : 'Your message could not be deleted. Please try again.',
      );
    }
  };

  const renderRow = (m: LocalMessage) => {
    const time = formatChatTime(m.createdAt);
    const row = (
      <Text style={styles.msgText}>
        <Text style={styles.msgAuthor}>{m.authorName ?? 'Sangat member'} </Text>
        {time ? <Text style={styles.msgTime}>{time} </Text> : null}
        {m.body}
      </Text>
    );
    if (m.delivery === 'failed') {
      return (
        <Pressable
          key={m.id}
          style={styles.msgRow}
          onPress={() => retryTemp(m)}
          accessibilityRole="button"
          accessibilityLabel="Retry sending this message"
        >
          {row}
          <Text style={styles.failedText}>Not sent — tap to retry</Text>
        </Pressable>
      );
    }
    const isOwn = Boolean(user) && m.userId === user?.id && !m.delivery;
    // Admin highlight + delete-anywhere (user order, 29 Nov 2026):
    // an admin author's row is tinted with an Admin badge; an
    // admin VIEWER can delete any stored row, not only their own.
    const admin = m.authorIsAdmin || (isOwn && viewerIsAdmin);
    const canDelete = (isOwn || viewerIsAdmin) && !m.delivery;
    const confirming = confirmingDeleteId === m.id;
    return (
      <View
        key={m.id}
        style={[
          styles.msgRow,
          admin ? styles.msgRowAdmin : null,
          m.delivery === 'pending' ? styles.msgPending : null,
        ]}
      >
        {admin ? (
          <View style={styles.adminBadge}>
            <Text style={styles.adminBadgeText}>Admin</Text>
          </View>
        ) : null}
        {row}
        {canDelete ? (
          <Pressable
            onPress={() => {
              if (confirming) {
                setConfirmingDeleteId(null);
                void deleteOwn(m);
              } else {
                setConfirmingDeleteId(m.id);
              }
            }}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={
              confirming
                ? 'Tap again to delete'
                : isOwn
                  ? 'Delete your message'
                  : 'Delete this message (admin)'
            }
            style={styles.deleteRow}
          >
            <MaterialIcons
              name="delete-outline"
              size={14}
              color={confirming ? colors.accent : colors.textSecondary}
            />
            <Text style={[styles.deleteText, confirming && styles.deleteTextConfirm]}>
              {confirming ? 'Tap again to delete' : 'Delete'}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <MaterialIcons name="chat" size={18} color={colors.text} />
        <Text style={styles.headerText}>Live chat</Text>
      </View>
      {state === 'loading' ? (
        <View style={styles.centerRow}>
          <ActivityIndicator size="small" color={colors.textSecondary} />
          <Text style={styles.muted}>Loading chat…</Text>
        </View>
      ) : state === 'error' ? (
        <View style={styles.centerRow}>
          <Text style={styles.muted}>Chat could not be loaded.</Text>
          <Pressable onPress={load} accessibilityRole="button" hitSlop={8}>
            <Text style={styles.retry}>Retry</Text>
          </Pressable>
        </View>
      ) : (
        <>
          <View>
            {/* Virtualised list (deepest-audit fix): rows were a
                ScrollView + .map() — every row mounted, always. */}
            <FlatList
              ref={listRef}
              data={allMessages}
              renderItem={({ item }) => renderRow(item)}
              keyExtractor={(m) => m.id}
              style={styles.list}
              contentContainerStyle={styles.listContent}
              nestedScrollEnabled
              onScroll={handleScroll}
              scrollEventThrottle={100}
              ListEmptyComponent={
                <Text style={styles.muted}>No messages yet — the sangat is listening.</Text>
              }
            />
            {showNewPill ? (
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
          {deleteError ? (
            <Text style={styles.deleteErrorText} accessibilityRole="alert">
              {deleteError}
            </Text>
          ) : null}
          {user ? (
            <View style={styles.inputRow}>
              <ChatAvatar
                userId={user.id}
                displayName={user.displayName}
                avatarUrl={user.avatarUrl ?? null}
                builtInSource={ownBuiltInSource}
                size={32}
                isAdmin={viewerIsAdmin}
              />
              <TextInput
                style={styles.input}
                value={draft}
                onChangeText={setDraft}
                placeholder="Chat…"
                placeholderTextColor={colors.textSecondary}
                maxLength={1000}
                returnKeyType="send"
                onSubmitEditing={send}
              />
              <Pressable
                onPress={send}
                disabled={draft.trim().length === 0}
                accessibilityRole="button"
                accessibilityLabel="Send message"
                hitSlop={8}
              >
                <MaterialIcons
                  name="send"
                  size={22}
                  color={draft.trim().length === 0 ? colors.textSecondary : colors.accent}
                />
              </Pressable>
            </View>
          ) : (
            <Pressable onPress={onSignIn} accessibilityRole="button" style={styles.signInRow}>
              <Text style={styles.signInText}>Sign in to chat</Text>
            </Pressable>
          )}
        </>
      )}
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    // Same card language as the comments box it sits above on
    // Watch (deepest-audit fix): surfaceVariant fill, chatCard
    // radius, no own horizontal margin or hairline — the sheet
    // already pads, so the old card double-inset and clashed.
    card: {
      marginTop: spacing.md,
      borderRadius: nativeApp.chatCard.radius,
      backgroundColor: colors.surfaceVariant,
      padding: spacing.md,
    },
    headerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    headerText: { ...typography.sectionTitle, color: colors.text },
    centerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md,
    },
    muted: { ...typography.metadata, color: colors.textSecondary },
    retry: { ...typography.metadata, color: colors.accent, fontWeight: '700' },
    list: { maxHeight: 240, marginTop: spacing.sm },
    listContent: { gap: spacing.xs, paddingVertical: spacing.xs },
    msgRow: { paddingVertical: 2 },
    // Admin highlight (same treatment as the other chat rows):
    // theme surfaceVariant tint + a small monochrome Admin pill.
    msgRowAdmin: {
      backgroundColor: colors.surfaceVariant,
      borderRadius: radii.badge,
      paddingHorizontal: spacing.sm,
    },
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
    msgPending: { opacity: 0.6 },
    msgText: { ...typography.body, color: colors.text },
    msgAuthor: { fontWeight: '700', color: colors.textSecondary },
    msgTime: { ...typography.metadata, color: colors.textSecondary },
    failedText: {
      ...typography.metadata,
      color: colors.danger,
      fontWeight: '600',
      marginTop: 1,
    },
    deleteRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      marginTop: 2,
      alignSelf: 'flex-start',
    },
    deleteText: { fontSize: 12, color: colors.textSecondary },
    deleteTextConfirm: { color: colors.danger, fontWeight: '600' },
    deleteErrorText: {
      ...typography.metadata,
      color: colors.danger,
      marginTop: spacing.sm,
    },
    newPill: {
      position: 'absolute',
      bottom: spacing.xs,
      alignSelf: 'center',
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      backgroundColor: colors.subscribeBackground,
      borderRadius: 999,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      shadowColor: '#000',
      shadowOpacity: 0.25,
      shadowRadius: 6,
      shadowOffset: { width: 0, height: 2 },
      elevation: 4,
    },
    newPillText: { ...typography.chip, color: colors.subscribeText },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      marginTop: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      paddingTop: spacing.sm,
    },
    input: {
      flex: 1,
      ...typography.body,
      color: colors.text,
      paddingVertical: 8,
      paddingHorizontal: 14,
      borderRadius: 999,
      // Pill composer like the comments/chat sheets (deepest-audit
      // fix): a surface fill on the card's surfaceVariant ground,
      // no border — in cream mode the old background fill was the
      // page tint, not a field.
      backgroundColor: colors.surface,
    },
    signInRow: { marginTop: spacing.sm, paddingVertical: spacing.xs },
    signInText: { ...typography.metadata, color: colors.accent, fontWeight: '700' },
  });

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useWebPullToRefresh } from '../../components/gesture/WebPullToRefresh';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { isSupabaseConfigured } from '../../lib/supabase';
import { useAspectHeight } from '../../lib/useAspectHeight';
import { spacing, useTheme, type ThemeColors } from '../../theme';
import { useCurrentUser, useHistory } from '../../features/library/hooks';
import {
  clearHistory,
  mergeLocalHistoryEntries,
  removeHistoryEntry,
} from '../../features/library/libraryService';
import { formatClock, formatDateLine, resumeRatio } from '../../features/library/format';
import {
  clearLocalHistory,
  removeLocalHistoryEntry,
  useLocalHistory,
  type LocalHistoryEntry,
} from '../../features/library/localHistory';
import type { HistoryItem } from '../../features/library/types';
import type { LibraryRootStackParamList } from '../../features/library/screenTypes';
import { openVideoWithDockAwareness } from '../../features/playback/openVideo';
import { goBackOrTab } from '../../navigation/safeBack';
import { StackHeader } from '../../components/layout/StackHeader';
import { StackTabBar } from '../../components/layout/StackTabBar';
import { ConfirmModal } from '../../features/library/components/ConfirmModal';
import { ScreenMessage } from '../../features/library/components/ScreenMessage';
import { SkeletonCard } from '../../components/video/SkeletonCard';
import { SwipeableRow } from '../../features/library/components/SwipeableRow';
import { VideoListRow } from '../../features/library/components/VideoListRow';
import { CardActionSheet } from '../../components/common/CardActionSheet';
import { RequireAuthSheet } from '../../components/common/RequireAuthSheet';
import { AddToPlaylistSheet } from '../../features/library';
import { resolvePublishedRowId } from '../../lib/videos';
import { ROW_LIST_PERF } from '../../lib/listPerf';

type Props = NativeStackScreenProps<LibraryRootStackParamList, 'History'>;

/**
 * Watch history — the signed-in user's REAL watch_history rows, newest
 * first, joined with their recordings. Fully working controls:
 *  - tap a row → Watch screen (the stored position drives its resume UI)
 *  - swipe a row left (or tap its ✕) → remove that one entry
 *  - trash icon in the header → clear ALL history, after confirmation
 *  - pull-to-refresh refetches from the backend
 * Signed-out users and an unconfigured backend get honest messages —
 * never placeholder rows.
 *
 * Sign-in continuity (27 Nov bug fix): device-local entries with a
 * catalogue row id are merged into the account on focus; entries
 * without one (live / non-catalogue watches — unwritable to
 * watch_history by FK) render in an "On this device" section below
 * the account list instead of disappearing at sign-in.
 */
export function HistoryScreen({ navigation }: Props) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // SW v108 (TV): cap the list column on wide screens (see
  // styles.listWide). Phones never reach the breakpoint.
  const { width: windowWidth } = useWindowDimensions();
  const wideCap = windowWidth >= 1024;
  // TV fix (SW v104): measured explicit height for the thumbnail box.
  const thumbAspect = useAspectHeight();
  const { user, loading: authLoading } = useCurrentUser();
  const history = useHistory(user?.id ?? null);
  // Device-local history (signed-out users, QA 78): recordings opened
  // while signed out are kept on this device and shown here, clearly
  // labelled, instead of pretending nothing was watched.
  const local = useLocalHistory();
  // Web pull-to-refresh (deepest-audit fix): RefreshControl is a
  // no-op stub in the PWA — Library already wires this hook;
  // these list screens only had the native control, so PWA
  // users had no pull gesture at all.
  const ptr = useWebPullToRefresh({ onRefresh: history.refresh, refreshing: history.refreshing });
  const ptrLocal = useWebPullToRefresh({ onRefresh: local.refresh, refreshing: local.refreshing });
  const [confirmClearLocal, setConfirmClearLocal] = useState(false);
  const reloadLocal = local.reload;
  useFocusEffect(
    useCallback(() => {
      reloadLocal();
    }, [reloadLocal]),
  );

  const [localError, setLocalError] = useState<string | null>(null);

  const removeLocal = useCallback(
    async (entry: LocalHistoryEntry) => {
      // Optimistic remove WITH rollback: local storage writes can fail
      // (storage blocked/full) — previously the failure was swallowed
      // and the row vanished until the next reload brought it back.
      const previous = local.entries;
      setLocalError(null);
      local.setEntries(previous.filter((e) => e.youtubeVideoId !== entry.youtubeVideoId));
      const persisted = await removeLocalHistoryEntry(entry.youtubeVideoId).catch(() => false);
      if (!persisted) {
        local.setEntries(previous);
        setLocalError('Could not remove that entry from this device. Please try again.');
      }
    },
    [local],
  );

  const clearLocal = useCallback(async () => {
    const persisted = await clearLocalHistory().catch(() => false);
    setConfirmClearLocal(false);
    if (persisted) {
      local.setEntries([]);
      setLocalError(null);
    } else {
      setLocalError('Could not clear the history on this device. Please try again.');
    }
  }, [local]);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // SW v137: Save-to-playlist from a history row's ⋯. Account rows
  // always carry their videos row id; device rows resolve theirs
  // (or land in the sheet's not-in-library state). Guests route to
  // the standard auth sheet.
  const [menuTarget, setMenuTarget] = useState<{
    rowId: string | null;
    youtubeVideoId: string | null;
  } | null>(null);
  const [playlistVideoId, setPlaylistVideoId] = useState<string | null>(null);
  const [playlistMissing, setPlaylistMissing] = useState(false);
  const [authAction, setAuthAction] = useState<string | null>(null);
  const openSaveMenu = useCallback(
    (target: { rowId: string | null; youtubeVideoId: string | null }) => setMenuTarget(target),
    [],
  );
  const runSaveToPlaylist = useCallback(() => {
    if (!menuTarget) return;
    if (!user) {
      setAuthAction('save this samagam to a playlist');
      return;
    }
    if (menuTarget.rowId) {
      setPlaylistVideoId(menuTarget.rowId);
      return;
    }
    if (menuTarget.youtubeVideoId) {
      void resolvePublishedRowId(menuTarget.youtubeVideoId).then((rowId) => {
        if (rowId) setPlaylistVideoId(rowId);
        else setPlaylistMissing(true);
      });
      return;
    }
    setPlaylistMissing(true);
  }, [menuTarget, user]);

  const reloadHistory = history.reload;
  useFocusEffect(
    useCallback(() => {
      reloadHistory();
    }, [reloadHistory]),
  );

  const removeOne = useCallback(
    async (item: HistoryItem) => {
      if (!user) return;
      setActionError(null);
      history.setData(history.data.filter((h) => h.entry.video_id !== item.entry.video_id));
      try {
        await removeHistoryEntry(user.id, item.entry.video_id);
      } catch (e) {
        setActionError(e instanceof Error ? e.message : 'Could not remove that entry.');
        history.reload();
      }
    },
    [history, user],
  );

  const clearAll = useCallback(async () => {
    if (!user) return;
    setClearing(true);
    setActionError(null);
    try {
      await clearHistory(user.id);
      history.setData([]);
      setConfirmClear(false);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Could not clear your history.');
    } finally {
      setClearing(false);
    }
  }, [history, user]);

  // ── Sign-in merge + device-only section ──────────────────────────
  // Bug audit (27 Nov): History "not recording" for a signed-in user.
  // The READ query is sound, but two things made real watches
  // invisible here: (1) nothing ever merged device-local entries into
  // the account at sign-in, and (2) this screen rendered ONLY server
  // rows when signed in — so every locally recorded watch (signed-out
  // watches, watches recorded before the session resolved, and live /
  // non-catalogue watches, which watch_history cannot even store
  // because video_id is a FK to the catalogue) vanished from view the
  // moment the user was signed in. Fixes on this side:
  //  - on focus, local entries that carry a catalogue row id and are
  //    not already in the account history are merged into
  //    watch_history (original watched_at preserved), then removed
  //    from local storage;
  //  - whatever cannot merge (no catalogue row — e.g. live streams)
  //    stays on the device and is rendered below the account list in
  //    an honestly labelled "On this device" section.
  const serverYtIds = useMemo(
    () => new Set(history.data.map((h) => h.video.youtube_video_id)),
    [history.data],
  );
  const localOnly = useMemo(
    () => local.entries.filter((e) => !serverYtIds.has(e.youtubeVideoId)),
    [local.entries, serverYtIds],
  );

  // Virtualised device section (deepest-audit fix): the "On this
  // device" rows used to be a plain .map() inside ListFooterComponent
  // — every row mounted at once, outside the list's windowing. They
  // are now rows of the same FlatList, behind a heading row.
  type HistoryRow =
    | { kind: 'account'; item: HistoryItem }
    | { kind: 'deviceHeading' }
    | { kind: 'device'; entry: (typeof localOnly)[number] };
  const listRows = useMemo<HistoryRow[]>(() => {
    const rows: HistoryRow[] = history.data.map((item) => ({ kind: 'account' as const, item }));
    if (user && localOnly.length > 0) {
      rows.push({ kind: 'deviceHeading' });
      for (const entry of localOnly) rows.push({ kind: 'device', entry });
    }
    return rows;
  }, [history.data, localOnly, user]);

  const mergingRef = useRef(false);
  const mergeLocalIntoAccount = useCallback(async () => {
    if (!user || mergingRef.current) return;
    const candidates = local.entries.filter(
      (e) => e.videoRowId && !serverYtIds.has(e.youtubeVideoId),
    );
    if (candidates.length === 0) return;
    mergingRef.current = true;
    try {
      await mergeLocalHistoryEntries(
        user.id,
        candidates.map((e) => ({
          videoRowId: e.videoRowId as string,
          watchedAt: e.watchedAt,
          lastPositionSeconds: e.lastPositionSeconds ?? null,
        })),
      );
      // Merged: drop those entries from local storage and refetch the
      // account list so they appear as normal history rows.
      for (const e of candidates) {
        await removeLocalHistoryEntry(e.youtubeVideoId).catch(() => undefined);
      }
      local.setEntries(
        local.entries.filter((e) => !candidates.some((c) => c.youtubeVideoId === e.youtubeVideoId)),
      );
      history.reload();
    } catch {
      // Merge failed (offline / RLS): entries stay local and render
      // in the device section below — nothing is lost.
    } finally {
      mergingRef.current = false;
    }
  }, [user, local, serverYtIds, history]);

  useFocusEffect(
    useCallback(() => {
      if (user && !history.loading) void mergeLocalIntoAccount();
    }, [user, history.loading, mergeLocalIntoAccount]),
  );

  // ── Open a history row (Experiment B, SW v111 → v112) ─────────
  // Tapping the row for the video that is CURRENTLY DOCKED must
  // EXPAND the mini, not kill it with a fresh Watch load. SW v111
  // implemented that here, in this screen only — and the TV Test
  // re-check proved the live flow never reaches this screen's
  // logic: the testers tapped the card in the LIBRARY History
  // shelf / Continue Watching rail, which navigated plainly. The
  // logic now lives in ONE shared helper
  // (features/playback/openVideo.ts) used by every library-style
  // surface, this screen included; see its header for the full
  // root-cause note and the harness repro.
  const openHistoryVideo = useCallback(
    (target: {
      videoRowId?: string | null;
      youtubeVideoId?: string | null;
      startSeconds?: number | null;
    }) => {
      openVideoWithDockAwareness(
        navigation.navigate as unknown as (route: string, params?: Record<string, unknown>) => void,
        target,
      );
    },
    [navigation],
  );

  const renderItem = useCallback(
    ({ item }: { item: HistoryItem }) => (
      <SwipeableRow onRemove={() => removeOne(item)} removeLabel="Remove">
        <VideoListRow
          video={item.video}
          // Real per-entry channel (deepest-audit fix): the row
          // used to label EVERY video with the official channel's
          // name — an SGPC recording read as BGSJ. The stored
          // channel_title (migration 0007) is the truth; rows
          // written before it simply show no channel line.
          channelLine={item.entry.channel_title ?? undefined}
          metaLine={`Watched ${formatDateLine(item.entry.watched_at)}`}
          resumePositionSeconds={item.entry.last_position_seconds}
          onPress={(video) =>
            openHistoryVideo({
              videoRowId: video.id,
              youtubeVideoId: video.youtube_video_id,
              // SW v114 (Exp B(b)): the row's saved place rides
              // the open (ignored when the tap expands the dock).
              startSeconds:
                item.entry.last_position_seconds > 10
                  ? item.entry.last_position_seconds
                  : null,
            })
          }
          actionIcon="close"
          actionLabel="Remove from history"
          onAction={() => removeOne(item)}
          onMenu={() =>
            openSaveMenu({ rowId: item.video.id, youtubeVideoId: item.video.youtube_video_id })
          }
        />
      </SwipeableRow>
    ),
    [openHistoryVideo, removeOne, openSaveMenu],
  );

  const keyExtractor = useCallback(
    (row: HistoryRow) =>
      row.kind === 'account'
        ? `a-${row.item.entry.video_id}`
        : row.kind === 'device'
          ? `d-${row.entry.youtubeVideoId}`
          : 'device-heading',
    [],
  );

  /** One device-local row — same geometry in the signed-out list and
   * in the signed-in "On this device" section. */
  const renderLocalRow = useCallback(
    (item: LocalHistoryEntry) => {
      // SW v109 (#53): resume display for device-local rows —
      // the real stored position (position writer) against the
      // real duration; either missing → no bar, no "Left at",
      // never an invented place.
      const ratio = resumeRatio(item.lastPositionSeconds ?? 0, item.durationSeconds);
      return (
      <SwipeableRow
        key={item.youtubeVideoId}
        onRemove={() => void removeLocal(item)}
        removeLabel="Remove"
      >
        <Pressable
          style={styles.localRow}
          onPress={() =>
            openHistoryVideo({
              videoRowId: item.videoRowId,
              youtubeVideoId: item.youtubeVideoId,
              startSeconds:
                (item.lastPositionSeconds ?? 0) > 10
                  ? (item.lastPositionSeconds as number)
                  : null,
            })
          }
          accessibilityRole="button"
          accessibilityLabel={item.title}
        >
          <View style={styles.localThumbWrap} onLayout={thumbAspect.onLayout}>
            {item.thumbnailUrl ? (
              <Image
                source={{ uri: item.thumbnailUrl }}
                style={[styles.localThumb, thumbAspect.heightStyle]}
                contentFit="cover"
                cachePolicy="memory-disk"
                recyclingKey={item.youtubeVideoId}
              />
            ) : (
              <View style={[styles.localThumb, styles.thumbEmpty, thumbAspect.heightStyle]} />
            )}
            {item.durationSeconds != null ? (
              <View style={styles.durationBadge} pointerEvents="none">
                <Text style={styles.durationText}>{formatClock(item.durationSeconds)}</Text>
              </View>
            ) : null}
            {ratio != null ? (
              <View style={styles.progressTrack} pointerEvents="none">
                <View style={[styles.progressFill, { width: `${Math.round(ratio * 100)}%` }]} />
              </View>
            ) : null}
          </View>
          <View style={styles.localLines}>
            <Text style={styles.localTitle} numberOfLines={2}>
              {item.title}
            </Text>
            {/* Real channel captured on this device (deepest-audit
                fix — was the official channel's name for every row). */}
            {item.channelTitle ? (
              <Text style={styles.localMeta} numberOfLines={1}>
                {item.channelTitle}
              </Text>
            ) : null}
            <Text style={styles.localMeta} numberOfLines={1}>
              {item.lastPositionSeconds != null && item.lastPositionSeconds > 0
                ? `Left at ${formatClock(item.lastPositionSeconds)} · `
                : ''}
              Watched {formatDateLine(item.watchedAt)} · On this device
            </Text>
          </View>
          <Pressable
            onPress={() =>
              openSaveMenu({ rowId: item.videoRowId, youtubeVideoId: item.youtubeVideoId })
            }
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={`More actions for ${item.title}`}
            style={styles.localRemove}
          >
            <MaterialIcons name="more-vert" size={20} color={colors.textSecondary} />
          </Pressable>
          <Pressable
            onPress={() => void removeLocal(item)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Remove from device history"
            style={styles.localRemove}
          >
            <MaterialIcons name="close" size={20} color={colors.textSecondary} />
          </Pressable>
        </Pressable>
      </SwipeableRow>
      );
    },
    [openHistoryVideo, removeLocal, colors, styles, thumbAspect, openSaveMenu],
  );

  /** The "On this device" heading as a list row (title + Clear +
   * note + any local error), rendered by the FlatList between the
   * account rows and the device rows. */
  const renderDeviceHeading = () => (
    <View style={styles.localSection}>
      <View style={styles.localSectionHeader}>
        <Text style={styles.localSectionTitle}>On this device</Text>
        <Pressable
          onPress={() => setConfirmClearLocal(true)}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Clear device history"
        >
          <Text style={styles.localSectionClear}>Clear</Text>
        </Pressable>
      </View>
      <Text style={styles.localSectionNote}>
        These were watched on this device and are not in the catalogue, so they are
        kept only here — not in your account history.
      </Text>
      {localError ? <Text style={styles.errorLine}>{localError}</Text> : null}
    </View>
  );

  const renderRow = ({ item: row }: { item: HistoryRow }) =>
    row.kind === 'account'
      ? renderItem({ item: row.item })
      : row.kind === 'device'
        ? renderLocalRow(row.entry)
        : renderDeviceHeading();

  return (
    <View style={styles.container}>
      <StackHeader
        title="History"
        onBack={() => goBackOrTab(navigation, 'Library')}
        right={
          !user && local.entries.length > 0 ? (
            <Pressable
              onPress={() => setConfirmClearLocal(true)}
              hitSlop={10}
              accessibilityLabel="Clear device history"
              accessibilityRole="button"
            >
              <MaterialIcons name="delete-outline" size={24} color={colors.text} />
            </Pressable>
          ) : user && history.data.length > 0 ? (
            <Pressable
              onPress={() => setConfirmClear(true)}
              hitSlop={10}
              accessibilityLabel="Clear all watch history"
              accessibilityRole="button"
            >
              <MaterialIcons name="delete-outline" size={24} color={colors.text} />
            </Pressable>
          ) : undefined
        }
      />

      {!isSupabaseConfigured ? (
        <ScreenMessage
          title="History isn't available yet"
          message="The backend isn't configured in this build, so there is no history to show."
        />
      ) : authLoading ? (
        <View style={styles.listPad}>
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
        </View>
      ) : !user && local.loading ? (
        <View style={styles.listPad}>
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
        </View>
      ) : !user && local.entries.length > 0 ? (
        <>
          {ptrLocal.indicator}
          <FlatList
          {...ptrLocal.listProps}
          data={local.entries}
          keyExtractor={(e) => e.youtubeVideoId}
          contentContainerStyle={[styles.listPad, wideCap ? styles.listWide : null]}
          refreshControl={<RefreshControl refreshing={local.refreshing} onRefresh={local.refresh} />}
          ListHeaderComponent={
            <View>
              <View style={styles.localBanner}>
                <Text style={styles.localBannerText}>
                  {"You're signed out, so this history is kept only on this device. Sign in to keep history with your account."}
                </Text>
                <Pressable onPress={() => navigation.navigate('SignIn')} hitSlop={8} accessibilityRole="button">
                  <Text style={styles.localBannerAction}>Sign in</Text>
                </Pressable>
              </View>
              {localError ? <Text style={styles.errorLine}>{localError}</Text> : null}
            </View>
          }
          renderItem={({ item }) => renderLocalRow(item)}
          {...ROW_LIST_PERF}
        />
        </>
      ) : !user ? (
        <ScreenMessage
          title="Sign in to see your history"
          message="Watch history is kept with your account, so only you can see it. Recordings you watch while signed out are kept on this device and will show here."
          actionLabel="Sign in"
          onAction={() => navigation.navigate('SignIn')}
        />
      ) : history.loading && history.data.length === 0 ? (
        <View style={styles.listPad}>
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
        </View>
      ) : history.error && history.data.length === 0 && localOnly.length === 0 ? (
        <ScreenMessage title="Could not load history" message={history.error} actionLabel="Try again" onAction={history.reload} />
      ) : (
        <>
          {ptr.indicator}
          <FlatList
          {...ptr.listProps}
          data={listRows}
          renderItem={renderRow}
          keyExtractor={keyExtractor}
          contentContainerStyle={[styles.listPad, wideCap ? styles.listWide : null]}
          refreshControl={<RefreshControl refreshing={history.refreshing} onRefresh={history.refresh} />}
          ListHeaderComponent={
            actionError || history.error ? (
              <Text style={styles.errorLine}>{actionError ?? history.error}</Text>
            ) : undefined
          }
          ListEmptyComponent={
            <ScreenMessage
              title="No history yet"
              message="Recordings you watch while signed in will appear here."
              actionLabel="Browse samagams"
              onAction={() => navigation.navigate('MainTabs', { screen: 'Home' })}
            />
          }
          {...ROW_LIST_PERF}
        />
        </>
      )}

      <StackTabBar navigation={navigation} activeTab="Library" />
      <ConfirmModal
        visible={confirmClearLocal}
        title="Clear device history?"
        message="This removes the watch history kept on this device. This cannot be undone."
        confirmLabel="Clear all"
        onConfirm={() => void clearLocal()}
        onCancel={() => setConfirmClearLocal(false)}
      />
      <ConfirmModal
        visible={confirmClear}
        title="Clear watch history?"
        message="This removes every recording from your watch history. This cannot be undone."
        confirmLabel="Clear all"
        busy={clearing}
        onConfirm={clearAll}
        onCancel={() => setConfirmClear(false)}
      />
      <CardActionSheet
        visible={menuTarget != null}
        onClose={() => setMenuTarget(null)}
        actions={[
          {
            key: 'playlist',
            label: 'Save to playlist',
            icon: 'playlist-add',
            onPress: runSaveToPlaylist,
          },
        ]}
      />
      <AddToPlaylistSheet
        visible={playlistVideoId != null || playlistMissing}
        userId={user?.id ?? null}
        videoId={playlistVideoId}
        notInLibrary={playlistMissing}
        onClose={() => {
          setPlaylistVideoId(null);
          setPlaylistMissing(false);
        }}
      />
      <RequireAuthSheet
        action={authAction}
        onDismiss={() => setAuthAction(null)}
        onSignIn={() => {
          setAuthAction(null);
          navigation.navigate('SignIn');
        }}
      />
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  listPad: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm, flexGrow: 1 },
  // SW v108 (TV): centred list column on wide screens — uncapped,
  // rows and their text lines ran the full 1920 TV width. Only
  // applied >=1024 (see wideCap above).
  listWide: { width: '100%', maxWidth: 960, alignSelf: 'center' },
  errorLine: { color: colors.danger, fontSize: 13, paddingBottom: spacing.sm },
  localSection: { paddingTop: spacing.lg },
  localSectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  localSectionTitle: { fontSize: 17, fontWeight: '600', color: colors.text },
  localSectionClear: { fontSize: 14, fontWeight: '600', color: colors.text },
  localSectionNote: { fontSize: 13, lineHeight: 18, color: colors.textSecondary, marginTop: 4 },
  localBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.surfaceVariant,
    borderRadius: 12,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    marginBottom: spacing.md,
  },
  localBannerText: { flex: 1, fontSize: 13, lineHeight: 18, color: colors.textSecondary },
  localBannerAction: { fontSize: 14, fontWeight: '700', color: colors.text },
  localRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.md, paddingVertical: spacing.sm },
  localThumbWrap: { width: '40%', maxWidth: 168, position: 'relative' },
  // Resume progress (SW v109) — same geometry as VideoListRow's.
  progressTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 3,
    backgroundColor: 'rgba(255,255,255,0.4)',
  },
  progressFill: { height: '100%', backgroundColor: colors.accent },
  // surfaceVariant, not black (deepest-audit fix): a black
  // placeholder read as a broken video while loading; every other
  // thumbnail placeholder in the app uses the neutral surface.
  localThumb: { width: '100%', aspectRatio: 16 / 9, borderRadius: 12, backgroundColor: colors.surfaceVariant },
  durationBadge: {
    position: 'absolute',
    right: 6,
    bottom: 6,
    backgroundColor: 'rgba(0,0,0,0.8)',
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  durationText: { color: '#FFFFFF', fontSize: 11, fontWeight: '600' },
  thumbEmpty: { backgroundColor: colors.surfaceVariant },
  localLines: { flex: 1, paddingTop: 2 },
  localTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600', color: colors.text },
  localMeta: { fontSize: 13, color: colors.textSecondary, marginTop: 3 },
  localRemove: { padding: spacing.xs, marginTop: 2 },
});

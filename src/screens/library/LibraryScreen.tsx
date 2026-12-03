import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Dimensions,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Image } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { CompositeScreenProps } from '@react-navigation/native';
import { useFocusEffect, useScrollToTop } from '@react-navigation/native';
import type { BottomTabScreenProps } from '@react-navigation/bottom-tabs';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { isSupabaseConfigured } from '../../lib/supabase';
import { useAspectHeight } from '../../lib/useAspectHeight';
import { layout, radii, spacing, typography, useTheme, type ThemeColors } from '../../theme';
import { useWebPullToRefresh } from '../../components/gesture/WebPullToRefresh';
import { ICON_HIT_SLOP } from '../../lib/touch';
import type { MainTabParamList } from '../../navigation/types';
import {
  useCurrentUser,
  useHistory,
  useLikedItems,
  usePlaylistSummaries,
  useSavedItems,
} from '../../features/library/hooks';
import { useAuth } from '../../features/auth';
import {
  createPlaylist,
  LIKED_FETCH_LIMIT,
  removeHistoryEntry,
  SAVED_FETCH_LIMIT,
} from '../../features/library/libraryService';
import { formatClock, resumeRatio } from '../../features/library/format';
import type {
  ContinueWatchingItem,
  HistoryItem,
  LikedItem,
  PlaylistSummary,
} from '../../features/library/types';
import type { LibraryRootStackParamList } from '../../features/library/screenTypes';
import { CreatePlaylistSheet } from '../../features/library/components/CreatePlaylistSheet';
import { AddToPlaylistSheet } from '../../features/library/components/AddToPlaylistSheet';
import { CardActionSheet } from '../../components/common/CardActionSheet';
import { resolvePublishedRowId } from '../../lib/videos';
import { ConfirmModal } from '../../features/library/components/ConfirmModal';
import { AvatarPickerSheet } from '../../components/avatar/AvatarPickerSheet';
import { profileAvatarById } from '../../config/avatars';
import { useAvatarStore } from '../../features/avatar/avatarStore';
import { listThumbnailUrl } from '../../components/video/cardData';
import { SkeletonCard } from '../../components/video/SkeletonCard';
import { UserAvatar } from '../../components/common/UserAvatar';
import { removeLocalHistoryEntry, useLocalHistory } from '../../features/library/localHistory';
import { useDockInset } from '../../features/playback/useDockInset';
import { openVideoWithDockAwareness } from '../../features/playback/openVideo';
import { PlaylistRow } from '../../features/library/components/PlaylistRow';
import { H_LIST_PERF } from '../../lib/listPerf';

type Props = CompositeScreenProps<
  BottomTabScreenProps<MainTabParamList, 'Library'>,
  NativeStackScreenProps<LibraryRootStackParamList>
>;

/** Reference §4: History shelf cards ≈36% of the screen width.
 *  SW v108 (TV): the 36% is a phone proportion — at 1920 it made
 *  ~690px shelf cards. Capped at 300px; phone values (36% of
 *  <=480 ≈ <=173) never reach the cap. */
const HISTORY_CARD_WIDTH = Math.min(300, Math.round(Dimensions.get('window').width * 0.36));

/** Continue Watching rail cap (SW v111, catalogue #53). */
const CONTINUE_WATCHING_LIMIT = 15;

/**
 * Continue Watching qualification (SW v111, catalogue #53): the
 * recorded position must be meaningfully inside the recording —
 * more than 10 s in (a stray open is not "in progress"), and, when
 * the real duration is known, at least 15 s short of the end (a
 * recording watched to its credits is finished, not resumable).
 * With no known duration the position alone decides, exactly as
 * History's "Left at" line already renders without a duration.
 */
function isContinueWatching(positionSeconds: number, durationSeconds: number | null): boolean {
  if (!positionSeconds || positionSeconds <= 10) return false;
  if (durationSeconds != null && durationSeconds > 0 && positionSeconds >= durationSeconds - 15) {
    return false;
  }
  return true;
}

/**
 * "You" / Library page (reference §4): Accounts pill header, profile
 * block, History shelf, Library chips, then stacked rows for the
 * user's playlists and saved recordings. EVERY section is real data
 * from the live backend (watch_history, saved_videos, playlists);
 * signed-out visitors see honest sign-in prompts (playlists are owner-only)
 * prompts — never fabricated rows. (The reference's Downloads/Liked
 * rows have no equivalent in this app's data model and are not
 * imitated.)
 */
export function LibraryScreen({ navigation }: Props) {
  const { colors, uiMode } = useTheme();
  const advanced = uiMode === 'advanced';
  const dockInset = useDockInset();
  // SW v108 (TV): cap the page column on wide screens (see
  // styles.contentWide). Phones never reach the breakpoint.
  const { width: windowWidth } = useWindowDimensions();
  const wideContent = windowWidth >= 1024;
  // This tab has its own header row (not AppHeader): it must carry
  // the top inset itself, and the scroll content must clear the
  // overlay bottom bar INCLUDING the device inset (first-APK fix).
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // TV fix (SW v104): measured explicit heights for the thumbnail
  // boxes (aspectRatio alone collapses on old TV Chromium).
  const historyAspect = useAspectHeight();
  const collectionAspect = useAspectHeight();
  const { user, loading: authLoading } = useCurrentUser();
  const scrollRef = React.useRef<React.ElementRef<typeof ScrollView>>(null);
  const historyListRef = React.useRef<FlatList>(null);
  const [historyScroll, setHistoryScroll] = useState({ x: 0, max: 0 });
  useScrollToTop(scrollRef);
  // SINGLE SOURCE OF TRUTH (bug fix, 29 Nov 2026): the hero reads the
  // AuthContext profile — the same row Settings / Account / Edit
  // Profile use. This screen previously kept its own one-shot
  // useProfile fetch and its focus effect reloaded every section
  // EXCEPT the profile, so after a name edit the hero kept showing
  // the old name ("Helo") until a full app restart, while Settings
  // already showed the new one. AuthContext is refreshed by Edit
  // Profile's save (refreshProfile), so the hero now follows the edit
  // immediately.
  const { profile, isAdmin } = useAuth();
  const history = useHistory(user?.id ?? null);
  const saved = useSavedItems(user?.id ?? null);
  const liked = useLikedItems(user?.id ?? null);
  const summaries = usePlaylistSummaries(user?.id ?? null);
  // Device-local history for signed-out users (QA 78): the History
  // shelf below shows real on-device entries instead of a bare
  // "sign in" line when the user has watched while signed out.
  const local = useLocalHistory();
  const [createOpen, setCreateOpen] = useState(false);
  // SW v137: Continue Watching ⋯ → Save to playlist. The target
  // carries its row id when it has one; upload-only entries resolve
  // at action time, and no row → the sheet's not-in-library state.
  const [cwMenuTarget, setCwMenuTarget] = useState<{
    rowId: string | null;
    youtubeVideoId: string | null;
  } | null>(null);
  const [playlistVideoId, setPlaylistVideoId] = useState<string | null>(null);
  const [playlistMissing, setPlaylistMissing] = useState(false);
  const runCwSaveToPlaylist = useCallback(() => {
    if (!cwMenuTarget) return;
    if (cwMenuTarget.rowId) {
      setPlaylistVideoId(cwMenuTarget.rowId);
      return;
    }
    if (cwMenuTarget.youtubeVideoId) {
      void resolvePublishedRowId(cwMenuTarget.youtubeVideoId).then((rowId) => {
        if (rowId) setPlaylistVideoId(rowId);
        else setPlaylistMissing(true);
      });
      return;
    }
    setPlaylistMissing(true);
  }, [cwMenuTarget]);
  // Built-in avatar (user order, 29 Nov 2026): the device-local
  // pick from the picker below; it replaces the photo/initial in
  // the hero the moment it is chosen (the store is reactive, so
  // there is nothing to reload here).
  const avatarId = useAvatarStore((s) => s.avatarId);
  // Admin-exclusivity guard: the admin-only pick reads as "no
  // pick" for anyone who is not the admin (see config/avatars).
  const selectedAvatar = profileAvatarById(avatarId, isAdmin);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  // History-shelf removal asks first (deepest-audit fix): the
  // "more-horiz" button used to delete INSTANTLY — the icon
  // promised a menu, the tap destroyed the entry. Both shelves
  // (account + device-local) now route through one ConfirmModal.
  const [pendingRemove, setPendingRemove] = useState<
    | { source: 'account'; item: HistoryItem }
    | { source: 'device'; youtubeVideoId: string; title: string }
    | null
  >(null);
  const reloadLocal = local.reload;
  const reloadHistory = history.reload;
  const reloadSaved = saved.reload;
  const reloadLiked = liked.reload;
  const reloadSummaries = summaries.reload;
  // Phase 11 (user order): the Library tab stays mounted, so without
  // this its History shelf / Saved count / playlist rows went stale
  // until pull-to-refresh or an app reload — watch a recording, come
  // back here, and it must already be listed. Silent refresh: every
  // section below renders its existing data while a reload is in
  // flight (skeletons only appear when a section has no data yet),
  // so refocusing never flashes placeholders.
  useFocusEffect(
    useCallback(() => {
      reloadLocal();
      reloadHistory();
      reloadSaved();
      reloadLiked();
      reloadSummaries();
    }, [reloadLocal, reloadHistory, reloadSaved, reloadLiked, reloadSummaries]),
  );

  const refreshing = history.refreshing || saved.refreshing || summaries.refreshing || liked.refreshing;
  // Depend on the hooks' STABLE member callbacks (deepest-audit
  // fix): the resource objects get a new identity every render, so
  // depending on them recreated onRefresh on every state change.
  const refreshHistory = history.refresh;
  const refreshSaved = saved.refresh;
  const refreshSummaries = summaries.refresh;
  const refreshLiked = liked.refresh;
  const onRefresh = useCallback(() => {
    refreshHistory();
    refreshSaved();
    refreshSummaries();
    refreshLiked();
    reloadLocal();
  }, [refreshHistory, refreshSaved, refreshSummaries, refreshLiked, reloadLocal]);

  // Web pull-to-refresh (audit A1): RefreshControl above is a no-op
  // stub in the PWA; the shared hook restores the gesture on web
  // while native keeps the real control.
  const ptr = useWebPullToRefresh({ onRefresh, refreshing });

  // Every video open on this screen goes through the dock-aware
  // helper (Experiment B, SW v112): a tap on the card of the video
  // currently docked in the mini must EXPAND it — this screen's
  // plain row-id navigation was the exact live flow the TV Test
  // re-check proved still broken after v111 fixed HistoryScreen
  // alone. See features/playback/openVideo.ts.
  const openVideo = useCallback(
    (videoId: string, youtubeVideoId?: string | null, startSeconds?: number | null) =>
      openVideoWithDockAwareness(
        navigation.navigate as unknown as (route: string, params?: Record<string, unknown>) => void,
        {
          videoRowId: videoId,
          youtubeVideoId: youtubeVideoId ?? null,
          // SW v114 (Exp B(b)): a history card's saved place
          // rides the open (ignored when the tap expands the
          // dock — the dock IS the position).
          startSeconds: startSeconds ?? null,
        },
      ),
    [navigation],
  );

  const openPlaylist = useCallback(
    (summary: PlaylistSummary) =>
      navigation.navigate('Playlist', { playlistId: summary.playlist.id }),
    [navigation],
  );

  const handleCreate = useCallback(
    async (title: string, isPublic: boolean) => {
      if (!user) throw new Error('Sign in to create a playlist.');
      await createPlaylist(user.id, title, isPublic);
      summaries.reload();
    },
    [summaries, user],
  );

  const removeFromShelf = useCallback(
    (item: HistoryItem) => {
      if (!user) return;
      history.setData(history.data.filter((h) => h.entry.video_id !== item.entry.video_id));
      void removeHistoryEntry(user.id, item.entry.video_id).catch(() => history.reload());
    },
    [history, user],
  );

  const renderHistoryCard = useCallback(
    ({ item }: { item: HistoryItem }) => {
      const ratio = resumeRatio(item.entry.last_position_seconds, item.video.duration_seconds);
      const thumbUrl = listThumbnailUrl(item.video.youtube_video_id, item.video.thumbnail_url);
      return (
        <View style={styles.historyCard}>
          <Pressable
            onPress={() =>
              openVideo(
                item.video.id,
                item.video.youtube_video_id,
                item.entry.last_position_seconds > 10 ? item.entry.last_position_seconds : null,
              )
            }
            accessibilityRole="button"
            accessibilityLabel={item.video.title}
          >
            <View style={styles.historyThumbWrap} onLayout={historyAspect.onLayout}>
              {thumbUrl ? (
                <Image
                  source={{ uri: thumbUrl }}
                  style={[styles.historyThumb, historyAspect.heightStyle]}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                  recyclingKey={item.video.id}
                />
              ) : (
                <View style={[styles.historyThumb, styles.thumbEmpty, historyAspect.heightStyle]} />
              )}
              {ratio != null ? (
                <View style={styles.progressTrack}>
                  <View style={[styles.progressFill, { width: `${Math.round(ratio * 100)}%` }]} />
                </View>
              ) : null}
            </View>
          </Pressable>
          <View style={styles.historyTitleRow}>
            <Text style={styles.historyTitle} numberOfLines={2}>
              {item.video.title}
            </Text>
            <Pressable
              onPress={() => setPendingRemove({ source: 'account', item })}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel="Remove from history"
              style={styles.historyMore}
            >
              <MaterialIcons name="more-horiz" size={20} color={colors.text} />
            </Pressable>
          </View>
          {item.entry.channel_title ? (
            <Text style={styles.historyChannel} numberOfLines={1}>
              {item.entry.channel_title}
            </Text>
          ) : null}
          {/* "Left at m:ss" on the shelf cards too (SW v112,
              catalogue #53 remainder): the re-check found the
              rail's text present but the History shelf cards
              showing neither it nor (without a duration) the bar.
              Same stored position, same wording as HistoryScreen. */}
          {item.entry.last_position_seconds > 0 ? (
            <Text style={styles.historyChannel} numberOfLines={1}>
              Left at {formatClock(item.entry.last_position_seconds)}
            </Text>
          ) : null}
        </View>
      );
    },
    [openVideo, colors, styles, historyAspect],
  );

  const displayName = profile?.display_name ?? null;
  const initial = (displayName ?? user?.email ?? '?').charAt(0).toUpperCase();
  // Profile hero facts (Phase 5 slice 2): the member-since line
  // comes from the real profile row; the three counts are the
  // loaded library lists below (fetched whole for these sets), and
  // the row only renders once all three have finished loading so
  // it never flashes a wrong zero.
  const memberSince = (() => {
    if (!profile?.created_at) return null;
    const date = new Date(profile.created_at);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  })();
  const statsReady = !saved.loading && !liked.loading && !summaries.loading;
  // Counts come from the loaded lists; a list that reached its
  // fetch cap shows "N+" instead of a wrong exact number (user,
  // 29 Nov 2026). Playlists have no fetch cap — their count is exact.
  const cappedCount = (n: number, cap: number) => (n >= cap ? `${cap}+` : `${n}`);
  const historyShelf = history.data.slice(0, 10);
  // Continue Watching rail (SW v111, catalogue #53): in-progress
  // entries only, most-recent first — both sources are already
  // ordered newest-first (account fetch orders by watched_at;
  // the local store sorts by watchedAt), so filtering preserves
  // the order. Signed-in reads the ACCOUNT rows (their position
  // comes from fetchHistory's `select('*')`, which includes
  // last_position_seconds — the column the SW v109 position
  // writer updates); guests read the device-local entries. The
  // rail hides entirely when nothing qualifies — no empty
  // section, no fabricated rows.
  const continueBase: ContinueWatchingItem[] = user
    ? history.data.map((item) => ({
        key: `account-${item.entry.video_id}`,
        title: item.video.title,
        thumbnailUrl: listThumbnailUrl(item.video.youtube_video_id, item.video.thumbnail_url),
        channelTitle: item.entry.channel_title ?? null,
        positionSeconds: item.entry.last_position_seconds,
        durationSeconds: item.video.duration_seconds,
        videoRowId: item.video.id,
        youtubeVideoId: item.video.youtube_video_id,
      }))
    : local.entries.map((entry) => ({
        key: `device-${entry.youtubeVideoId}`,
        title: entry.title,
        thumbnailUrl: entry.thumbnailUrl,
        channelTitle: entry.channelTitle ?? null,
        positionSeconds: entry.lastPositionSeconds ?? 0,
        durationSeconds: entry.durationSeconds,
        videoRowId: entry.videoRowId,
        youtubeVideoId: entry.youtubeVideoId,
      }));
  // SW v115 (history convergence): the rail reads the PERSISTED
  // history stores ONLY — the same base the History shelf and
  // /history read. The v114 docked-item synthesis is gone: it
  // made the rail show entries (with "Left at" + bar) that the
  // shelf and /history did not have, and those entries vanished
  // the moment the mini closed or the page reloaded, because
  // they lived in the live item, not in any store. The writers
  // were the fragile part, and they are what v115 fixed
  // (record-preserves-position + ensure-on-flush in
  // PlaybackHost): a watch now lands in the store itself, so
  // every surface agrees and closing a mini can never remove a
  // rail entry.
  const continueItems: ContinueWatchingItem[] = continueBase
    .filter((item) => isContinueWatching(item.positionSeconds, item.durationSeconds))
    .slice(0, CONTINUE_WATCHING_LIMIT);
  const savedPreview = saved.data.slice(0, 4);
  const playlistPreview = summaries.data.slice(0, 4);

  return (
    <View style={styles.container}>
      <View style={[styles.headerRow, { paddingTop: insets.top, height: layout.headerHeight + insets.top }]}>
        <Pressable
          style={styles.accountsPill}
          onPress={() => navigation.navigate('Account')}
          hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
          accessibilityRole="button"
        >
          <Text style={styles.accountsText}>Account</Text>
          <MaterialIcons name="keyboard-arrow-down" size={20} color={colors.text} />
        </Pressable>
        <View style={styles.headerActions}>
          <Pressable onPress={() => navigation.navigate('Search')} hitSlop={ICON_HIT_SLOP} accessibilityLabel="Search" accessibilityRole="button">
            <MaterialIcons name="search" size={24} color={colors.text} />
          </Pressable>
          <Pressable onPress={() => navigation.navigate('Settings')} hitSlop={ICON_HIT_SLOP} accessibilityLabel="Settings" accessibilityRole="button">
            <MaterialIcons name="settings" size={24} color={colors.text} />
          </Pressable>
        </View>
      </View>

      {ptr.indicator}
      <ScrollView
        ref={scrollRef}
        {...ptr.listProps}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        contentContainerStyle={[styles.scrollContent, wideContent ? styles.contentWide : null, { paddingBottom: layout.bottomNavHeight + insets.bottom + 24 + dockInset }]}
      >
        {!isSupabaseConfigured ? (
          <Text style={styles.emptyLine}>
            The backend is not configured in this build, so your library cannot be loaded.
          </Text>
        ) : authLoading ? (
          // P9/W4: first load shows geometry-matched skeletons (the
          // profile block + list rows) instead of a lone spinner, so
          // the page doesn't jump when real content lands. Per-section
          // small spinners below are unchanged.
          <View accessibilityLabel="Loading your library">
            {/* Hero-mirroring skeleton (deepest-audit fix): the
                real hero is an 80px avatar inside the raised
                heroCard with a stats strip — the skeleton used a
                bare 72px circle outside any card, so the whole
                top of the page jumped when the profile landed. */}
            <View style={[styles.heroCard, advanced && styles.heroCardAdvanced]}>
              <View style={[styles.profileBlock, styles.profileBlockInCard]}>
                <View style={styles.profileAvatarSkeleton} />
                <View style={styles.profileLines}>
                  <View style={styles.skeletonLineWide} />
                  <View style={styles.skeletonLineNarrow} />
                </View>
              </View>
              <View style={styles.skeletonStatsRow}>
                {[0, 1, 2].map((i) => (
                  <View key={i} style={styles.skeletonStatBlock} />
                ))}
              </View>
            </View>
            <View style={styles.skeletonRows}>
              <SkeletonCard variant="row" />
              <SkeletonCard variant="row" />
              <SkeletonCard variant="row" />
            </View>
          </View>
        ) : user ? (
          <View style={[styles.heroCard, advanced && styles.heroCardAdvanced]}>
            <View style={[styles.profileBlock, styles.profileBlockInCard]}>
              <Pressable
                onPress={() => setAvatarPickerOpen(true)}
                accessibilityRole="button"
                accessibilityLabel="Change your avatar"
                style={({ pressed }) => pressed && styles.cardPressed}
              >
                <UserAvatar
                  avatarUrl={profile?.avatar_url ?? null}
                  builtInSource={selectedAvatar?.image ?? null}
                  initial={initial}
                  size={80}
                  initialFontSize={30}
                  isAdmin={isAdmin}
                />
                <View style={styles.avatarEditBadge}>
                  <MaterialIcons name="edit" size={13} color={colors.subscribeText} />
                </View>
              </Pressable>
              <View style={styles.profileLines}>
                <Text style={[styles.profileName, advanced && styles.profileNameAdvanced]} numberOfLines={1}>
                  {displayName ?? 'Sangat member'}
                </Text>
                <Text style={styles.profileMeta} numberOfLines={1}>
                  {user.email ?? ''}
                </Text>
                {memberSince ? (
                  <Text style={styles.memberSince}>Member since {memberSince}</Text>
                ) : null}
              </View>
            </View>
            {statsReady ? (
              <View style={styles.statsRow}>
                <View style={styles.stat}>
                  <Text style={styles.statValue}>{cappedCount(saved.data.length, SAVED_FETCH_LIMIT)}</Text>
                  <Text style={styles.statLabel}>Saved</Text>
                </View>
                <View style={styles.statDivider} />
                <View style={styles.stat}>
                  <Text style={styles.statValue}>{cappedCount(liked.data.length, LIKED_FETCH_LIMIT)}</Text>
                  <Text style={styles.statLabel}>Liked</Text>
                </View>
                <View style={styles.statDivider} />
                <View style={styles.stat}>
                  <Text style={styles.statValue}>{summaries.data.length}</Text>
                  <Text style={styles.statLabel}>Playlists</Text>
                </View>
              </View>
            ) : null}
            {/* Phase 11 (user order): NO "View channel" pill here.
                Users have no channel of their own in this app, and
                the old pill opened the OFFICIAL BGSJ channel from the
                user's own profile — wrong destination, removed. The
                official channel stays reachable via the bottom-nav
                centre slot and Settings → Official channel. */}
            <View style={[styles.profileButtons, styles.buttonsInCard]}>
              <Pressable
                style={[styles.pillButton, styles.pillLight]}
                onPress={() => navigation.navigate('Sessions')}
                accessibilityRole="button"
              >
                <Text style={[styles.pillText, styles.pillTextLight]}>Samagam Sessions</Text>
              </Pressable>
            </View>
            {profile?.role === 'admin' ? (
              <Pressable
                style={[styles.adminLink, styles.buttonsInCard]}
                onPress={() => navigation.navigate('Admin', { screen: 'AdminOverview' })}
                hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
                accessibilityRole="button"
              >
                <MaterialIcons name="dashboard" size={18} color={colors.text} />
                <Text style={styles.adminLinkText}>Admin dashboard</Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <View style={styles.signInBlock}>
            <View style={styles.signInRow}>
              <Pressable
                onPress={() => setAvatarPickerOpen(true)}
                accessibilityRole="button"
                accessibilityLabel="Choose an avatar"
                style={({ pressed }) => pressed && styles.cardPressed}
              >
                {selectedAvatar ? (
                  <UserAvatar builtInSource={selectedAvatar.image} size={64} />
                ) : (
                  <View style={styles.signInAvatar}>
                    <MaterialIcons name="person" size={32} color={colors.textSecondary} />
                  </View>
                )}
              </Pressable>
              <View style={styles.signInLines}>
                <Text style={styles.signInTitle}>Sign in to sync your library</Text>
                <Text style={styles.signInText}>
                  Recordings you watch on this device are shown below. Sign in to keep your
                  history, saved samagams and playlists with your account on every device.
                </Text>
              </View>
            </View>
            {/* This block used to be text-only: a signed-out user landed
                here and had NO way to sign in from this screen. */}
            <View style={styles.profileButtonsAlt}>
              <Pressable
                style={[styles.pillButton, styles.pillDark]}
                onPress={() => navigation.navigate('SignIn')}
                accessibilityRole="button"
              >
                <Text style={[styles.pillText, styles.pillTextDark]}>Sign in</Text>
              </Pressable>
              <Pressable
                style={[styles.pillButton, styles.pillLight]}
                onPress={() => navigation.navigate('SignUp')}
                accessibilityRole="button"
              >
                <Text style={[styles.pillText, styles.pillTextLight]}>Create account</Text>
              </Pressable>
            </View>
          </View>
        )}

        {/* Load failures used to be silently shown as empty sections
            ("No playlists yet" when the fetch had actually failed).
            Surface one honest banner with a retry instead. */}
        {user && (history.error || saved.error || summaries.error || liked.error) ? (
          <View style={styles.errorBanner}>
            <Text style={styles.errorBannerText}>
              Some of your library could not be loaded. Check your connection and try again.
            </Text>
            <Pressable onPress={onRefresh} accessibilityRole="button" hitSlop={12}>
              <Text style={styles.errorBannerAction}>Retry</Text>
            </Pressable>
          </View>
        ) : null}

        {/* Continue Watching rail (SW v111, catalogue #53):
            in-progress recordings only — tapping a card opens
            the recording the same way History cards do, and the
            Watch resume path picks up the stored position.
            Rendered only when at least one entry qualifies. */}
        {continueItems.length > 0 ? (
          <>
            <View style={styles.sectionHeadingRow}>
              <Text style={styles.sectionHeading}>Continue Watching</Text>
            </View>
            <FlatList
              horizontal
              data={continueItems}
              keyExtractor={(item) => item.key}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.historyContent}
              {...H_LIST_PERF}
              renderItem={({ item }) => {
                const ratio = resumeRatio(item.positionSeconds, item.durationSeconds);
                return (
                  <View style={styles.historyCard}>
                    <Pressable
                      onPress={() =>
                        openVideoWithDockAwareness(
                          navigation.navigate as unknown as (route: string, params?: Record<string, unknown>) => void,
                          {
                            videoRowId: item.videoRowId,
                            youtubeVideoId: item.youtubeVideoId,
                            // SW v114 (Exp B(b)): carry the saved
                            // place into the open — the v113
                            // re-check's rail open ignored "Left
                            // at 0:58" and started at 0:02.
                            startSeconds: item.positionSeconds > 10 ? item.positionSeconds : null,
                          },
                        )
                      }
                      accessibilityRole="button"
                      accessibilityLabel={item.title}
                    >
                      <View style={styles.historyThumbWrap} onLayout={historyAspect.onLayout}>
                        {item.thumbnailUrl ? (
                          <Image
                            source={{ uri: item.thumbnailUrl }}
                            style={[styles.historyThumb, historyAspect.heightStyle]}
                            contentFit="cover"
                            cachePolicy="memory-disk"
                            recyclingKey={item.key}
                          />
                        ) : (
                          <View style={[styles.historyThumb, styles.thumbEmpty, historyAspect.heightStyle]} />
                        )}
                        {ratio != null ? (
                          <View style={styles.progressTrack}>
                            <View style={[styles.progressFill, { width: `${Math.round(ratio * 100)}%` }]} />
                          </View>
                        ) : null}
                        {/* SW v137: the rail card's ⋯ — Save to
                            playlist, the same option every other
                            card family carries. The rail only
                            renders for signed-in users, so no
                            guest branch is needed here. */}
                        <Pressable
                          style={styles.cwKebab}
                          onPress={() =>
                            setCwMenuTarget({
                              rowId: item.videoRowId,
                              youtubeVideoId: item.youtubeVideoId,
                            })
                          }
                          hitSlop={6}
                          accessibilityRole="button"
                          accessibilityLabel={`More actions for ${item.title}`}
                        >
                          <MaterialIcons name="more-vert" size={18} color="#FFFFFF" />
                        </Pressable>
                      </View>
                    </Pressable>
                    <Text style={styles.historyTitle} numberOfLines={2}>
                      {item.title}
                    </Text>
                    {item.channelTitle ? (
                      <Text style={styles.historyChannel} numberOfLines={1}>
                        {item.channelTitle}
                      </Text>
                    ) : null}
                    {/* Same wording HistoryScreen uses for the
                        same stored position (SW v109, #53). */}
                    <Text style={styles.historyChannel} numberOfLines={1}>
                      Left at {formatClock(item.positionSeconds)}
                    </Text>
                  </View>
                );
              }}
            />
          </>
        ) : null}

        {/* History shelf */}
        <Pressable
          style={styles.sectionHeadingRow}
          onPress={() => navigation.navigate('History')}
          hitSlop={{ top: 8, bottom: 8, left: 0, right: 0 }}
          accessibilityRole="button"
        >
          <Text style={styles.sectionHeading}>History</Text>
          <MaterialIcons name="chevron-right" size={22} color={colors.text} />
        </Pressable>
        {user && historyShelf.length > 0 ? (
          <View>
            <FlatList
              ref={historyListRef}
              horizontal
              data={historyShelf}
              keyExtractor={(item) => item.entry.video_id}
              renderItem={renderHistoryCard}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.historyContent}
              onScroll={(e) => {
                const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
                setHistoryScroll({
                  x: contentOffset.x,
                  max: Math.max(0, contentSize.width - layoutMeasurement.width),
                });
              }}
              scrollEventThrottle={32}
              {...H_LIST_PERF}
            />
            {/* Desktop scroll affordance (fix round 6, R5-6): the
                rail clipped its third card at the screen edge with
                no visible way to scroll — on web, chevrons appear
                whenever more rail exists in that direction. */}
            {Platform.OS === 'web' && Dimensions.get('window').width >= 768 && historyScroll.x > 4 ? (
              <Pressable
                style={[styles.railChevron, styles.railChevronLeft]}
                onPress={() =>
                  historyListRef.current?.scrollToOffset({
                    offset: Math.max(0, historyScroll.x - Dimensions.get('window').width * 0.7),
                    animated: true,
                  })
                }
                accessibilityRole="button"
                accessibilityLabel="Scroll history back"
              >
                <MaterialIcons name="chevron-left" size={22} color={colors.text} />
              </Pressable>
            ) : null}
            {Platform.OS === 'web' && Dimensions.get('window').width >= 768 && historyScroll.max > historyScroll.x + 4 ? (
              <Pressable
                style={[styles.railChevron, styles.railChevronRight]}
                onPress={() =>
                  historyListRef.current?.scrollToOffset({
                    offset: historyScroll.x + Dimensions.get('window').width * 0.7,
                    animated: true,
                  })
                }
                accessibilityRole="button"
                accessibilityLabel="Scroll history forward"
              >
                <MaterialIcons name="chevron-right" size={22} color={colors.text} />
              </Pressable>
            ) : null}
          </View>
        ) : user && history.loading ? (
          <View style={[styles.sectionLoading, styles.sectionLoadingPadded]}>
            <ActivityIndicator size="small" color={colors.textSecondary} />
            <Text style={styles.sectionLoadingText}>Loading…</Text>
          </View>
        ) : !user && local.entries.length > 0 ? (
          <>
            <FlatList
              horizontal
              data={local.entries.slice(0, 10)}
              keyExtractor={(item) => item.youtubeVideoId}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.historyContent}
              {...H_LIST_PERF}
              renderItem={({ item }) => (
                <View style={styles.historyCard}>
                  <Pressable
                    onPress={() =>
                      openVideoWithDockAwareness(
                        navigation.navigate as unknown as (route: string, params?: Record<string, unknown>) => void,
                        {
                          videoRowId: item.videoRowId,
                          youtubeVideoId: item.youtubeVideoId,
                          // SW v114 (Exp B(b)): the entry's saved
                          // place rides the open.
                          startSeconds:
                            (item.lastPositionSeconds ?? 0) > 10
                              ? (item.lastPositionSeconds as number)
                              : null,
                        },
                      )
                    }
                    accessibilityRole="button"
                    accessibilityLabel={item.title}
                  >
                    <View style={styles.historyThumbWrap} onLayout={historyAspect.onLayout}>
                      {item.thumbnailUrl ? (
                        <Image
                          source={{ uri: item.thumbnailUrl }}
                          style={[styles.historyThumb, historyAspect.heightStyle]}
                          contentFit="cover"
                          cachePolicy="memory-disk"
                          recyclingKey={item.youtubeVideoId}
                        />
                      ) : (
                        <View style={[styles.historyThumb, styles.thumbEmpty, historyAspect.heightStyle]} />
                      )}
                      {/* SW v109 (#53): the same resume bar the
                          account cards show, from the device-local
                          entry's stored position (position writer)
                          — absent until a real position exists. */}
                      {(() => {
                        const ratio = resumeRatio(item.lastPositionSeconds ?? 0, item.durationSeconds);
                        return ratio != null ? (
                          <View style={styles.progressTrack}>
                            <View style={[styles.progressFill, { width: `${Math.round(ratio * 100)}%` }]} />
                          </View>
                        ) : null;
                      })()}
                    </View>
                  </Pressable>
                  <View style={styles.historyTitleRow}>
                    <Text style={styles.historyTitle} numberOfLines={2}>
                      {item.title}
                    </Text>
                    <Pressable
                      onPress={() =>
                        setPendingRemove({
                          source: 'device',
                          youtubeVideoId: item.youtubeVideoId,
                          title: item.title,
                        })
                      }
                      hitSlop={12}
                      accessibilityRole="button"
                      accessibilityLabel="Remove from device history"
                      style={styles.historyMore}
                    >
                      <MaterialIcons name="more-horiz" size={20} color={colors.text} />
                    </Pressable>
                  </View>
                  {item.channelTitle ? (
                    <Text style={styles.historyChannel} numberOfLines={1}>
                      {item.channelTitle}
                    </Text>
                  ) : null}
                  {/* "Left at m:ss" for device-local rows too
                      (SW v112, #53 remainder) — the guest shelf
                      carried the bar but not the text. */}
                  {(item.lastPositionSeconds ?? 0) > 0 ? (
                    <Text style={styles.historyChannel} numberOfLines={1}>
                      Left at {formatClock(item.lastPositionSeconds ?? 0)}
                    </Text>
                  ) : null}
                </View>
              )}
            />
            <Text style={styles.emptyLine}>Watched on this device while signed out.</Text>
          </>
        ) : (
          <Text style={styles.emptyLine}>
            {user && history.error
              ? 'History could not be loaded — use Retry above.'
              : 'Recordings you watch on this device will appear here.'}
          </Text>
        )}

        {/* Liked videos (fault 28): everything the signed-in user
            has liked, most recent first — the Library finally has a
            way back to them. Signed-in only: liking requires an
            account (the app asks guests to sign in), so there is no
            guest version of this list to show. */}
        {user && liked.data.length > 0 ? (
          <>
            <View style={styles.sectionHeadingRow}>
              <Text style={styles.sectionHeading}>Liked videos</Text>
            </View>
            <FlatList
              horizontal
              data={liked.data.slice(0, 10)}
              keyExtractor={(item: LikedItem) => item.key}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.historyContent}
              {...H_LIST_PERF}
              renderItem={({ item }: { item: LikedItem }) => (
                <View style={styles.historyCard}>
                  <Pressable
                    onPress={() =>
                      openVideoWithDockAwareness(
                        navigation.navigate as unknown as (route: string, params?: Record<string, unknown>) => void,
                        { videoRowId: item.videoRowId, youtubeVideoId: item.youtubeVideoId },
                      )
                    }
                    accessibilityRole="button"
                    accessibilityLabel={item.title}
                  >
                    <View style={styles.historyThumbWrap} onLayout={historyAspect.onLayout}>
                      {item.thumbnailUrl ? (
                        <Image
                          source={{ uri: item.thumbnailUrl }}
                          style={[styles.historyThumb, historyAspect.heightStyle]}
                          contentFit="cover"
                          cachePolicy="memory-disk"
                          recyclingKey={item.key}
                        />
                      ) : (
                        <View style={[styles.historyThumb, styles.thumbEmpty, historyAspect.heightStyle]} />
                      )}
                    </View>
                  </Pressable>
                  <Text style={styles.historyTitle} numberOfLines={2}>
                    {item.title}
                  </Text>
                  {item.channelTitle ? (
                    <Text style={styles.historyChannel} numberOfLines={1}>
                      {item.channelTitle}
                    </Text>
                  ) : null}
                </View>
              )}
            />
          </>
        ) : user && liked.loading ? (
          <View style={[styles.sectionLoading, styles.sectionLoadingPadded]}>
            <ActivityIndicator size="small" color={colors.textSecondary} />
            <Text style={styles.sectionLoadingText}>Loading liked videos…</Text>
          </View>
        ) : null}

        {/* Guest Liked section (fix round 4, Chat 2 #28): the
            section exists for guests too — as an honest sign-in
            explanation, never a fake list. */}
        {!user ? (
          <>
            <View style={styles.sectionHeadingRow}>
              <Text style={styles.sectionHeading}>Liked videos</Text>
            </View>
            <Text style={styles.emptyLine}>
              Sign in and like a recording — the ones you like will wait for you here.
            </Text>
          </>
        ) : null}

        {/* Library chips (reference §4 filter chips, wired to real sections) */}
        <Text style={[styles.sectionHeading, styles.libraryHeading]}>Library</Text>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipsContent}
        >
          <Pressable style={styles.chip} onPress={() => navigation.navigate('History')} hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }} accessibilityRole="button">
            <Text style={styles.chipText}>Recent</Text>
            <MaterialIcons name="keyboard-arrow-down" size={18} color={colors.text} />
          </Pressable>
          <Pressable style={styles.chip} onPress={() => navigation.navigate('Saved')} hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }} accessibilityRole="button">
            <Text style={styles.chipText}>Watch Later</Text>
          </Pressable>
          <Pressable style={styles.chip} onPress={() => navigation.navigate('Playlists')} hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }} accessibilityRole="button">
            <Text style={styles.chipText}>Playlists</Text>
          </Pressable>
        </ScrollView>

        {/* Playlists — stacked rows. A guest's rows are PUBLIC
            playlists from the sangat, never the guest's own —
            the heading says which (Chat 2 fault 28). */}
        <Text style={styles.rowsHeading}>
          {user ? 'Your playlists' : 'Public playlists from the sangat — shared by everyone, not your own'}
        </Text>
        <View style={styles.rowsBlock}>
          {playlistPreview.map((summary) => (
            <PlaylistRow key={summary.playlist.id} summary={summary} onPress={openPlaylist} />
          ))}
          {summaries.data.length === 0 ? (
            summaries.loading ? (
              <View style={styles.sectionLoading}>
                <ActivityIndicator size="small" color={colors.textSecondary} />
                <Text style={styles.sectionLoadingText}>Loading…</Text>
              </View>
            ) : (
              <Text style={styles.rowsEmpty}>
                {summaries.error
                  ? 'Playlists could not be loaded — use Retry above.'
                  : user
                    ? 'No playlists yet.'
                    : 'Sign in to see your playlists.'}
              </Text>
            )
          ) : null}
          {user ? (
            <Pressable style={({ pressed }) => [styles.newPlaylistRow, pressed && styles.rowPressed]} onPress={() => setCreateOpen(true)} accessibilityRole="button">
              <MaterialIcons name="add" size={24} color={colors.text} />
              <Text style={styles.newPlaylistText}>New playlist</Text>
            </Pressable>
          ) : null}
          {summaries.data.length > playlistPreview.length ? (
            <Pressable style={styles.viewAllRow} onPress={() => navigation.navigate('Playlists')} hitSlop={{ top: 4, bottom: 4, left: 0, right: 0 }} accessibilityRole="button">
              <Text style={styles.viewAllText}>View all playlists</Text>
              <MaterialIcons name="chevron-right" size={18} color={colors.textSecondary} />
            </Pressable>
          ) : null}
        </View>

        {/* Collection rows (ref-4 geometry: left thumbnail, title +
            privacy/count line). Only REAL collections exist here:
            Saved (saved_videos) and Samagam Sessions. The reference's
            Liked/Downloads/Watch later rows have no backend in this
            app and are not imitated. */}
        <View style={styles.rowsBlock}>
          <Pressable
            style={({ pressed }) => [styles.collectionRow, pressed && styles.rowPressed]}
            onPress={() => navigation.navigate('Saved')}
            accessibilityRole="button"
          >
            <View style={styles.collectionThumbWrap} onLayout={collectionAspect.onLayout}>
              <View style={styles.stackEdge} pointerEvents="none" />
              {savedPreview[0] ? (
                <Image
                  source={{
                    uri:
                      listThumbnailUrl(
                        savedPreview[0].video.youtube_video_id,
                        savedPreview[0].video.thumbnail_url,
                      ) ?? undefined,
                  }}
                  style={[styles.collectionThumb, collectionAspect.heightStyle]}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                />
              ) : (
                <View style={[styles.collectionThumb, styles.thumbEmptyCenter, collectionAspect.heightStyle]}>
                  <MaterialIcons name="bookmark-border" size={30} color={colors.textSecondary} />
                </View>
              )}
            </View>
            <View style={styles.collectionLines}>
              <Text style={styles.collectionTitle} numberOfLines={2}>
                Watch Later
              </Text>
              <Text style={styles.collectionMeta} numberOfLines={1}>
                {user
                  ? saved.error
                    ? 'Could not be loaded — use Retry above'
                    : `Private · ${cappedCount(saved.data.length, SAVED_FETCH_LIMIT)} ${saved.data.length === 1 ? 'recording' : 'recordings'}`
                  : 'Sign in to save samagams here'}
              </Text>
            </View>
          </Pressable>

          <Pressable
            style={({ pressed }) => [styles.collectionRow, pressed && styles.rowPressed]}
            onPress={() => navigation.navigate('Sessions')}
            accessibilityRole="button"
          >
            <View style={styles.collectionThumbWrap}>
              <View style={styles.stackEdge} pointerEvents="none" />
              <View style={[styles.collectionThumb, styles.thumbEmptyCenter]}>
                <MaterialIcons name="groups" size={30} color={colors.textSecondary} />
              </View>
            </View>
            <View style={styles.collectionLines}>
              <Text style={styles.collectionTitle} numberOfLines={2}>
                Samagam Sessions
              </Text>
              <Text style={styles.collectionMeta} numberOfLines={1}>
                Group playbacks — upcoming, now playing, completed
              </Text>
            </View>
          </Pressable>
        </View>

      </ScrollView>

      <CreatePlaylistSheet visible={createOpen} onCreate={handleCreate} onClose={() => setCreateOpen(false)} />
      <CardActionSheet
        visible={cwMenuTarget != null}
        onClose={() => setCwMenuTarget(null)}
        actions={[
          {
            key: 'playlist',
            label: 'Save to playlist',
            icon: 'playlist-add',
            onPress: runCwSaveToPlaylist,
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
      <AvatarPickerSheet visible={avatarPickerOpen} onClose={() => setAvatarPickerOpen(false)} />
      <ConfirmModal
        visible={pendingRemove !== null}
        title="Remove from history?"
        message={
          pendingRemove?.source === 'account'
            ? `“${pendingRemove.item.video.title}” will be removed from your watch history.`
            : `“${pendingRemove?.title ?? ''}” will be removed from this device's history.`
        }
        confirmLabel="Remove"
        onConfirm={() => {
          const pending = pendingRemove;
          setPendingRemove(null);
          if (!pending) return;
          if (pending.source === 'account') {
            removeFromShelf(pending.item);
          } else {
            void removeLocalHistoryEntry(pending.youtubeVideoId)
              .catch(() => undefined)
              .finally(() => local.reload());
          }
        }}
        onCancel={() => setPendingRemove(null)}
      />
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  // Bottom clearance for the overlay blur bottom bar (was 32 —
  // the 56dp overlay bar would cover the last library rows).
  scrollContent: { paddingBottom: layout.bottomNavHeight + 24 },
  // SW v108 (TV): centred page column on wide screens — uncapped,
  // the hero and rows stretched the full 1920 TV width. Only
  // applied >=1024 (see wideContent above).
  contentWide: { width: '100%', maxWidth: 1100, alignSelf: 'center' },
  headerRow: {
    height: layout.headerHeight,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
  },
  accountsPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    paddingVertical: 9,
  },
  accountsText: { fontSize: 15, fontWeight: '500', color: colors.text },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 22 },
  profileBlock: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.lg,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  profileAvatar: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  profileInitial: { fontSize: 28, fontWeight: '600', color: colors.textSecondary },
  // Hero skeleton pieces (deepest-audit fix): 80px to match the
  // real UserAvatar, plus a stats-strip block.
  profileAvatarSkeleton: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: colors.surfaceVariant,
  },
  skeletonStatsRow: {
    flexDirection: 'row',
    gap: spacing.md,
    marginTop: spacing.lg,
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.card,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
  },
  skeletonStatBlock: {
    flex: 1,
    height: 34,
    borderRadius: 6,
    backgroundColor: colors.background,
    opacity: 0.55,
  },
  profileLines: { flex: 1 },
  skeletonLineWide: {
    height: 20,
    width: '62%',
    borderRadius: 4,
    backgroundColor: colors.surfaceVariant,
  },
  skeletonLineNarrow: {
    height: 14,
    width: '44%',
    borderRadius: 4,
    backgroundColor: colors.surfaceVariant,
    marginTop: spacing.sm,
  },
  skeletonRows: { paddingHorizontal: spacing.lg, paddingTop: spacing.xl, gap: spacing.md },
  // Profile hero card (Phase 5 slice 2): the profile block, stats
  // and actions sit on one raised card in BOTH interfaces — the
  // cream mode gets the larger radius; the palette itself already
  // follows the active mode via colors.
  heroCard: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.lg,
    shadowColor: '#000',
    shadowOpacity: 0.05,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 2,
  },
  heroCardAdvanced: { borderRadius: 24 },
  profileBlockInCard: { paddingHorizontal: 0, paddingTop: 0 },
  cardPressed: { opacity: 0.85 },
  // The little pencil disc on the hero avatar: the signal that the
  // avatar itself is the button that opens the picker.
  avatarEditBadge: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: colors.subscribeBackground,
    borderWidth: 2,
    borderColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonsInCard: { paddingHorizontal: 0 },
  memberSince: { fontSize: 13, color: colors.textSecondary, marginTop: 3 },
  statsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: spacing.lg,
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.card,
    paddingVertical: spacing.md,
  },
  stat: { flex: 1, alignItems: 'center' },
  statValue: { fontSize: 19, fontWeight: '700', color: colors.text },
  statLabel: { fontSize: 12, color: colors.textSecondary, marginTop: 2 },
  statDivider: { width: StyleSheet.hairlineWidth, height: 28, backgroundColor: colors.border },
  profileName: { ...typography.profileName, letterSpacing: -0.3, color: colors.text },
  profileNameAdvanced: { ...typography.profileNameAdvanced },
  profileMeta: { fontSize: 14, color: colors.textSecondary, marginTop: 3 },
  profileButtons: {
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    marginTop: spacing.lg,
  },
  pillButton: {
    flex: 1,
    borderRadius: radii.pill,
    paddingVertical: 11,
    alignItems: 'center',
  },
  pillDark: { backgroundColor: colors.subscribeBackground },
  pillLight: { backgroundColor: colors.surfaceVariant },
  pillText: { fontSize: 15, fontWeight: '600' },
  pillTextDark: { color: colors.subscribeText },
  pillTextLight: { color: colors.text },
  adminLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    marginTop: spacing.lg,
  },
  adminLinkText: { fontSize: 15, fontWeight: '500', color: colors.text },
  profileButtonsAlt: { flexDirection: 'row', gap: spacing.md, marginTop: spacing.lg },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    marginHorizontal: spacing.lg,
    marginTop: spacing.lg,
    // Danger semantics (deepest-audit fix): an error banner sits on
    // dangerSurface with danger text, not the neutral chip surface —
    // in Advanced cream the two palettes diverge visibly.
    backgroundColor: colors.dangerSurface,
    borderRadius: radii.card,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  errorBannerText: { flex: 1, fontSize: 13, color: colors.danger },
  errorBannerAction: { fontSize: 14, fontWeight: '700', color: colors.text },
  signInBlock: { paddingHorizontal: spacing.lg, paddingTop: spacing.md },
  signInTitle: { fontSize: 17, fontWeight: '600', color: colors.text },
  signInText: { fontSize: 13, lineHeight: 18, color: colors.textSecondary, marginTop: 3 },
  signInButton: {
    alignSelf: 'flex-start',
    marginTop: spacing.lg,
    backgroundColor: colors.subscribeBackground,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl,
    minHeight: 44,
    justifyContent: 'center',
  },
  signInButtonText: { fontSize: 15, fontWeight: '600', color: colors.subscribeText },
  sectionHeadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    marginTop: spacing.xxl,
  },
  sectionHeading: { ...typography.sectionTitle, color: colors.text },
  libraryHeading: { paddingHorizontal: spacing.lg, marginTop: spacing.xxl },
  historyContent: { paddingHorizontal: spacing.lg, gap: spacing.md, paddingTop: spacing.md },
  railChevron: {
    position: 'absolute',
    top: '38%',
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
  },
  railChevronLeft: { left: spacing.sm },
  railChevronRight: { right: spacing.sm },
  historyCard: { width: HISTORY_CARD_WIDTH },
  historyThumbWrap: { position: 'relative' },
  cwKebab: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  historyThumb: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    borderRadius: radii.card,
    // surfaceVariant while loading (audit A6): pure black read as a
    // row of black boxes on slow connections — FeedCard's own fix.
    backgroundColor: colors.surfaceVariant,
  },
  thumbEmpty: { backgroundColor: colors.surfaceVariant },
  progressTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 3,
    backgroundColor: 'rgba(255,255,255,0.4)',
    borderBottomLeftRadius: radii.card,
    borderBottomRightRadius: radii.card,
    overflow: 'hidden',
  },
  progressFill: { height: '100%', backgroundColor: colors.accent },
  historyTitleRow: { flexDirection: 'row', alignItems: 'flex-start', marginTop: spacing.sm },
  historyTitle: {
    flex: 1,
    fontSize: 14,
    lineHeight: 19,
    fontWeight: '600',
    color: colors.text,
  },
  historyMore: { marginLeft: spacing.xs, marginTop: 1 },
  historyChannel: { fontSize: 12, color: colors.textSecondary, marginTop: 2 },
  rowPressed: { opacity: 0.92 },
  collectionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.lg,
    paddingVertical: spacing.sm,
  },
  collectionThumbWrap: { width: '40%', maxWidth: 168, position: 'relative', paddingTop: 6 },
  collectionThumb: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    borderRadius: radii.card,
    backgroundColor: colors.surfaceVariant,
  },
  thumbEmptyCenter: { alignItems: 'center', justifyContent: 'center' },
  stackEdge: {
    position: 'absolute',
    top: 0,
    left: 6,
    right: 6,
    height: 10,
    borderTopLeftRadius: radii.card,
    borderTopRightRadius: radii.card,
    backgroundColor: colors.border,
  },
  collectionLines: { flex: 1 },
  collectionTitle: { fontSize: 17, fontWeight: '500', color: colors.text },
  collectionMeta: { fontSize: 13, color: colors.textSecondary, marginTop: 3 },
  chipsContent: { paddingHorizontal: spacing.lg, gap: spacing.sm, paddingTop: spacing.md },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    backgroundColor: colors.surfaceVariant,
    // Token radius (radii.chipRadius = 8; was a literal 10) and
    // a taller hit area (deepest-audit fix: chips were ≈36px).
    borderRadius: radii.chipRadius,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: 10,
    minHeight: 40,
  },
  signInRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.lg },
  signInLines: { flex: 1 },
  signInAvatar: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  channelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    marginTop: spacing.lg,
  },
  channelRowText: { flex: 1, fontSize: 15, fontWeight: '500', color: colors.text },
  chipText: { fontSize: 14, fontWeight: '500', color: colors.text },
  rowsHeading: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
    paddingHorizontal: 16,
    marginTop: 18,
    marginBottom: 2,
  },
  rowsBlock: { paddingHorizontal: spacing.lg },
  sectionLoading: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingTop: spacing.md,
  },
  sectionLoadingPadded: { paddingHorizontal: spacing.lg },
  sectionLoadingText: { fontSize: 14, color: colors.textSecondary },
  rowsEmpty: { fontSize: 14, color: colors.textSecondary, paddingTop: spacing.md },
  newPlaylistRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
  },
  newPlaylistText: { fontSize: 15, fontWeight: '500', color: colors.text },
  viewAllRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.sm },
  viewAllText: { fontSize: 14, fontWeight: '500', color: colors.textSecondary },
  emptyLine: {
    fontSize: 14,
    color: colors.textSecondary,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
});

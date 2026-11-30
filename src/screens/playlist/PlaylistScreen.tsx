import React, { useCallback, useMemo, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useWebPullToRefresh } from '../../components/gesture/WebPullToRefresh';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { isSupabaseConfigured } from '../../lib/supabase';
import { useAspectHeight } from '../../lib/useAspectHeight';
import { layout, radii, spacing, useTheme, type ThemeColors } from '../../theme';
import { useCurrentUser, usePlaylistDetail } from '../../features/library/hooks';
import { removePlaylistItem } from '../../features/library/libraryService';
import { formatClock } from '../../features/library/format';
import type { PlaylistDetailItem } from '../../features/library/types';
import type { LibraryRootStackParamList } from '../../features/library/screenTypes';
import { goBackOrTab } from '../../navigation/safeBack';
import { StackHeader } from '../../components/layout/StackHeader';
import { StackTabBar } from '../../components/layout/StackTabBar';
import { ScreenMessage } from '../../features/library/components/ScreenMessage';
import { SkeletonCard } from '../../components/video/SkeletonCard';
import { listThumbnailUrl } from '../../components/video/cardData';
import { SwipeableRow } from '../../features/library/components/SwipeableRow';
import { VideoListRow } from '../../features/library/components/VideoListRow';
import { ROW_LIST_PERF } from '../../lib/listPerf';
import { openVideoWithDockAwareness } from '../../features/playback/openVideo';

type Props = NativeStackScreenProps<LibraryRootStackParamList, 'Playlist'>;

/**
 * Playlist detail — the playlist's REAL items in position order.
 * Owners (and admins, via RLS) can remove items by swiping left or
 * tapping ✕; everyone who can see the playlist can play any item.
 * A playlist that doesn't exist — or isn't visible to the caller —
 * gets an honest "not available" message.
 */
export function PlaylistScreen({ navigation, route }: Props) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // SW v108 (TV): cap the list column on wide screens (see
  // styles.listWide). Phones never reach the breakpoint.
  const { width: windowWidth } = useWindowDimensions();
  const wideCap = windowWidth >= 1024;
  // TV fix (SW v104): measured explicit height for the cover box.
  const coverAspect = useAspectHeight();
  const { playlistId } = route.params;
  const { user } = useCurrentUser();
  const detailState = usePlaylistDetail(playlistId, user?.id ?? null);
  // Web pull-to-refresh (deepest-audit fix): RefreshControl is a
  // no-op stub in the PWA — Library already wires this hook;
  // these list screens only had the native control, so PWA
  // users had no pull gesture at all.
  const ptr = useWebPullToRefresh({ onRefresh: detailState.refresh, refreshing: detailState.refreshing });
  const { detail } = detailState;
  const [actionError, setActionError] = useState<string | null>(null);

  const reload = detailState.reload;
  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  const isOwner = Boolean(user && detail && detail.playlist.created_by === user.id);

  const totalSeconds = useMemo(
    () => (detail?.items ?? []).reduce((sum, i) => sum + (i.video.duration_seconds ?? 0), 0),
    [detail],
  );

  const removeItem = useCallback(
    async (row: PlaylistDetailItem) => {
      if (!detail) return;
      setActionError(null);
      detailState.setDetail({
        ...detail,
        items: detail.items.filter((i) => i.item.video_id !== row.item.video_id),
      });
      try {
        await removePlaylistItem(detail.playlist.id, row.item.video_id);
      } catch (e) {
        setActionError(e instanceof Error ? e.message : 'Could not remove that recording.');
        detailState.reload();
      }
    },
    [detail, detailState],
  );

  const renderItem = useCallback(
    ({ item }: { item: PlaylistDetailItem }) => {
      const row = (
        <VideoListRow
          video={item.video}
          // No channel line (deepest-audit fix): playlist rows
          // carry no channel data — the official channel's name
          // here was wrong for every non-BGSJ video.
          metaLine={`#${item.item.position + 1}`}
          onPress={(video) =>
            openVideoWithDockAwareness(
              navigation.navigate as unknown as (route: string, params?: Record<string, unknown>) => void,
              { videoRowId: video.id, youtubeVideoId: video.youtube_video_id },
            )
          }
          actionIcon={isOwner ? 'close' : undefined}
          actionLabel="Remove from playlist"
          onAction={isOwner ? () => removeItem(item) : undefined}
        />
      );
      return isOwner ? (
        <SwipeableRow onRemove={() => removeItem(item)} removeLabel="Remove">
          {row}
        </SwipeableRow>
      ) : (
        row
      );
    },
    [isOwner, navigation, removeItem],
  );

  const keyExtractor = useCallback((item: PlaylistDetailItem) => item.item.video_id, []);

  // Memoised (deepest-audit fix): the header was inline JSX rebuilt
  // on every render, so the cover image element re-created (and its
  // layout re-ran) on any state change anywhere on the screen.
  const header = useMemo(
    () =>
      detail ? (
        <View style={styles.header}>
      {/* Cover via the shared list-thumbnail helper (deepest-audit
          fix): the raw stored URL is often maxresdefault — the
          heaviest image on the screen — and a null stored URL
          showed the empty glyph even when a thumbnail is
          derivable from the YouTube id, as every row below does. */}
      {listThumbnailUrl(detail.items[0]?.video.youtube_video_id ?? null, detail.items[0]?.video.thumbnail_url ?? null) ? (
        <Image
          source={{
            uri: listThumbnailUrl(
              detail.items[0]?.video.youtube_video_id ?? null,
              detail.items[0]?.video.thumbnail_url ?? null,
            ) as string,
          }}
          style={[styles.cover, coverAspect.heightStyle]}
          contentFit="cover"
          cachePolicy="memory-disk"
          onLayout={coverAspect.onLayout}
        />
      ) : (
        <View style={[styles.cover, styles.coverEmpty, coverAspect.heightStyle]} onLayout={coverAspect.onLayout}>
          <MaterialIcons name="playlist-play" size={40} color={colors.textSecondary} />
        </View>
      )}
      <Text style={styles.playlistTitle}>{detail.playlist.title}</Text>
      {detail.playlist.description ? (
        <Text style={styles.playlistDescription}>{detail.playlist.description}</Text>
      ) : null}
      <Text style={styles.playlistMeta}>
        {detail.playlist.is_public ? 'Public' : 'Private'} · {detail.items.length}{' '}
        {detail.items.length === 1 ? 'recording' : 'recordings'}
        {totalSeconds > 0 ? ` · ${formatClock(totalSeconds)} total` : ''}
      </Text>
      {actionError || detailState.error ? (
        <Text style={styles.errorLine}>{actionError ?? detailState.error}</Text>
      ) : null}
      {detail.items.length > 0 ? (
        <Pressable
          style={styles.playAllButton}
          onPress={() =>
            openVideoWithDockAwareness(
              navigation.navigate as unknown as (route: string, params?: Record<string, unknown>) => void,
              {
                videoRowId: detail.items[0].video.id,
                youtubeVideoId: detail.items[0].video.youtube_video_id,
              },
            )
          }
          accessibilityRole="button"
          accessibilityLabel="Play the first recording in this playlist"
        >
          <MaterialIcons name="play-arrow" size={20} color={colors.subscribeText} />
          <Text style={styles.playAllText}>Play</Text>
        </Pressable>
        ) : null}
        </View>
      ) : null,
    [detail, totalSeconds, actionError, detailState.error, styles, colors, navigation, coverAspect],
  );

  return (
    <View style={styles.container}>
      <StackHeader
        title={detail?.playlist.title ?? 'Playlist'}
        onBack={() => goBackOrTab(navigation, 'Library')}
      />

      {!isSupabaseConfigured ? (
        <ScreenMessage
          title="Playlists aren't available yet"
          message="The backend isn't configured in this build, so this playlist can't be shown."
        />
      ) : detailState.loading && !detail ? (
        // Skeletons in the real geometry (cover + rows), not a lone
        // "Loading…" label on a blank page.
        <View style={styles.listPad}>
          <View style={[styles.coverSkeleton, coverAspect.heightStyle]} onLayout={coverAspect.onLayout} />
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
        </View>
      ) : detailState.error && !detail ? (
        <ScreenMessage title="Could not load this playlist" message={detailState.error} actionLabel="Try again" onAction={detailState.reload} />
      ) : detailState.notFound || !detail ? (
        <ScreenMessage
          title="Playlist not available"
          message="This playlist doesn't exist, or it belongs to another member — playlists are private to their owner."
          actionLabel="Go back"
          onAction={() => goBackOrTab(navigation, 'Library')}
        />
      ) : (
        <>
          {ptr.indicator}
          <FlatList
          {...ptr.listProps}
          data={detail.items}
          renderItem={renderItem}
          keyExtractor={keyExtractor}
          contentContainerStyle={[styles.listPad, wideCap ? styles.listWide : null]}
          refreshControl={<RefreshControl refreshing={detailState.refreshing} onRefresh={detailState.refresh} />}
          ListHeaderComponent={header ?? undefined}
          ListEmptyComponent={
            <ScreenMessage
              title="No recordings yet"
              message="This playlist is empty. Add recordings to it from any samagam's save menu."
              actionLabel="Browse samagams"
              onAction={() => navigation.navigate('MainTabs', { screen: 'Home' })}
            />
          }
          {...ROW_LIST_PERF}
        />
        </>
      )}
      <StackTabBar navigation={navigation} activeTab="Library" />
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  listPad: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm, flexGrow: 1 },
  // SW v108 (TV): centred list column on wide screens — see
  // HistoryScreen. Only applied >=1024 (see wideCap above).
  listWide: { width: '100%', maxWidth: 960, alignSelf: 'center' },
  header: { paddingBottom: spacing.md },
  coverSkeleton: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    borderRadius: radii.card,
    backgroundColor: colors.surfaceVariant,
    marginBottom: spacing.md,
  },
  cover: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    borderRadius: radii.card,
    backgroundColor: colors.playerBackground,
  },
  coverEmpty: {
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playlistTitle: { fontSize: 20, fontWeight: '700', color: colors.text, marginTop: spacing.md },
  playlistDescription: { fontSize: 14, lineHeight: 20, color: colors.textSecondary, marginTop: spacing.xs },
  playlistMeta: { fontSize: 13, color: colors.textSecondary, marginTop: spacing.xs },
  errorLine: { color: colors.danger, fontSize: 13, paddingTop: spacing.sm },
  playAllButton: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: spacing.xs,
    backgroundColor: colors.subscribeBackground,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    paddingVertical: 9,
    marginTop: spacing.md,
    // 44px tap floor (deepest-audit fix): the screen's primary
    // action was ≈38px tall.
    minHeight: 44,
    justifyContent: 'center',
  },
  playAllText: { fontSize: 14, fontWeight: '600', color: colors.subscribeText },
});

import React, { useCallback, useMemo, useState } from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useWebPullToRefresh } from '../../components/gesture/WebPullToRefresh';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { isSupabaseConfigured } from '../../lib/supabase';
import { spacing, useTheme, type ThemeColors } from '../../theme';
import { useCurrentUser, useSavedItems } from '../../features/library/hooks';
import { removeSavedVideo } from '../../features/library/libraryService';
import { formatDateLine } from '../../features/library/format';
import type { SavedItem } from '../../features/library/types';
import type { LibraryRootStackParamList } from '../../features/library/screenTypes';
import { ScreenMessage } from '../../features/library/components/ScreenMessage';
import { SkeletonCard } from '../../components/video/SkeletonCard';
import { goBackOrTab } from '../../navigation/safeBack';
import { StackHeader } from '../../components/layout/StackHeader';
import { StackTabBar } from '../../components/layout/StackTabBar';
import { SwipeableRow } from '../../features/library/components/SwipeableRow';
import { VideoListRow } from '../../features/library/components/VideoListRow';
import { ROW_LIST_PERF } from '../../lib/listPerf';
import { openVideoWithDockAwareness } from '../../features/playback/openVideo';

type Props = NativeStackScreenProps<LibraryRootStackParamList, 'Saved'>;

/**
 * Saved videos — the signed-in user's REAL saved_videos rows, newest
 * first. Tap opens the recording; tapping the filled bookmark (or
 * swiping left) unsaves it against the live backend. Pull-to-refresh
 * refetches. Honest empty states throughout — no placeholder rows.
 */
export function SavedScreen({ navigation }: Props) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // SW v108 (TV): cap the list column on wide screens (see
  // styles.listWide). Phones never reach the breakpoint.
  const { width: windowWidth } = useWindowDimensions();
  const wideCap = windowWidth >= 1024;
  const { user, loading: authLoading } = useCurrentUser();
  const saved = useSavedItems(user?.id ?? null);
  // Web pull-to-refresh (deepest-audit fix): RefreshControl is a
  // no-op stub in the PWA — Library already wires this hook;
  // these list screens only had the native control, so PWA
  // users had no pull gesture at all.
  const ptr = useWebPullToRefresh({ onRefresh: saved.refresh, refreshing: saved.refreshing });
  const [actionError, setActionError] = useState<string | null>(null);

  const reloadSaved = saved.reload;
  useFocusEffect(
    useCallback(() => {
      reloadSaved();
    }, [reloadSaved]),
  );

  const unsave = useCallback(
    async (item: SavedItem) => {
      if (!user) return;
      setActionError(null);
      saved.setData(saved.data.filter((s) => s.entry.video_id !== item.entry.video_id));
      try {
        await removeSavedVideo(user.id, item.entry.video_id);
      } catch (e) {
        setActionError(e instanceof Error ? e.message : 'Could not unsave that recording.');
        saved.reload();
      }
    },
    [saved, user],
  );

  const renderItem = useCallback(
    ({ item }: { item: SavedItem }) => (
      <SwipeableRow onRemove={() => unsave(item)} removeLabel="Unsave">
        <VideoListRow
          video={item.video}
          // No channel line (deepest-audit fix): saved rows carry
          // no channel data, and the row used to label every video
          // with the official channel's name — wrong for 8 of the
          // 9 registry channels. The Library rows omit it too.
          metaLine={`Saved ${formatDateLine(item.entry.saved_at)}`}
          onPress={(video) =>
            openVideoWithDockAwareness(
              navigation.navigate as unknown as (route: string, params?: Record<string, unknown>) => void,
              { videoRowId: video.id, youtubeVideoId: video.youtube_video_id },
            )
          }
          actionIcon="bookmark"
          actionLabel="Remove from saved"
          onAction={() => unsave(item)}
        />
      </SwipeableRow>
    ),
    [navigation, unsave],
  );

  const keyExtractor = useCallback((item: SavedItem) => item.entry.video_id, []);

  return (
    <View style={styles.container}>
      <StackHeader title="Watch Later" onBack={() => goBackOrTab(navigation, 'Library')} />

      {!isSupabaseConfigured ? (
        <ScreenMessage
          title="Saved videos aren't available yet"
          message="The backend isn't configured in this build, so there is nothing saved to show."
        />
      ) : authLoading ? (
        <View style={styles.listPad}>
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
        </View>
      ) : !user ? (
        <ScreenMessage
          title="Sign in to see your saved recordings"
          message="Saved recordings are kept with your account, so only you can see them."
          actionLabel="Sign in"
          onAction={() => navigation.navigate('SignIn')}
        />
      ) : saved.loading && saved.data.length === 0 ? (
        <View style={styles.listPad}>
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
          <SkeletonCard variant="row" />
        </View>
      ) : saved.error && saved.data.length === 0 ? (
        <ScreenMessage title="Could not load saved recordings" message={saved.error} actionLabel="Try again" onAction={saved.reload} />
      ) : (
        <>
          {ptr.indicator}
          <FlatList
          {...ptr.listProps}
          data={saved.data}
          renderItem={renderItem}
          keyExtractor={keyExtractor}
          contentContainerStyle={[styles.listPad, wideCap ? styles.listWide : null]}
          refreshControl={<RefreshControl refreshing={saved.refreshing} onRefresh={saved.refresh} />}
          ListHeaderComponent={
            actionError || saved.error ? (
              <Text style={styles.errorLine}>{actionError ?? saved.error}</Text>
            ) : undefined
          }
          ListEmptyComponent={
            <ScreenMessage
              title="No saved recordings yet"
              message="Tap the bookmark on any samagam to keep it here."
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
  errorLine: { color: colors.danger, fontSize: 13, paddingBottom: spacing.sm },
});

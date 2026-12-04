import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import type { CompositeScreenProps } from '@react-navigation/native';
import { useIsFocused, useFocusEffect, useScrollToTop } from '@react-navigation/native';
import type { BottomTabScreenProps } from '@react-navigation/bottom-tabs';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { AppHeader } from '../../components/layout/AppHeader';
import { BarBlurBackground } from '../../components/layout/BarBlurBackground';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Toast, useToast } from '../../components/common/Toast';
import { shareContent, shareFeedback } from '../../lib/share';
import { contentKeyFor, dedupeByContent, dedupeByTitleHard } from '../../lib/contentDedupe';
import { EmptyState } from '../../components/common/EmptyState';
import { GridCard } from '../../components/video/GridCard';
import { SkeletonCard } from '../../components/video/SkeletonCard';
import { useWebPullToRefresh } from '../../components/gesture/WebPullToRefresh';
import { apiCardData, formatDateLine } from '../../components/video/cardData';
import { useAuth } from '../../features/auth';
import { RequireAuthSheet } from '../../components/common/RequireAuthSheet';
import { AddToPlaylistSheet } from '../../features/library';
import { resolvePublishedRowId } from '../../lib/videos';
import { useDockInset } from '../../features/playback/useDockInset';
import { ensureDefaultFollows, readFollowedChannelIds } from '../../features/channel';
import {
  getChannelInfoCached,
  getLiveCached,
  getUploadsCached,
  revalidateActiveChannels,
  subscribeToLiveUpdates,
  uploadsPlaylistIdFor,
  useActiveChannels,
  type AppChannel,
} from '../../features/channels';
import {
  fetchVideosMetadata,
  freshCachedMetadata,
  isShortVideo,
  type YouTubeVideoMetadata,
} from '../../lib/youtube';
import { useMetadataRepaint } from '../../lib/useMetadataRepaint';
import { FEED_LIST_PERF } from '../../lib/listPerf';
import { layout, nativeApp, radii, spacing, typography, useTheme, type ThemeColors } from '../../theme';
import type { MainTabParamList, RootStackParamList } from '../../navigation/types';
import { watchShareUrl } from '../../navigation/linking';

type Props = CompositeScreenProps<
  BottomTabScreenProps<MainTabParamList, 'Subscriptions'>,
  NativeStackScreenProps<RootStackParamList>
>;

type UploadFilter = 'all' | 'videos' | 'live';
type UploadSort = 'latest' | 'oldest';

const FILTERS: { key: UploadFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'videos', label: 'Videos' },
  { key: 'live', label: 'Live' },
];

/**
 * Subscriptions — the app's sangat channel panel (Phase 11, user
 * order 27 Nov 2026; channel-list rule corrected 30 Nov 2026).
 * The candidate set is the app's active channels (built-in sangat
 * registry ∪ admin `channels` table, via useActiveChannels).
 *
 *  - Channel list (the rail): EVERY active channel, always — a
 *    registry channel must never be absent from this list (user
 *    report, 30 Nov 2026: the swapped-in Bhai Guriqbal Singh Ji
 *    Official channel showed on Home but not here, because the
 *    rail used to render only the FOLLOWED subset and that
 *    channel is not a default follow). Follow state now only
 *    ORDERS the rail: followed channels first, the rest after,
 *    panel order inside each group. The feed follows the rail:
 *    "All" merges every listed channel's uploads, and tapping
 *    any avatar filters to that channel — listed means present,
 *    in the rail and in the feed alike.
 *  - Default follows: on first run the app's first 7 registry
 *    channels are seeded as followed (ensureDefaultFollows —
 *    one-time per channel, only fills an absent follow key).
 *    Unfollowing a channel on its Channel page demotes it in
 *    the rail order here; it is never re-seeded.
 *  - Rail: one avatar per channel in the panel (SW v98: all 9,
 *    followed first), with a red live dot ONLY when YouTube itself
 *    reports that channel as live right now (cached live check,
 *    5 min). SW v109 (#42): tapping an AVATAR opens its Channel
 *    page (YouTube parity); tapping a NAME filters the feed to
 *    that channel, and tapping the selected name again clears
 *    back to all. "All" merges every channel's uploads.
 *  - Feed: each followed channel's uploads (Shorts filtered OUT —
 *    user ban), de-duplicated and date-ordered; the Live filter
 *    shows only what the API reports as live/upcoming.
 *  - Quota: uploads cached 30 min per channel, live checks cached
 *    5 min and run sequentially (staggered) — see docs/CHANNELS.md.
 * There is NO Shorts shelf (user decision).
 */
export function SubscriptionsScreen({ navigation }: Props) {
  const { colors } = useTheme();
  const dockInset = useDockInset();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { user, profile } = useAuth();
  // SW v137: Save-to-playlist sheet state — uploads resolve their
  // library row at tap time; no row → not-in-library state; a
  // guest → the standard auth sheet.
  const [playlistVideoId, setPlaylistVideoId] = useState<string | null>(null);
  const [playlistMissing, setPlaylistMissing] = useState(false);
  const [authAction, setAuthAction] = useState<string | null>(null);
  const openPlaylistFor = useCallback((youtubeVideoId: string) => {
    void resolvePublishedRowId(youtubeVideoId).then((rowId) => {
      if (rowId) setPlaylistVideoId(rowId);
      else setPlaylistMissing(true);
    });
  }, []);
  // Funnel repaint tick (SW v112, #12/#41) — see renderItem.
  const funnelTick = useMetadataRepaint();
  const listRef = useRef<FlatList<YouTubeVideoMetadata>>(null);
  useScrollToTop(listRef);
  const { channels, loading: channelsLoading } = useActiveChannels();
  const { width } = useWindowDimensions();
  const [selected, setSelected] = useState<string | 'all'>('all');
  const [uploadsByChannel, setUploadsByChannel] = useState<Map<string, YouTubeVideoMetadata[]>>(new Map());
  const [liveByChannel, setLiveByChannel] = useState<Map<string, YouTubeVideoMetadata[]>>(new Map());
  const [infoAvatars, setInfoAvatars] = useState<Map<string, string | null>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<UploadFilter>('all');
  const [sort, setSort] = useState<UploadSort>('latest');
  const [reloadKey, setReloadKey] = useState(0);
  // Revalidate on tab focus (audit P2, 28 Nov 2026): the tab stays
  // mounted all session, so without this a channel going live
  // mid-session never appeared under the Live filter until a manual
  // pull-refresh or an app restart. The loads are cache-backed, so
  // a focus pass is nearly free.
  const isFocused = useIsFocused();
  const [focusPass, setFocusPass] = useState(0);
  const wasFocused = useRef(false);
  useEffect(() => {
    if (isFocused && wasFocused.current) setFocusPass((n) => n + 1);
    wasFocused.current = isFocused;
  }, [isFocused]);
  const [refreshing, setRefreshing] = useState(false);
  const { toast, showToast } = useToast();

  // Pull-to-refresh (audit A1): the PWA's RefreshControl is a stub,
  // so the web gesture comes from the shared hook — same pattern as
  // Home. A pull re-runs the whole load via reloadKey.
  const onRefresh = useCallback(() => {
    // Deepest-audit fix: a pull must NOT set `loading` — isLoading
    // swaps the whole list for the skeleton grid and throws away
    // the scroll position. Home keeps its items and lets the PTR
    // indicator carry the gesture; this screen does the same now.
    setRefreshing(true);
    setReloadKey((k) => k + 1);
  }, []);
  const ptr = useWebPullToRefresh({ onRefresh, refreshing });

  const shareVideo = useCallback(
    (title: string, youtubeVideoId: string) => {
      void shareContent(title, watchShareUrl({ youtubeVideoId })).then((outcome) => {
        const feedback = shareFeedback(outcome);
        if (feedback) showToast(feedback);
      });
    },
    [showToast],
  );

  const channelIdsKey = channels.map((c) => c.youtubeChannelId).join(',');

  // Follow state (Phase 11): null until the device-local follows
  // have been read. The first read also performs the one-time
  // default seeding, so the app's channels start followed.
  const [followedIds, setFollowedIds] = useState<Set<string> | null>(null);
  useEffect(() => {
    if (channels.length === 0) return;
    let active = true;
    (async () => {
      await ensureDefaultFollows(channels);
      const ids = await readFollowedChannelIds(channels.map((c) => c.youtubeChannelId));
      if (active) setFollowedIds(ids);
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelIdsKey]);

  // Re-read follows on focus: unfollowing on a Channel page must
  // demote the channel in the rail order here when the user comes
  // back (no re-seed — seeding is one-time per channel and
  // already recorded).
  useFocusEffect(
    useCallback(() => {
      // SW v136: revalidate the channel panel itself on focus —
      // an admin's channel add/remove lands in the rail without
      // an app restart (the APK↔PWA parity fix; see channelsService).
      void revalidateActiveChannels();
      if (channels.length === 0) return;
      let active = true;
      void readFollowedChannelIds(channels.map((c) => c.youtubeChannelId)).then((ids) => {
        if (active) setFollowedIds(ids);
      });
      return () => {
        active = false;
      };
    }, [channels]),
  );

  // The rail's channel list (30 Nov 2026 rule, see the header):
  // ALL active channels — followed first (they are the viewer's
  // own picks), then the rest, panel order preserved inside each
  // group. Membership NEVER depends on follow state, so a
  // registry channel (e.g. the swapped-in Guriqbal Official,
  // which is not a default follow) cannot vanish from this tab
  // while it is on Home. Before the follows read lands, the
  // plain panel order shows; the screen's loading state covers
  // that window (isLoading waits for followedIds), so the rail
  // never visibly reshuffles.
  const railChannels = useMemo(() => {
    if (!followedIds) return channels;
    const followed = channels.filter((c) => followedIds.has(c.youtubeChannelId));
    const rest = channels.filter((c) => !followedIds.has(c.youtubeChannelId));
    return [...followed, ...rest];
  }, [channels, followedIds]);
  const railIdsKey = railChannels.map((c) => c.youtubeChannelId).join(',');

  // A channel that leaves the panel can't stay selected: the
  // effective selection falls back to 'all' (derived, not synced
  // state — the stale id is simply ignored until the next tap).
  // Validity is panel membership, NOT follow state (30 Nov 2026):
  // any listed channel can be selected and filtered to.
  const activeSelected: string | 'all' =
    selected !== 'all' && !channels.some((c) => c.youtubeChannelId === selected)
      ? 'all'
      : selected;

  // Uploads for every listed channel (cached per channel).
  useEffect(() => {
    if (railChannels.length === 0) return;
    let active = true;
    (async () => {
      try {
        // Failure tracking (deepest-audit fix): the per-channel
        // catch used to swallow EVERY failure, so a total outage
        // rendered the "Nothing here" empty state and the error
        // state below could never fire.
        let failures = 0;
        const entries = await Promise.all(
          railChannels.map(async (c) => {
            const videos = await getUploadsCached(
              c.youtubeChannelId,
              uploadsPlaylistIdFor(c.youtubeChannelId),
            ).catch(() => {
              failures++;
              return [] as YouTubeVideoMetadata[];
            });
            return [c.youtubeChannelId, videos] as const;
          }),
        );
        if (!active) return;
        setUploadsByChannel(new Map(entries));
        if (failures === railChannels.length) {
          setError('Could not load subscriptions.');
        } else {
          setError(null);
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : 'Could not load subscriptions.');
      } finally {
        if (active) { setLoading(false); setRefreshing(false); }
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [railIdsKey, reloadKey, focusPass]);

  // Live checks — sequential (staggered) so N channels never burst
  // N×200 units at once; each result is cached 5 min.
  useEffect(() => {
    if (railChannels.length === 0) return;
    let active = true;
    (async () => {
      // SW v114 (#41/45): each channel's result lands in state
      // the moment ITS check completes. The deepest-audit batching
      // (collect all 9, one setLiveByChannel) meant a live card's
      // watching number only appeared when the WHOLE sequential
      // loop finished — the v113 re-check measured ~60 s of bare
      // "Live now" on this screen while Home already showed the
      // numbers. The re-render cost the batching avoided is one
      // extra render per channel on load; a card painting its
      // number as soon as its own check lands is worth more.
      for (const c of railChannels) {
        if (!active) return;
        // A failed live check leaves this channel's entry unset (it
        // retries on the next pass) instead of killing the loop for
        // every channel after it.
        const items = await getLiveCached(c.youtubeChannelId).catch(
          () => null,
        );
        if (!active) return;
        if (items) {
          setLiveByChannel((prev) => new Map(prev).set(c.youtubeChannelId, items));
        }
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [railIdsKey, reloadKey, focusPass]);

  // SW v117 (Item 2): background live revalidations (kicked by
  // getLiveCached when it serves a stale disk copy on a fresh
  // load) replace the channel's live list in place — a stream
  // discovered seconds after the fresh load flips its card to
  // LIVE + number without navigation or reload.
  useEffect(() => {
    if (railChannels.length === 0) return;
    const unsubs = railChannels.map((c) =>
      subscribeToLiveUpdates(c.youtubeChannelId, (items) => {
        setLiveByChannel((prev) => new Map(prev).set(c.youtubeChannelId, items));
      }),
    );
    return () => {
      for (const u of unsubs) u();
    };
  }, [railChannels]);

  // Fill avatars the table snapshot lacks (e.g. the fallback channel)
  // from cached channel metadata (1 unit, 6h cache).
  useEffect(() => {
    let active = true;
    for (const c of railChannels) {
      if (c.avatarUrl) continue;
      void getChannelInfoCached(c.youtubeChannelId).then((info) => {
        if (active && info) {
          setInfoAvatars((prev) => new Map(prev).set(c.youtubeChannelId, info.avatarUrl));
        }
      });
    }
    return () => {
      active = false;
    };
  }, [railChannels]);

  const avatarFor = useCallback(
    (channel: AppChannel): string | null => channel.avatarUrl ?? infoAvatars.get(channel.youtubeChannelId) ?? null,
    [infoAvatars],
  );

  const channelById = useMemo(
    () => new Map(channels.map((c) => [c.youtubeChannelId, c])),
    [channels],
  );

  const scopeChannels = useMemo(
    () =>
      activeSelected === 'all'
        ? railChannels
        : railChannels.filter((c) => c.youtubeChannelId === activeSelected),
    [railChannels, activeSelected],
  );

  const visible = useMemo(() => {
    const byVideoId = new Map<string, YouTubeVideoMetadata>();
    for (const c of scopeChannels) {
      for (const v of uploadsByChannel.get(c.youtubeChannelId) ?? []) {
        if (!byVideoId.has(v.youtubeVideoId)) byVideoId.set(v.youtubeVideoId, v);
      }
      if (filter === 'live') {
        for (const v of liveByChannel.get(c.youtubeChannelId) ?? []) {
          if (!byVideoId.has(v.youtubeVideoId)) byVideoId.set(v.youtubeVideoId, v);
        }
      }
    }
    // SW v116 (Item 2): for the 'all'/'videos' views the live
    // check's copies must OVERLAY the uploads copies of the same
    // id. An uploads page cached before a stream started carries
    // that stream as state 'none' with VOD statistics — left in
    // place, the grid item itself was a recording (the v115
    // re-check: live cards rendering "views · time ago"), the
    // 'videos' filter kept it, and the 'live' filter excluded it.
    // The live check is the fresher, purpose-built source for
    // exactly these ids, so its copy replaces the uploads copy.
    if (filter !== 'live') {
      for (const c of scopeChannels) {
        for (const v of liveByChannel.get(c.youtubeChannelId) ?? []) {
          if (byVideoId.has(v.youtubeVideoId)) byVideoId.set(v.youtubeVideoId, v);
        }
      }
    }
    // Content dedupe (N9): the same programme re-uploaded under
    // different ids (identical title + duration) shows once.
    const clean = dedupeByContent(
      [...byVideoId.values()].filter((v) => v.title.trim().length > 0 && !isShortVideo(v)),
      (v) => contentKeyFor(v.channelId, v.title, v.durationSeconds),
    );
    // Title dedupe on top of the content dedupe (fix round 6,
    // R5-9): the generic SGPC live title repeated 3× here under
    // different durations — one title, one row.
    const deduped = dedupeByTitleHard(clean, (v) => v.title);
    const filtered =
      filter === 'all'
        ? deduped
        : filter === 'videos'
          ? deduped.filter((v) => v.liveBroadcastContent === 'none')
          : deduped.filter((v) => v.liveBroadcastContent !== 'none');
    return [...filtered].sort((a, b) =>
      sort === 'latest'
        ? b.publishedAt.localeCompare(a.publishedAt)
        : a.publishedAt.localeCompare(b.publishedAt),
    );
  }, [scopeChannels, uploadsByChannel, liveByChannel, filter, sort]);

  const columns = width >= 1024 ? 4 : width >= 640 ? 3 : 2;

  // SW v113 (#41/#45): this screen's OWN live-check results, by
  // video id. renderItem passes the matching entry to apiCardData
  // as the liveMeta override — the pattern Home's liveMap always
  // used. Until now Subs passed NO override, so its live cards
  // could only read the shared funnel inside its 25 s live TTL;
  // the staggered sequential live-check loop (9 channels × 2
  // search calls) takes far longer than 25 s end to end, so by
  // the time the cards painted, the funnel copies had aged out
  // and every live card read bare "Live now" while Home/Channel
  // showed numbers. The override is this screen's own live-check
  // result — never the item's stale uploads snapshot, so the
  // v110 anti-flash rule holds; a funnel copy inside its TTL
  // still outranks it (the v112 rule), so all surfaces converge
  // on the freshest figure.
  const liveMetaById = useMemo(() => {
    const map = new Map<string, YouTubeVideoMetadata>();
    for (const items of liveByChannel.values()) {
      for (const v of items) {
        // SW v115 (#41/45): MEMBERSHIP, not the meta's own state.
        // The live check's search.list membership is the ground
        // truth that these ids are broadcasts; filtering the map
        // on the enriched meta's liveBroadcastContent dropped
        // every channel whose enrichment copy predated the
        // broadcast (state 'none') — those ids never entered
        // this map, never joined the 30 s refresh below, and
        // their cards never got a number. (The enrichment itself
        // is now contradiction-corrected in
        // fetchChannelLiveAndUpcoming; this map no longer
        // re-filters its answer.)
        map.set(v.youtubeVideoId, v);
      }
    }
    return map;
  }, [liveByChannel]);

  // SW v113 (#41/#45): keep the funnel's live copies inside
  // their TTL while this screen is focused — one batched
  // videos.list call (cheap, NOT search.list) every 30 s for the
  // currently-known live ids, mirroring Home's refreshLiveCounts.
  // Each landing re-seeds the funnel and repaints via funnelTick.
  const liveIdsKey = useMemo(
    () => [...liveMetaById.keys()].sort().join(','),
    [liveMetaById],
  );
  useEffect(() => {
    if (!isFocused || liveIdsKey.length === 0) return;
    const ids = liveIdsKey.split(',');
    // SW v115 (#41/45): an id whose funnel copy still carries no
    // watching number is refetched with the funnel READ bypassed
    // — a plain fetch would be served the very copy that lacks
    // the number (a pre-live 'none' copy is "fresh" for 5 min)
    // and the card would stay bare until the TTL expired. Ids
    // with a current counted copy ride the plain path. Runs once
    // on landing and then at the 30 s cadence.
    const refresh = () => {
      const uncounted = ids.filter(
        (id) => freshCachedMetadata(id)?.concurrentViewers == null,
      );
      if (uncounted.length > 0) {
        void fetchVideosMetadata(uncounted, undefined, { bypassCache: true }).catch(
          () => undefined,
        );
      }
      const counted = ids.filter((id) => !uncounted.includes(id));
      if (counted.length > 0) {
        void fetchVideosMetadata(counted).catch(() => undefined);
      }
    };
    refresh();
    const iv = setInterval(refresh, 30_000);
    return () => clearInterval(iv);
  }, [isFocused, liveIdsKey]);

  const renderItem = useCallback(
    ({ item }: { item: YouTubeVideoMetadata }) => {
      const owner = channelById.get(item.channelId);
      const base = apiCardData(
        item,
        owner ? avatarFor(owner) : null,
        // SW v116 (Item 2): the override is passed whenever the
        // live check KNOWS this id — not only when the grid item
        // already calls itself live. A stale uploads item saying
        // 'none' used to suppress the override entirely, so the
        // screen's own discovery never reached its card.
        liveMetaById.has(item.youtubeVideoId)
          ? { liveMeta: liveMetaById.get(item.youtubeVideoId) ?? null }
          : undefined,
      );
      const data = {
        ...base,
        channelLine: base.channelLine || item.channelTitle || owner?.title || '',
        metaLine: base.metaLine || formatDateLine(item.publishedAt),
      };
      return (
        <GridCard
          data={data}
          onPress={() => navigation.navigate('Watch', { youtubeVideoId: item.youtubeVideoId })}
          menuActions={[
            {
              key: 'share',
              label: 'Share',
              icon: 'share',
              onPress: () => shareVideo(item.title, item.youtubeVideoId),
            },
            {
              // SW v137: Save to playlist on subscription uploads
              // too (user order — every video carries the option).
              key: 'playlist',
              label: 'Save to playlist',
              icon: 'playlist-add',
              onPress: () =>
                user
                  ? openPlaylistFor(item.youtubeVideoId)
                  : setAuthAction('save this samagam to a playlist'),
            },
          ]}
        />
      );
    },
    // SW v112 (#12/#41): see ChannelScreen — card data resolves
    // live/recorded counts from the shared funnel at render
    // time; the list's extraData carries the funnel tick and
    // repaints the cells when a fresher funnel figure lands.
    // SW v113: liveMetaById joins the deps — the override is
    // rebuilt whenever a live check lands.
    [channelById, avatarFor, navigation, shareVideo, liveMetaById, user, openPlaylistFor],
  );

  const keyExtractor = useCallback((item: YouTubeVideoMetadata) => item.youtubeVideoId, []);
  const initial = profile?.display_name?.charAt(0)?.toUpperCase() ?? user?.email?.charAt(0)?.toUpperCase() ?? null;
  const selectedChannel = activeSelected === 'all' ? null : (channelById.get(activeSelected) ?? null);
  const isLoading = channelsLoading || loading || (channels.length > 0 && followedIds === null);

  // Memoised (deepest-audit fix): this element — avatar rail
  // ScrollView included — was rebuilt on every render.
  const header = useMemo(
    () => (
    <View style={styles.headerZone}>
      {/* Bar material behind the rail + heading zone — the same
          SOLID tone as the app bars since SW v147 (this zone carried
          the glass blur from 27 Nov 2026 until the user's reversal,
          4 Dec 2026). */}
      <BarBlurBackground />
      {!user ? (
        <Text style={styles.guestNote}>
          You&apos;re browsing as a guest — these are the sangat channels in this app.
          Sign in to follow your favourites and make this feed yours.
        </Text>
      ) : null}
      {/* Channels section label (Part D-N1, user order): the rail
          alone read as "~3 channels on a page" — nothing said how
          many channels there ARE or that the rail scrolls. The
          count is the real panel count (every active channel is
          listed, 30 Nov 2026), so "more exist" is explicit
          before the first swipe. */}
      <View style={styles.railHeaderRow}>
        <Text style={styles.railHeaderText}>Your channels</Text>
        <Text style={styles.railHeaderCount}>{railChannels.length}</Text>
      </View>
      {/* Avatar rail — every channel in the panel, followed first. */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.rail}>
        {railChannels.map((c) => {
          const isLiveNow = (liveByChannel.get(c.youtubeChannelId) ?? []).some(
            (v) => v.liveBroadcastContent === 'live',
          );
          const isSelected = activeSelected === c.youtubeChannelId;
          const avatar = avatarFor(c);
          return (
            // SW v109 (#42): the rail item is TWO targets now, the
            // way YouTube's own rail behaves — the AVATAR opens the
            // channel page (that is what a viewer tapping a
            // channel's face means), and the NAME filters the feed
            // to that channel (tapping the selected name again
            // clears back to all). Until now one Pressable did
            // both by state — first tap filtered, second tap
            // opened — which the catalogue flagged as wrong:
            // nobody expects a channel avatar to be a filter.
            <View key={c.youtubeChannelId} style={styles.railItem}>
              <Pressable
                style={[styles.railAvatarWrap, isSelected && styles.railAvatarSelected]}
                onPress={() => navigation.navigate('Channel', { channelId: c.youtubeChannelId })}
                accessibilityRole="button"
                accessibilityLabel={`Open channel page for ${c.title}`}
              >
                {/* Clip wrapper: expo-image's own borderRadius does
                    not reliably clip on Android (first-APK report:
                    a wide channel logo rendered square with a square
                    selection outline). overflow:hidden on a round
                    wrapper clips deterministically on every platform. */}
                <View style={styles.railAvatarClip}>
                  {avatar ? (
                    <Image source={{ uri: avatar }} style={styles.railAvatar} contentFit="cover" cachePolicy="memory-disk" />
                  ) : (
                    <View style={[styles.railAvatar, styles.avatarFallback]}>
                      <Text style={styles.avatarInitial}>{c.title.charAt(0)}</Text>
                    </View>
                  )}
                </View>
                {isLiveNow ? <View style={styles.liveDot} /> : null}
              </Pressable>
              <Pressable
                onPress={() => setSelected(isSelected ? 'all' : c.youtubeChannelId)}
                accessibilityRole="button"
                accessibilityLabel={
                  isSelected ? `Show uploads from all channels` : `Show uploads from ${c.title}`
                }
                accessibilityState={{ selected: isSelected }}
              >
                <Text style={styles.railName} numberOfLines={2}>
                  {/* Rail labels elide a trailing parenthetical
                      ("(OFFICIAL CHANNEL)") before truncating: at 76dp
                      the raw title cut to "BHAI GURS…" in the live
                      mobile check, hiding the actual name. The main
                      part of the channel's real title is shown; the
                      full title is on the channel page and in the
                      accessibility label above. */}
                  {c.title.split(' (')[0]}
                </Text>
              </Pressable>
            </View>
          );
        })}
      </ScrollView>

      {/* Divider (Part D-N1): the channels block ends here; the
          feed below is a separate section, per the user's words —
          "channels at the top, a clear line below them, then the
          feed". */}
      <View style={styles.channelsDivider} />

      <View style={styles.headingRow}>
        {selectedChannel ? (
          // The labelled path to the channel page (fault 26): the
          // rail avatar and this heading both open the page; the
          // rail NAME is the filter target (SW v109, #42).
          <Pressable
            style={styles.headingTap}
            onPress={() => navigation.navigate('Channel', { channelId: selectedChannel.youtubeChannelId })}
            accessibilityRole="button"
            accessibilityLabel={`Open ${selectedChannel.title} channel page`}
          >
            <Text style={styles.heading}>{selectedChannel.title}</Text>
            <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
          </Pressable>
        ) : (
          // Truthful label (deepest-audit fix): this feed is
          // strictly date-sorted, not relevance-ranked.
          <Text style={styles.heading}>Latest from your channels</Text>
        )}
        {railChannels.length > 1 && activeSelected !== 'all' ? (
          <Pressable
            onPress={() => setSelected('all')}
            accessibilityRole="button"
            accessibilityLabel="Show all channels"
            style={styles.railAll}
          >
            <Text style={styles.railAllText}>All</Text>
          </Pressable>
        ) : null}
      </View>

      {/* Filter chips + sort (QA 76): real, working controls. */}
      <View style={styles.controlsRow}>
        <View style={styles.chipsRow}>
          {FILTERS.map((f) => {
            const activeChip = filter === f.key;
            return (
              <Pressable
                key={f.key}
                hitSlop={6}
                style={[styles.chip, activeChip && styles.chipActive]}
                onPress={() => setFilter(f.key)}
                accessibilityRole="button"
                accessibilityState={{ selected: activeChip }}
              >
                <Text style={[styles.chipText, activeChip && styles.chipTextActive]}>{f.label}</Text>
              </Pressable>
            );
          })}
        </View>
        <Pressable
          style={styles.sortButton}
          onPress={() => setSort((s) => (s === 'latest' ? 'oldest' : 'latest'))}
          accessibilityRole="button"
          accessibilityLabel={`Sort by date, currently ${sort === 'latest' ? 'latest first' : 'oldest first'}. Tap to change.`}
        >
          <MaterialIcons name="swap-vert" size={18} color={colors.text} />
          <Text style={styles.sortText}>{sort === 'latest' ? 'Latest' : 'Oldest'}</Text>
        </Pressable>
      </View>
    </View>
    ),
    [styles, user, railChannels, liveByChannel, activeSelected, avatarFor, navigation, selectedChannel, filter, sort, colors],
  );

  return (
    <View style={styles.container}>
      <AppHeader
        onSearchPress={() => navigation.navigate('Search')}
        onAccountPress={() => navigation.navigate('MainTabs', { screen: 'Library' })}
        avatarUrl={profile?.avatar_url ?? null}
        avatarInitial={initial}
      />

      {isLoading ? (
        // Geometry-matched skeleton grid (audit A9): the loaded state
        // is a multi-row 2-column grid, so the placeholder is too —
        // one lone row left most of the screen blank while loading.
        <>
        {/* Rail placeholder (deepest-audit fix): the loaded header
            carries the channel avatar rail above the grid — without
            a placeholder here the grid jumped down when data landed. */}
        <View style={styles.skelRail}>
          {[0, 1, 2].map((i) => (
            <View key={i} style={styles.railItem}>
              <View style={[styles.railAvatar, styles.skelBlock]} />
              <View style={styles.skelNameBar} />
            </View>
          ))}
        </View>
        <View style={styles.listPad}>
          {[0, 1, 2].map((row) => (
            <View key={row} style={styles.skeletonRow}>
              {/* Column count follows the real grid (deepest-audit
                  fix): the skeleton hard-coded 2 cells, so on wide
                  layouts (3–4 columns) it under-filled the row. */}
              {Array.from({ length: columns }, (_, cell) => (
                <View key={cell} style={styles.skeletonCell}>
                  <SkeletonCard variant="shelf" />
                </View>
              ))}
            </View>
          ))}
        </View>
        </>
      ) : error ? (
        <EmptyState
          title="Could not load subscriptions"
          message={error}
          actionLabel="Try again"
          onAction={() => {
            setLoading(true);
            setReloadKey((k) => k + 1);
          }}
        />
      ) : channels.length === 0 ? (
        <EmptyState
          title="No channels in the app"
          message="The admin has not activated any channel yet. Channels added in the admin panel will appear here."
        />
      ) : (
        <View style={styles.ptrWrap}>
          {ptr.indicator}
          <FlatList
            {...ptr.listProps}
            refreshing={refreshing}
            onRefresh={onRefresh}
          ref={listRef}
          key={`cols-${columns}`}
          data={visible}
          extraData={funnelTick}
          numColumns={columns}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          ListHeaderComponent={header}
          contentContainerStyle={[styles.listPad, { paddingBottom: layout.bottomNavHeight + insets.bottom + 24 + dockInset }]}
          columnWrapperStyle={columns > 1 ? styles.columnWrapper : undefined}
          ListEmptyComponent={
            <EmptyState
              title={
                filter === 'live'
                  ? 'No live or upcoming broadcasts'
                  : 'Nothing here'
              }
              message={
                filter === 'live'
                  ? 'None of these channels is live right now or has an upcoming broadcast on YouTube.'
                  : 'No uploads match this filter.'
              }
            />
          }
          {...FEED_LIST_PERF}
          />
        </View>
      )}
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
      <Toast message={toast} />
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  // Bottom clearance for the overlay blur bottom bar (UX Fix 3's
  // overlay change): without it the bar covers the last rows.
  listPad: { paddingHorizontal: spacing.lg, paddingBottom: layout.bottomNavHeight + 24 },
  railHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  railHeaderText: { fontSize: 15, fontWeight: '600', color: colors.text },
  railHeaderCount: { fontSize: 13, fontWeight: '500', color: colors.textSecondary },
  channelsDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.surfaceVariant,
    marginTop: 4,
  },
  rail: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingTop: spacing.sm,
    gap: spacing.lg,
  },
  // Fault 26: at 76dp the names cut to "BHAI GUR…" — unreadable.
  // Wider items + two-line names keep every registry channel's
  // name legible; the heading below is the labelled path to the
  // channel page itself. Round 4: 96 still cut the longest
  // all-caps names ("BHAI GURSHARAN .."), so 112 + a step smaller
  // name size — every registry name now fits its two lines.
  railItem: { width: 112, alignItems: 'center' },
  headerZone: { position: 'relative', overflow: 'hidden' },
  guestNote: {
    paddingHorizontal: 16,
    paddingTop: 10,
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
  },
  railAvatarWrap: { position: 'relative', borderRadius: nativeApp.avatarRail.avatarSize / 2 + 3, padding: 3, alignItems: 'center', justifyContent: 'center' },
  railAvatarClip: {
    width: nativeApp.avatarRail.avatarSize,
    height: nativeApp.avatarRail.avatarSize,
    borderRadius: nativeApp.avatarRail.avatarSize / 2,
    overflow: 'hidden',
  },
  railAvatarSelected: { borderWidth: 2, borderColor: colors.text, padding: 1 },
  railAvatar: {
    width: nativeApp.avatarRail.avatarSize,
    height: nativeApp.avatarRail.avatarSize,
    borderRadius: nativeApp.avatarRail.avatarSize / 2,
  },
  avatarFallback: {
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitial: { fontSize: 22, fontWeight: '600', color: colors.textSecondary },
  liveDot: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    width: nativeApp.avatarRail.liveDotSize,
    height: nativeApp.avatarRail.liveDotSize,
    borderRadius: nativeApp.avatarRail.liveDotSize / 2,
    backgroundColor: colors.accent,
    borderWidth: 2,
    borderColor: colors.background,
  },
  railName: {
    // Token value (nativeApp.avatarRail.nameFontSize = 12); the
    // code had drifted to 11 (deepest-audit fix).
    fontSize: 12,
    lineHeight: 14,
    color: colors.text,
    marginTop: spacing.xs,
    textAlign: 'center',
    width: '100%',
  },
  // minHeight 44 = tap floor (was ≈27px tall, deepest-audit fix).
  railAll: { paddingVertical: 4, minHeight: 44, justifyContent: 'center' },
  railAllText: { fontSize: 15, fontWeight: '600', color: colors.linkBlue },
  headingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.xl,
    marginBottom: spacing.md,
    gap: spacing.md,
  },
  headingTap: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 2 },
  heading: {
    flex: 1,
    ...typography.sectionTitle,
    color: colors.text,
  },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.lg,
    gap: spacing.md,
  },
  chipsRow: { flexDirection: 'row', gap: spacing.sm },
  chip: {
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
  },
  chipActive: { backgroundColor: colors.text },
  chipText: { fontSize: 14, fontWeight: '500', color: colors.text },
  chipTextActive: { color: colors.background },
  sortButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 7,
    paddingHorizontal: spacing.sm,
    // Tap floor (was ≈34px tall, deepest-audit fix).
    minHeight: 44,
  },
  sortText: { fontSize: 14, fontWeight: '600', color: colors.text },
  columnWrapper: { gap: spacing.md },
  ptrWrap: { flex: 1 },
  skeletonRow: { flexDirection: 'row', gap: spacing.md, marginBottom: spacing.md },
  skeletonCell: { flex: 1 },
  skelRail: {
    flexDirection: 'row',
    gap: spacing.lg,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.md,
  },
  skelBlock: { backgroundColor: colors.surfaceVariant },
  skelNameBar: {
    width: 48,
    height: 10,
    borderRadius: 5,
    marginTop: spacing.xs,
    backgroundColor: colors.surfaceVariant,
  },
});

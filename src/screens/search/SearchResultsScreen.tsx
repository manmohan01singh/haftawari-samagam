import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { EmptyState } from '../../components/common/EmptyState';
import { BottomNav, type BottomNavItem } from '../../components/layout/BottomNav';
import { ShelfCard } from '../../components/video/ShelfCard';
import { SkeletonCard } from '../../components/video/SkeletonCard';
import {
  apiCardData,
  formatDateLine,
  listThumbnailUrl,
  type CardVideoData,
} from '../../components/video/cardData';
import { useAuth } from '../../features/auth';
import { RequireAuthSheet } from '../../components/common/RequireAuthSheet';
import { AddToPlaylistSheet } from '../../features/library';
import { resolvePublishedRowId } from '../../lib/videos';
import { useChannelFollow, useOfficialChannel } from '../../features/channel';
import { Toast, useToast } from '../../components/common/Toast';
import { shareContent, shareFeedback } from '../../lib/share';
import { OFFICIAL_CHANNEL_ID } from '../../lib/youtube';
import {
  createSearchController,
  degradedBannerText,
  mergeRankedResults,
  searchAll,
  searchYoutubeOnly,
  type SearchResults,
  type VideoResult,
} from '../../features/search';
import { formatCount } from '../../lib/format';
import { OFFICIAL_CHANNEL_HANDLE, fetchVideosMetadata, freshCachedMetadata, pinnedViewCount, type YouTubeVideoMetadata } from '../../lib/youtube';
import { useMetadataRepaint } from '../../lib/useMetadataRepaint';
import { getUploadsCached, uploadsPlaylistIdFor } from '../../features/channels';
import { nativeApp, radii, spacing, typography, useTheme, type ThemeColors } from '../../theme';
import { goBackOrTab } from '../../navigation/safeBack';
import type { RootStackParamList } from '../../navigation/types';
import { FEED_LIST_PERF, H_LIST_PERF } from '../../lib/listPerf';
import { watchShareUrl } from '../../navigation/linking';

type Props = NativeStackScreenProps<RootStackParamList, 'SearchResults'>;

type ResultFilter = 'all' | 'local' | 'youtube' | 'live';

/**
 * Bound for the "Searching the channels…" note (sweep round 4): stage 2
 * fans out over up to 9 SEQUENTIAL channel legs + per-channel fallbacks
 * + a correction pass, each leg carrying its own 10s timeout and a
 * retry — a stalled leg can leave the note on screen for minutes while
 * stage-1 results are already shown. After this long the note clears
 * (stage-1 results stay; stage 2 still merges in when it lands, and
 * its banner then shows from real stage-2 data).
 */
const REMOTE_PENDING_CAP_MS = 6_000;

/** Map an engine VideoResult onto the shared card display shape. */
function searchResultCardData(
  v: VideoResult,
  channelAvatarUrl: string | null,
  viewCount?: number | null,
): CardVideoData {
  // SW v117 (Item 3): the durable pin floors the recorded count
  // at paint time, exactly as in cardData's builders — a search
  // leg's older snapshot can no longer paint below a figure this
  // device has already served for the same video.
  const pinFloor = v.youtubeVideoId ? pinnedViewCount(v.youtubeVideoId) : null;
  const effectiveViewCount =
    viewCount != null && pinFloor != null
      ? Math.max(viewCount, pinFloor)
      : (viewCount ?? pinFloor);
  return {
    key: v.videoRowId ? `sb-${v.videoRowId}` : `yt-${v.youtubeVideoId}`,
    title: v.title,
    thumbnailUrl: listThumbnailUrl(v.youtubeVideoId, v.thumbnailUrl),
    durationSeconds: v.liveBroadcastContent === 'live' ? null : v.durationSeconds,
    broadcastState: v.liveBroadcastContent,
    channelLine: v.channelTitle ?? OFFICIAL_CHANNEL_HANDLE,
    // One card contract (fix round 4, Chat 2 #37): search cards
    // showed a bare date while Home cards show views — the caller
    // backfills real view counts (one batched statistics call) and
    // the line becomes "▷ views · date"; unknown stays date-only.
    // SW v114 (#41/45): a LIVE result resolves its watching count
    // from the same metadata funnel every other surface reads —
    // this builder used to hardcode 'Live now', so a stream Home
    // showed at "9 watching" read bare "Live now" here forever.
    // The stats backfill below seeds the funnel for every result
    // id (live included); the funnel repaint re-renders the list
    // when the figure lands.
    metaLine:
      v.liveBroadcastContent === 'live'
        ? (() => {
            const watchers = v.youtubeVideoId
              ? freshCachedMetadata(v.youtubeVideoId)?.concurrentViewers
              : null;
            return watchers != null ? `${formatCount(watchers)} watching` : 'Live now';
          })()
        : effectiveViewCount != null
          ? formatDateLine(v.publishedAt)
            ? `▷ ${formatCount(effectiveViewCount)} views · ${formatDateLine(v.publishedAt)}`
            : `▷ ${formatCount(effectiveViewCount)} views`
          : formatDateLine(v.publishedAt),
    channelAvatarUrl,
    youtubeVideoId: v.youtubeVideoId,
    channelId: v.channelId ?? OFFICIAL_CHANNEL_ID,
  };
}

/**
 * Search results (reference §3 layout).
 *
 * STAGED LOADING (QA 91): stage 1 runs the engine local-only (Supabase
 * catalogue, fuzzy-ranked — no YouTube latency) and renders as soon as
 * it lands; stage 2 runs the full engine (YouTube leg + typo-correction
 * retry) and merges in when it lands. The screen never blank-waits on
 * the slow leg, and a failed/slow YouTube leg leaves stage-1 results on
 * screen. When the engine derived a correction (e.g. "haftawri" →
 * "haftawari") a tappable "Did you mean" line says so.
 */
export function SearchResultsScreen({ route, navigation }: Props) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { query } = route.params;
  const channel = useOfficialChannel();
  const { width: windowWidth } = useWindowDimensions();
  // Ref-3 carousel: card ≈78% of the screen width, next card peeking.
  // SW v108 (TV): the 78% ratio is a phone proportion — at 1920 it
  // produced ~1500px carousel cards. Cap the card at 560px; the
  // phone value (78% of <=480) never reaches the cap.
  const carouselCardWidth = Math.min(
    560,
    Math.round(windowWidth * nativeApp.shelfCard.carouselCardWidthRatio),
  );
  // SW v108 (TV): the results list gets the same centred 960 column
  // the Search screen itself already uses — uncapped, result rows
  // and their text lines ran the full 1920 TV width.
  const wideList = windowWidth >= 1024;
  const { user, profile } = useAuth();
  // SW v137: Save-to-playlist sheet state — a result with a library
  // row targets it directly; an upload-only result resolves at tap
  // time; no row → the sheet's not-in-library state; a guest → the
  // standard auth sheet.
  const [playlistVideoId, setPlaylistVideoId] = useState<string | null>(null);
  const [playlistMissing, setPlaylistMissing] = useState(false);
  const [authAction, setAuthAction] = useState<string | null>(null);
  const openPlaylistForResult = useCallback(
    (item: { videoRowId: string | null; youtubeVideoId: string | null }) => {
      if (item.videoRowId) {
        setPlaylistVideoId(item.videoRowId);
        return;
      }
      if (item.youtubeVideoId) {
        void resolvePublishedRowId(item.youtubeVideoId).then((rowId) => {
          if (rowId) setPlaylistVideoId(rowId);
          else setPlaylistMissing(true);
        });
        return;
      }
      setPlaylistMissing(true);
    },
    [],
  );
  const controllerRef = useRef<ReturnType<typeof createSearchController> | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createSearchController(300);
  }
  const [result, setResult] = useState<{
    query: string;
    data: SearchResults | null;
    error: string | null;
    remotePending: boolean;
  } | null>(null);
  const [latest, setLatest] = useState<YouTubeVideoMetadata[]>([]);
  const [attempt, setAttempt] = useState(0);
  // Whether the stage-2 pending note has hit its time bound for this
  // query (see REMOTE_PENDING_CAP_MS). Reset by the search effect on
  // every new query/retry; stage 2 landing clears remotePending itself.
  const [remoteCapped, setRemoteCapped] = useState(false);
  // Filter + refine draft are keyed by query: when the query changes
  // they read as reset, without a setState-in-effect sync.
  const [filterState, setFilterState] = useState<{ q: string; f: ResultFilter }>({
    q: query,
    f: 'all',
  });
  const filter = filterState.q === query ? filterState.f : 'all';
  // Stable identity (deepest-audit fix): the header useMemo below
  // depends on this — a fresh closure per render defeated it.
  const setFilter = useCallback((f: ResultFilter) => setFilterState({ q: query, f }), [query]);
  const [draftState, setDraftState] = useState<{ q: string; text: string }>({
    q: query,
    text: query,
  });
  const draft = draftState.q === query ? draftState.text : query;
  const setDraft = (text: string) => setDraftState({ q: query, text });

  const { toast, showToast } = useToast();
  const shareVideo = useCallback(
    (title: string, youtubeVideoId: string) => {
      void shareContent(title, watchShareUrl({ youtubeVideoId })).then((outcome) => {
        const feedback = shareFeedback(outcome);
        if (feedback) showToast(feedback);
      });
    },
    [showToast],
  );
  const loading = result?.query !== query;
  const error = result?.query === query ? result.error : null;
  const data = result?.query === query ? result.data : null;
  const remotePending = result?.query === query && result.remotePending;

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    let active = true;
    setRemoteCapped(false);

    // Stage 1 — local/fuzzy results first, fast and quota-free.
    searchAll(query, { localOnly: true })
      .then((localData) => {
        if (active) {
          setResult((prev) =>
            prev?.query === query && prev.data && !prev.remotePending
              ? prev // stage 2 already landed; do not regress
              : { query, data: localData, error: null, remotePending: true },
          );
        }
      })
      .catch(() => undefined);

    // Stage 2 — full engine (YouTube leg + correction retry).
    controller
      .search(query)
      .then((fullData) => {
        if (active) setResult({ query, data: fullData, error: null, remotePending: false });
      })
      .catch(() => {
        if (active) {
          setResult((prev) =>
            prev?.query === query && prev.data
              ? { ...prev, remotePending: false } // keep stage-1 results; never blank
              : {
                  query,
                  data: null,
                  error: 'Search could not be completed. Check your connection and try again.',
                  remotePending: false,
                },
          );
        }
      });

    // Time bound on the pending state (REMOTE_PENDING_CAP_MS, now
    // 6 s — blueprint round 2, fault 37/N5): if stage 2 is still
    // running, the search SETTLES with what has arrived — the note
    // clears AND remotePending flips off, so a nonsense query
    // reaches its honest "No results found" in seconds instead of
    // spinning ~18 s while every leg's timeout burns in sequence.
    // Stage 2 still merges in whenever it lands.
    const capTimer = setTimeout(() => {
      if (!active) return;
      setRemoteCapped(true);
      setResult((prev) =>
        prev?.query === query && prev.remotePending ? { ...prev, remotePending: false } : prev,
      );
    }, REMOTE_PENDING_CAP_MS);
    return () => {
      active = false;
      clearTimeout(capTimer);
    };
  }, [query, attempt]);

  const retry = useCallback(() => {
    setResult(null);
    setAttempt((n) => n + 1);
  }, []);

  const [legRetrying, setLegRetrying] = useState(false);
  /**
   * Degraded-banner Retry: re-runs ONLY the failed channel leg
   * (search.list + card) and merges what it finds into the results
   * already on screen. The local catalogue is not re-searched and the
   * screen does not reset. On success the banner clears; on a fresh
   * failure the banner's wording updates to the new classified cause.
   */
  const retryLeg = useCallback(() => {
    if (legRetrying) return;
    setLegRetrying(true);
    searchYoutubeOnly(query)
      .then((leg) => {
        setResult((prev) => {
          if (!prev || prev.query !== query || !prev.data) return prev;
          return {
            ...prev,
            data: {
              ...prev.data,
              channel: prev.data.channel ?? leg.channel,
              videos: mergeRankedResults(prev.data.videos, leg.videos),
              youtubeSkipped: leg.youtubeSkipped,
              youtubeError: leg.youtubeError,
              youtubeFallback: leg.youtubeFallback,
            },
          };
        });
      })
      .catch(() => undefined) // a failed retry keeps the banner; its class was logged by the leg
      .finally(() => setLegRetrying(false));
  }, [legRetrying, query]);

  useEffect(() => {
    const controller = controllerRef.current;
    return () => controller?.cancel();
  }, []);

  const channelResult = data?.channel ?? null;
  const channelMatches = channelResult != null;
  // Device-local follow for the channel card's bell pill — the SAME
  // AsyncStorage store the Channel screen uses (useChannelFollow), so
  // both surfaces agree. It is not a YouTube subscription and changes
  // no counts.
  const { following, toggleFollow } = useChannelFollow(channelResult?.channelId ?? OFFICIAL_CHANNEL_ID);
  const youtubeSkipped = data?.youtubeSkipped ?? false;
  // REAL failure vs stage-1 placeholder (APK v3 item 6, user report
  // 30 Nov 2026): stage 1 (localOnly) returns youtubeSkipped: true
  // as a PLACEHOLDER — "the YouTube leg has not run yet" — with
  // youtubeError null. When stage 2 ran past the 6s pending cap,
  // that placeholder was still on screen and the empty state read it
  // as "the leg failed", showing the "YouTube limit may be reached"
  // copy + Retry over a search that had never actually failed (the
  // user's first "Shabd hzare" search; Retry then hit warm caches
  // and returned 25 results). The scary surfaces below are gated on
  // youtubeFailed — a leg that ran AND produced a classified error.
  const youtubeFailed = youtubeSkipped && (data?.youtubeError ?? null) !== null;
  const didYouMean = data?.didYouMean ?? null;

  // "Latest videos" under the channel card belongs to the MATCHED
  // channel (any active panel channel since migration 0003), not
  // always the official one.
  const matchedChannelId = channelResult?.channelId ?? null;
  useEffect(() => {
    if (!channelMatches || !matchedChannelId) return;
    let active = true;
    getUploadsCached(matchedChannelId, uploadsPlaylistIdFor(matchedChannelId))
      .then((videos) => {
        if (active) setLatest(videos.slice(0, 10));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [channelMatches, matchedChannelId]);

  const allItems = useMemo<VideoResult[]>(() => data?.videos ?? [], [data]);
  // View-count backfill (fix round 4, Chat 2 #37): search results
  // carry no counts; one batched statistics call (≤50 ids) fills
  // them in so search cards match the Home card contract.
  const [statsMap, setStatsMap] = useState<Map<string, number>>(new Map());
  const statsAskedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const missing = allItems
      .map((v) => v.youtubeVideoId)
      .filter((id): id is string => id != null && !statsAskedRef.current.has(id));
    if (missing.length === 0) return;
    missing.forEach((id) => statsAskedRef.current.add(id));
    void fetchVideosMetadata(missing.slice(0, 50))
      .then((metas) => {
        setStatsMap((prev) => {
          const next = new Map(prev);
          for (const m of metas) if (m.viewCount != null) next.set(m.youtubeVideoId, m.viewCount);
          return next;
        });
      })
      .catch(() => undefined);
  }, [allItems]);
  // SW v114 (#41/45): live results resolve their watching count
  // from the metadata funnel (see searchResultCardData) — this
  // tick repaints the list when a fresher figure lands, and the
  // focused refresh below keeps live figures moving at the same
  // 30 s cadence Subscriptions uses. The funnel's own 25 s live
  // TTL gates the real API cost; this never touches search.list.
  const funnelTick = useMetadataRepaint();
  // SW v116 (Item 4): EFFECTIVE broadcast state. A leg can carry a
  // result whose own state is stale 'none' (its enrichment raced
  // the broadcast, or a cached page supplied it) while the shared
  // funnel — seeded by this screen's own stats backfill seconds
  // later — already knows the video is live. Counts, the Live
  // filter and the cards must all read the funnel-resolved state,
  // or the live result renders as a recording and the Live chip
  // never appears (the v115 re-check's Sukhmani result: present,
  // badgeless, "7.3K views · 30 Nov 2026"). Identity is preserved
  // for results whose state does not change.
  const effectiveItems = useMemo<VideoResult[]>(
    () =>
      allItems.map((v) => {
        if (!v.youtubeVideoId) return v;
        const fresh = freshCachedMetadata(v.youtubeVideoId);
        if (!fresh || fresh.liveBroadcastContent === v.liveBroadcastContent) return v;
        return { ...v, liveBroadcastContent: fresh.liveBroadcastContent };
      }),
    // funnelTick: repaint when the funnel learns a fresher state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allItems, funnelTick],
  );
  const liveResultIdsKey = useMemo(
    () =>
      effectiveItems
        .filter((v) => v.liveBroadcastContent === 'live' && v.youtubeVideoId)
        .map((v) => v.youtubeVideoId as string)
        .sort()
        .join(','),
    [effectiveItems],
  );
  useEffect(() => {
    if (!liveResultIdsKey) return;
    const ids = liveResultIdsKey.split(',');
    const t = setInterval(() => {
      void fetchVideosMetadata(ids).catch(() => undefined);
    }, 30_000);
    return () => clearInterval(t);
  }, [liveResultIdsKey]);
  const counts = useMemo(
    () => ({
      all: effectiveItems.length,
      local: effectiveItems.filter((v) => v.source === 'local').length,
      youtube: effectiveItems.filter((v) => v.source === 'youtube').length,
      live: effectiveItems.filter((v) => v.liveBroadcastContent === 'live').length,
    }),
    [effectiveItems],
  );
  const items = useMemo(
    () =>
      filter === 'all'
        ? effectiveItems
        : filter === 'live'
          ? effectiveItems.filter((v) => v.liveBroadcastContent === 'live')
          : effectiveItems.filter((v) => v.source === filter),
    [effectiveItems, filter],
  );
  // Exact-match probe for the fuzzy-transparency note: does any
  // result's title contain EVERY word the user typed?
  const hasExactMatch = useMemo(() => {
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    return allItems.some((v) => {
      const t = v.title.toLowerCase();
      return tokens.every((tok) => t.includes(tok));
    });
  }, [allItems, query]);

  const refine = useCallback(() => {
    const q = draft.trim();
    if (q && q !== query) navigation.setParams({ query: q });
  }, [draft, navigation, query]);

  const goHome = useCallback(() => {
    navigation.navigate('MainTabs', { screen: 'Home' });
  }, [navigation]);

  const renderItem = useCallback(
    ({ item }: { item: VideoResult }) => {
      const avatar =
        item.channelId && item.channelId === channelResult?.channelId
          ? channelResult.avatarUrl
          : (channel?.avatarUrl ?? null);
      // SW v116 (Item 3): the HIGHER of the leg's own count and
      // the funnel-backed backfill — a view count only grows, and
      // the backfill figure is pin-floored in the funnel, so the
      // max is the one figure every surface converges on. The old
      // leg-first preference let a stale leg snapshot paint a
      // lower figure than another surface showed for the same
      // video (part of the reload alternation family).
      const legCount = item.viewCount ?? null;
      const backfillCount = item.youtubeVideoId
        ? (statsMap.get(item.youtubeVideoId) ?? null)
        : null;
      const cardData = searchResultCardData(
        item,
        avatar,
        legCount != null && backfillCount != null
          ? Math.max(legCount, backfillCount)
          : (legCount ?? backfillCount),
      );
      const card = (
        <ShelfCard
          data={cardData}
          showAvatar={item.liveBroadcastContent === 'live'}
          menuActions={[
            {
              key: 'share',
              label: 'Share',
              icon: 'share',
              // Hosted results have no YouTube id/link; they carry a
              // videoRowId and open in-app, so there is nothing to share.
              onPress: () => {
                if (item.youtubeVideoId) shareVideo(item.title, item.youtubeVideoId);
              },
            },
            {
              // SW v137: Save to playlist on search results too
              // (user order — every video carries the option).
              key: 'playlist',
              label: 'Save to playlist',
              icon: 'playlist-add',
              onPress: () =>
                user
                  ? openPlaylistForResult(item)
                  : setAuthAction('save this samagam to a playlist'),
            },
          ]}
          onPress={() =>
            item.videoRowId
              ? navigation.navigate('Watch', { videoRowId: item.videoRowId })
              : navigation.navigate('Watch', { youtubeVideoId: item.youtubeVideoId ?? undefined })
          }
        />
      );
      // Catalogue #49 (TV): an "In this app" (local catalogue)
      // result stretched to the full 960px column rendered as one
      // huge ~940px card on TV. On wide screens the catalogue row
      // is capped to a narrower centred width; phone layout and
      // the channel-leg rows are unchanged.
      return wideList && item.source === 'local' ? (
        <View style={styles.localRowCap}>{card}</View>
      ) : (
        card
      );
    },
    [channel, channelResult, navigation, shareVideo, statsMap, styles, wideList, user, openPlaylistForResult],
  );

  const keyExtractor = useCallback(
    (item: VideoResult) => (item.videoRowId ? `sb-${item.videoRowId}` : `yt-${item.youtubeVideoId}`),
    [],
  );

  // A chip that cannot differ from All is a lie (fault 37): when
  // every result is a local result, "In this app" is All with a
  // second name — hide it. The render below also drops zero-count
  // chips.
  const filterChips = useMemo<{ key: ResultFilter; label: string; count: number }[]>(
    () => [
      { key: 'all', label: 'All', count: counts.all },
      ...(counts.local !== counts.all
        ? [{ key: 'local' as ResultFilter, label: 'In this app', count: counts.local }]
        : []),
      { key: 'youtube', label: 'On channels', count: counts.youtube },
      { key: 'live', label: 'Live', count: counts.live },
    ],
    [counts],
  );

  // Memoised (deepest-audit fix): this header — nested horizontal
  // list included — was rebuilt on every render.
  const header = useMemo(
    () => (
    <View>
      {didYouMean && didYouMean !== query ? (
        <Pressable
          onPress={() => navigation.setParams({ query: didYouMean })}
          accessibilityRole="button"
          style={styles.didYouMeanRow}
        >
          <Text style={styles.didYouMeanText}>
            Did you mean: <Text style={styles.didYouMeanStrong}>{didYouMean}</Text>
          </Text>
        </Pressable>
      ) : null}
      {!didYouMean && allItems.length > 0 && !hasExactMatch ? (
        // Fuzzy transparency (fix round 4, Chat 2 #39): a misspelt
        // query ("kirtin") used to return the corrected term's
        // results with no sign anything had been interpreted. When
        // no result's title contains every typed word, say plainly
        // that these are closest matches, not exact ones.
        <Text style={styles.pendingNote}>
          {`No exact matches for "${query}" — showing the closest matches.`}
        </Text>
      ) : null}
      {remotePending && !remoteCapped && allItems.length === 0 ? (
        <Text style={styles.pendingNote}>Searching the channels…</Text>
      ) : !remotePending && data?.youtubeFallback && allItems.length > 0 ? (
        // Transparency, not an error (blueprint round 2, faults
        // 37/39/N5): these results came from scanning the channels'
        // uploads rather than the full YouTube index — say so in
        // one plain line. And NEVER over zero matches: a banner
        // announcing "showing matches" above an empty list is a
        // contradiction (N5).
        <Text style={styles.pendingNote}>
          {`Showing matches from the channels' latest uploads for "${query}".`}
        </Text>
      ) : !remotePending && youtubeFailed && allItems.length > 0 ? (
        <View style={styles.skippedRow}>
          <Text style={[styles.skippedNote, styles.skippedText]}>
            {degradedBannerText(data?.youtubeError ?? null)}
          </Text>
          <Pressable
            hitSlop={6}
            style={styles.retryChip}
            onPress={retryLeg}
            disabled={legRetrying}
            accessibilityRole="button"
            accessibilityLabel="Retry channel search"
          >
            {legRetrying ? (
              <ActivityIndicator size="small" color={colors.text} />
            ) : (
              <Text style={styles.retryChipText}>Retry</Text>
            )}
          </Pressable>
        </View>
      ) : null}
      {channelResult ? (
        /* Ref-3: the whole channel block — identity row, both pills,
           "Latest videos" + carousel — sits on the pale blue-grey
           tinted surface; regular results continue below on white.
           The tint bleeds to the screen edges (negative margins cancel
           the list's horizontal padding). */
        <View style={styles.tintBlock}>
          <View style={styles.channelBlock}>
            {channelResult.avatarUrl ? (
              <Image source={{ uri: channelResult.avatarUrl }} style={styles.channelAvatar} contentFit="cover" cachePolicy="memory-disk" />
            ) : (
              <View style={[styles.channelAvatar, styles.avatarFallback]}>
                <Text style={styles.avatarInitial}>{channelResult.title.charAt(0)}</Text>
              </View>
            )}
            <View style={styles.channelLines}>
              <View style={styles.channelNameRow}>
                <Text style={styles.channelName} numberOfLines={2}>
                  {channelResult.title}
                </Text>
                {/* The engine's channel result is the official channel
                    singleton (a verified music channel per the API
                    record), so the badge belongs to this record only. */}
                {channelResult.channelId === OFFICIAL_CHANNEL_ID ? (
                  <MaterialIcons name="verified" size={16} color={colors.textSecondary} style={styles.verifiedBadge} />
                ) : null}
              </View>
              {channelResult.handle ? <Text style={styles.channelHandle}>{channelResult.handle}</Text> : null}
              <Text style={styles.channelMeta} numberOfLines={1}>
                {/* One template string (N4): adjacent JSX text
                    expressions lose their separating spaces on
                    web — "subscribers•1.3K videos". */}
                {[
                  channelResult.subscriberCount != null
                    ? `${formatCount(channelResult.subscriberCount)} subscribers`
                    : null,
                  channelResult.videoCount != null
                    ? `${formatCount(channelResult.videoCount)} videos`
                    : null,
                ]
                  .filter(Boolean)
                  .join('\u00A0•\u00A0')}
              </Text>
            </View>
          </View>
          {/* Two pills, ≈48% each (ref-3). LEFT: bell pill driven by
              the honest device-local follow store shared with the
              Channel screen — "Subscribe" → "Following"; it is NOT a
              YouTube subscription and changes no counts. RIGHT:
              outlined "View Channel" (real navigation). */}
          <View style={styles.buttonRow}>
            <Pressable
              style={styles.followPill}
              onPress={toggleFollow}
              accessibilityRole="button"
              accessibilityState={{ selected: following }}
              accessibilityLabel={following ? 'Following this channel on this device' : 'Follow this channel on this device'}
            >
              <MaterialIcons
                name={following ? 'notifications' : 'notifications-none'}
                size={20}
                color={colors.text}
              />
              <Text style={styles.followPillText}>{following ? 'Following' : 'Follow'}</Text>
              {following ? <MaterialIcons name="expand-more" size={18} color={colors.text} /> : null}
            </Pressable>
            <Pressable
              style={styles.viewChannelPill}
              onPress={() => navigation.navigate('Channel', { channelId: channelResult.channelId })}
              accessibilityRole="button"
            >
              <Text style={styles.viewChannelText}>View Channel</Text>
            </Pressable>
          </View>
          <Text style={styles.followNote}>Follow is saved on this device only</Text>
          {latest.length > 0 ? (
            <View>
              <Text style={styles.latestHeading}>Latest videos</Text>
              <FlatList
                horizontal
                data={latest}
                keyExtractor={(m) => m.youtubeVideoId}
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.carouselContent}
                {...H_LIST_PERF}
                renderItem={({ item }) => {
                  const cardData: CardVideoData = apiCardData(item, channelResult?.avatarUrl ?? channel?.avatarUrl ?? null);
                  return (
                    <View style={{ width: carouselCardWidth }}>
                      <ShelfCard
                        data={cardData}
                        showAvatar
                        menuActions={[
                          {
                            key: 'share',
                            label: 'Share',
                            icon: 'share',
                            onPress: () => shareVideo(item.title, item.youtubeVideoId),
                          },
                          {
                            // SW v137: Save to playlist on the channel
                            // card's latest-video carousel too.
                            key: 'playlist',
                            label: 'Save to playlist',
                            icon: 'playlist-add',
                            onPress: () =>
                              user
                                ? openPlaylistForResult({
                                    videoRowId: null,
                                    youtubeVideoId: item.youtubeVideoId,
                                  })
                                : setAuthAction('save this samagam to a playlist'),
                          },
                        ]}
                        onPress={() => navigation.navigate('Watch', { youtubeVideoId: item.youtubeVideoId })}
                      />
                    </View>
                  );
                }}
              />
            </View>
          ) : null}
        </View>
      ) : null}
      {allItems.length > 0 ? (
        <>
          <Text style={styles.resultsHeading}>
            {/* One template string (N4: "6results" jam). */}
            {`${counts.all} ${counts.all === 1 ? 'result' : 'results'}${channelResult ? ' · plus the channel above' : ''}`}
          </Text>
          <View style={styles.chipRow}>
            {filterChips
              .filter((chip) => chip.key === 'all' || chip.count > 0)
              .map((chip) => (
                <Pressable
                  key={chip.key}
                  hitSlop={6}
                  onPress={() => setFilter(chip.key)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: filter === chip.key }}
                  style={[styles.chip, filter === chip.key && styles.chipSelected]}
                >
                  <Text style={[styles.chipText, filter === chip.key && styles.chipTextSelected]}>
                    {chip.label} ({chip.count})
                  </Text>
                </Pressable>
              ))}
          </View>
        </>
      ) : null}
    </View>
    ),
    [allItems.length, carouselCardWidth, channel, channelResult, colors, counts.all, data, didYouMean, filter, filterChips, following, hasExactMatch, latest, legRetrying, navigation, query, remoteCapped, remotePending, retryLeg, setFilter, shareVideo, styles, toggleFollow, youtubeFailed, user, openPlaylistForResult],
  );

  const navItems: BottomNavItem[] = [
    { key: 'Home', label: 'Home', icon: 'home' },
    { key: 'Shorts', label: 'Shorts', kind: 'shorts' },
    { key: 'Subscriptions', label: 'Subscriptions', icon: 'subscriptions' },
    {
      key: 'Library',
      label: 'You',
      kind: 'avatar',
      avatarUrl: profile?.avatar_url ?? null,
      avatarInitial:
        // A guest has NO initial (fix round 6, N-8): the old
        // '?' fallback is exactly what rendered as a circled "?"
        // on this page — null makes the nav draw its person glyph,
        // the same as every other tab.
        profile?.display_name?.charAt(0)?.toUpperCase() ?? user?.email?.charAt(0)?.toUpperCase() ?? null,
    },
  ];

  return (
    <View style={styles.container}>

      <View style={styles.centered}>
        <View style={[styles.bar, { paddingTop: spacing.xs + insets.top }]}>
          <Pressable onPress={() => goBackOrTab(navigation, 'Home')} hitSlop={10} accessibilityLabel="Back">
            <MaterialIcons name="arrow-back" size={24} color={colors.text} />
          </Pressable>
          <View style={styles.field}>
            <TextInput
              style={styles.fieldInput}
              value={draft}
              onChangeText={setDraft}
              onSubmitEditing={refine}
              returnKeyType="search"
              enterKeyHint="search"
              autoCorrect={false}
              accessibilityLabel="Search query — edit and press search to refine"
            />
            <Pressable
              onPress={goHome}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Clear search and go to Home"
            >
              <MaterialIcons name="close" size={20} color={colors.text} />
            </Pressable>
          </View>
        </View>

        {/* Part D-N2 (user order): while stage 2 (all channels) is
            still running, the labelled searching skeleton stays up —
            stage 1's local-only list (mostly one channel's catalogue)
            no longer paints as a first page that the rest then joins
            late. The 6s cap (remoteCapped) still settles the page
            with whatever has arrived. */}
        {loading || (remotePending && !remoteCapped) ? (
          <View style={styles.listPad}>
            {/* QA issues 4/9: a labelled searching state — the user
                must be able to tell their tap registered and a search
                is running, not stare at a blank page. */}
            <View style={styles.searchingRow}>
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={styles.searchingLabel}>{`Searching for “${query}”…`}</Text>
            </View>
            {/* Catalogue #49: the channel card is a STAGE-1 result
                too — runLegs matches the query against the added
                channels locally (zero quota) and returns the card
                even in localOnly mode — but this pending gate hid
                it behind the skeleton until stage 2 landed or the
                6s cap fired, so a channel-name search ("SGPC",
                "Amritvela") showed no channel card for most of a
                slow TV search. The card paints as soon as stage 1
                returns it; the VIDEO list still waits for stage 2
                (the Part D-N2 gate above is unchanged). */}
            {channelResult ? (
              <View style={styles.tintBlock}>
                <View style={styles.channelBlock}>
                  {channelResult.avatarUrl ? (
                    <Image source={{ uri: channelResult.avatarUrl }} style={styles.channelAvatar} contentFit="cover" cachePolicy="memory-disk" />
                  ) : (
                    <View style={[styles.channelAvatar, styles.avatarFallback]}>
                      <Text style={styles.avatarInitial}>{channelResult.title.charAt(0)}</Text>
                    </View>
                  )}
                  <View style={styles.channelLines}>
                    <View style={styles.channelNameRow}>
                      <Text style={styles.channelName} numberOfLines={2}>
                        {channelResult.title}
                      </Text>
                      {channelResult.channelId === OFFICIAL_CHANNEL_ID ? (
                        <MaterialIcons name="verified" size={16} color={colors.textSecondary} style={styles.verifiedBadge} />
                      ) : null}
                    </View>
                    {channelResult.handle ? <Text style={styles.channelHandle}>{channelResult.handle}</Text> : null}
                    <Text style={styles.channelMeta} numberOfLines={1}>
                      {[
                        channelResult.subscriberCount != null
                          ? `${formatCount(channelResult.subscriberCount)} subscribers`
                          : null,
                        channelResult.videoCount != null
                          ? `${formatCount(channelResult.videoCount)} videos`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' • ')}
                    </Text>
                  </View>
                </View>
                <View style={styles.buttonRow}>
                  <Pressable
                    style={styles.followPill}
                    onPress={toggleFollow}
                    accessibilityRole="button"
                    accessibilityState={{ selected: following }}
                    accessibilityLabel={following ? 'Following this channel on this device' : 'Follow this channel on this device'}
                  >

                    <MaterialIcons
                      name={following ? 'notifications' : 'notifications-none'}
                      size={20}
                      color={colors.text}
                    />
                    <Text style={styles.followPillText}>{following ? 'Following' : 'Follow'}</Text>
                    {following ? <MaterialIcons name="expand-more" size={18} color={colors.text} /> : null}
                  </Pressable>
                  <Pressable
                    style={styles.viewChannelPill}
                    onPress={() => navigation.navigate('Channel', { channelId: channelResult.channelId })}
                    accessibilityRole="button"
                  >
                    <Text style={styles.viewChannelText}>View Channel</Text>
                  </Pressable>
                </View>
                <Text style={styles.followNote}>Follow is saved on this device only</Text>
              </View>
            ) : null}
            <SkeletonCard variant="shelf" />
            <SkeletonCard variant="shelf" />
            <SkeletonCard variant="shelf" />
          </View>
        ) : error ? (
          <View style={styles.emptyWrap}>
            <MaterialIcons name="error-outline" size={40} color={colors.accent} />
            <EmptyState title="Search failed" message={error} />
            <Pressable style={styles.actionPill} onPress={retry} accessibilityRole="button">
              <Text style={styles.actionPillText}>Try again</Text>
            </Pressable>
          </View>
        ) : (
          <FlatList
            data={items}
            renderItem={renderItem}
            extraData={funnelTick}
            keyExtractor={keyExtractor}
            ListHeaderComponent={header}
            contentContainerStyle={[styles.listPad, wideList ? styles.listWide : null]}
            ListEmptyComponent={
              channelMatches || allItems.length > 0 ? undefined : remotePending ? (
                // Stage 2 (the channel scan) is still running: NEVER
                // declare "No results found" yet (user screenshot,
                // 28 Nov 2026 — the empty state flashed while the
                // channels were still being searched, then results
                // arrived). Show the searching state instead.
                <View style={styles.emptyWrap}>
                  <ActivityIndicator size="small" color={colors.accent} />
                  <Text style={styles.searchingLabel}>Searching the channels…</Text>
                </View>
              ) : (
                <View style={styles.emptyWrap}>
                  <MaterialIcons name="search-off" size={40} color={colors.textSecondary} />
                  <EmptyState
                    title="No results found"
                    message={
                      youtubeFailed
                        ? `Nothing in the published archive matches "${query}", and the channel search could not be completed — the YouTube limit may be reached, or the connection failed. Tap Retry to try again.`
                        : `Nothing in the archive or the sangat channels matches "${query}". Check the spelling, try fewer words, or search for part of the shabad title.`
                    }
                  />
                  {youtubeFailed ? (
                    <Pressable
                      style={styles.actionPill}
                      onPress={retryLeg}
                      disabled={legRetrying}
                      accessibilityRole="button"
                    >
                      <Text style={styles.actionPillText}>{legRetrying ? 'Retrying…' : 'Retry'}</Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    style={styles.actionPill}
                    onPress={() => navigation.navigate('Search')}
                    accessibilityRole="button"
                  >
                    <Text style={styles.actionPillText}>Edit search</Text>
                  </Pressable>
                  <Pressable style={styles.actionPillOutline} onPress={goHome} accessibilityRole="button">
                    <Text style={styles.actionPillOutlineText}>Go to Home</Text>
                  </Pressable>
                </View>
              )
            }
            {...FEED_LIST_PERF}
          />
        )}
      </View>
      <BottomNav
        items={navItems}
        activeKey=""
        onPress={(key) => {
          if (key === 'Home') goHome();
          else if (key === 'Shorts') navigation.navigate('MainTabs', { screen: 'Shorts' });
          else if (key === 'Subscriptions') navigation.navigate('MainTabs', { screen: 'Subscriptions' });
          else navigation.navigate('MainTabs', { screen: 'Library' });
        }}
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
      <Toast message={toast} />
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  centered: { flex: 1, width: '100%', maxWidth: 960, alignSelf: 'center' },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    minHeight: nativeApp.searchChannel.headerHeight, // 56
    paddingVertical: spacing.xs,
  },
  field: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    height: nativeApp.searchChannel.pillHeight, // 48
  },

  searchingRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 16 },
  searchingLabel: { fontSize: 15, color: colors.textSecondary },
  fieldInput: { flex: 1, fontSize: 16, color: colors.text, outlineStyle: 'none' } as object,
  emptyWrap: { alignItems: 'center', gap: spacing.md, paddingTop: spacing.xl },
  actionPill: {
    backgroundColor: colors.subscribeBackground,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
  },
  actionPillText: { ...typography.chip, color: colors.subscribeText },
  actionPillOutline: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
  },
  actionPillOutlineText: { ...typography.chip, color: colors.text },
  listPad: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm, paddingBottom: spacing.xl },
  // Catalogue #49: wide-screen cap for "In this app" catalogue rows
  // (see renderItem) — centred, narrower than the 960 results column.
  localRowCap: { width: '100%', maxWidth: 720, alignSelf: 'center' },
  // SW v108 (TV): centred results column on wide screens — the
  // SessionsList contentWide pattern. Only applied >=1024.
  listWide: { width: '100%', maxWidth: 960, alignSelf: 'center' },
  didYouMeanRow: { paddingVertical: spacing.sm },
  didYouMeanText: { ...typography.body, fontSize: 15, color: colors.textSecondary },
  didYouMeanStrong: { color: colors.text, fontWeight: '600', textDecorationLine: 'underline' },
  pendingNote: { ...typography.metadata, color: colors.textSecondary, marginTop: spacing.sm },
  skippedNote: { ...typography.metadata, color: colors.textSecondary, marginTop: spacing.sm },
  skippedRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, marginTop: spacing.sm },
  skippedText: { flex: 1, marginTop: 0 },
  retryChip: {
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    paddingVertical: 6,
    minWidth: 72,
    alignItems: 'center',
  },
  retryChipText: { ...typography.chip, color: colors.text },
  tintBlock: {
    backgroundColor: colors.searchTint,
    // Bleed to the screen edges: cancel the list's horizontal padding.
    marginHorizontal: -spacing.lg,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.lg,
    marginTop: spacing.sm,
  },
  channelBlock: { flexDirection: 'row', gap: spacing.lg },
  channelAvatar: {
    width: nativeApp.searchChannel.avatarSize,
    height: nativeApp.searchChannel.avatarSize,
    borderRadius: nativeApp.searchChannel.avatarSize / 2,
  },
  channelNameRow: { flexDirection: 'row', alignItems: 'flex-start' },
  verifiedBadge: { marginLeft: spacing.xs, marginTop: 5, flexShrink: 0 },
  avatarFallback: {
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitial: { fontSize: 30, fontWeight: '600', color: colors.textSecondary },
  channelLines: { flex: 1, justifyContent: 'center' },
  channelName: {
    fontSize: nativeApp.searchChannel.nameFontSize,
    lineHeight: 25,
    fontWeight: '700',
    color: colors.text,
    flexShrink: 1,
  },
  buttonRow: {
    flexDirection: 'row',
    gap: nativeApp.searchChannel.buttonGap,
    marginTop: spacing.lg,
  },
  followPill: {
    flex: 1,
    height: nativeApp.searchChannel.buttonHeight, // 44
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
  },
  followPillText: { fontSize: 15, fontWeight: '600', color: colors.text },
  followNote: { ...typography.metadata, color: colors.textSecondary, marginTop: 6 },
  channelHandle: { fontSize: 14, color: colors.textSecondary, marginTop: 3 },
  channelMeta: { fontSize: 14, color: colors.textSecondary, marginTop: 2 },
  viewChannelPill: {
    flex: 1,
    height: nativeApp.searchChannel.buttonHeight, // 44
    borderWidth: 1,
    borderColor: colors.border, // ref-3: clearly visible outline on the tint
    borderRadius: radii.pill,
    justifyContent: 'center',
    alignItems: 'center',
  },
  viewChannelText: { fontSize: 15, fontWeight: '600', color: colors.text },
  latestHeading: { ...typography.sectionTitle, color: colors.text, marginTop: spacing.xl, marginBottom: spacing.md },
  carouselContent: { gap: spacing.lg },
  resultsHeading: { ...typography.sectionTitle, color: colors.text, marginTop: spacing.xl, marginBottom: spacing.md },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginBottom: spacing.md },
  chip: {
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.chipRadius,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  chipSelected: { backgroundColor: colors.selectedChipBackground },
  chipText: { ...typography.chip, color: colors.text },
  chipTextSelected: { color: colors.selectedChipText },
});

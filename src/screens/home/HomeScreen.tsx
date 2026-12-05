import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, FlatList, Pressable, ScrollView, SectionList, StyleSheet, Text, useWindowDimensions, View, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { CompositeScreenProps } from '@react-navigation/native';
import { useFocusEffect, useScrollToTop } from '@react-navigation/native';
import type { BottomTabScreenProps } from '@react-navigation/bottom-tabs';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { AppHeader } from '../../components/layout/AppHeader';
import { useWebPullToRefresh } from '../../components/gesture/WebPullToRefresh';
import { ChipsRow } from '../../components/layout/ChipsRow';
import { Toast, useToast } from '../../components/common/Toast';
import { AddToPlaylistSheet } from '../../features/library';
import { RequireAuthSheet } from '../../components/common/RequireAuthSheet';
import { shareContent, shareFeedback } from '../../lib/share';
import { EmptyState } from '../../components/common/EmptyState';
import { FeedCard } from '../../components/video/FeedCard';
import { SkeletonCard } from '../../components/video/SkeletonCard';
import { apiCardData, listThumbnailUrl, shelfThumbnailUrl, supabaseCardData, type CardVideoData } from '../../components/video/cardData';
import { useAuth } from '../../features/auth';
import { useOfficialChannel } from '../../features/channel';
import {
  ADMIN_PRESENTER_TITLE,
  fetchPresenterProfile,
  isAdminPresenter,
  type PresenterProfile,
} from '../../features/channel/presenter';
import {
  revalidateActiveChannels,
  uploadsPlaylistIdFor,
  useActiveChannels,
} from '../../features/channels/channelsService';
import { useChannelAvatars } from '../../features/channels/useChannelAvatars';
import {
  HOME_CHIPS,
  createHomeFeedPager,
  feedItemYoutubeId,
  resolveChipFilter,
  sortFeedItems,
  type HomeFeedItem,
  type HomeFeedPager,
} from '../../features/home/homeFeed';
import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import {
  OFFICIAL_CHANNEL_ID,
  ensureMetadataFresh,
  fetchVideosMetadata,
  freshCachedMetadata,
  isYouTubeConfigured,
  type YouTubeVideoMetadata,
} from '../../lib/youtube';
import { formatCount } from '../../lib/format';
import { useMetadataRepaint } from '../../lib/useMetadataRepaint';
import { openVideoWithDockAwareness } from '../../features/playback/openVideo';
import { getLiveCached, getLiveFresh, invalidateUploadsFirstPages, subscribeToLiveUpdates } from '../../features/channels/channelCache';
import { useDockInset } from '../../features/playback/useDockInset';
import { fetchSavedVideoIds, resolvePublishedRowId, setVideoSaved } from '../../lib/videos';
import { FEED_LIST_PERF } from '../../lib/listPerf';
import {
  getMyJoinedSessionIds,
  getSessionJoinTotals,
  invalidateSessionsListCache,
  listSessionsWithVideos,
  uniqueTopic,
  type SessionWithVideo,
} from '../../features/sessions/sessionService';
import { formatStreamedAgo } from '../../features/sessions/format';
import { deriveEffectiveEndMs, deriveStatus, isJustEnded, sessionControlOf } from '../../features/sessions/stateMachine';
import { fetchShorts, type ShortItem } from '../../features/shorts/shortsFeed';
import { getWatchedShortsSnapshot } from '../../features/shorts/watchedShorts';
import { serverClock } from '../../features/sessions/serverClock';
import { layout, radii, spacing, typography, useTheme, type ThemeColors } from '../../theme';
import type { MainTabParamList, RootStackParamList } from '../../navigation/types';
import type { SessionStatus } from '../../types/database';
import { watchShareUrl } from '../../navigation/linking';

type Props = CompositeScreenProps<
  BottomTabScreenProps<MainTabParamList, 'Home'>,
  NativeStackScreenProps<RootStackParamList>
>;

const PAGE_SIZE = 25;
const ALL_CHIP = 'All';
const SESSIONS_CHIP = 'Sessions';

/**
 * One row of the Home Sessions view (the 'Sessions' chip): a real
 * session from the sessions table with its status derived at read —
 * the same state machine + server clock the Sessions screens use.
 * Carries everything the session cards need: presenter identity
 * (the session's own channel, else the recording's), the video keys
 * the feed dedupe below matches on, and the effective end the
 * completed cards' "Streamed … ago" is measured from.
 */
interface HomeSessionEntry {
  id: string;
  status: 'now_playing' | 'upcoming' | 'completed';
  title: string;
  thumbnailUrl: string | null;
  channelTitle: string | null;
  channelId: string | null;
  createdBy: string | null;
  startAtMs: number;
  endAtMs: number;
  videoRowId: string | null;
  youtubeVideoId: string | null;
  durationSeconds: number | null;
  /** Catalogue #9 (SW v111): a completed entry whose effective end
   *  was within the last 30 minutes (stateMachine.isJustEnded at
   *  check time) — it renders in the JUST ENDED section, not buried
   *  in COMPLETED minutes after it was live. */
  justEnded?: boolean;
  /** SW v114: the exact inputs check() fed deriveStatus for this
   *  entry's row, persisted with the entry so a later paint (the
   *  mount seed, a slow/failed re-check) can RE-derive the status
   *  instead of trusting the status frozen at write time. */
  derive?: SessionDeriveInputs;
}

/**
 * The derivation inputs for one session row (SW v114) — exactly
 * what check() passes deriveStatus (which, like the SQL mirror,
 * deliberately carries no admin-control term).
 */
export interface SessionDeriveInputs {
  storedStatus: SessionStatus;
  scheduledStartAt: string;
  scheduledEndAt: string | null;
  durationSeconds: number | null;
}

/**
 * Is an entry carrying derive inputs LIVE right now — re-derived
 * at paint against the server clock, never the device clock and
 * never a stored end alone (SW v114, TV-test re-check: the v112
 * persisted hero seed painted a "LIVE" badge on the COMPLETED
 * Evening Diwan next to "No live now" text, because its filter
 * trusted the persisted effective end — the window end whenever
 * the duration was unknown at persist time — and a slow/failed
 * check() left the seeded badge standing). Entries without a
 * payload (written by older builds) keep the caller's previous
 * behaviour: they are not hidden on suspicion.
 */
export function deriveInputsLiveNow(derive: SessionDeriveInputs | undefined): boolean {
  if (!derive) return true;
  return deriveStatus({ ...derive, nowMs: serverClock.nowMs() }) === 'now_playing';
}

/**
 * Chip results cache, MODULE-level (fix round 5, #1): it used to
 * live in a ref, so any remount of this screen (tab returns in the
 * cloud browser, navigation resets) threw away every chip's items
 * and the full "Gathering the sangat…" loader ran again — while
 * the Back-route restore, which never remounted, looked instant.
 * Module scope survives remounts for the whole app session.
 */
const SHARED_CHIP_CACHE = new Map<string, { items: HomeFeedItem[]; exhausted: boolean }>();

/**
 * The same chip cache, PERSISTED (fix round 6, #1/R5-4): module
 * scope survives remounts but not a fresh page load — and a shared
 * watch link IS a fresh load, so minimising out of it rebuilt Home
 * from the network and the full loader ran for 6–8 s (and the
 * first page's contents varied with whichever channels answered
 * before the deadline). Each chip's settled list now also lives
 * in AsyncStorage for 30 minutes; startFeed hydrates from it
 * before touching the network and revalidates in the background,
 * so returns — and post-deep-link Homes — paint instantly with
 * the SAME list the user last saw.
 */
const CHIP_STORE_PREFIX = 'haftawari.homeChip.v1.';
const CHIP_STORE_TTL_MS = 30 * 60 * 1000;
let chipStoreHydrated = false;
async function hydrateChipCacheFromStore(): Promise<void> {
  if (chipStoreHydrated) return;
  chipStoreHydrated = true;
  try {
    const keys = await AsyncStorage.getAllKeys();
    const mine = keys.filter((k) => k.startsWith(CHIP_STORE_PREFIX));
    const pairs = await AsyncStorage.multiGet(mine);
    for (const [key, raw] of pairs) {
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { savedAt: number; items: HomeFeedItem[]; exhausted: boolean };
      if (Date.now() - parsed.savedAt > CHIP_STORE_TTL_MS) continue;
      const chip = key.slice(CHIP_STORE_PREFIX.length);
      if (!SHARED_CHIP_CACHE.has(chip)) {
        SHARED_CHIP_CACHE.set(chip, { items: parsed.items, exhausted: parsed.exhausted });
      }
    }
  } catch {
    // A broken store must never break the feed.
  }
}
function writeChipCache(chip: string, entry: { items: HomeFeedItem[]; exhausted: boolean }): void {
  SHARED_CHIP_CACHE.set(chip, entry);
  AsyncStorage.setItem(
    CHIP_STORE_PREFIX + chip,
    JSON.stringify({ savedAt: Date.now(), items: entry.items, exhausted: entry.exhausted }),
  ).catch(() => undefined);
}

/** "Today · 7:00 PM" / "Tomorrow · 4:00 PM" / "Sat, 5 Dec · 4:00 PM" — device-local. */
function formatSessionStart(startAtMs: number): string {
  const start = new Date(startAtMs);
  const now = new Date();
  const time = start.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (start.toDateString() === now.toDateString()) return `Today · ${time}`;
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (start.toDateString() === tomorrow.toDateString()) return `Tomorrow · ${time}`;
  const day = start.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  return `${day} · ${time}`;
}

interface HomeFeedCellProps {
  item: HomeFeedItem;
  data: CardVideoData;
  saved: boolean;
  canSave: boolean;
  onPressItem: (item: HomeFeedItem) => void;
  onToggleSaveItem: (item: HomeFeedItem) => void;
  onShareItem: (item: HomeFeedItem) => void;
  onChannelPressItem: (item: HomeFeedItem) => void;
  onOpenPlaylistItem: (item: HomeFeedItem) => void;
  onAuthNeededItem: (action: string) => void;
}

/**
 * Memoised feed-cell wrapper (UX perf pass). The card receives only
 * stable handler props plus per-item primitives; the per-item
 * closures are created inside this wrapper, which re-renders only
 * when its own item's props change.
 */
const HomeFeedCell = memo(function HomeFeedCell({
  item,
  data,
  saved,
  canSave,
  onPressItem,
  onToggleSaveItem,
  onShareItem,
  onChannelPressItem,
  onOpenPlaylistItem,
  onAuthNeededItem,
}: HomeFeedCellProps) {
  // Kebab menu actions: the SAME set on every card (blueprint
  // round 2, fault 27). Save / Save-to-playlist exist for catalogue
  // rows (saved_videos / playlists are FKs to catalogue rows, so an
  // API-only upload cannot be saved — the same gating Watch uses).
  // For GUESTS the actions no longer vanish (which collapsed the
  // menu to Share + Cancel): they route through the screen-root
  // auth sheet instead. Uploads get View Channel + (SW v137) Save
  // to playlist, matching Watch.
  const isCatalogue = item.kind === 'catalogue';
  const menuActions = useMemo(
    () => [
      {
        key: 'share',
        label: 'Share',
        icon: 'share',
        onPress: () => onShareItem(item),
      },
      ...(isCatalogue
        ? [
            {
              key: 'save-toggle',
              label: saved ? 'Remove from Saved' : 'Save to Watch Later',
              icon: saved ? 'bookmark' : 'bookmark-border',
              onPress: () =>
                canSave ? onToggleSaveItem(item) : onAuthNeededItem('save this samagam'),
            },
            {
              key: 'playlist',
              label: 'Save to playlist',
              icon: 'playlist-add',
              onPress: () =>
                canSave ? onOpenPlaylistItem(item) : onAuthNeededItem('save this samagam to a playlist'),
            },
          ]
        : [
            {
              // SW v137: EVERY card carries Save to playlist (user
              // order) — uploads resolve their library row at tap
              // time, and the sheet says so plainly when there is
              // no row yet. Guests route to the auth sheet, exactly
              // like the catalogue branch above.
              key: 'playlist',
              label: 'Save to playlist',
              icon: 'playlist-add',
              onPress: () =>
                canSave ? onOpenPlaylistItem(item) : onAuthNeededItem('save this samagam to a playlist'),
            },
            {
              key: 'channel',
              label: 'View Channel',
              icon: 'smart-display',
              onPress: () => onChannelPressItem(item),
            },
          ]),
    ],
    [canSave, isCatalogue, saved, item, onShareItem, onToggleSaveItem, onOpenPlaylistItem, onChannelPressItem, onAuthNeededItem],
  );
  return (
    <FeedCard
      data={data}
      ambient
      saved={saved}
      onPress={() => onPressItem(item)}
      onToggleSave={canSave && isCatalogue ? () => onToggleSaveItem(item) : undefined}
      onShare={() => onShareItem(item)}
      onChannelPress={() => onChannelPressItem(item)}
      menuActions={menuActions}
    />
  );
});

/**
 * Home feed (Phase 11) — real data only, from TWO real sources
 * interleaved by the homeFeed pager: the published Supabase catalogue
 * and the uploads of every active sangat channel (Bhai Gursharan
 * Singh Ji official, Amritvela Trust Live, Amritvela Trust,
 * Sakhiyan), gathered round-robin across sources and ordered
 * LATEST FIRST per batch (live broadcasts lead), deduped by
 * YouTube id, Shorts-free, paging
 * endlessly via each channel's uploads playlist. The topic chips
 * under the header really filter (title keywords / channel sets /
 * live broadcasts). While the first page loads, geometry-matched
 * skeletons hold the layout (no jumps).
 */
export function HomeScreen({ navigation }: Props) {
  const { colors } = useTheme();
  const dockInset = useDockInset();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { user, profile, isAdmin } = useAuth();
  // Presence key hint for the live session cards' count OBSERVERS:
  // the signed-in viewer's own id (guests pass null). Observers are
  // never tracked — the hint only lets a later real join of the same
  // session reuse the observer's channel. See useWatchingCount.
  const presenceKeyHint = user?.id ?? null;
  // QA 89: tapping the Home tab while already on Home scrolls the
  // feed back to the top (useScrollToTop hooks the tab re-press).
  const feedRef = useRef<FlatList<HomeFeedItem>>(null);
  // Responsive columns (audit sweep fix, 28 Nov 2026): the same
  // breakpoints the Channel page already uses. On a phone this is
  // 1 — the exact mobile layout the user approved; on a wide
  // screen the feed becomes a real grid instead of one giant
  // stretched column with pixelated thumbnails.
  const { width: windowWidth } = useWindowDimensions();
  // SW v108 (TV): a 4th column at TV widths — at 1920 the 3-column
  // grid made ~630px cards (the user's "cards too big" TV report
  // class); 4 across lands ~460px cards, the YouTube-on-TV density.
  // Phone and tablet breakpoints are untouched.
  const columns = windowWidth >= 1600 ? 4 : windowWidth >= 1024 ? 3 : windowWidth >= 640 ? 2 : 1;
  // Wide card cap (SW v107, TV ground truth): the header session
  // cards and the Sessions-chip list cards are FULL-WIDTH
  // FeedCards outside the grid — on a 1920 TV the live card's
  // thumbnail rendered ~1900×1070, the whole screen ("the
  // Evening Diwan card is far too big"). On wide screens those
  // cards are capped to a centred 1060 column (the app's own
  // stage fallback width); the grid cards already size by
  // column and the phone layout is untouched.
  const wideCards = windowWidth >= 1024;
  // SW v143 (user, 4 Dec 2026): on Home the header block (app bar +
  // chips row) HIDES when the feed scrolls deeper and RETURNS when
  // it scrolls back toward the top — standard YouTube-app
  // behaviour. Wide/TV layouts (>= 1024, the v131/v132
  // keyboard/focus surface) keep a STATIC header. The bottom nav
  // never hides (MainTabs/BottomNav are untouched by this).
  //
  // SW v148 REBUILD (user report, 5 Dec 2026: "one more scroll
  // down and the header flickers, then hides FOREVER and never
  // returns" — screenshot: Home at its top with NO header). The
  // v143 build carried three structural defects, each reproduced
  // or read out of the code in the v148 round:
  //  1. PER-EVENT thresholds: a show needed ONE scroll event with
  //     dy < -8. A slow, gentle scroll up emits many small events
  //     (dy -2..-6 each) — none ever crossed the threshold, so the
  //     header stayed hidden until the offset reached y <= 48 AND
  //     an event fired there. Harness repro (v147 build): 1,600 px
  //     of slow upward scrolling left the header at openness 0.
  //  2. IN-FLOW collapse: the block's height animated 104 -> 0 in
  //     the layout, so the list's viewport resized mid-scroll —
  //     the resize itself feeds back into scroll offsets (clamping
  //     + synthetic events), which is the visible flicker at the
  //     seam and can re-trigger the hide right after a show.
  //  3. UNOWNED animation: every flip started a new JS-thread
  //     timing without stopping the previous one, and the ref
  //     guard in setHeaderHiddenBoth could then refuse to re-run
  //     the show path while the painted value sat desynced from
  //     state — a header that can never come back.
  // The rebuild removes all three mechanisms, not their symptoms:
  //  - the block is an ABSOLUTE OVERLAY (translateY transform,
  //    native driver) — it never participates in layout, so no
  //    resize, no offset feedback, no flicker seam. The lists
  //    carry a constant top padding of the block's height, so at
  //    rest the first card sits below the bar exactly as before,
  //    and scrolled content reclaims the strip as the bar slides
  //    away (the YouTube model).
  //  - direction detection ACCUMULATES dy with hysteresis: hide
  //    after 28 px of sustained downward travel (and only past
  //    the block's own height + a margin), show after just 10 px
  //    of sustained upward travel — a slow scroll up counts,
  //    because its small events add up. y <= 48 always shows, and
  //    a scroll that ENDS moving up restores the bar too.
  //  - ONE animation handle, stopped before every restart, with
  //    the completion callback re-pinning the value to state.
  const headerHideEnabled = windowWidth < 1024;
  // useState-held (not a ref) so the interpolations below read
  // it without tripping react-hooks/refs — the value is stable
  // for the screen's life, exactly like a ref-held one.
  const [headerAnim] = useState(() => new Animated.Value(0));
  const [headerHidden, setHeaderHidden] = useState(false);
  const headerHiddenRef = useRef(false);
  // Natural height of the header block, measured by onLayout below
  // (the estimate only covers the first frames: header + ~48 chips).
  const [headerBlockH, setHeaderBlockH] = useState(() => layout.headerHeight + insets.top + 48);
  const setHeaderHiddenBoth = useCallback((hidden: boolean) => {
    if (headerHiddenRef.current === hidden) return;
    headerHiddenRef.current = hidden;
    setHeaderHidden(hidden);
  }, []);
  const headerAnimHandleRef = useRef<Animated.CompositeAnimation | null>(null);
  useEffect(() => {
    headerAnimHandleRef.current?.stop();
    const anim = Animated.timing(headerAnim, {
      toValue: headerHidden ? 1 : 0,
      duration: 180,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    headerAnimHandleRef.current = anim;
    anim.start(({ finished }) => {
      // Re-pin on completion: the painted value and the state can
      // never sit desynced (v143 defect 3) — if a later flip owns
      // the value instead, `finished` is false and this is a no-op.
      if (finished) headerAnim.setValue(headerHidden ? 1 : 0);
    });
    return () => {
      anim.stop();
    };
  }, [headerAnim, headerHidden]);
  // A resize into a wide/TV layout restores a hidden header.
  useEffect(() => {
    if (!headerHideEnabled) setHeaderHiddenBoth(false);
  }, [headerHideEnabled, setHeaderHiddenBoth]);
  const lastFeedYRef = useRef(0);
  // Signed accumulation of travel in the CURRENT direction
  // (hysteresis): resets whenever the direction flips, so jitter
  // around a standstill can never sum into a spurious flip.
  const headerAccumRef = useRef(0);
  const handleFeedScrollForHeader = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const y = e.nativeEvent.contentOffset.y;
      const last = lastFeedYRef.current;
      lastFeedYRef.current = y;
      if (!headerHideEnabled) return;
      // At (or pulled above) the top the header is always shown.
      if (y <= 48) {
        headerAccumRef.current = 0;
        setHeaderHiddenBoth(false);
        return;
      }
      const dy = y - last;
      if (dy > 0) {
        headerAccumRef.current = headerAccumRef.current > 0 ? headerAccumRef.current + dy : dy;
        if (headerAccumRef.current >= 28 && y > headerBlockH + 36) {
          setHeaderHiddenBoth(true);
        }
      } else if (dy < 0) {
        headerAccumRef.current = headerAccumRef.current < 0 ? headerAccumRef.current + dy : dy;
        if (headerAccumRef.current <= -10) setHeaderHiddenBoth(false);
      }
    },
    [headerHideEnabled, setHeaderHiddenBoth, headerBlockH],
  );
  // A scroll that ENDS while travelling up leaves the header
  // shown — the last thing the user's gesture asked for.
  const handleFeedScrollEndForHeader = useCallback(() => {
    if (!headerHideEnabled) return;
    if (headerAccumRef.current < 0) setHeaderHiddenBoth(false);
  }, [headerHideEnabled, setHeaderHiddenBoth]);
  const headerOverlayStyle = useMemo(
    () => ({
      transform: [
        {
          translateY: headerAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [0, -headerBlockH],
          }),
        },
      ],
    }),
    [headerAnim, headerBlockH],
  );
  const handleHeaderBlockLayout = useCallback(
    (e: { nativeEvent: { layout: { height: number } } }) => {
      const h = e.nativeEvent.layout.height;
      // Only a plausible full block height may land: a clipped or
      // mid-animation measurement (the v143 slide lived inside a
      // height-animating clip, whose children some Android builds
      // measure at the CLIPPED height) must never shrink the
      // geometry the show path depends on.
      if (h < 40 || h > 320) return;
      setHeaderBlockH((prev) => (Math.abs(prev - h) > 0.5 ? h : prev));
    },
    [],
  );
  useScrollToTop(feedRef);
  const channel = useOfficialChannel();
  const { channels, loading: channelsLoading } = useActiveChannels();
  const [items, setItems] = useState<HomeFeedItem[]>([]);
  const [selectedChip, setSelectedChip] = useState<string>(ALL_CHIP);
  const [savedIds, setSavedIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  // Distinct failure state (deepest-audit fix): a first page that
  // threw with nothing cached is NOT the same as an empty
  // catalogue, and the empty state must not claim it is.
  const [feedFailed, setFeedFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const [endReached, setEndReached] = useState(false);
  const [playlistVideoId, setPlaylistVideoId] = useState<string | null>(null);
  // SW v137: an uploads-leg save target with no library row — the
  // sheet opens in its not-in-library state instead of not opening.
  const [playlistMissing, setPlaylistMissing] = useState(false);
  // Home Shorts shelf (catalogue #5, SW v111): a horizontal rail of
  // Shorts in the All feed, fed by the SAME registry-only
  // shortsFeed.fetchShorts pool as the Shorts tab and ordered
  // unseen-first from the SAME watchedShorts snapshot rule
  // ShortsScreen applies. Shorts still never appear as regular
  // feed cards — the pager's isShortVideo filter is untouched;
  // this rail is a separate surface, All chip only.
  const [shortsShelf, setShortsShelf] = useState<ShortItem[]>([]);
  const shortsShelfAskedRef = useRef(false);
  // Guest menu actions (Save / playlist) explain themselves here
  // instead of vanishing from the card menu (fault 27).
  const [authAction, setAuthAction] = useState<string | null>(null);
  const handleAuthNeeded = useCallback((action: string) => setAuthAction(action), []);
  const { toast, showToast } = useToast();
  const loadingRef = useRef(false);
  const pagerRef = useRef<HomeFeedPager | null>(null);
  // Per-chip pager cache (catalogue #8, SW v111): a chip's pager —
  // its channel cursors, scan positions and gathered-but-unemitted
  // buffers — used to be DISCARDED on every chip switch (a fresh
  // pager per tap), so returning to a topic chip re-ran the whole
  // uploads scan from page 1 and the Kirtan chip took ~40 s to
  // paint again. Pagers now live here, keyed by chip + the channel
  // set they were built for, and startFeed reuses the live pager
  // (its already-emitted items are the chip cache's items, painted
  // instantly; scrolling continues its cursors where they stopped).
  // A manual pull-to-refresh deletes the chip's pager so the
  // refresh really does rebuild from fresh first pages.
  const pagerCacheRef = useRef(new Map<string, HomeFeedPager>());
  // Bumped on every feed (re)start so a stale pager's late page can
  // never land on top of a newer filter/refresh.
  const generationRef = useRef(0);
  // Per-chip feed cache for keepPreviousData (fault 1/N2): the last
  // items each chip produced this session, so revisiting a chip is
  // instant and a chip change never blanks the screen.
  const chipCacheRef = useRef(SHARED_CHIP_CACHE);
  // Real live state from the YouTube API (QA 49/68): a map of
  // youtube_video_id → live/upcoming metadata for the official
  // channel. Archive rows have no live flag of their own.
  const [liveMap, setLiveMap] = useState<Map<string, YouTubeVideoMetadata>>(new Map());

  const refreshLive = useCallback(async (force: boolean) => {
    if (!isYouTubeConfigured) return;
    try {
      // EVERY registry channel, not only the official one (fix
      // round 5, #5): SGPC's live card count froze at gather time
      // while its Watch page showed the real number, because this
      // map — the card counts' live source — only ever held the
      // official channel's broadcasts.
      const lists = await Promise.all(
        channels.map((c) =>
          (force ? getLiveFresh(c.youtubeChannelId) : getLiveCached(c.youtubeChannelId)).catch(
            () => [] as YouTubeVideoMetadata[],
          ),
        ),
      );
      const merged = new Map<string, YouTubeVideoMetadata>();
      for (const list of lists) {
        for (const m of list) merged.set(m.youtubeVideoId, m);
      }
      if (merged.size > 0 || force) {
        // SW v112 (#41/45b): a rediscovery copy that carries NO
        // count must not erase a count the map already holds —
        // discovery snapshots can lag the count refresh, and
        // replacing the map wholesale was one way a card fell
        // back to bare "Live now". The known count carries over
        // until a fresher counted copy replaces it.
        setLiveMap((prev) => {
          const next = new Map(merged);
          for (const [id, m] of next) {
            if (m.concurrentViewers == null) {
              const old = prev.get(id);
              if (old?.concurrentViewers != null) {
                next.set(id, { ...m, concurrentViewers: old.concurrentViewers });
              }
            }
          }
          return next;
        });
      }
    } catch {
      // A failed live check leaves the last known map in place.
    }
  }, [channels]);

  // SW v117 (Item 2): background live revalidations (kicked by
  // getLiveCached when it serves a stale disk copy on a fresh
  // load) merge into the same map with the same count-preserving
  // rule as refreshLive — a stream discovered seconds after the
  // fresh load flips its card to LIVE + number in place, with
  // no navigation or reload.
  useEffect(() => {
    if (!isYouTubeConfigured || channels.length === 0) return;
    const unsubs = channels.map((c) =>
      subscribeToLiveUpdates(c.youtubeChannelId, (metas) => {
        setLiveMap((prev) => {
          const next = new Map(prev);
          for (const m of metas) {
            const old = next.get(m.youtubeVideoId);
            next.set(
              m.youtubeVideoId,
              m.concurrentViewers == null && old?.concurrentViewers != null
                ? { ...m, concurrentViewers: old.concurrentViewers }
                : m,
            );
          }
          return next;
        });
      }),
    );
    return () => {
      for (const u of unsubs) u();
    };
  }, [channels]);

  // Live COUNT refresh (fix round 6, #5): discovery (which videos
  // are live) rides search.list — the scarce 100/day bucket — so it
  // stays on its 10-minute cache. But the COUNT itself lives in
  // videos.list (general bucket, 1 unit for every live id at
  // once), and Chat 2 caught the card frozen at "8.3K watching"
  // across 11 minutes of reloads because every reload re-served
  // the cached discovery snapshot, count included. Now the counts
  // are re-read cheaply on mount and on every 60 s tick, so a card
  // can disagree with the Watch page by at most a minute.
  const refreshLiveCounts = useCallback(async () => {
    // The union of the discovery map AND the live items actually
    // in the feed (fix round 6.1, #5 remainder): the sweep's card
    // stayed frozen at its gather-time count for 10+ minutes —
    // when a feed live item's id is not in the discovery map (two
    // SGPC streams run at once; discovery and the uploads scan do
    // not always surface the same one), the card's override read
    // a map that never held its id, and refreshing that map could
    // never move the card. Feed-only ids now get a map entry
    // (built on the item's own meta) so their counts refresh too.
    const ids = new Set<string>();
    for (const m of liveMapRef.current.values()) {
      if (m.liveBroadcastContent === 'live') ids.add(m.youtubeVideoId);
    }
    const feedMetaById = new Map<string, YouTubeVideoMetadata>();
    for (const item of itemsRef.current) {
      if (item.kind === 'upload' && item.meta.liveBroadcastContent === 'live') {
        ids.add(item.meta.youtubeVideoId);
        feedMetaById.set(item.meta.youtubeVideoId, item.meta);
      }
    }
    if (ids.size === 0) return;
    // SW v115 (#41/45 — Home half): on a FRESH load this refresh
    // is what paints the numbers, and it raced its own funnel: a
    // live id whose funnel copy predates the broadcast (state
    // 'none', no viewers — trusted for the 5-minute recorded
    // TTL) was served straight back by the plain fetch, the
    // merge below had nothing counted to land, and the card
    // stayed on bare "Live now" until a later tick by luck —
    // present on one fresh load, absent on the next three.
    // Ids whose funnel copy carries no watching number are now
    // fetched with the funnel read bypassed (the discovery data
    // itself — search.list membership via refreshLive — is the
    // fresh source; the v110 anti-flash rule is untouched: the
    // item's stale uploads snapshot is still never painted).
    const idList = [...ids];
    const uncounted = idList.filter(
      (id) => freshCachedMetadata(id)?.concurrentViewers == null,
    );
    const counted = idList.filter((id) => !uncounted.includes(id));
    const [forced, plain] = await Promise.all([
      uncounted.length > 0
        ? fetchVideosMetadata(uncounted, undefined, { bypassCache: true }).catch(
            () => [] as YouTubeVideoMetadata[],
          )
        : Promise.resolve([] as YouTubeVideoMetadata[]),
      counted.length > 0
        ? fetchVideosMetadata(counted).catch(() => [] as YouTubeVideoMetadata[])
        : Promise.resolve([] as YouTubeVideoMetadata[]),
    ]);
    const fresh = [...forced, ...plain];
    if (fresh.length === 0) return;
    setLiveMap((prev) => {
      // Deepest-audit fix (29 Nov 2026): return `prev` untouched
      // when no count actually moved. A fresh Map identity every
      // tick rebuilt cardDataByKey, changed renderItem's identity
      // and re-rendered every mounted cell mid-scroll.
      let changed = false;
      const next = new Map(prev);
      for (const m of fresh) {
        const old = next.get(m.youtubeVideoId) ?? feedMetaById.get(m.youtubeVideoId);
        if (old) {
          const viewCount = m.viewCount ?? old.viewCount;
          // SW v112 (#41/45b): a count refresh that returns no
          // concurrentViewers (a transient API shape) must never
          // patch a known count DOWN to null — the card would
          // drop to "Live now" until the next successful tick.
          const concurrentViewers = m.concurrentViewers ?? old.concurrentViewers;
          if (old.concurrentViewers !== concurrentViewers || old.viewCount !== viewCount) {
            changed = true;
            next.set(m.youtubeVideoId, { ...old, concurrentViewers, viewCount });
          }
        }
      }
      return changed ? next : prev;
    });
  }, []);

  useEffect(() => {
    void refreshLive(false);
  }, [refreshLive]);

  const liveMapRef = useRef(liveMap);
  liveMapRef.current = liveMap;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    // Counts move on mount too — not only on the tick — because a
    // reload otherwise shows the cached snapshot's count for a
    // full minute (Chat 2's reload test).
    if (liveMap.size > 0) void refreshLiveCounts();
  }, [liveMap.size, refreshLiveCounts]);
  const itemsWereEmptyRef = useRef(true);
  useEffect(() => {
    // …and again when the feed first lands (fix round 6.2, #5):
    // the mount refresh above can run before any live card is on
    // screen, and the sweep watched a fresh load sit on the stale
    // cached count for ~a minute until the first tick. Once the
    // items exist, the union refresh covers the cards actually
    // showing.
    if (items.length > 0 && itemsWereEmptyRef.current) {
      itemsWereEmptyRef.current = false;
      void refreshLiveCounts();
    }
    if (items.length === 0) itemsWereEmptyRef.current = true;
  }, [items.length, refreshLiveCounts]);
  useEffect(() => {
    let ticks = 0;
    const t = setInterval(() => {
      ticks++;
      void refreshLiveCounts();
      // Full rediscovery (search.list) only every 10th tick — its
      // cache already bounds it to one real call per 10 minutes.
      if (ticks % 10 === 0) void refreshLive(false);
    }, 30_000);
    return () => clearInterval(t);
  }, [refreshLiveCounts, refreshLive]);

  // NOW PLAYING Samagam session, if one is really running right now:
  // derived from the real sessions table + server clock (the same
  // state machine the Sessions screens use), re-checked every 60s.
  // Drives only the Sessions entry row below (its subtitle + where it
  // leads) — no fabricated indicator: when nothing is playing, the
  // row keeps its plain "watch together" form and leads to the list.
  const [liveSession, setLiveSession] = useState<{
    id: string;
    title: string;
    thumbnailUrl: string | null;
    /** SW v114: paint-time revalidation inputs (see deriveInputsLiveNow). */
    derive?: SessionDeriveInputs;
  } | null>(null);
  // EVERY now-playing session gets its own Home card (fault fix,
  // 29 Nov 2026): the old single-slot `find()` meant a second live
  // session NEVER appeared — the admin's Go LIVE for "Mann Meh Baso"
  // was invisible because an earlier test session held the one slot.
  // liveSession above stays = the most recent, for the Sessions row.
  const [liveSessions, setLiveSessions] = useState<
    {
      id: string;
      title: string;
      thumbnailUrl: string | null;
      channelTitle: string | null;
      channelId: string | null;
      /** The presenting admin's user id (admin-presented sessions
       *  only, for the DP lookup below); null otherwise. */
      createdBy: string | null;
      startAtMs: number;
      /** SW v114: paint-time revalidation inputs (see deriveInputsLiveNow). */
      derive?: SessionDeriveInputs;
    }[]
  >([]);
  const sessionsCheckRef = useRef<(() => Promise<void>) | null>(null);
  // SW v129: the rows from the last sessions FETCH, kept so the
  // 30 s local tick can re-derive the projections below as the
  // clock advances — without re-fetching (see the sessions
  // effect). Null until the first fetch lands.
  const sessionsRowsRef = useRef<SessionWithVideo[] | null>(null);

  // The NEXT upcoming session, derived in the same 60s check: Home
  // shows it as a normal feed card with an UPCOMING chip and the real
  // scheduled start in its meta line (user order, 28 Nov 2026 — the
  // sangat should SEE the session coming, with its full title, and
  // when the time comes the same check flips it to NOW PLAYING).
  const [upcomingSession, setUpcomingSession] = useState<{
    id: string;
    title: string;
    thumbnailUrl: string | null;
    startAtMs: number;
    channelTitle: string | null;
    channelId: string | null;
    createdBy: string | null;
  } | null>(null);

  // EVERY session (live / upcoming / completed) for the Sessions
  // chip view + the feed dedupe: built by the same 30s/realtime
  // check that fills liveSessions/upcomingSession above, from the
  // same listSessionsWithVideos rows — one fetch, three projections.
  const [allSessions, setAllSessions] = useState<{
    live: HomeSessionEntry[];
    upcoming: HomeSessionEntry[];
    completed: HomeSessionEntry[];
  }>({ live: [], upcoming: [], completed: [] });

  // Admin-presenter avatars for the session cards are fetched by
  // the single presenterAvatars block above sessionCardsData below
  // (kept once in the v97+v98 merge — the v98 effect, whose per-id
  // fetches cannot be stranded by the 30 s sessions re-check).

  useEffect(() => {
    if (!isSupabaseConfigured) return;
    let active = true;
    void (async () => {
      try {
        const raw = await AsyncStorage.getItem('haftawari.homeUpcomingSession.v1');
        if (!raw || !active) return;
        const stored = JSON.parse(raw) as {
          id: string;
          title: string;
          thumbnailUrl: string | null;
          startAtMs: number;
          channelTitle?: string | null;
          channelId?: string | null;
          createdBy?: string | null;
        };
        // Only a card whose start is still ahead (or just passed)
        // may paint from storage; the live check below replaces it
        // with the truth either way. Stored values from before the
        // channel fields existed normalise to null (official
        // fallback in the card builder).
        if (stored.startAtMs > Date.now() - 60 * 60 * 1000) {
          setUpcomingSession({
            id: stored.id,
            title: stored.title,
            thumbnailUrl: stored.thumbnailUrl,
            startAtMs: stored.startAtMs,
            channelTitle: stored.channelTitle ?? null,
            channelId: stored.channelId ?? null,
            createdBy: stored.createdBy ?? null,
          });
        }
      } catch {
        // Storage is a paint accelerator, never a dependency.
      }
    })();
    // SW v112 (#1): seed the NOW PLAYING hero from the persisted
    // live projection (written by check() above), exactly as the
    // upcoming card is seeded — an entry paints only while its
    // stored window still covers now (startAtMs <= now <
    // endAtMs), and only into still-empty state, so a check()
    // that already landed is never overwritten by the seed.
    void (async () => {
      try {
        const raw = await AsyncStorage.getItem('haftawari.homeLiveSessions.v1');
        if (!raw || !active) return;
        const stored = JSON.parse(raw) as HomeSessionEntry[];
        if (!Array.isArray(stored)) return;
        const now = Date.now();
        // SW v114: a seeded entry must RE-derive its status at
        // seed time — an entry whose payload no longer derives
        // 'now_playing' never seeds the hero at all. The old
        // window check (persisted endAtMs + device clock) is kept
        // only for payload-less entries written by older builds.
        const live = stored.filter((e) => {
          if (!e) return false;
          if (e.derive) return deriveInputsLiveNow(e.derive);
          return e.startAtMs <= now && now < e.endAtMs;
        });
        if (live.length === 0) return;
        setLiveSessions((prev) =>
          prev.length > 0
            ? prev
            : live.map((e) => ({
                id: e.id,
                title: e.title,
                thumbnailUrl: e.thumbnailUrl,
                channelTitle: e.channelTitle,
                channelId: e.channelId,
                createdBy: e.createdBy,
                startAtMs: e.startAtMs,
                derive: e.derive,
              })),
        );
        setLiveSession((prev) =>
          prev ?? {
            id: live[0].id,
            title: live[0].title,
            thumbnailUrl: live[0].thumbnailUrl,
            derive: live[0].derive,
          },
        );
        setAllSessions((prev) =>
          prev.live.length > 0 ? prev : { ...prev, live },
        );
      } catch {
        // Storage is a paint accelerator, never a dependency.
      }
    })();
    // SW v129 (egress cut 2): the projection is split from the
    // fetch. check() = sync clock + fetch + project; the 30 s
    // timer below only RE-PROJECTS the rows already in hand
    // against the advancing clock (zero network) — a scheduled
    // session still flips to NOW PLAYING on the same ≤30 s
    // cadence as the old poll, because the flip is a pure
    // derivation from scheduled_start_at + the server clock,
    // never new data.
    const project = (rows: SessionWithVideo[]) => {
      try {
        const nowMs = serverClock.nowMs();
        // One derivation per row: the filters below and the
        // Sessions-view projection at the end of this check all
        // read the same derived status (identical state-machine
        // inputs everywhere).
        const withStatus = rows.map((row) => ({
          row,
          status: deriveStatus({
            storedStatus: row.session.status,
            scheduledStartAt: row.session.scheduled_start_at,
            scheduledEndAt: row.session.scheduled_end_at,
            durationSeconds: row.video?.duration_seconds ?? null,
            nowMs,
          }),
        }));
        const playingRows = withStatus
          .filter((x) => x.status === 'now_playing')
          .map((x) => x.row)
          // Most recently started first — the newest Go LIVE leads.
          .sort((a, b) =>
            b.session.scheduled_start_at.localeCompare(a.session.scheduled_start_at),
          );
        const playing = playingRows[0];
        setLiveSessions(
          playingRows.map((row) => ({
            id: row.session.id,
            title: row.session.title ?? row.video?.title ?? 'Samagam',
            thumbnailUrl: listThumbnailUrl(
              row.video?.youtube_video_id ?? null,
              row.video?.thumbnail_url ?? null,
            ),
            channelTitle: row.session.channel_title ?? row.video?.channel_title ?? null,
            channelId: row.session.channel_id ?? row.video?.channel_id ?? null,
            createdBy: row.session.created_by ?? row.video?.created_by ?? null,
            startAtMs: Date.parse(row.session.scheduled_start_at),
            derive: {
              storedStatus: row.session.status,
              scheduledStartAt: row.session.scheduled_start_at,
              scheduledEndAt: row.session.scheduled_end_at,
              durationSeconds: row.video?.duration_seconds ?? null,
            },
          })),
        );
        setLiveSession(
          playing
            ? {
                id: playing.session.id,
                title: playing.session.title ?? playing.video?.title ?? 'Samagam',
                thumbnailUrl: listThumbnailUrl(
                  playing.video?.youtube_video_id ?? null,
                  playing.video?.thumbnail_url ?? null,
                ),
                derive: {
                  storedStatus: playing.session.status,
                  scheduledStartAt: playing.session.scheduled_start_at,
                  scheduledEndAt: playing.session.scheduled_end_at,
                  durationSeconds: playing.video?.duration_seconds ?? null,
                },
              }
            : null,
        );
        const upcomingRows = withStatus
          .filter((x) => x.status === 'upcoming')
          .map((x) => x.row)
          .sort((a, b) => a.session.scheduled_start_at.localeCompare(b.session.scheduled_start_at));
        const next = upcomingRows[0];
        const nextValue = next
          ? {
              id: next.session.id,
              title: next.session.title ?? next.video?.title ?? 'Samagam',
              thumbnailUrl: listThumbnailUrl(
                next.video?.youtube_video_id ?? null,
                next.video?.thumbnail_url ?? null,
              ),
              startAtMs: Date.parse(next.session.scheduled_start_at),
              // The upcoming card presents under the session's own
              // channel (APK v3 item 8/10) — same fields as the live
              // session cards, not always the official channel.
              channelTitle: next.session.channel_title ?? next.video?.channel_title ?? null,
              channelId: next.session.channel_id ?? next.video?.channel_id ?? null,
              createdBy: next.session.created_by ?? next.video?.created_by ?? null,
            }
          : null;
        setUpcomingSession(nextValue);
        // Persist the card (fix round 6, R5-4): the Upcoming card
        // "came and went" between loads because it waited on this
        // fetch every time. The last known card is stored and
        // painted instantly on the next mount; this check remains
        // the truth that replaces or clears it.
        if (nextValue) {
          AsyncStorage.setItem('haftawari.homeUpcomingSession.v1', JSON.stringify(nextValue)).catch(
            () => undefined,
          );
        } else {
          AsyncStorage.removeItem('haftawari.homeUpcomingSession.v1').catch(() => undefined);
        }
        // The Sessions chip view + feed-dedupe projection: every
        // non-cancelled session as a card-ready entry. Ordering
        // mirrors the Sessions list screen: live newest-started
        // first (like the header cards above), upcoming soonest
        // first, completed most recent first — with completed
        // repeats of the same recording collapsed to their earliest
        // run (Sessions list fault 30: repeated test sessions filled
        // the history with identical rows).
        const toEntry = (
          row: (typeof rows)[number],
          status: HomeSessionEntry['status'],
        ): HomeSessionEntry => {
          const startAtMs = Date.parse(row.session.scheduled_start_at);
          const durationSeconds = row.video?.duration_seconds ?? null;
          // Catalogue #9 (SW v111): the entry's end is the state
          // machine's EFFECTIVE end (min(window, start+duration),
          // hosted control shift included) — the same instant the
          // status flipped — and a completed entry inside the
          // 30-minute window is flagged justEnded for its section.
          const control = sessionControlOf(row.session);
          const endAtMs = deriveEffectiveEndMs({
            scheduledStartAt: row.session.scheduled_start_at,
            scheduledEndAt: row.session.scheduled_end_at,
            durationSeconds,
            nowMs,
            control,
          });
          return {
            id: row.session.id,
            status,
            title: row.session.title ?? row.video?.title ?? 'Samagam',
            thumbnailUrl: listThumbnailUrl(
              row.video?.youtube_video_id ?? null,
              row.video?.thumbnail_url ?? null,
            ),
            channelTitle: row.session.channel_title ?? row.video?.channel_title ?? null,
            channelId: row.session.channel_id ?? row.video?.channel_id ?? null,
            createdBy: row.session.created_by ?? row.video?.created_by ?? null,
            startAtMs,
            endAtMs,
            videoRowId: row.video?.id ?? row.session.video_id ?? null,
            youtubeVideoId: row.video?.youtube_video_id ?? null,
            durationSeconds,
            justEnded:
              status === 'completed' &&
              isJustEnded({
                storedStatus: row.session.status,
                scheduledStartAt: row.session.scheduled_start_at,
                scheduledEndAt: row.session.scheduled_end_at,
                durationSeconds,
                nowMs,
                control,
              }),
            // SW v114: the derivation inputs ride the entry (and
            // its persisted copy) so any later paint can re-derive
            // instead of trusting this moment's status.
            derive: {
              storedStatus: row.session.status,
              scheduledStartAt: row.session.scheduled_start_at,
              scheduledEndAt: row.session.scheduled_end_at,
              durationSeconds,
            },
          };
        };
        const liveEntries = withStatus
          .filter((x) => x.status === 'now_playing')
          .map((x) => toEntry(x.row, 'now_playing'))
          .sort((a, b) => b.startAtMs - a.startAtMs);
        const upcomingEntries = withStatus
          .filter((x) => x.status === 'upcoming')
          .map((x) => toEntry(x.row, 'upcoming'))
          .sort((a, b) => a.startAtMs - b.startAtMs);
        const completedAsc = withStatus
          .filter((x) => x.status === 'completed')
          .map((x) => toEntry(x.row, 'completed'))
          .sort((a, b) => a.startAtMs - b.startAtMs);
        const seenCompletedVideos = new Set<string>();
        const completedEntries = completedAsc
          .filter((e) => {
            if (!e.videoRowId) return true;
            if (seenCompletedVideos.has(e.videoRowId)) return false;
            seenCompletedVideos.add(e.videoRowId);
            return true;
          })
          .sort((a, b) => b.startAtMs - a.startAtMs);
        setAllSessions({
          live: liveEntries,
          upcoming: upcomingEntries,
          completed: completedEntries,
        });
        // SW v112 (#1): persist the LIVE projection the same way
        // the upcoming card is persisted above. The NOW PLAYING
        // hero had NO paint source of its own — on a Back-return
        // the re-mounted screen painted the strip (which always
        // renders) while the hero waited on this network check,
        // and the TV Test re-check found it simply absent. The
        // stored entries carry their effective end, so the mount
        // seed below can paint only while the window still covers
        // now; this check remains the truth that replaces or
        // clears the seed.
        if (liveEntries.length > 0) {
          AsyncStorage.setItem(
            'haftawari.homeLiveSessions.v1',
            JSON.stringify(liveEntries),
          ).catch(() => undefined);
        } else {
          AsyncStorage.removeItem('haftawari.homeLiveSessions.v1').catch(() => undefined);
        }
      } catch {
        // Sessions presence on Home is an entry-point nicety; a failed
        // projection must never break the feed — the row just stays plain.
      }
    };
    const check = async () => {
      try {
        await serverClock.sync();
        const rows = await listSessionsWithVideos();
        if (!active) return;
        sessionsRowsRef.current = rows;
        project(rows);
      } catch {
        // Same contract as the projection: a failed check leaves
        // the last good projection in place.
      }
    };
    sessionsCheckRef.current = check;
    void check();
    // INSTANT session updates (user, 28 Nov 2026): the moment an
    // admin schedules / edits / cancels a session, Home must show
    // it — no reload. The sessions table is in the realtime
    // publication (migration 0001), so any change re-runs the check
    // immediately; the 30 s tick below is the insurance layer in
    // case the socket drops (research: flips are derived locally
    // from starts_at, so the NOW PLAYING flip lands on the tick
    // even if Realtime is down — SW v129: the tick re-derives
    // locally and fetches nothing).
    // The topic MUST be unique per subscription instance:
    // channel(topic) returns the existing channel for a repeated
    // topic, and .on() then throws after subscribe() — that exact
    // throw crashed Home on return visits (the P10 lesson in
    // sessionService, re-learned 28 Nov 2026). try/catch as well:
    // a realtime failure must degrade to the local tick, never to
    // an error screen.
    let channel: ReturnType<NonNullable<typeof supabase>['channel']> | null = null;
    try {
      channel =
        supabase
          ?.channel(uniqueTopic('home-sessions-watch'))
          .on('postgres_changes', { event: '*', schema: 'public', table: 'sessions' }, () => {
            // SW v151 (egress fix 4): realtime is the instant-
            // update path — it invalidates the list memo before
            // the re-check, exactly as it bypassed nothing before.
            invalidateSessionsListCache();
            void check();
          })
          .subscribe() ?? null;
    } catch {
      channel = null;
    }
    // SW v129: NO network poll. The pre-v129 sweep re-fetched
    // the whole sessions list every 30 s — at the old payload
    // size ≈166 MB/hour of egress per idle Home tab. Fresh DATA
    // now arrives only via the realtime subscription above and
    // the focus re-check below; this timer merely re-derives
    // the projections from the rows already fetched (a clock
    // flip needs no data) and re-syncs the server clock every
    // tenth tick (~5 min, a few hundred bytes) so a long-idle
    // screen's offset never drifts stale.
    let tickCount = 0;
    const timer = setInterval(() => {
      tickCount += 1;
      if (tickCount % 10 === 0) void serverClock.sync();
      const rows = sessionsRowsRef.current;
      if (rows) project(rows);
    }, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
      if (channel && supabase) void supabase.removeChannel(channel);
    };
  }, []);

  // Returning to Home re-checks the sessions immediately (fault
  // fix, 29 Nov 2026): a backgrounded PWA throttles the local
  // tick and can drop the realtime socket, so without a focus
  // check a fresh Go LIVE could stay invisible long after it started.
  // SW v112 (#41/45a): the LIVE COUNTS now refresh on focus too —
  // they previously refreshed only on cold mount and the 30 s
  // tick, so a Back-return (exactly the TV Test flow) could sit
  // on stale or dropped counts indefinitely; the re-check watched
  // a cached Home return drop BOTH live cards to bare "Live now".
  // The counts pass runs immediately (the map's known ids), then
  // discovery re-runs and a second counts pass lands on its fresh
  // ids — the same chain the mount path runs.
  useFocusEffect(
    useCallback(() => {
      // SW v151 (egress fix 4): the focus re-check exists to
      // catch what a throttled background missed — it too
      // invalidates the list memo before re-reading.
      invalidateSessionsListCache();
      void sessionsCheckRef.current?.();
      void refreshLiveCounts();
      void refreshLive(false).then(() => refreshLiveCounts());
      // SW v136: the channel panel revalidates on focus too —
      // an admin's channel add/remove must land here without an
      // app restart (the APK↔PWA parity fix; see channelsService).
      void revalidateActiveChannels();
    }, [refreshLiveCounts, refreshLive]),
  );

  // (Re)build the pager for the current chip + channel set and load
  // its first batch. The pager itself degrades per source (a failed
  // channel or the catalogue never walls the feed), so a throw here
  // is only a last-resort guard.
  const startFeed = useCallback(async () => {
    const generation = ++generationRef.current;
    loadingRef.current = true;
    // The Sessions chip is a VIEW, not a feed filter (user order,
    // 30 Nov 2026): no pager is built for it and the feed items are
    // left untouched — the render branch below the chips swaps the
    // feed list for the sessions view. The generation bump above
    // still invalidates any in-flight pager's late page.
    if (selectedChip === SESSIONS_CHIP) {
      pagerRef.current = null;
      loadingRef.current = false;
      setLoading(false);
      setRefreshing(false);
      return;
    }
    await hydrateChipCacheFromStore();
    if (generationRef.current !== generation) return;
    // keepPreviousData (blueprint round 2, fault 1/N2): a chip
    // visited before renders its cached items INSTANTLY and
    // revalidates in the background; a new chip keeps the current
    // list visible until its first page lands (the render gate
    // shows the skeleton only when there are zero items). The
    // full-screen loader on every chip tap is gone.
    const cached = chipCacheRef.current.get(selectedChip);
    if (cached) {
      setItems(cached.items);
      setExhausted(cached.exhausted);
      setEndReached(cached.exhausted);
      setLoading(false);
    } else {
      // Chip discipline (fix round 5, #9): a chip with no cache
      // must show its OWN loading state — never the previous chip's
      // items under this chip's name. "Sakhi" appeared to show the
      // full unfiltered feed because the All items stayed on screen
      // while Sakhi's first page loaded.
      // Fix round 6 (#9): the loading flag must go UP here too —
      // round 5 cleared the items but left `loading` false, so the
      // render gate fell straight through to the "Nothing in this
      // filter yet" empty state and the app told the user, falsely
      // for 5–11 s, that no videos exist. Skeleton, not a lie.
      setItems([]);
      setExhausted(false);
      setEndReached(false);
      setLoading(true);
    }
    // Catalogue #8: reuse this chip's live pager when one exists.
    // Its cursors have already emitted exactly the items the chip
    // cache just painted — calling next() again here would REPLACE
    // that list with the pager's NEXT batch and re-open the scan
    // the user already waited for. With a live pager + cached items
    // the return is instant and fetch-free; onEndReached continues
    // the same pager when the user scrolls.
    const pagerKey = `${selectedChip}|${channels.map((c) => c.youtubeChannelId).join(',')}`;
    const livePager = pagerCacheRef.current.get(pagerKey);
    if (livePager && cached) {
      if (generationRef.current !== generation) return;
      pagerRef.current = livePager;
      loadingRef.current = false;
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const resolved = resolveChipFilter(selectedChip, channels);
    const pager = createHomeFeedPager({
      channels,
      filter: resolved,
    });
    pagerCacheRef.current.set(pagerKey, pager);
    pagerRef.current = pager;
    try {
      let first = await pager.next(PAGE_SIZE);
      // Sparse-topic hunt (fix round 5.1, chips): a topic's first
      // call can legitimately come back empty-handed while its
      // matches sit deeper in the uploads — the scan cursors keep
      // their place, so keep pulling (bounded) before settling
      // instead of flashing "No videos match" over a live hunt.
      let extraPulls = 0;
      // Catalogue #8: the extra pulls share a wall-clock budget —
      // five unbounded pulls behind a sparse topic's deep scan were
      // the other half of the ~40 s chip spinner. After ~9 s the
      // screen settles with what it has (the pager's cursors keep
      // their place; scrolling or re-tapping continues the hunt).
      const huntStartMs = Date.now();
      while (
        first.items.length === 0 &&
        !first.exhausted &&
        extraPulls < 5 &&
        Date.now() - huntStartMs < 9000
      ) {
        extraPulls++;
        const more = await pager.next(PAGE_SIZE);
        first = { items: more.items, exhausted: more.exhausted, endOfReachable: more.endOfReachable };
      }
      if (generationRef.current !== generation) return;
      const sortedFirst = sortFeedItems(first.items);
      writeChipCache(selectedChip, { items: sortedFirst, exhausted: first.exhausted });
      setItems(sortedFirst);
      setExhausted(first.exhausted);
      setEndReached(first.endOfReachable);
      setFeedFailed(false);
    } catch {
      if (generationRef.current !== generation) return;
      if (!cached) {
        setItems([]);
        setExhausted(true);
        setFeedFailed(true);
      }
    } finally {
      if (generationRef.current === generation) {
        loadingRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [channels, selectedChip]);

  useEffect(() => {
    // Wait for the channel registry before the first pager exists —
    // a catalogue-only first paint would reshuffle under the user
    // the moment the channels land.
    if (channelsLoading) return;
    // Deferred one tick so the initial load does not run (or set
    // state) synchronously inside the effect.
    const t = setTimeout(() => {
      void startFeed();
    }, 0);
    return () => clearTimeout(t);
  }, [channelsLoading, startFeed]);

  // Catalogue #5: load the Shorts shelf pool ONCE per screen life
  // (the fetch rides the shared uploads SWR cache the Shorts tab
  // also uses — no search.list, no new quota kind). Ordering is
  // ShortsScreen's unseen-first rule verbatim: unseen Shorts in
  // pool order first, watched appended least-recently-watched
  // first, judged by a snapshot taken before the fetch starts so
  // marks made while browsing never reshuffle the rail.
  useEffect(() => {
    if (shortsShelfAskedRef.current) return;
    shortsShelfAskedRef.current = true;
    let active = true;
    const snap = getWatchedShortsSnapshot();
    const orderUnseenFirst = (pool: ShortItem[]): ShortItem[] => {
      if (snap.size === 0) return pool;
      const unseen: ShortItem[] = [];
      const seen: ShortItem[] = [];
      for (const it of pool) (snap.has(it.meta.youtubeVideoId) ? seen : unseen).push(it);
      seen.sort(
        (a, b) => (snap.get(a.meta.youtubeVideoId) ?? 0) - (snap.get(b.meta.youtubeVideoId) ?? 0),
      );
      return [...unseen, ...seen];
    };
    void fetchShorts(30, (partial) => {
      if (active && partial.length > 0) setShortsShelf(orderUnseenFirst(partial));
    })
      .then((pool) => {
        if (active && pool.length > 0) setShortsShelf(orderUnseenFirst(pool));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!user) {
      // Reset in a timer callback (not synchronously in the effect).
      const t = setTimeout(() => setSavedIds(new Set()), 0);
      return () => clearTimeout(t);
    }
    let active = true;
    fetchSavedVideoIds(user.id)
      .then((ids) => {
        if (active) setSavedIds(ids);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [user]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    // A manual pull means "show me what's new" (audit P2, 28 Nov
    // 2026): drop the cached first pages first, so the rebuilt
    // pager fetches fresh uploads instead of re-serving the SWR
    // copy it already had (the gesture visibly changed nothing).
    void (async () => {
      const playlistIds = channels
        .map((c) => (c.youtubeChannelId ? uploadsPlaylistIdFor(c.youtubeChannelId) : null))
        .filter((x): x is string => !!x);
      await invalidateUploadsFirstPages(playlistIds).catch(() => undefined);
      // Catalogue #8: a manual refresh is the ONE place the chip's
      // cached pager (above) is dropped — otherwise the "refresh"
      // would re-serve the pager's continuation, not fresh pages.
      for (const key of [...pagerCacheRef.current.keys()]) {
        if (key.startsWith(`${selectedChip}|`)) pagerCacheRef.current.delete(key);
      }
      void refreshLive(true);
      await startFeed();
    })();
  }, [startFeed, channels, refreshLive, selectedChip]);

  // Web pull-to-refresh (gestures round): react-native-web's
  // RefreshControl is a no-op stub, so the FlatList's own
  // refreshing/onRefresh below can never fire in the PWA. This hook
  // restores the pull gesture on web (native keeps the real control).
  const ptr = useWebPullToRefresh({ onRefresh, refreshing });

  const onEndReached = useCallback(() => {
    if (loadingRef.current || exhausted || loading || items.length === 0) return;
    const pager = pagerRef.current;
    if (!pager) return;
    const generation = generationRef.current;
    loadingRef.current = true;
    setLoadingMore(true);
    pager
      .next(PAGE_SIZE)
      .then((page) => {
        if (generationRef.current !== generation) return;
        if (page.items.length > 0) {
          setItems((prev) => {
            // Whole-list sort on every append (N-5): the visible
            // order is a pure function of the gathered set, so it
            // cannot reshuffle between visits.
            const next = sortFeedItems([...prev, ...page.items]);
            writeChipCache(selectedChip, { items: next, exhausted: page.exhausted });
            return next;
          });
        }
        // End marker guarantee (fault 8): a page that adds nothing
        // IS the end, whatever the pager believes — the footer must
        // appear instead of the loading skeleton running forever.
        setExhausted(page.exhausted || page.items.length === 0);
        setEndReached(page.endOfReachable || page.items.length === 0);
      })
      .catch(() => undefined)
      .finally(() => {
        if (generationRef.current === generation) {
          loadingRef.current = false;
          setLoadingMore(false);
        }
      });
  }, [exhausted, loading, items.length, selectedChip]);

  // Chip taps: every chip — Live included — selects a real feed
  // filter and restarts the pager (effect above). The Live filter
  // shows every channel's currently-live broadcast (user order,
  // 27 Nov 2026: the Live chip is a feed, not a jump to Sessions).
  // The one exception is the Sessions chip (30 Nov 2026): it is a
  // view switch, and startFeed short-circuits it — no pager runs.
  // The loading flag flips in a timer callback, matching the
  // codebase's no-sync-setState-in-handler-adjacent pattern for
  // feed restarts.
  const handleSelectChip = useCallback(
    (chip: string) => {
      if (chip === selectedChip) return;
      // SW v143: a chip change always brings the header back — the
      // new filter starts from a clean top, header shown.
      setHeaderHiddenBoth(false);
      lastFeedYRef.current = 0;
      headerAccumRef.current = 0;
      // No setLoading(true) here anymore: startFeed's
      // keepPreviousData path decides what shows (cache / current
      // list / skeleton only when the screen is truly empty).
      setSelectedChip(chip);
    },
    [selectedChip, setHeaderHiddenBoth],
  );

  const avatarUrl = channel?.avatarUrl ?? null;

  // Per-channel avatars for upload cards (registry/DB values; the
  // official channel's fresh API avatar wins over its registry row).
  const avatarByChannelId = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const c of channels) map.set(c.youtubeChannelId, c.avatarUrl);
    if (channel?.avatarUrl) map.set(OFFICIAL_CHANNEL_ID, channel.avatarUrl);
    return map;
  }, [channels, channel]);

  // Session dedupe (user report, 30 Nov 2026: "I only went LIVE —
  // why is it also an upload?"): a video with a LIVE or UPCOMING
  // session is represented on Home ONLY by its session card (the
  // FlatList header on All/Live). The pager's own catalogue↔upload
  // dedupe cannot see sessions, so the session's own catalogue row
  // ALSO rendered as a plain video card directly under the NOW
  // PLAYING card (and an upload twin of the same video would too).
  // The suppression is derived at render from the sessions check's
  // live/upcoming entries — matched on BOTH the video row id and
  // the YouTube id — so it lands the moment a session goes live
  // and lifts the moment it completes (the completed presentation
  // is unchanged). It applies only on the chips where the session
  // cards actually render (All, Live): on topic/channel chips no
  // session card renders, so the plain card stays — a video is
  // never hidden entirely.
  const feedItems = useMemo(() => {
    if (selectedChip !== ALL_CHIP && selectedChip !== 'Live') return items;
    const rowIds = new Set<string>();
    const ytIds = new Set<string>();
    for (const e of [...allSessions.live, ...allSessions.upcoming]) {
      if (e.videoRowId) rowIds.add(e.videoRowId);
      if (e.youtubeVideoId) ytIds.add(e.youtubeVideoId);
    }
    if (rowIds.size === 0 && ytIds.size === 0) return items;
    return items.filter((item) =>
      item.kind === 'catalogue'
        ? !rowIds.has(item.video.id) &&
          !(item.video.youtube_video_id != null && ytIds.has(item.video.youtube_video_id))
        : !ytIds.has(item.meta.youtubeVideoId),
    );
  }, [items, selectedChip, allSessions]);

  // Stable per-card display data: one CardVideoData object per item,
  // rebuilt only when the feed, the avatars or the live map change —
  // never on a saved-state toggle. The live map feeds the QA 49
  // enrichment (LIVE badge + real watching count) for catalogue rows;
  // upload cards carry their own API live state via apiCardData.
  // Catalogue view-count backfill state (fault 5; the fetch effect
  // sits just below cardDataByKey): rows carry no statistics, so
  // their cards showed a bare date while upload cards showed
  // views. One batched videos.list call per 50 ids fills the real
  // counts; ids already fetched (or in flight) are never re-asked.
  const [statsMap, setStatsMap] = useState<Map<string, number>>(new Map());
  // Bounded (deepest-audit fix): this Set used to grow for the whole
  // screen life — every video ever scrolled past stayed in it. Sets
  // iterate in insertion order, so past the cap the OLDEST ids are
  // evicted; an evicted id may be re-asked once if it scrolls back,
  // which is one batched call, not a leak.
  const statsAskedRef = useRef(new Set<string>());
  const STATS_ASKED_CAP = 2000;
  // Funnel repaint tick (SW v112, #12) — see cardDataByKey below.
  const funnelTick = useMetadataRepaint();
  const cardDataByKey = useMemo(() => {
    const map = new Map<string, CardVideoData>();
    for (const item of feedItems) {
      map.set(
        item.key,
        item.kind === 'catalogue'
          ? supabaseCardData(
              item.video,
              avatarUrl,
              item.video.youtube_video_id ? (liveMap.get(item.video.youtube_video_id) ?? null) : null,
              item.video.youtube_video_id ? (statsMap.get(item.video.youtube_video_id) ?? null) : null,
            )
          : apiCardData(item.meta, avatarByChannelId.get(item.meta.channelId) ?? item.channel.avatarUrl, {
              viewCount: statsMap.get(item.meta.youtubeVideoId) ?? null,
              liveMeta: liveMap.get(item.meta.youtubeVideoId) ?? null,
            }),
      );
    }
    return map;
    // funnelTick (SW v112, #12): the card builders read the shared
    // metadata funnel at build time — when a fresher funnel figure
    // lands (this screen's own refresh or another surface's), the
    // tick bumps and every card repaints with the funnel's newest
    // figure, so no surface keeps painting its own vintage.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedItems, avatarUrl, avatarByChannelId, liveMap, statsMap, funnelTick]);

  // SW v112 (#12): keep the funnel fresh for the ids on screen —
  // a card whose funnel copy is past its TTL triggers the shared
  // deduped refresh here; the repaint lands via funnelTick above.
  // TTL-gated inside ensureMetadataFresh, so this costs nothing
  // while everything is fresh.
  useEffect(() => {
    const ids = new Set<string>();
    for (const item of feedItems) {
      const id =
        item.kind === 'catalogue' ? item.video.youtube_video_id : item.meta.youtubeVideoId;
      if (id) ids.add(id);
    }
    if (ids.size > 0) ensureMetadataFresh([...ids]);
  }, [feedItems]);

  // SW v112 (steer #26): the recordings' own YouTube view counts
  // for COMPLETED session cards — fetched once per recording id
  // (asked-set, like the stats backfill above) and rendered as
  // the card's own labelled second line, never merged with the
  // session's "N joined".
  const [sessionRecordingViews, setSessionRecordingViews] = useState<Map<string, number>>(
    new Map(),
  );
  const sessionViewsAskedRef = useRef(new Set<string>());
  useEffect(() => {
    if (!isYouTubeConfigured) return;
    const missing: string[] = [];
    for (const e of allSessions.completed) {
      const id = e.youtubeVideoId;
      if (id && !sessionViewsAskedRef.current.has(id)) {
        sessionViewsAskedRef.current.add(id);
        missing.push(id);
      }
    }
    if (missing.length === 0) return;
    let active = true;
    fetchVideosMetadata(missing)
      .then((metas) => {
        if (!active || metas.length === 0) return;
        setSessionRecordingViews((prev) => {
          const next = new Map(prev);
          for (const m of metas) {
            if (m.viewCount != null) next.set(m.youtubeVideoId, m.viewCount);
          }
          return next;
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [allSessions.completed]);

  useEffect(() => {
    if (!isYouTubeConfigured) return;
    const missing: string[] = [];
    for (const item of feedItems) {
      // Catalogue rows (no statistics of their own) AND upload
      // items whose metadata arrived without a view count (fix
      // round 5, #5 — some cards showed no count at all).
      const id =
        item.kind === 'catalogue'
          ? item.video.youtube_video_id
          : item.meta.viewCount == null
            ? item.meta.youtubeVideoId
            : null;
      if (id && !statsAskedRef.current.has(id)) {
        statsAskedRef.current.add(id);
        if (statsAskedRef.current.size > STATS_ASKED_CAP) {
          // Evict the oldest ~quarter so the cap is not re-hit on
          // every subsequent card.
          let evict = Math.floor(STATS_ASKED_CAP / 4);
          for (const oldest of statsAskedRef.current) {
            if (evict-- <= 0) break;
            statsAskedRef.current.delete(oldest);
          }
        }
        missing.push(id);
      }
    }
    if (missing.length === 0) return;
    let active = true;
    fetchVideosMetadata(missing)
      .then((metas) => {
        if (!active || metas.length === 0) return;
        setStatsMap((prev) => {
          const next = new Map(prev);
          for (const m of metas) {
            if (m.viewCount != null) next.set(m.youtubeVideoId, m.viewCount);
          }
          return next;
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [feedItems]);

  // Admin-presented session cards (viewer fix, 30 Nov 2026): the
  // card avatar is the presenting admin's in-app DP, resolved via
  // fetchPresenterProfile (the presenter_avatar RPC first — every
  // viewer once migrations 0018/0019 are applied; otherwise the
  // RLS-limited direct read, and a viewer who may not read it
  // gets the initial fallback — never a fake photo). The whole
  // profile is cached (item E): the card needs the built-in pick
  // (avatarId) as well as the photo — the pick is what renders
  // when one exists. Keyed by user id; a stored null means
  // "asked, nothing readable".
  const [presenterAvatars, setPresenterAvatars] = useState<Map<string, PresenterProfile | null>>(new Map());
  const presenterAskedRef = useRef(new Set<string>());
  useEffect(() => {
    const ids = new Set<string>();
    for (const s of liveSessions) {
      if (isAdminPresenter(s.channelId) && s.createdBy) ids.add(s.createdBy);
    }
    if (upcomingSession && isAdminPresenter(upcomingSession.channelId) && upcomingSession.createdBy) {
      ids.add(upcomingSession.createdBy);
    }
    // The Sessions view's cards (including completed admin-presented
    // sessions) resolve their DP through the same cache.
    for (const e of [...allSessions.live, ...allSessions.upcoming, ...allSessions.completed]) {
      if (isAdminPresenter(e.channelId) && e.createdBy) ids.add(e.createdBy);
    }
    for (const id of ids) {
      if (presenterAskedRef.current.has(id)) continue;
      presenterAskedRef.current.add(id);
      // No active-flag gate: the sessions check re-runs every
      // 30 s, and a dropped in-flight result would strand the
      // id in the asked set forever. The merge is a pure keyed
      // cache fill — a late landing is harmless.
      void fetchPresenterProfile(id).then((profile) => {
        setPresenterAvatars((prev) =>
          prev.has(id) ? prev : new Map(prev).set(id, profile ?? null),
        );
      });
    }
  }, [liveSessions, upcomingSession, allSessions]);

  // Presenter-logo fallback for channels OUTSIDE the panel
  // (presenter-DP fix, 30 Nov 2026): a fetch-and-add recording
  // keeps its OWN channel (BHSKhalsa, Maharaj Ji De Anmol Bachan),
  // which the panel map above never covers — its session cards
  // rendered the grey initial circle while the channel has a real
  // YouTube DP. Only ids the panel map lacks a logo for are asked,
  // through the same cached channels.list batch as the panel.
  const sessionPresenterChannelIds = useMemo(() => {
    const ids: string[] = [];
    const collect = (channelId: string | null | undefined) => {
      if (
        channelId &&
        !isAdminPresenter(channelId) &&
        channelId !== OFFICIAL_CHANNEL_ID &&
        !avatarByChannelId.get(channelId)
      ) {
        ids.push(channelId);
      }
    };
    for (const s of liveSessions) collect(s.channelId);
    collect(upcomingSession?.channelId);
    for (const e of [...allSessions.live, ...allSessions.upcoming, ...allSessions.completed]) {
      collect(e.channelId);
    }
    return ids;
  }, [liveSessions, upcomingSession, allSessions, avatarByChannelId]);
  const sessionChannelAvatars = useChannelAvatars(sessionPresenterChannelIds);

  // The NOW PLAYING sessions as NORMAL feed cards (user order,
  // 27 Nov 2026: on YouTube's home the live item is an ordinary big
  // card like every other card — no special banner). Rendered as
  // the FlatList header on the All and Live chips only, so they
  // scroll with the feed exactly like YouTube's live card. EVERY
  // live session gets a card (fault fix, 29 Nov 2026), and each
  // card names the session's OWN channel — the one the admin set,
  // or the recording's original channel — never a blanket official
  // label (channel option, user 29 Nov 2026).
  // SW v114 paint gate: the LIVE badge is painted from state
  // that can outlive the truth (the persisted seed, a check()
  // whose fetch failed and kept the previous state). Every paint
  // of "live" re-derives from the entry's own inputs against the
  // server clock — an entry that no longer derives 'now_playing'
  // paints nothing live, whatever state still holds it. Computed
  // per render (not memoised on the raw state) so the gate is
  // evaluated at the moment of paint.
  const liveSessionsPaint = liveSessions.filter((s) => deriveInputsLiveNow(s.derive));
  const liveSessionPaint =
    liveSession && deriveInputsLiveNow(liveSession.derive) ? liveSession : null;

  const sessionCardsData = useMemo<CardVideoData[]>(
    () =>
      liveSessionsPaint.map((s) => {
        // Admin presenter (presenter everywhere): the card names
        // the presenter and shows their real DP (fetched above via
        // fetchPresenterProfile) — never a channel's name or photo.
        const adminPresented = isAdminPresenter(s.channelId);
        return {
          key: `session-${s.id}`,
          title: s.title,
          thumbnailUrl: s.thumbnailUrl,
          durationSeconds: null,
          broadcastState: 'none',
          nowPlayingSession: true,
          // The card OBSERVES this session's real watching count for
          // its meta line (sessionId + real start for "Started … ago").
          sessionId: s.id,
          sessionStartAtMs: s.startAtMs,
          channelLine: adminPresented
            ? ADMIN_PRESENTER_TITLE
            : (s.channelTitle ?? channel?.title ?? 'Bhai Gursharan Singh Ji'),
          metaLine: 'Samagam Session',
          // Presenter avatar (viewer fix, 30 Nov 2026): the card
          // shows the PRESENTING identity's own picture — the
          // picked channel's logo from the panel map (registry ∪
          // DB rows, avatars filled by fetchActiveChannels), or
          // the admin's real DP for an admin-presented session.
          // The old build nulled the avatar for EVERY non-official
          // presenter, so a picked channel's logo never appeared
          // on the live card at all.
          channelAvatarUrl: adminPresented
            ? s.createdBy
              ? presenterAvatars.get(s.createdBy)?.avatarUrl ?? null
              : null
            : s.channelId && s.channelId !== OFFICIAL_CHANNEL_ID
              ? avatarByChannelId.get(s.channelId) ?? sessionChannelAvatars.get(s.channelId) ?? null
              : avatarUrl,
          // The presenter's built-in pick (item E) outranks the
          // photo on the card, exactly as in the header.
          channelAvatarBuiltInId: adminPresented && s.createdBy
            ? presenterAvatars.get(s.createdBy)?.avatarId ?? null
            : null,
          youtubeVideoId: null,
          channelId: s.channelId ?? channel?.channelId ?? OFFICIAL_CHANNEL_ID,
        };
      }),
    // The body maps liveSessionsPaint (the per-render paint
    // gate over liveSessions); funnelTick is a dependency so the
    // gate re-evaluates as fresh metadata lands (~30 s cadence
    // on an idle Home), not only when the sessions state is
    // replaced — a session that ends while a check() is failing
    // loses its LIVE badge at the next tick regardless.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [liveSessions, funnelTick, channel, avatarUrl, avatarByChannelId, presenterAvatars, sessionChannelAvatars],
  );

  // The NEXT upcoming session as a NORMAL feed card too (same user
  // order): full title + thumbnail, a neutral UPCOMING chip on the
  // thumbnail, and the real start in the meta line — "Starts Today ·
  // 7:00 PM". When the start time arrives, the 60s check above flips
  // this card to the NOW PLAYING one on its own.
  const upcomingCardData = useMemo<CardVideoData | null>(() => {
    if (!upcomingSession) return null;
    // Admin presenter (presenter everywhere): presenter label + the
    // presenter's real DP, exactly like the live session cards.
    const adminPresented = isAdminPresenter(upcomingSession.channelId);
    return {
      key: `session-upcoming-${upcomingSession.id}`,
      title: upcomingSession.title,
      thumbnailUrl: upcomingSession.thumbnailUrl,
      durationSeconds: null,
      broadcastState: 'none',
      upcomingSession: true,
      channelLine: adminPresented
        ? ADMIN_PRESENTER_TITLE
        : (upcomingSession.channelTitle ?? channel?.title ?? 'Bhai Gursharan Singh Ji'),
      metaLine: `Starts ${formatSessionStart(upcomingSession.startAtMs)}`,
      // Presenter avatar, same rule as the live cards (viewer
      // fix, 30 Nov 2026): the picked channel's own logo from
      // the panel map, or the admin's real DP — never the
      // official avatar standing in for another presenter, and
      // never a null the old build forced on every non-official
      // presenter.
      channelAvatarUrl: adminPresented
        ? upcomingSession.createdBy
          ? presenterAvatars.get(upcomingSession.createdBy)?.avatarUrl ?? null
          : null
        : upcomingSession.channelId && upcomingSession.channelId !== OFFICIAL_CHANNEL_ID
          ? avatarByChannelId.get(upcomingSession.channelId) ??
            sessionChannelAvatars.get(upcomingSession.channelId) ??
            null
          : avatarUrl,
      channelAvatarBuiltInId: adminPresented && upcomingSession.createdBy
        ? presenterAvatars.get(upcomingSession.createdBy)?.avatarId ?? null
        : null,
      youtubeVideoId: null,
      channelId: upcomingSession.channelId ?? channel?.channelId ?? OFFICIAL_CHANNEL_ID,
    };
  }, [upcomingSession, channel, avatarUrl, avatarByChannelId, presenterAvatars, sessionChannelAvatars]);

  // ── Sessions chip view ─────────────────────────────────────────
  // Completed-session join totals for the Sessions view, under the
  // Sessions list's honesty gate (APK v3 item 5): totals from the
  // 0017 definer RPC are TRUE totals shown to everyone; the
  // direct-read fallback shows only to the admin or a participant
  // of that session — never a partial roster count dressed as a
  // total. Fetched only while the Sessions chip is selected.
  const [sessionJoinTotals, setSessionJoinTotals] = useState<Map<string, number>>(new Map());
  const [sessionTotalsVerified, setSessionTotalsVerified] = useState(false);
  const [myJoinedSessionIds, setMyJoinedSessionIds] = useState<Set<string>>(new Set());
  const completedIdsKey = useMemo(
    () =>
      allSessions.completed
        .map((e) => e.id)
        .sort()
        .join(','),
    [allSessions.completed],
  );
  useEffect(() => {
    if (selectedChip !== SESSIONS_CHIP) return;
    const ids = completedIdsKey ? completedIdsKey.split(',') : [];
    let cancelled = false;
    void (async () => {
      if (ids.length === 0) {
        if (!cancelled) {
          setSessionJoinTotals(new Map());
          setSessionTotalsVerified(false);
          setMyJoinedSessionIds(new Set());
        }
        return;
      }
      const res = await getSessionJoinTotals(ids);
      if (cancelled) return;
      setSessionJoinTotals(res.totals);
      setSessionTotalsVerified(res.verified);
      if (res.verified || !user) {
        setMyJoinedSessionIds(new Set());
        return;
      }
      const mine = isAdmin ? new Set<string>(ids) : await getMyJoinedSessionIds(ids, user.id);
      if (cancelled) return;
      setMyJoinedSessionIds(mine);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedChip, completedIdsKey, user, isAdmin]);

  // The Sessions view's sections — NOW PLAYING / UPCOMING /
  // COMPLETED, the Sessions list's grouping and titles. Every entry
  // renders as the same FeedCard the header session cards use, with
  // the presenter resolved exactly as there (v97/v98): the picked
  // channel's own logo from the panel map, or the admin's real DP +
  // "Uploaded by Admin". Live entries observe their real watching
  // count through FeedCard's sessionId path; completed entries read
  // "Streamed … ago" (+ the joined total where this viewer may see
  // one, per the gate above).
  const sessionsSections = useMemo<
    {
      // Catalogue #9 (SW v111): 'just_ended' is a section-only
      // pseudo status (completed entries flagged justEnded) — the
      // entry's own status stays 'completed'.
      status: HomeSessionEntry['status'] | 'just_ended';
      title: string;
      data: { sessionId: string; card: CardVideoData }[];
    }[]
  >(() => {
    const buildCard = (e: HomeSessionEntry): CardVideoData => {
      const adminPresented = isAdminPresenter(e.channelId);
      const presenterAvatar = adminPresented
        ? e.createdBy
          ? presenterAvatars.get(e.createdBy)?.avatarUrl ?? null
          : null
        : e.channelId && e.channelId !== OFFICIAL_CHANNEL_ID
          ? avatarByChannelId.get(e.channelId) ?? sessionChannelAvatars.get(e.channelId) ?? null
          : avatarUrl;
      // The presenter's built-in pick (item E) outranks the photo,
      // exactly as on the header session cards above.
      const presenterBuiltInId =
        adminPresented && e.createdBy
          ? presenterAvatars.get(e.createdBy)?.avatarId ?? null
          : null;
      const presenterLine = adminPresented
        ? ADMIN_PRESENTER_TITLE
        : (e.channelTitle ?? channel?.title ?? 'Bhai Gursharan Singh Ji');
      const resolvedChannelId = e.channelId ?? channel?.channelId ?? OFFICIAL_CHANNEL_ID;
      if (e.status === 'now_playing') {
        return {
          key: `session-${e.id}`,
          title: e.title,
          thumbnailUrl: e.thumbnailUrl,
          durationSeconds: null,
          broadcastState: 'none',
          nowPlayingSession: true,
          sessionId: e.id,
          sessionStartAtMs: e.startAtMs,
          channelLine: presenterLine,
          metaLine: 'Samagam Session',
          channelAvatarUrl: presenterAvatar,
          channelAvatarBuiltInId: presenterBuiltInId,
          youtubeVideoId: null,
          channelId: resolvedChannelId,
        };
      }
      if (e.status === 'upcoming') {
        return {
          key: `session-upcoming-${e.id}`,
          title: e.title,
          thumbnailUrl: e.thumbnailUrl,
          durationSeconds: null,
          broadcastState: 'none',
          upcomingSession: true,
          channelLine: presenterLine,
          metaLine: `Starts ${formatSessionStart(e.startAtMs)}`,
          channelAvatarUrl: presenterAvatar,
          channelAvatarBuiltInId: presenterBuiltInId,
          youtubeVideoId: null,
          channelId: resolvedChannelId,
        };
      }
      const joined =
        sessionTotalsVerified || isAdmin || myJoinedSessionIds.has(e.id)
          ? (sessionJoinTotals.get(e.id) ?? null)
          : null;
      const streamed = formatStreamedAgo(new Date(e.endAtMs).toISOString(), serverClock.nowMs());
      // Catalogue #9: a just-ended entry's meta line LEADS with
      // "Just ended" — the Home Sessions strip must not read as a
      // plain streamed count minutes after the session was live.
      const completedLine = e.justEnded ? `Just ended · ${streamed}` : streamed;
      // Steer #26 (SW v112): the recording's own YouTube views as
      // a separate labelled line — alongside "N joined", never
      // merged into it; absent when the count is unavailable.
      const recordingViews = e.youtubeVideoId
        ? (sessionRecordingViews.get(e.youtubeVideoId) ?? null)
        : null;
      return {
        key: `session-completed-${e.id}`,
        title: e.title,
        thumbnailUrl: e.thumbnailUrl,
        durationSeconds: e.durationSeconds,
        broadcastState: 'none',
        channelLine: presenterLine,
        metaLine: joined != null ? `${completedLine} · ${joined} joined` : completedLine,
        subMetaLine:
          recordingViews != null ? `▷ ${formatCount(recordingViews)} views on YouTube` : null,
        channelAvatarUrl: presenterAvatar,
        channelAvatarBuiltInId: presenterBuiltInId,
        youtubeVideoId: null,
        channelId: resolvedChannelId,
      };
    };
    const toSection = (
      status: HomeSessionEntry['status'] | 'just_ended',
      title: string,
      entries: HomeSessionEntry[],
    ) => ({
      status,
      title,
      data: entries.map((e) => ({ sessionId: e.id, card: buildCard(e) })),
    });
    // Catalogue #9: just-ended completed entries get their own
    // section (with its real count in the section header) between
    // NOW PLAYING and UPCOMING, and leave COMPLETED — the strip no
    // longer flips silently from "NOW PLAYING, watching" to a plain
    // COMPLETED count. The section exists only while it has rows.
    const justEndedEntries = allSessions.completed.filter((e) => e.justEnded);
    const completedEntries = allSessions.completed.filter((e) => !e.justEnded);
    return [
      // SW v114 paint gate: the NOW PLAYING section re-derives
      // each entry at build time — a seeded entry whose window
      // has passed never renders as live here either.
      toSection(
        'now_playing',
        'NOW PLAYING',
        allSessions.live.filter((e) => deriveInputsLiveNow(e.derive)),
      ),
      ...(justEndedEntries.length > 0
        ? [toSection('just_ended', 'JUST ENDED', justEndedEntries)]
        : []),
      toSection('upcoming', 'UPCOMING', allSessions.upcoming),
      toSection('completed', 'COMPLETED', completedEntries),
    ];
  }, [
    allSessions,
    presenterAvatars,
    avatarByChannelId,
    sessionChannelAvatars,
    avatarUrl,
    channel,
    sessionJoinTotals,
    sessionTotalsVerified,
    myJoinedSessionIds,
    isAdmin,
    sessionRecordingViews,
  ]);

  const sessionsEmpty =
    allSessions.live.length === 0 &&
    allSessions.upcoming.length === 0 &&
    allSessions.completed.length === 0;

  // The per-section empty line, shared by both Sessions lists.
  const sessionEmptyLine = (status: HomeSessionEntry['status'] | 'just_ended'): string =>
    status === 'now_playing'
      ? 'No samagam is playing right now.'
      : status === 'upcoming'
        ? 'No samagam is scheduled right now — new sessions appear here when they are announced.'
        : status === 'just_ended'
          ? 'No samagam has just ended.'
          : 'No finished samagams yet.';

  // One session card, shared by the phone SectionList and the
  // wide grid below — the wrappers differ, the card never does.
  const renderSessionCard = useCallback(
    (entry: { sessionId: string; card: CardVideoData }) => (
      <FeedCard
        data={entry.card}
        ambient
        presenceKeyHint={presenceKeyHint}
        onPress={() => navigation.navigate('SessionWatch', { sessionId: entry.sessionId })}
        onChannelPress={() => {
          // Admin-presented sessions have no channel page.
          if (isAdminPresenter(entry.card.channelId)) return;
          navigation.navigate('Channel', { channelId: entry.card.channelId });
        }}
      />
    ),
    [navigation, presenceKeyHint],
  );

  // SW v109 (#10): on wide screens the Sessions list renders as a
  // GRID, not one full-width card per screen. The SectionList
  // below is single-column by construction — v107 capped its
  // cards at 1060 centred, which fixed the giant-card fault but
  // still showed ONE ~1060×590 card per TV screen with the title
  // below the fold. For columns > 1 the sections are flattened
  // into rows (header / a row of up to `columns` cards / the
  // section's empty line) and rendered by a plain FlatList whose
  // card rows reuse the feed grid's cell contract (flexBasis /
  // maxWidth percentages, never bare flex:1). Phone (1 column)
  // keeps the SectionList exactly as before.
  type SessionRow =
    | { kind: 'header'; key: string; status: HomeSessionEntry['status'] | 'just_ended'; title: string; count: number }
    | { kind: 'cards'; key: string; cards: { sessionId: string; card: CardVideoData }[] }
    | { kind: 'empty'; key: string; status: HomeSessionEntry['status'] | 'just_ended' };
  const sessionRows = useMemo<SessionRow[]>(() => {
    if (columns <= 1) return [];
    const rows: SessionRow[] = [];
    for (const section of sessionsSections) {
      rows.push({
        kind: 'header',
        key: `sh-${section.status}`,
        status: section.status,
        title: section.title,
        count: section.data.length,
      });
      if (section.data.length === 0) {
        rows.push({ kind: 'empty', key: `se-${section.status}`, status: section.status });
        continue;
      }
      for (let i = 0; i < section.data.length; i += columns) {
        const chunk = section.data.slice(i, i + columns);
        rows.push({
          kind: 'cards',
          key: `sc-${section.status}-${chunk[0].card.key}`,
          cards: chunk,
        });
      }
    }
    return rows;
  }, [sessionsSections, columns]);

  // Catalogue #11 (SW v111): returning from SessionWatch left the
  // Home Sessions list scrolled mid-section with the UPCOMING
  // heading sliced in half — the stored offset survived, but the
  // layout above it did not (the live section mounts/unmounts as
  // sessions flip, shifting every section boundary). On focus
  // return, once layout has had a moment to settle, the Sessions
  // list is re-anchored to its top — a clean section boundary —
  // instead of restoring an offset that no longer aligns. Phone
  // behaviour is the same clean landing; the feed list is untouched.
  const sessionsSectionListRef = useRef<SectionList<{ sessionId: string; card: CardVideoData }, (typeof sessionsSections)[number]> | null>(null);
  const sessionsGridListRef = useRef<FlatList<SessionRow> | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (selectedChip !== SESSIONS_CHIP) return;
      const t = setTimeout(() => {
        try {
          sessionsSectionListRef.current?.scrollToLocation({
            sectionIndex: 0,
            itemIndex: 0,
            viewOffset: 0,
            animated: false,
          });
        } catch {
          // An empty first section can refuse the location; the
          // onScrollToIndexFailed handler below covers that path.
        }
        try {
          sessionsGridListRef.current?.scrollToOffset({ offset: 0, animated: false });
        } catch {
          // Grid not mounted (phone layout) — nothing to anchor.
        }
      }, 350);
      return () => clearTimeout(t);
    }, [selectedChip]),
  );

  // Mirror of savedIds for the stable toggle handler below.
  const savedIdsRef = useRef(savedIds);
  useEffect(() => {
    savedIdsRef.current = savedIds;
  }, [savedIds]);

  const handlePressItem = useCallback(
    (item: HomeFeedItem) => {
      // Catalogue rows open via their row id (history/saves need it);
      // uploads that matched a catalogue row never reach the feed as
      // uploads (the pager dedupes them), so an upload here opens via
      // the same API-video watch path Channel/Search use. Both go
      // through the dock-aware helper (Experiment B, SW v112): when
      // the tapped card IS the video docked in the mini, the tap
      // expands the mini instead of opening a second player.
      openVideoWithDockAwareness(
        navigation.navigate as unknown as (route: string, params?: Record<string, unknown>) => void,
        item.kind === 'catalogue'
          ? { videoRowId: item.video.id, youtubeVideoId: item.video.youtube_video_id }
          : { youtubeVideoId: item.meta.youtubeVideoId },
      );
    },
    [navigation],
  );

  // Share goes through the shared share util (QA 30): Web Share API
  // with a clipboard fallback, and the outcome is surfaced as a toast
  // so the tap never feels dead.
  const handleShareItem = useCallback(
    (item: HomeFeedItem) => {
      const title = item.kind === 'catalogue' ? item.video.title : item.meta.title;
      void shareContent(title, watchShareUrl({ videoRowId: item.kind === 'catalogue' ? item.video.id : null, youtubeVideoId: feedItemYoutubeId(item) })).then(
        (outcome) => {
          const feedback = shareFeedback(outcome);
          if (feedback) showToast(feedback);
        },
      );
    },
    [showToast],
  );

  const handleChannelPressItem = useCallback(
    (item: HomeFeedItem) => {
      // Admin-presented recordings (APK v3 item 10) have no channel
      // page — the channel tap is a no-op for them.
      if (item.kind === 'catalogue' && isAdminPresenter(item.video.channel_id)) return;
      navigation.navigate('Channel', {
        channelId:
          item.kind === 'catalogue'
            ? (channel?.channelId ?? OFFICIAL_CHANNEL_ID)
            : item.meta.channelId,
      });
    },
    [navigation, channel],
  );

  const handleOpenPlaylistItem = useCallback((item: HomeFeedItem) => {
    if (item.kind === 'catalogue') {
      setPlaylistVideoId(item.video.id);
      return;
    }
    // SW v137: uploads-leg items carry only a YouTube id — resolve
    // the library row (if the admin has added this recording) so
    // the save sheet targets the real row; no row → the sheet's
    // honest not-in-library state.
    void resolvePublishedRowId(item.meta.youtubeVideoId).then((rowId) => {
      if (rowId) setPlaylistVideoId(rowId);
      else setPlaylistMissing(true);
    });
  }, []);

  const handleToggleSaveItem = useCallback(
    (item: HomeFeedItem) => {
      if (!user || item.kind !== 'catalogue') return;
      const video = item.video;
      const next = !savedIdsRef.current.has(video.id);
      setSavedIds((prev) => {
        const copy = new Set(prev);
        if (next) copy.add(video.id);
        else copy.delete(video.id);
        return copy;
      });
      void setVideoSaved(user.id, video.id, next).catch(() => {
        // Roll back the optimistic toggle on failure.
        setSavedIds((prev) => {
          const copy = new Set(prev);
          if (next) copy.delete(video.id);
          else copy.add(video.id);
          return copy;
        });
      });
    },
    [user],
  );

  // The Sessions entry strip (rendered by renderItem after the
  // second card — see the round-2 note there). The topic chips that
  // used to ride in this strip moved up under the header in Phase 11
  // (the YouTube pattern the user asked for); there is ONE filter row
  // now, not two.
  // Catalogue #9: the most recent just-ended session (if any) for
  // the Sessions entry strip — minutes after a session ends, the
  // strip says JUST ENDED instead of falling back to a plain line.
  const justEndedSession = allSessions.completed.find((e) => e.justEnded) ?? null;

  const feedStrip = useMemo(
    () => (
      <Pressable
        style={({ pressed }) => [styles.sessionsRow, pressed && styles.sessionsRowPressed]}
        onPress={() =>
          liveSessionPaint
            ? navigation.navigate('SessionWatch', { sessionId: liveSessionPaint.id })
            : justEndedSession
              ? navigation.navigate('SessionWatch', { sessionId: justEndedSession.id })
              : upcomingSession
                ? navigation.navigate('SessionWatch', { sessionId: upcomingSession.id })
                : navigation.navigate('Sessions')
        }
        accessibilityRole="button"
        accessibilityLabel={
          liveSessionPaint
            ? `Now playing: ${liveSessionPaint.title}`
            : justEndedSession
              ? `Just ended: ${justEndedSession.title}`
              : upcomingSession
                ? `Upcoming Samagam: ${upcomingSession.title}`
                : 'Samagam Sessions'
        }
      >
        <MaterialIcons name="groups" size={24} color={colors.text} />
        <View style={styles.sessionsLines}>
          <Text style={styles.sessionsTitle}>Samagam Sessions</Text>
          <Text style={styles.sessionsSub} numberOfLines={1}>
            {liveSessionPaint
              ? `NOW PLAYING · ${liveSessionPaint.title}`
              : justEndedSession
                ? `JUST ENDED · ${justEndedSession.title}`
                : upcomingSession
                  ? `UPCOMING · ${formatSessionStart(upcomingSession.startAtMs)} · ${upcomingSession.title}`
                  : 'Watch together at the scheduled time'}
          </Text>
        </View>
        <MaterialIcons name="chevron-right" size={24} color={colors.textSecondary} />
      </Pressable>
    ),
    // liveSessionPaint derives from liveSession per render; the
    // raw state stays the dependency (SW v114 paint gate).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [navigation, liveSession, funnelTick, justEndedSession, upcomingSession, colors, styles],
  );

  // Catalogue #5: the Shorts shelf row — YouTube's Home Shorts
  // shelf pattern: a titled horizontal rail of vertical thumbnails.
  // The tab route takes no "open at this short" param (MainTabParamList
  // Shorts: undefined), so a tap opens the Shorts tab, whose own
  // unseen-first ordering starts on an unseen Short.
  const shortsShelfElement = useMemo(() => {
    if (selectedChip !== ALL_CHIP || shortsShelf.length === 0) return null;
    return (
      <View style={styles.shortsShelf}>
        <Text style={styles.shortsShelfTitle}>Shorts</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.shortsShelfRow}>
          {shortsShelf.map((short) => (
            <Pressable
              key={short.meta.youtubeVideoId}
              style={({ pressed }) => [styles.shortsShelfItem, pressed && styles.pressed]}
              onPress={() => navigation.navigate('Shorts')}
              accessibilityRole="button"
              accessibilityLabel={short.meta.title}
            >
              {short.meta.thumbnailUrl ? (
                <Image
                  source={{ uri: shelfThumbnailUrl(short.meta.thumbnailUrl) ?? short.meta.thumbnailUrl }}
                  style={styles.shortsShelfThumb}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                  recyclingKey={short.meta.youtubeVideoId}
                />
              ) : (
                <View style={[styles.shortsShelfThumb, styles.shortsShelfThumbEmpty]} />
              )}
              <Text style={styles.shortsShelfItemTitle} numberOfLines={2}>
                {short.meta.title}
              </Text>
              <Text style={styles.shortsShelfChannel} numberOfLines={1}>
                {short.channelTitle}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      </View>
    );
  }, [selectedChip, shortsShelf, navigation, styles]);

  const renderItem = useCallback(
    ({ item, index }: { item: HomeFeedItem; index: number }) => {
      // Round-2 pixel pass: the feed must start IMMEDIATELY with the
      // first card (ref-1 goes straight from the tab row to card 1).
      // The Sessions entry strip renders after the SECOND card (or
      // after the only card), never above card 1.
      const stripAfter = Math.min(1, feedItems.length - 1);
      if (columns > 1) {
        // Grid mode (wide screens): cells only — the Sessions strip
        // moves to the list header, since a full-width strip inside
        // a grid cell would break the row.
        return (
          <View
            style={[
              styles.gridCell,
              { flexBasis: `${100 / columns}%`, maxWidth: `${100 / columns}%` },
            ]}
          >
            <HomeFeedCell
              item={item}
              data={
                cardDataByKey.get(item.key) ??
                (item.kind === 'catalogue'
                  ? supabaseCardData(item.video, avatarUrl, item.video.youtube_video_id ? (liveMap.get(item.video.youtube_video_id) ?? null) : null, item.video.youtube_video_id ? (statsMap.get(item.video.youtube_video_id) ?? null) : null)
                  : apiCardData(item.meta, item.channel.avatarUrl))
              }
              saved={item.kind === 'catalogue' && savedIds.has(item.video.id)}
              canSave={!!user}
              onPressItem={handlePressItem}
              onToggleSaveItem={handleToggleSaveItem}
              onShareItem={handleShareItem}
              onChannelPressItem={handleChannelPressItem}
              onOpenPlaylistItem={handleOpenPlaylistItem}
              onAuthNeededItem={handleAuthNeeded}
            />
          </View>
        );
      }
      return (
        <>
            <HomeFeedCell
              item={item}
              data={
                cardDataByKey.get(item.key) ??
                (item.kind === 'catalogue'
                  ? supabaseCardData(item.video, avatarUrl, item.video.youtube_video_id ? (liveMap.get(item.video.youtube_video_id) ?? null) : null, item.video.youtube_video_id ? (statsMap.get(item.video.youtube_video_id) ?? null) : null)
                  : apiCardData(item.meta, item.channel.avatarUrl))
              }
              saved={item.kind === 'catalogue' && savedIds.has(item.video.id)}
              canSave={!!user}
              onPressItem={handlePressItem}
              onToggleSaveItem={handleToggleSaveItem}
              onShareItem={handleShareItem}
              onChannelPressItem={handleChannelPressItem}
              onOpenPlaylistItem={handleOpenPlaylistItem}
              onAuthNeededItem={handleAuthNeeded}
            />
          {index === stripAfter ? feedStrip : null}
          {/* Catalogue #5: the Shorts shelf sits after the first
              few feed items (after the 3rd card, or the last card
              of a shorter feed) in the single-column feed. */}
          {index === Math.min(2, feedItems.length - 1) ? shortsShelfElement : null}
        </>
      );
    },
    [
      cardDataByKey,
      avatarUrl,
      liveMap,
      savedIds,
      user,
      handlePressItem,
      handleToggleSaveItem,
      handleShareItem,
      handleChannelPressItem,
      handleOpenPlaylistItem,
      feedItems.length,
      feedStrip,
      shortsShelfElement,
      columns,
      styles,
    ],
  );

  const keyExtractor = useCallback((item: HomeFeedItem) => item.key, []);

  // Memoised header element (deepest-audit fix): the inline JSX
  // was rebuilt on every render, so the session cards in it
  // re-rendered on every state change. Identity now changes only
  // when the session cards, chip or column count actually change.
  const headerElement = useMemo(
    () =>
      (sessionCardsData.length > 0 && (selectedChip === ALL_CHIP || selectedChip === 'Live')) ||
      (upcomingCardData && upcomingSession && selectedChip === ALL_CHIP) ||
      columns > 1 ? (
        <View>
          {selectedChip === ALL_CHIP || selectedChip === 'Live'
            ? sessionCardsData.map((card) => (
                <View key={card.key} style={wideCards ? styles.wideCardCap : undefined}>
                <FeedCard
                  data={card}
                  ambient
                  presenceKeyHint={presenceKeyHint}
                  onPress={() =>
                    navigation.navigate('SessionWatch', { sessionId: card.key.replace('session-', '') })
                  }
                  onChannelPress={() => {
                    // Admin-presented sessions (APK v3 item 10) have
                    // no channel page — the tap is a no-op for them.
                    if (isAdminPresenter(card.channelId)) return;
                    navigation.navigate('Channel', { channelId: card.channelId });
                  }}
                />
                </View>
              ))
            : null}
          {upcomingCardData && upcomingSession && selectedChip === ALL_CHIP ? (
            <View style={wideCards ? styles.wideCardCap : undefined}>
            <FeedCard
              data={upcomingCardData}
              ambient
              onPress={() => navigation.navigate('SessionWatch', { sessionId: upcomingSession.id })}
              onChannelPress={() => {
                if (isAdminPresenter(upcomingCardData.channelId)) return;
                navigation.navigate('Channel', { channelId: upcomingCardData.channelId });
              }}
            />
            </View>
          ) : null}
          {/* In grid mode the Sessions strip lives here
              (in 1-column mode it sits after the 2nd card). */}
          {columns > 1 ? feedStrip : null}
          {/* Catalogue #5 (grid mode): a full-width shelf cannot
              live inside a numColumns cell, so on wide screens the
              Shorts shelf rides at the top of the grid header
              instead of after the 3rd card — same rail, same
              All-only rule. */}
          {columns > 1 ? shortsShelfElement : null}
        </View>
      ) : undefined,
    [sessionCardsData, upcomingCardData, upcomingSession, selectedChip, columns, feedStrip, shortsShelfElement, navigation, presenceKeyHint, wideCards, styles],
  );

  const initial = profile?.display_name?.charAt(0)?.toUpperCase() ?? user?.email?.charAt(0)?.toUpperCase() ?? null;
  const notConfigured = !isSupabaseConfigured && !isYouTubeConfigured;

  return (
    <View style={styles.container}>
      {/* SW v148: the header block is rendered as an OVERLAY at
          the END of this container (see below) — never in flow. */}
      {notConfigured ? (
        <View style={{ flex: 1, paddingTop: headerBlockH }}>
          <EmptyState
            title="Backend not configured"
            message="Samagams will appear here once the app is connected to its data sources."
          />
        </View>
      ) : selectedChip === SESSIONS_CHIP ? (
        // The Sessions view (user order, 30 Nov 2026): every real
        // session grouped like the Sessions list — live first,
        // upcoming soonest first, completed most recent first —
        // without leaving Home. Data comes from the same sessions
        // check that drives the header cards (fetch + realtime),
        // so it is never stale and never invented.
        sessionsEmpty ? (
          <View style={{ flex: 1, paddingTop: headerBlockH }}>
          <EmptyState
            title="No samagam sessions yet"
            message="Samagam Sessions are live samagam broadcasts for the whole sangat — when one is announced it will appear here, play live for everyone together at the scheduled time (a pre-recorded kirtan samagam played live at that time, or a live channel stream), and stay listed after it finishes."
          />
          </View>
        ) : columns > 1 ? (
          // Wide grid (SW v109, #10): sections flattened into
          // header / card-row / empty-line rows (sessionRows);
          // cards sit in the feed grid's cells, so a TV shows a
          // real grid of sessions instead of one giant card.
          <FlatList
            ref={sessionsGridListRef}
            onScroll={handleFeedScrollForHeader}
            onScrollEndDrag={handleFeedScrollEndForHeader}
            onMomentumScrollEnd={handleFeedScrollEndForHeader}
            scrollEventThrottle={16}
            key={`sessions-grid-${columns}`}
            data={sessionRows}
            keyExtractor={(row) => row.key}
            renderItem={({ item: row }) => {
              if (row.kind === 'header') {
                return (
                  <View style={styles.sectionHeader}>
                    <Text
                      style={[
                        styles.sectionTitle,
                        (row.status === 'now_playing' || row.status === 'just_ended') && styles.sectionTitlePlaying,
                      ]}
                    >
                      {row.title}
                    </Text>
                    <Text style={styles.sectionCount}>{row.count}</Text>
                  </View>
                );
              }
              if (row.kind === 'empty') {
                return (
                  <View style={styles.sectionEmpty}>
                    <Text style={styles.sectionEmptyText}>{sessionEmptyLine(row.status)}</Text>
                  </View>
                );
              }
              return (
                <View style={styles.sessionsGridRow}>
                  {row.cards.map((entry) => (
                    <View
                      key={entry.card.key}
                      style={[
                        styles.gridCell,
                        { flexBasis: `${100 / columns}%`, maxWidth: `${100 / columns}%` },
                      ]}
                    >
                      {renderSessionCard(entry)}
                    </View>
                  ))}
                </View>
              );
            }}
            contentContainerStyle={{
              paddingTop: headerBlockH,
              paddingBottom: layout.bottomNavHeight + insets.bottom + 24 + dockInset,
            }}
            {...FEED_LIST_PERF}
            // SW v148: session cards carry ambient glow boxes
            // that overflow their cells — see the feed list's
            // note below. Same clipping rule here.
            removeClippedSubviews={false}
          />
        ) : (
          <SectionList
            ref={sessionsSectionListRef}
            onScroll={handleFeedScrollForHeader}
            onScrollEndDrag={handleFeedScrollEndForHeader}
            onMomentumScrollEnd={handleFeedScrollEndForHeader}
            scrollEventThrottle={16}
            onScrollToIndexFailed={() => {
              // Catalogue #11 fallback: if the anchored location
              // cannot be measured (empty first section), land on
              // offset 0 — still a clean top, never mid-heading.
              try {
                sessionsSectionListRef.current?.getScrollResponder()?.scrollTo({ y: 0, animated: false });
              } catch {
                // No responder yet — the list is at its top anyway.
              }
            }}
            sections={sessionsSections}
            keyExtractor={(item) => item.card.key}
            renderItem={({ item }) => (
              <View style={wideCards ? styles.wideCardCap : undefined}>
                {renderSessionCard(item)}
              </View>
            )}
            renderSectionHeader={({ section }) => (
              <View style={styles.sectionHeader}>
                <Text
                  style={[
                    styles.sectionTitle,
                    (section.status === 'now_playing' || section.status === 'just_ended') && styles.sectionTitlePlaying,
                  ]}
                >
                  {section.title}
                </Text>
                <Text style={styles.sectionCount}>{section.data.length}</Text>
              </View>
            )}
            renderSectionFooter={({ section }) => {
              if (section.data.length > 0) return null;
              return (
                <View style={styles.sectionEmpty}>
                  <Text style={styles.sectionEmptyText}>{sessionEmptyLine(section.status)}</Text>
                </View>
              );
            }}
            stickySectionHeadersEnabled={false}
            contentContainerStyle={{
              paddingTop: headerBlockH,
              paddingBottom: layout.bottomNavHeight + insets.bottom + 24 + dockInset,
            }}
            {...FEED_LIST_PERF}
            removeClippedSubviews={false}
          />
        )
      ) : loading && items.length === 0 ? (
        <View style={{ paddingTop: headerBlockH }}>
          {/* Skeleton-first loading (Chat 2 fault 1, 28 Nov 2026):
              the structure of the feed is visible immediately and a
              plain caption says what is happening. NO Ik Onkar mark
              here (user order, 29 Nov 2026: the mark comes off the
              loading screen entirely — he judged its rendering
              'bekar'). The skeleton shows ONLY when there is nothing
              to display: with keep-previous-data (round 2, fault
              1/N2) a chip change keeps the current list on screen
              until the new first page lands, so a filter tap is
              never a full-screen reload again. */}
          <Text style={styles.loadingCaption}>Gathering the sangat…</Text>
          <SkeletonCard variant="feed" />
          <SkeletonCard variant="feed" />
          {/* Sessions-strip placeholder (deepest-audit fix): the
              loaded feed inserts the Samagam Sessions strip after
              the SECOND card — with no placeholder here the third
              card jumped down by the strip's height when data
              landed. Same geometry as styles.sessionsRow. */}
          <View style={styles.skelStrip} accessibilityElementsHidden>
            <View style={styles.skelStripIcon} />
            <View style={{ flex: 1 }}>
              <View style={[styles.skelStripLine, { width: '42%' }]} />
              <View style={[styles.skelStripLine, { width: '63%', marginTop: 5 }]} />
            </View>
          </View>
          <SkeletonCard variant="feed" />
        </View>
      ) : items.length === 0 ? (
        // The empty state carries its own way out (audit A5): a
        // filtered empty offers "Show all"; the All empty — which can
        // also mean a transient failure — offers "Try again".
        <View style={{ flex: 1, paddingTop: headerBlockH }}>
          <EmptyState
            title={
              feedFailed && selectedChip === ALL_CHIP
                ? "Couldn't load the feed"
                : selectedChip === ALL_CHIP
                  ? 'No samagams yet'
                  : 'Nothing in this filter yet'
            }
            message={
              feedFailed && selectedChip === ALL_CHIP
                ? 'The recordings could not be fetched. Please check your connection and try again.'
                : selectedChip === ALL_CHIP
                  ? 'Recordings from the sangat channels will appear here.'
                  : `No videos match "${selectedChip}" yet — try another chip.`
            }
            actionLabel={selectedChip === ALL_CHIP ? 'Try again' : 'Show all'}
            onAction={
              selectedChip === ALL_CHIP
                ? onRefresh
                : () => handleSelectChip(ALL_CHIP)
            }
          />
        </View>
      ) : (
        <View style={styles.ptrWrap}>
          {ptr.indicator}
          <FlatList
            {...ptr.listProps}
            onScroll={(e) => {
              // Compose, never replace: the web pull-to-refresh
              // tracker keeps its own onScroll (spread above), and
              // the v148 header hide rides the same events.
              ptr.listProps.onScroll?.(e);
              handleFeedScrollForHeader(e);
            }}
            onScrollEndDrag={handleFeedScrollEndForHeader}
            onMomentumScrollEnd={handleFeedScrollEndForHeader}
            scrollEventThrottle={16}
            key={`cols-${columns}`}
            numColumns={columns}
            columnWrapperStyle={columns > 1 ? styles.gridRow : undefined}
            ref={feedRef}
            data={feedItems}
            // SW v113 (#12): the funnel repaint tick was in
            // cardDataByKey's deps, but a VirtualizedList does not
            // re-render cells on a renderItem identity change
            // alone — without extraData, Home's painted cells kept
            // the figure they first rendered with and only caught
            // up when a cell recycled, while Subscriptions and
            // Channel (which pass extraData={funnelTick}) repainted
            // the moment the funnel landed a fresher figure. Same
            // mechanism here now: the tick changes → every visible
            // cell re-renders from the rebuilt cardDataByKey.
            extraData={funnelTick}
            renderItem={renderItem}
            keyExtractor={keyExtractor}
            // The bottom bar is an OVERLAY now (blur material): the
            // feed scrolls under it, so the last cards need clearance
            // ≥ the bar height (56) + breathing room, or the bar would
            // cover them at the end of the list.
            contentContainerStyle={[styles.feedContent, { paddingTop: headerBlockH, paddingBottom: layout.bottomNavHeight + insets.bottom + 24 + dockInset }]}
            ListHeaderComponent={headerElement}
            onEndReached={onEndReached}
            onEndReachedThreshold={0.6}
            refreshing={refreshing}
            onRefresh={onRefresh}
            ListFooterComponent={
              loadingMore ? (
                // Skeleton footer (audit A11): a bare spinner row is
                // shorter than a card and makes the list end jump.
                <SkeletonCard variant="feed" />
              ) : exhausted || endReached ? (
                <View style={styles.endOfFeed}>
                  <MaterialIcons name="check-circle" size={18} color={colors.textSecondary} />
                  <Text style={styles.endOfFeedText}>
                    That&rsquo;s everything recent from the sangat channels
                  </Text>
                </View>
              ) : undefined
            }
            {...FEED_LIST_PERF}
            // SW v148 (stability rule): removeClippedSubviews
            // OFF for this list. Feed cards carry ambient glow
            // boxes that overflow the cell on every side (the
            // halo lives outside the card's own box); Android's
            // subview clipping — the optimisation
            // removeClippedSubviews drives — clips those boxes
            // at the cell's rect, cutting the halo with a
            // straight edge and flickering as cells cross the
            // clip boundary (one of the user's two v148 scroll
            // complaints). windowSize 7 bounds the mounted set,
            // so the cost of keeping overflow alive is small
            // and bounded; the clipping artefacts are gone.
            removeClippedSubviews={false}
          />
        </View>
      )}
      {/* SW v148: the header block as an ABSOLUTE OVERLAY — app
          bar + chips, sliding on a native-driver transform and
          never participating in layout (see the v148 block at
          the header state above). It renders last so it paints
          above the lists; its box is exactly the block, so it
          only ever covers the strip it occupies. On wide/TV the
          anim value never leaves 0 — the bar is static, as
          before. The lists carry paddingTop = headerBlockH, so
          at rest the first card sits below the bar. */}
      <Animated.View
        style={[styles.headerOverlay, headerOverlayStyle]}
        onLayout={handleHeaderBlockLayout}
        pointerEvents="box-none"
      >
        <View style={styles.headerBlock}>
          <AppHeader
            onSearchPress={() => navigation.navigate('Search')}
            onAccountPress={() => navigation.navigate('Account')}
            avatarUrl={profile?.avatar_url ?? null}
            avatarInitial={initial}
          />
          {/* Phase 11: the topic chips row sits directly under the
              header (the YouTube pattern from the user's screenshot)
              and is the feed's ONE filter row. It replaces the old
              Home/Subs/Live segment row on this screen: Subscriptions
              stays in the bottom tab bar, and the Live chip is a real
              feed filter (every channel's live broadcast). */}
          <ChipsRow chips={[...HOME_CHIPS]} selected={selectedChip} onSelect={handleSelectChip} />
        </View>
      </Animated.View>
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
  // Screenshot 01: cards are white containers on a light-grey page
  // ground — the grey shows in the gaps between cards and around the
  // sessions row. White-on-white made the feed read as one
  // unbroken sheet with no card separation. Phase 13: the ground is
  // the pageGround token — #F8F8F8 in light (unchanged), flat
  // #0F0F0F in dark. It was hard-coded #F8F8F8 through the Phase 12
  // migration, which left dark mode with a light-grey page behind
  // dark cards (the user's "dark mode bahut kharab" report).
  container: { flex: 1, backgroundColor: colors.pageGround },
  wideCardCap: { width: '100%', maxWidth: 1060, alignSelf: 'center' },
  // Web pull-to-refresh wrapper: fills the feed area under the
  // header block; the indicator anchors to it.
  ptrWrap: { flex: 1 },
  // SOLID now (SW v147, user reversal 4 Dec 2026): the whole top
  // block — AppHeader's solid material plus the chips row below it —
  // sits on the theme's solid background tone (white / #0F0F0F /
  // cream), one opaque bar with no translucency. (The glass era —
  // AppHeader's blur + this block's headerBlockBackground tint —
  // ended with his "blur hata ke solid white kar de" order. The
  // v143 in-flow collapse around this block was replaced in SW
  // v148 by the absolute-overlay slide — see headerOverlay.)
  headerBlock: { backgroundColor: colors.background },
  // SW v148: the header block's overlay frame — absolute, pinned
  // to the top of the screen container, above the lists (zIndex
  // under the pull-to-refresh indicator's 50 and far under any
  // sheet/modal). Transform-only motion; no layout role.
  headerOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 30,
    elevation: 6,
  },
  sessionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  sessionsRowPressed: { backgroundColor: colors.surfaceVariant },
  // Shorts shelf (catalogue #5): a distinct rail section — vertical
  // 9:16 thumbnails in a horizontal scroll, YouTube's Home shelf
  // shape, clearly separate from the 16:9 feed cards around it.
  shortsShelf: { paddingTop: spacing.md, paddingBottom: spacing.sm },
  shortsShelfTitle: {
    ...typography.sectionTitle,
    color: colors.text,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
  },
  shortsShelfRow: { paddingHorizontal: spacing.lg, gap: spacing.sm },
  shortsShelfItem: { width: 108 },
  shortsShelfThumb: {
    width: 108,
    height: 192,
    borderRadius: radii.badge + 6,
    backgroundColor: colors.surfaceVariant,
  },
  shortsShelfThumbEmpty: { backgroundColor: colors.surfaceVariant },
  shortsShelfItemTitle: { ...typography.metadata, color: colors.text, marginTop: spacing.xs },
  shortsShelfChannel: { ...typography.metadata, color: colors.textSecondary },
  sessionsLines: { flex: 1 },
  sessionsTitle: { ...typography.channelName, fontWeight: '600', color: colors.text },
  sessionsSub: { ...typography.metadata, color: colors.textSecondary, marginTop: 1 },
  // Sessions view section chrome — the Sessions list screen's own
  // values, so the Home view and the Sessions page read as one
  // design (section title + real count pill + honest empty line).
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.md,
  },
  sectionTitle: {
    ...typography.sectionTitle,
    color: colors.text,
    letterSpacing: 0.3,
  },
  sectionTitlePlaying: { color: colors.accent },
  sectionCount: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: 1,
    overflow: 'hidden',
  },
  sectionEmpty: { paddingHorizontal: spacing.lg, paddingBottom: spacing.md },
  sectionEmptyText: { fontSize: 13, lineHeight: 18, color: colors.textSecondary },
  feedContent: { paddingBottom: layout.bottomNavHeight + 24 },
  // Grid cell (blueprint round 2, fault 6): NEVER bare flex:1 — in
  // a numColumns list a short last row stretches its cells to the
  // full row width (the giant 4th Live card). flexBasis/maxWidth
  // percentages are applied inline from the live column count.
  gridCell: { flexGrow: 0, flexShrink: 0, paddingHorizontal: 6 },
  gridRow: { paddingHorizontal: 10 },
  // Sessions wide grid (SW v109): a row of session cards laid out
  // with the same horizontal padding as the feed grid's rows; the
  // cells inside carry gridCell + percentage basis/maxWidth.
  sessionsGridRow: { flexDirection: 'row', paddingHorizontal: 10 },
  footerSpinner: { paddingVertical: spacing.lg },
  endOfFeed: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xl,
    paddingHorizontal: spacing.lg,
  },
  endOfFeedText: { ...typography.metadata, color: colors.textSecondary, textAlign: 'center' },
  // The loading caption that replaced the Ik Onkar mark on the
  // loading state (user order, 29 Nov 2026): same words, plain
  // text, calm spacing above the skeleton cards.
  loadingCaption: {
    fontSize: 15,
    color: colors.textSecondary,
    textAlign: 'center',
    paddingTop: 28,
    paddingBottom: 20,
  },
  skelStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  skelStripIcon: { width: 24, height: 24, borderRadius: 6, backgroundColor: colors.surfaceVariant },
  skelStripLine: { height: 13, borderRadius: 4, backgroundColor: colors.surfaceVariant },
  pressed: { opacity: 0.85 },
});

import { RequireAuthSheet } from '../../components/common/RequireAuthSheet';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  FlatList,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useIsFocused, type NavigationProp } from '@react-navigation/native';
import type { BottomTabScreenProps } from '@react-navigation/bottom-tabs';

import { YouTubePlayer, type YouTubePlayerHandle } from '../../components/video/YouTubePlayer';
import { fetchMoreShorts, fetchShorts, type ShortItem } from '../../features/shorts/shortsFeed';
import {
  getWatchedShortsSnapshot,
  markShortWatched,
} from '../../features/shorts/watchedShorts';
import { useChannelFollow } from '../../features/channel/useChannelFollow';
import { usePreferencesStore } from '../../features/settings/preferencesStore';
import { usePlaybackStore } from '../../features/playback/playbackStore';
import { useDockInset } from '../../features/playback/useDockInset';
import { useCurrentChatUser } from '../../features/chat/useSessionChat';
import { useVideoEngagement } from '../../features/watch/useVideoEngagement';
import { VideoCommentsSheet } from '../../features/watch/components/VideoCommentsSheet';
import { formatCount, timeAgo } from '../../lib/format';
import { shareContent } from '../../lib/share';
import { watchShareUrl } from '../../navigation/linking';
import { layout, spacing, useTheme, type ThemeColors } from '../../theme';
import type { MainTabParamList, RootStackParamList } from '../../navigation/types';

/** Minimal structural shape of FlatList's viewability callback. */
interface ViewableInfo {
  viewableItems: { index?: number | null }[];
}

type Props = BottomTabScreenProps<MainTabParamList, 'Shorts'>;

const VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 60 };
/** Stable key extractor (deepest-audit fix — was an inline arrow). */
const shortsKeyExtractor = (entry: { key: string }) => entry.key;

interface RailProps {
  item: ShortItem;
  onOpenFull: () => void;
  onSignIn: () => void;
  onRequireAuth: (action: string) => void;
  /** The screen's double-tap-to-like reaches the ACTIVE short's
   *  rail through this registration (fix round 6). */
  registerLike: (fn: (() => void) | null) => void;
}

/**
 * The right-hand rail — YouTube Shorts' control stack, with REAL
 * app data: Like and Comments are the app's own persisted
 * engagement for this video (the same tables as the Watch page),
 * Share sends the app's deep link, Open goes to the full Watch
 * page. Counts render only when the backend returned them.
 */
function ShortRail({ item, onOpenFull, onSignIn, onRequireAuth, registerLike }: RailProps) {
  const { user } = useCurrentChatUser();
  const engagement = useVideoEngagement(
    item.meta.youtubeVideoId,
    null,
    user ? { id: user.id, displayName: user.displayName } : null,
  );
  const [commentsOpen, setCommentsOpen] = useState(false);
  // Double-tap-to-like (fix round 6, the user's own ask + YouTube
  // Shorts parity): a double tap LIKES — it never unlikes — and a
  // guest gets the same sign-in ask as the rail's Like button.
  const { likedByMe, toggleLike } = engagement;
  // Sheet geometry lock (stability pass, 29 Nov 2026 — same rule
  // as the Watch host): while this comments sheet is open, its
  // backdrop keeps the window height captured at open, so the
  // sheet's frame cannot ride Chrome's live window height when
  // the keyboard opens or the URL bar moves mid-scroll.
  const { height: railWindowHeight } = useWindowDimensions();
  const [sheetLockH, setSheetLockH] = useState<number | null>(null);
  const [sheetLockKey, setSheetLockKey] = useState(false);
  if (commentsOpen !== sheetLockKey) {
    // Render-phase adjustment (the PlaybackHost pattern):
    // capture in the presenting render; keyboard-driven height
    // changes while open never re-capture.
    setSheetLockKey(commentsOpen);
    setSheetLockH(commentsOpen ? railWindowHeight : null);
  }
  useEffect(() => {
    registerLike(() => {
      if (!user) {
        onRequireAuth('like this samagam');
        return;
      }
      if (!likedByMe) void toggleLike();
    });
    return () => registerLike(null);
  }, [registerLike, user, likedByMe, toggleLike, onRequireAuth]);
  const { colors } = useTheme();
  const styles = useMemo(() => createRailStyles(colors), [colors]);

  return (
    <View style={styles.rail}>
      <Pressable
        style={styles.railButton}
        onPress={() => {
          if (!user) {
            onRequireAuth('like this samagam');
            return;
          }
          void engagement.toggleLike();
        }}
        accessibilityRole="button"
        accessibilityLabel={engagement.likedByMe ? 'Unlike this Short' : 'Like this Short'}
      >
        <MaterialIcons
          name={engagement.likedByMe ? 'thumb-up' : 'thumb-up-off-alt'}
          size={26}
          color="#FFFFFF"
        />
        <Text style={styles.railLabel}>
          {engagement.likeStatus === 'ready'
            ? formatCount(
                // The video's real YouTube like count when known
                // (fix round 6, #13 rule, same as Watch) + 1 while
                // the member's own like stands; the sangat's own
                // count is the fallback. A number renders from the
                // first paint (from the meta) — never blank, never
                // flickering between two different numbers (#53).
                item.meta.likeCount != null
                  ? item.meta.likeCount + (engagement.likedByMe ? 1 : 0)
                  : engagement.likeCount,
              )
            : item.meta.likeCount != null
              ? formatCount(item.meta.likeCount)
              : 'Like'}
        </Text>
      </Pressable>
      <Pressable
        style={styles.railButton}
        onPress={() => setCommentsOpen(true)}
        accessibilityRole="button"
        accessibilityLabel="Open comments"
      >
        <MaterialIcons name="mode-comment" size={25} color="#FFFFFF" />
        <Text style={styles.railLabel}>
          {engagement.commentCount != null ? formatCount(engagement.commentCount) : 'Comments'}
        </Text>
      </Pressable>
      <Pressable
        style={styles.railButton}
        onPress={() =>
          void shareContent(item.meta.title, watchShareUrl({ youtubeVideoId: item.meta.youtubeVideoId }))
        }
        accessibilityRole="button"
        accessibilityLabel="Share this Short"
      >
        <MaterialIcons name="share" size={26} color="#FFFFFF" />
        <Text style={styles.railLabel}>Share</Text>
      </Pressable>
      <Pressable
        style={styles.railButton}
        onPress={onOpenFull}
        accessibilityRole="button"
        accessibilityLabel="Open in the full player"
      >
        <MaterialIcons name="open-in-full" size={24} color="#FFFFFF" />
        <Text style={styles.railLabel}>Open</Text>
      </Pressable>

      <Modal
        visible={commentsOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setCommentsOpen(false)}
      >
        <View
          style={[styles.sheetBackdrop, sheetLockH ? { height: sheetLockH } : null]}
        >
          <Pressable
            style={styles.sheetBackdropTap}
            onPress={() => setCommentsOpen(false)}
            // Unlabelled on purpose (SW v111, catalogue #18): the
            // sheet's own header ✕ is the ONE "Close comments"
            // control in the a11y tree — this invisible backdrop
            // carried the same label/role, so the DOM held two
            // identical close buttons. The tap still dismisses.
            accessibilityElementsHidden
            importantForAccessibility="no"
          />
          <View style={styles.sheetHost}>
            <VideoCommentsSheet
              engagement={engagement}
              user={
                user
                  ? { id: user.id, displayName: user.displayName, avatarUrl: user.avatarUrl ?? null }
                  : null
              }
              onClose={() => setCommentsOpen(false)}
              onSignInPress={() => {
                setCommentsOpen(false);
                onSignIn();
              }}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
}

/**
 * Shorts (user, 28 Nov 2026): a full-screen vertical pager of short
 * videos from the app's OWN channels only (see shortsFeed). The
 * player fills the whole screen (the embed's fill mode — a Short
 * never sits in a 16:9 letterbox) and loops. Only the active page
 * and its immediate neighbours mount a player; the rest show their
 * poster. Leaving the tab pauses playback (the tab navigator
 * freezes the screen, which would otherwise leave audio running
 * invisibly).
 *
 * SW v148 (user, 5 Dec 2026): the FEED no longer loops the pool.
 * Each Short appears once; the deep pager appends NEW Shorts
 * from the channels' full history as the viewer nears the end,
 * and a watched Short is never inserted again while scrolling
 * down. (The PLAYER still loops the single Short it is playing
 * — that is YouTube's own behaviour and a different thing.)
 */
/**
 * The Shorts progress bar (deepest-audit fix, 29 Nov 2026): this
 * component owns its own 500ms polling and state. Previously the
 * poll lived in the screen, so `progress` changed the screen's
 * renderItem identity twice a second and FlatList re-rendered
 * every mounted page (up to 3 live embeds) indefinitely. Now a
 * tick re-renders only this 3px bar.
 */
function ShortProgressBar({
  readProgress,
  focused,
  inset = 0,
}: {
  readProgress: () => number | null;
  focused: boolean;
  /** SW v108 (TV): horizontal inset so the bar spans the 9:16
   *  column, not the whole window, on wide screens. */
  inset?: number;
}) {
  const { colors } = useTheme();
  const [progress, setProgress] = useState(0);
  useEffect(() => {
    if (!focused) return;
    const t = setInterval(() => {
      const v = readProgress();
      if (v != null) setProgress(v);
    }, 500);
    return () => clearInterval(t);
  }, [readProgress, focused]);
  if (progress <= 0) return null;
  return (
    <View
      pointerEvents="none"
      style={{
        position: 'absolute',
        left: inset,
        right: inset,
        bottom: 0,
        height: 3,
        backgroundColor: 'rgba(255,255,255,0.25)',
      }}
    >
      <View
        style={{
          height: 3,
          backgroundColor: colors.accent,
          width: `${Math.round(progress * 100)}%`,
        }}
      />
    </View>
  );
}

/**
 * Loading state that mirrors the real Shorts page (deepest-audit
 * fix): full-screen stage block, right-rail circles, bottom-left
 * channel/title lines — instead of a bare spinner on black, which
 * read as a broken page. Blocks are neutral white-on-black tints
 * because the stage is black in every UI mode; the pulse matches
 * SkeletonCard's (0.55 ↔ 1, 1100ms legs).
 */
function ShortsLoadingSkeleton() {
  // State-held Animated.Value: the repo's hooks lint bars reading
  // a ref's .current during render.
  const [pulse] = useState(() => new Animated.Value(0.55));
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 1100, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0.55, duration: 1100, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);
  const block = 'rgba(255,255,255,0.16)';
  return (
    <Animated.View style={{ flex: 1, opacity: pulse }} pointerEvents="none">
      <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: block, opacity: 0.35 }} />
      {/* A loading state must READ as one (black-screen fix, 29
          Nov 2026): the tint blocks alone composited to ~6% white
          — effectively invisible — and the meta lines sat at the
          very bottom, underneath the bottom nav / mini dock, so a
          slow pool load showed as a bare black screen with two
          grey circles. A centred spinner + label now carries the
          state honestly while the skeleton mirrors the page. */}
      <View
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          alignItems: 'center',
          justifyContent: 'center',
          gap: spacing.md,
        }}
      >
        <ActivityIndicator color="#FFFFFF" size="large" />
        <Text style={{ color: 'rgba(255,255,255,0.85)', fontSize: 14, fontWeight: '600' }}>
          Loading Shorts…
        </Text>
      </View>
      <View style={{ position: 'absolute', right: spacing.md, bottom: 96, alignItems: 'center', gap: spacing.lg }}>
        {[0, 1, 2].map((i) => (
          <View key={i} style={{ width: 48, height: 48, borderRadius: 24, backgroundColor: block }} />
        ))}
      </View>
      <View style={{ position: 'absolute', left: spacing.md, right: 84, bottom: 110 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginBottom: spacing.sm }}>
          <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: block }} />
          <View style={{ width: 110, height: 14, borderRadius: 4, backgroundColor: block }} />
        </View>
        <View style={{ width: '78%', height: 15, borderRadius: 4, backgroundColor: block }} />
        <View style={{ width: '45%', height: 12, borderRadius: 4, backgroundColor: block, marginTop: 6 }} />
      </View>
    </Animated.View>
  );
}

/** Append the deepened pool's NEW items after the partial pool
 *  already on screen (two-phase fetch in shortsFeed): the order
 *  on screen — and the slide being watched — never moves.
 *  SW v148: only UNSEEN extras join — under the user's hard
 *  rule a watched Short is never inserted below the viewer
 *  while scrolling down, not even at the tail (the pre-v148
 *  build appended watched ones least-recently-first, which
 *  is exactly the recycle he banned). */
function mergePoolAppend(
  current: ShortItem[] | null,
  full: ShortItem[],
  watchedSnap: ReadonlyMap<string, number>,
): ShortItem[] {
  if (!current || current.length === 0) return full;
  const have = new Set(current.map((it) => it.meta.youtubeVideoId));
  const unseen = full.filter(
    (it) => !have.has(it.meta.youtubeVideoId) && !watchedSnap.has(it.meta.youtubeVideoId),
  );
  if (unseen.length === 0) return current;
  return [...current, ...unseen];
}

/**
 * The slide's bottom-left meta block (SW v148, YouTube Shorts
 * parity): channel avatar + name + a real Subscribe pill, the
 * title, and the views/time line. The pill drives the app's
 * own channel-follow store (useChannelFollow — the same
 * device-local follow the Channel screen and Search card use,
 * so all three always agree; it is never presented as a
 * YouTube subscription and changes no counts). Extracted as a
 * component because the follow state is a hook and renderItem
 * is not a component.
 */
function ShortMeta({
  item,
  styles,
  onChannelPress,
}: {
  item: ShortItem;
  styles: ReturnType<typeof createStyles>;
  onChannelPress: () => void;
}) {
  const { following, toggleFollow } = useChannelFollow(item.channelId);
  return (
    <View style={styles.metaBlock}>
      <View style={styles.channelRow}>
        <Pressable
          style={styles.channelIdentity}
          onPress={onChannelPress}
          accessibilityRole="button"
          accessibilityLabel={`View channel ${item.channelTitle}`}
        >
          {item.channelAvatarUrl ? (
            <Image
              source={{ uri: item.channelAvatarUrl }}
              style={styles.channelAvatar}
              contentFit="cover"
              cachePolicy="memory-disk"
            />
          ) : (
            <View style={[styles.channelAvatar, styles.avatarFallback]}>
              <Text style={styles.avatarInitial}>
                {item.channelTitle.charAt(0).toUpperCase()}
              </Text>
            </View>
          )}
          <Text style={styles.channelName} numberOfLines={1}>
            {item.channelTitle}
          </Text>
        </Pressable>
        <Pressable
          style={[styles.subscribePill, following && styles.subscribePillOn]}
          onPress={toggleFollow}
          accessibilityRole="button"
          accessibilityLabel={following ? `Unsubscribe from ${item.channelTitle}` : `Subscribe to ${item.channelTitle}`}
          accessibilityState={{ selected: following }}
        >
          <Text style={[styles.subscribeText, following && styles.subscribeTextOn]}>
            {following ? 'Subscribed' : 'Subscribe'}
          </Text>
        </Pressable>
      </View>
      <Text style={styles.title} numberOfLines={2}>
        {item.meta.title}
      </Text>
      <Text style={styles.metaLine} numberOfLines={1}>
        {/* One template string (fix round 4, Chat 2 #17/N4):
            adjacent JSX expressions lose their separating
            spaces in the web render — "799 views·4 hr ago". */}
        {item.meta.viewCount != null
          ? `${formatCount(item.meta.viewCount)} views · ${timeAgo(item.meta.publishedAt)}`
          : timeAgo(item.meta.publishedAt)}
      </Text>
    </View>
  );
}

export function ShortsScreen({ navigation }: Props) {
  const [authAction, setAuthAction] = useState<string | null>(null);
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const isFocused = useIsFocused();
  // Desktop chevrons (below) only make sense on wide screens —
  // on phones they floated over the video (deepest-audit fix).
  const { width: windowWidth } = useWindowDimensions();

  const [pool, setPool] = useState<ShortItem[] | null>(null);
  // Watched-Shorts ordering snapshot (user order, 29 Nov 2026):
  // taken when a pool load starts; the pool on screen is ordered
  // unseen-first by THIS snapshot, so marks made while watching
  // never reshuffle the list under the viewer — they take effect
  // on the next open, like YouTube's feed.
  const [orderWatched, setOrderWatched] = useState<ReadonlyMap<string, number> | null>(null);
  const [failed, setFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  // SW v148 deep-feed state: the pager (shortsFeed.fetchMoreShorts)
  // appends NEW Shorts as the viewer nears the end; once every
  // channel's uploads are walked, the feed is honestly exhausted
  // — it ends on the last new Short instead of looping back to
  // watched ones (the pre-v148 cycle loop, removed on the
  // user's order).
  const [moreExhausted, setMoreExhausted] = useState(false);
  const loadingMoreRef = useRef(false);
  const poolRef = useRef<ShortItem[] | null>(null);
  useEffect(() => {
    poolRef.current = pool;
  }, [pool]);
  // Page height = the stage ABOVE the bottom nav (fix round 4,
  // Chat 2 #23): the nav floats over the tab scene, so the raw
  // layout height included the strip under it — and the embed's
  // own seek bar rendered across the nav, clipping its labels.
  const [rawH, setRawH] = useState(0);
  const dockInset = useDockInset();
  const itemH = rawH > 0 ? Math.max(0, rawH - layout.bottomNavHeight - dockInset) : 0;
  // SW v108 (TV): on wide screens the slide's content — player,
  // poster, tap layer, overlay, rail — sits in a centred 9:16
  // column instead of spanning the window. Uncapped, at 1920 the
  // 9:16 picture floated in the middle ~560px (the embed pillarboxes
  // it) while the title sat at the far-left edge, the rail at the
  // far-right edge, and the pre-play poster facade (cover) was
  // zoom-cropped across the whole TV width. The column is exactly
  // the picture's own width, so every layer hugs the video like
  // YouTube-on-TV Shorts. Below 1024 the column IS the window
  // width and the layout is the phone's, unchanged.
  const shortsColW =
    windowWidth >= 1024 && itemH > 0
      ? Math.min(windowWidth, Math.round(itemH * (9 / 16)))
      : windowWidth;
  const shortsInset = Math.max(0, Math.round((windowWidth - shortsColW) / 2));
  const [activeIndex, setActiveIndex] = useState(0);
  const [userPaused, setUserPaused] = useState(false);
  // Muted-autoplay pattern (blueprint round 2, fault 22): browsers
  // block UNMUTED autoplay, so Shorts start muted (the embed plays
  // immediately, no black 0:00 frame) and the first interaction
  // anywhere unlocks sound for the rest of the session. The poster
  // facade covers the player until it reports actually playing, so
  // a blocked start shows the thumbnail — never a black screen.
  const autoplayEnabled = usePreferencesStore((s) => s.autoplay);
  const [soundOn, setSoundOn] = useState(false);
  const soundOnRef = useRef(false);
  const [playingIndex, setPlayingIndex] = useState(-1);
  // Catalogue #37: the ACTIVE slide's live play state, as reported
  // by its own player. playingIndex above is only a "has started"
  // latch for the poster facade — the old onPlayingChange handler
  // dropped every `playing === false` report, so nothing in the
  // overlay ever learned that the active player had paused, and
  // the sound pill (which read the latch as "is playing") could
  // claim playing over a paused picture. activePlaying follows
  // BOTH edges of the active player's reports, and only its
  // reports (the handler ignores non-active slides by index).
  const [activePlaying, setActivePlaying] = useState(false);

  // UNSEEN ONLY (user order, 29 Nov 2026; HARDENED SW v148,
  // 5 Dec 2026): the feed is built from the load-time watched
  // snapshot — every Short the snapshot knows as watched is
  // EXCLUDED, not merely demoted. The pre-v148 order appended
  // watched Shorts after the unseen ones (least-recently
  // first), and the screen then looped the whole pool — a
  // watched Short always came back while scrolling down,
  // which the user banned outright: "scroll down karde karde
  // dobara kadi repeat nahi hoegi". Scrolling UP may pass a
  // Short again (it stays in the list above); nothing watched
  // is ever inserted below. Marks made during the session
  // never reshuffle this list — the snapshot is load-time —
  // they take effect on the next open, like YouTube's feed.
  const orderedPool = useMemo(() => {
    if (!pool) return null;
    const snap = orderWatched;
    if (!snap || snap.size === 0) return pool;
    return pool.filter((it) => !snap.has(it.meta.youtubeVideoId));
  }, [pool, orderWatched]);

  const items = useMemo(() => {
    if (!orderedPool) return null;
    // SW v148: no cycles, no loop — each Short appears exactly
    // once, keyed by its own id. Endlessness comes from the
    // deep pager appending NEW Shorts (handleEndReached), not
    // from repetition.
    return orderedPool.map((item) => ({ item, key: item.meta.youtubeVideoId }));
  }, [orderedPool]);

  // Deep-feed append (SW v148): nearing the end of the list
  // pages the registry channels' older uploads for more NEW
  // Shorts. Exclusion is computed at call time from the LIVE
  // watched store plus everything already in the pool, so a
  // Short watched in an earlier session — or earlier in this
  // one — can never be appended below the viewer.
  const handleEndReached = useCallback(() => {
    if (loadingMoreRef.current || moreExhausted) return;
    const current = poolRef.current;
    if (!current || current.length === 0) return;
    loadingMoreRef.current = true;
    const excludeIds = new Set(current.map((it) => it.meta.youtubeVideoId));
    for (const id of getWatchedShortsSnapshot().keys()) excludeIds.add(id);
    void fetchMoreShorts(current, excludeIds, 24)
      .then(({ items: extra, exhausted }) => {
        loadingMoreRef.current = false;
        if (exhausted && extra.length === 0) setMoreExhausted(true);
        if (extra.length > 0) {
          const watchedNow = getWatchedShortsSnapshot();
          setPool((prev) => {
            if (!prev) return prev;
            const have = new Set(prev.map((it) => it.meta.youtubeVideoId));
            const fresh = extra.filter(
              (it) => !have.has(it.meta.youtubeVideoId) && !watchedNow.has(it.meta.youtubeVideoId),
            );
            return fresh.length > 0 ? [...prev, ...fresh] : prev;
          });
        }
      })
      .catch(() => {
        loadingMoreRef.current = false;
      });
  }, [moreExhausted]);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  // Mark watched (user order, 29 Nov 2026): a Short counts as
  // watched when it becomes the slide actually on screen — this
  // follows the same activeIndex the viewability signal drives,
  // never a slide that merely rendered in the pool. The write
  // goes to the persisted set only; the on-screen order was
  // fixed by the load-time snapshot and never moves.
  useEffect(() => {
    const entry = itemsRef.current?.[activeIndex];
    if (entry) markShortWatched(entry.item.meta.youtubeVideoId);
  }, [activeIndex, items]);

  // OWNERSHIP (player-system fix, 30 Nov 2026): the ACTIVE Short
  // claims its video's key in the playback registry while this
  // screen is focused. Shorts are different items from the dock
  // almost always — the claim matters for the overlap case: the
  // same video docked in the persistent player AND active here.
  // The claim names this screen's player the owner, so the host
  // stands its instance down (it already parks + pauses on this
  // bar-hidden route; the registry makes that an ownership fact,
  // not a route coincidence). Released on swipe-away, blur and
  // unmount; non-active slides never claim (they never play).
  const activeShortKey = items?.[activeIndex]?.item.meta.youtubeVideoId ?? null;
  useEffect(() => {
    if (!isFocused || !activeShortKey) return;
    const key = activeShortKey;
    usePlaybackStore.getState().claimOwnership(key, 'shorts');
    return () => {
      usePlaybackStore.getState().releaseOwnership(key, 'shorts');
    };
  }, [isFocused, activeShortKey]);

  const playerRefs = useRef(new Map<number, YouTubePlayerHandle>());
  const listRef = useRef<FlatList>(null);
  const itemsRef = useRef<{ item: ShortItem; key: string }[] | null>(null);
  const activeIndexRef = useRef(0);
  const userPausedRef = useRef(false);
  const focusedRef = useRef(isFocused);
  useEffect(() => {
    activeIndexRef.current = activeIndex;
  }, [activeIndex]);
  useEffect(() => {
    userPausedRef.current = userPaused;
  }, [userPaused]);
  useEffect(() => {
    focusedRef.current = isFocused;
  }, [isFocused]);

  // SW v148: when the loaded pool filters down to nothing
  // (everything in it already watched), give the deep pager
  // one chance to find unwatched Shorts deeper in the
  // channels' history before the caught-up state settles.
  const itemsEmpty = items != null && items.length === 0 && pool != null && pool.length > 0;
  useEffect(() => {
    if (itemsEmpty && !moreExhausted) handleEndReached();
  }, [itemsEmpty, moreExhausted, handleEndReached]);

  useEffect(() => {
    let active = true;
    // One watched snapshot per load: the partial pool, the
    // deepened pool's append order and the on-screen ordering
    // all read the same map, taken before the fetch starts.
    const watchedSnap = getWatchedShortsSnapshot();
    void (async () => {
      try {
        const shorts = await fetchShorts(150, (partial) => {
          // First-page pool: render as soon as it lands instead
          // of waiting for the full five-page sweep (the wait
          // was the black-screen complaint — see shortsFeed).
          if (!active || partial.length === 0) return;
          setOrderWatched(watchedSnap);
          setPool((prev) => prev ?? partial);
        });
        if (active) {
          setOrderWatched(watchedSnap);
          setPool((prev) => mergePoolAppend(prev, shorts, watchedSnap));
          setFailed(false);
        }
      } catch {
        if (active) setFailed(true);
      }
    })();
    return () => {
      active = false;
    };
  }, [reloadKey]);

  const playActive = useCallback(() => {
    const ref = playerRefs.current.get(activeIndexRef.current);
    if (!ref) return;
    // Sound STAYS on across scrolls (fix round 6 — the user's own
    // report: "har scroll te mute ho jandi hai"): a player that
    // reported ready BEFORE the unlock (it sits in the mounted
    // window, muted) never received the unmute, and activation
    // only called play(). Activation now re-asserts the session's
    // sound state every time a short becomes the active one.
    if (soundOnRef.current) ref.setMuted(false);
    ref.play();
  }, []);

  const unlockSound = useCallback(() => {
    if (soundOnRef.current) return;
    soundOnRef.current = true;
    setSoundOn(true);
    playerRefs.current.get(activeIndexRef.current)?.setMuted(false);
  }, []);

  // Double-tap to like (fix round 6 — the user's own ask, and
  // YouTube Shorts' signature gesture): a double tap on the stage
  // likes the active short through its rail (registered below)
  // and bursts a heart; a single tap keeps its play/pause meaning,
  // decided after a short wait for the second tap.
  const railLikeRef = useRef<(() => void) | null>(null);
  const registerLike = useCallback((fn: (() => void) | null) => {
    railLikeRef.current = fn;
  }, []);
  const lastTapRef = useRef(0);
  const tapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [heartBurst, setHeartBurst] = useState(0);
  useEffect(() => {
    if (!heartBurst) return;
    const t = setTimeout(() => setHeartBurst(0), 650);
    return () => clearTimeout(t);
  }, [heartBurst]);
  const handleStageTap = useCallback(
    (index: number) => {
      if (index !== activeIndexRef.current) return;
      unlockSound();
      const now = Date.now();
      if (now - lastTapRef.current < 320) {
        lastTapRef.current = 0;
        if (tapTimerRef.current) {
          clearTimeout(tapTimerRef.current);
          tapTimerRef.current = null;
        }
        railLikeRef.current?.();
        setHeartBurst(now);
        return;
      }
      lastTapRef.current = now;
      if (tapTimerRef.current) clearTimeout(tapTimerRef.current);
      tapTimerRef.current = setTimeout(() => {
        tapTimerRef.current = null;
        const idx = activeIndexRef.current;
        if (userPausedRef.current) {
          setUserPaused(false);
          playerRefs.current.get(idx)?.play();
        } else {
          setUserPaused(true);
          playerRefs.current.get(idx)?.pause();
        }
      }, 320);
    },
    [unlockSound],
  );

  // Progress bar (fix round 6, N-6 remainder — YouTube Shorts
  // shows one): the active player's own clock, read through this
  // stable callback by ShortProgressBar, which owns the polling
  // and the state (deepest-audit fix, 29 Nov 2026 — the poll used
  // to re-render the whole pager twice a second).
  const readActiveProgress = useCallback(() => {
    const idx = activeIndexRef.current;
    const seconds = playerRefs.current.get(idx)?.getCurrentTime() ?? null;
    // Catalogue #36: the app's total is the ROUNDED metadata
    // duration. The player's own clock reports the stream's real
    // length (54.x s for a "55 s" Short) and floors it, so a total
    // taken from the player disagreed with the metadata by a
    // second. Elapsed stays the player's real position; only the
    // total is the rounded metadata value, so bar and data agree.
    const rawDuration = itemsRef.current?.[idx]?.item.meta.durationSeconds ?? null;
    const duration = rawDuration != null ? Math.round(rawDuration) : null;
    if (seconds != null && duration != null && duration > 0) {
      return Math.min(1, Math.max(0, seconds / duration));
    }
    return null;
  }, []);

  // Focus/active choreography: exactly one short plays — the
  // visible one, on the focused tab, unless the viewer paused it.
  // The Autoplay preference gates this too (fix round 4, B1): with
  // autoplay OFF the effect used to command play() anyway, making
  // the Settings toggle a no-op — a Short may then start only from
  // the viewer's own tap.
  useEffect(() => {
    if (!isFocused || !autoplayEnabled) {
      // Pause EVERY mounted player, not only the active one (fix
      // round 6.1, B1 remainder): the sweep turned Autoplay OFF,
      // came back, and heard a short playing — the visible page
      // was a neighbour whose embed had mount-captured autoplay
      // ON, while activeIndex still pointed at the page they had
      // left. A gate that means "nothing plays" must silence the
      // whole mounted window. (Autoplay OFF also STOPS a short
      // already playing when the preference flips — round 5, B1.)
      playerRefs.current.forEach((ref) => ref.pause());
      return;
    }
    if (!userPaused) playActive();
  }, [isFocused, activeIndex, userPaused, playActive, autoplayEnabled]);

  const onViewableItemsChanged = useCallback(({ viewableItems }: ViewableInfo) => {
    const first = viewableItems[0];
    if (first && typeof first.index === 'number' && first.index !== activeIndexRef.current) {
      playerRefs.current.get(activeIndexRef.current)?.pause();
      setUserPaused(false);
      // The new active slide has reported nothing yet (#37): its
      // play state starts at not-playing until ITS player says so.
      setActivePlaying(false);
      setActiveIndex(first.index);
    }
  }, []);
  const viewabilityConfig = VIEWABILITY_CONFIG;

  // Desktop navigation (Chat 2 fault 21, 28 Nov 2026): on a
  // computer there is no touch swipe, the mouse wheel lands inside
  // the YouTube iframe, and the embed's own Next is disabled — so
  // without app controls only the first Short was reachable. The
  // chevron buttons (rendered by the return below) and these keys
  // give desktop a real path; phones keep the swipe.
  const goToShort = useCallback(
    (index: number) => {
      const count = itemsRef.current?.length ?? 0;
      if (count === 0) return;
      const next = Math.max(0, Math.min(count - 1, index));
      listRef.current?.scrollToIndex({ index: next, animated: true });
    },
    [],
  );

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === 'j') {
        e.preventDefault();
        goToShort(activeIndexRef.current + 1);
      } else if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'k') {
        e.preventDefault();
        goToShort(activeIndexRef.current - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goToShort]);

  const openRoot = useCallback(
    (route: 'Watch' | 'Channel' | 'SignIn' | 'Search', params?: Record<string, string>) => {
      const parent = navigation.getParent<NavigationProp<RootStackParamList>>();
      if (route === 'Watch') parent?.navigate('Watch', { youtubeVideoId: params?.youtubeVideoId });
      else if (route === 'Channel') parent?.navigate('Channel', { channelId: params?.channelId });
      else if (route === 'Search') parent?.navigate('Search');
      else parent?.navigate('SignIn');
    },
    [navigation],
  );

  const renderItem = useCallback(
    ({ item: entry, index }: { item: { item: ShortItem; key: string }; index: number }) => {
      const item = entry.item;
      const mounted = Math.abs(index - activeIndex) <= 1;
      const isActive = index === activeIndex;
      return (
        <View style={[styles.page, { height: itemH }]}>
          {/* SW v108: the 9:16 column (see shortsColW above). At
              phone widths the style below is width:'100%' only —
              the exact box the page itself used to be. */}
          <View style={[styles.slideCol, shortsColW < windowWidth ? { width: shortsColW } : null]}>
          {mounted ? (
            <View style={StyleSheet.absoluteFill}>
              <YouTubePlayer
                key={item.meta.youtubeVideoId}
                ref={(h) => {
                  if (h) playerRefs.current.set(index, h);
                  else playerRefs.current.delete(index);
                }}
                youtubeVideoId={item.meta.youtubeVideoId}
                fill
                loop
                autoplay={isActive && autoplayEnabled}
                facadeDeadlineMs={10000}
                muted={!soundOn}
                onReady={() => {
                  if (index === activeIndexRef.current && focusedRef.current && !userPausedRef.current && autoplayEnabled) {
                    playerRefs.current.get(index)?.play();
                    if (soundOnRef.current) playerRefs.current.get(index)?.setMuted(false);
                  }
                }}
                onPlayingChange={(playing) => {
                  // Only the ACTIVE slide's player may drive the
                  // overlay's state (#37): a neighbour's report —
                  // or a recycled slide's late one — is ignored by
                  // index, and BOTH edges are honoured, so a pause
                  // report clears the playing state instead of the
                  // latch claiming playing over a paused picture.
                  if (index !== activeIndexRef.current) return;
                  setActivePlaying(playing);
                  if (playing) setPlayingIndex(index);
                }}
              />
              {/* Facade until this page is REALLY playing (fault
                  22): the poster, not a black frame. Keyed player +
                  this overlay living outside the rail's subtree is
                  also the fault-24 separation: opening comments
                  re-renders the rail only, never this player. */}
              {isActive && playingIndex !== index && item.meta.thumbnailUrl ? (
                <Image
                  source={{ uri: item.meta.thumbnailUrl }}
                  style={StyleSheet.absoluteFill}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                  pointerEvents="none"
                />
              ) : null}
            </View>
          ) : item.meta.thumbnailUrl ? (
            <Image
              source={{ uri: item.meta.thumbnailUrl }}
              style={StyleSheet.absoluteFill}
              contentFit="cover"
              cachePolicy="memory-disk"
            />
          ) : null}

          {/* Tap layer: play/pause the active short. Any tap is
              also the sound unlock (fault 22): after the first
              interaction the session runs unmuted. */}
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => handleStageTap(index)}
            accessibilityRole="button"
            accessibilityLabel={userPaused ? 'Play' : 'Pause'}
          />
          {isActive && heartBurst ? (
            <View style={styles.heartBurst} pointerEvents="none">
              <MaterialIcons name="favorite" size={92} color="rgba(255,255,255,0.95)" />
            </View>
          ) : null}
          {isActive && !soundOn && activePlaying ? (
            // SW v109 (#34): the pill is centred at the top. At
            // top-left it sat on the embed's OWN top-left header
            // furniture (avatar/title inside the iframe) — two
            // layers of chrome stacked on the same corner. The
            // centre-top is the one band the embed leaves empty.
            <View style={styles.soundPillWrap} pointerEvents="box-none">
              <Pressable
                style={styles.soundPill}
                onPress={unlockSound}
                accessibilityRole="button"
                accessibilityLabel="Tap for sound"
              >
                <MaterialIcons name="volume-off" size={16} color="#FFFFFF" />
                <Text style={styles.soundPillText}>Tap for sound</Text>
              </Pressable>
            </View>
          ) : null}
          {isActive && userPaused ? (
            <View style={styles.pausedGlyph} pointerEvents="none">
              <MaterialIcons name="play-arrow" size={72} color="rgba(255,255,255,0.9)" />
            </View>
          ) : null}
          {/* Bottom overlay: channel + title + views/time at the
              left, the control rail at the right. */}
          <View style={styles.overlay} pointerEvents="box-none">
            <ShortMeta
              item={item}
              styles={styles}
              onChannelPress={() => openRoot('Channel', { channelId: item.channelId })}
            />
            {isActive ? (
              <ShortRail
                item={item}
                registerLike={registerLike}
                onOpenFull={() => openRoot('Watch', { youtubeVideoId: item.meta.youtubeVideoId })}
                onSignIn={() => openRoot('SignIn')}
                onRequireAuth={(a) => setAuthAction(a)}
              />
            ) : null}
          </View>
          </View>
        </View>
      );
    },
    [activeIndex, itemH, userPaused, openRoot, styles, soundOn, playingIndex, activePlaying, autoplayEnabled, handleStageTap, heartBurst, registerLike, shortsColW, windowWidth],
  );

  return (
    <View style={styles.root} onLayout={(e) => setRawH(e.nativeEvent.layout.height)}>
      {pool === null && !failed ? (
        <ShortsLoadingSkeleton />
      ) : failed || !pool || pool.length === 0 ? (
        <View style={styles.stateWrap}>
          <Text style={styles.stateTitle}>{failed ? 'Shorts could not load' : 'No Shorts yet'}</Text>
          <Text style={styles.stateText}>
            {failed
              ? 'Please check your connection and try again.'
              : 'None of the sangat channels have posted a Short recently.'}
          </Text>
          <Pressable
            style={styles.retryButton}
            onPress={() => {
              setPool(null);
              setFailed(false);
              setReloadKey((k) => k + 1);
            }}
            accessibilityRole="button"
          >
            <Text style={styles.retryText}>Try again</Text>
          </Pressable>
        </View>
      ) : items && items.length === 0 ? (
        // SW v148: the pool loaded but EVERY Short in it is one
        // this viewer has already watched — under the no-repeat
        // rule the feed shows none of them again. The deep
        // pager may still hold unwatched ones deeper in the
        // channels' history: entering this state kicks it once
        // (handleEndReached reads the same pool), and the
        // button re-runs the whole load for new uploads.
        <View style={styles.stateWrap}>
          <Text style={styles.stateTitle}>You&rsquo;re all caught up</Text>
          <Text style={styles.stateText}>
            You&rsquo;ve watched every Short the sangat channels have posted so far. New ones
            will appear here as they are posted — watched Shorts are never repeated.
          </Text>
          <Pressable
            style={styles.retryButton}
            onPress={() => {
              setPool(null);
              setFailed(false);
              setMoreExhausted(false);
              setReloadKey((k) => k + 1);
            }}
            accessibilityRole="button"
          >
            <Text style={styles.retryText}>Check again</Text>
          </Pressable>
        </View>
      ) : itemH > 0 && items ? (
        <FlatList
          ref={listRef}
          data={items}
          keyExtractor={shortsKeyExtractor}
          renderItem={renderItem}
          pagingEnabled
          snapToInterval={itemH}
          decelerationRate="fast"
          showsVerticalScrollIndicator={false}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={viewabilityConfig}
          getItemLayout={(_, index) => ({ length: itemH, offset: itemH * index, index })}
          windowSize={3}
          initialNumToRender={2}
          maxToRenderPerBatch={2}
          onEndReached={handleEndReached}
          onEndReachedThreshold={3}
        />
      ) : null}
      {items && items.length > 0 ? (
        // SW v148 (YouTube Shorts parity): the top bar — the
        // Shorts wordmark at the left, a real Search action at
        // the right (the app's Search screen; no dead icons).
        // It floats over the stage like YouTube's own; the
        // centred sound pill keeps its own band below it.
        <View style={styles.topBar} pointerEvents="box-none">
          <Text style={styles.topBarTitle}>Shorts</Text>
          <Pressable
            style={styles.topBarButton}
            onPress={() => openRoot('Search')}
            accessibilityRole="button"
            accessibilityLabel="Search"
          >
            <MaterialIcons name="search" size={24} color="#FFFFFF" />
          </Pressable>
        </View>
      ) : null}
      {items ? (
        // Keyed by the active short: a page change remounts the bar
        // at 0 instead of an effect resetting shared state.
        <ShortProgressBar key={activeIndex} readProgress={readActiveProgress} focused={isFocused} inset={shortsInset} />
      ) : null}
      {items && items.length > 1 && windowWidth >= 700 ? (
        <View
          style={[styles.navButtons, windowWidth >= 1024 ? { left: Math.max(8, shortsInset - 58) } : null]}
          pointerEvents="box-none"
        >
          <Pressable
            style={styles.navButton}
            onPress={() => goToShort(activeIndex - 1)}
            accessibilityRole="button"
            accessibilityLabel="Previous Short"
          >
            <MaterialIcons name="keyboard-arrow-up" size={26} color="#FFFFFF" />
          </Pressable>
          <Pressable
            style={styles.navButton}
            onPress={() => goToShort(activeIndex + 1)}
            accessibilityRole="button"
            accessibilityLabel="Next Short"
          >
            <MaterialIcons name="keyboard-arrow-down" size={26} color="#FFFFFF" />
          </Pressable>
        </View>
      ) : null}
      <RequireAuthSheet
        action={authAction}
        onDismiss={() => setAuthAction(null)}
        onSignIn={() => {
          setAuthAction(null);
          openRoot('SignIn');
        }}
      />
    </View>
  );
}

const createRailStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    rail: { alignItems: 'center', gap: spacing.lg },
    railButton: { alignItems: 'center', gap: 2, minWidth: 48, minHeight: 48, justifyContent: 'center' },
    railLabel: {
      color: '#FFFFFF',
      fontSize: 11,
      fontWeight: '500',
      textShadowColor: 'rgba(0,0,0,0.6)',
      textShadowOffset: { width: 0, height: 1 },
      textShadowRadius: 3,
    },
    sheetBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'flex-end' },
    sheetBackdropTap: { flex: 1 },
    // No height here (deepest fix, 29 Nov 2026): this host used to
    // impose its own 72% while the Watch host imposes none — two
    // different frames for one sheet. The comments sheet owns its
    // height at the shared source (the 50% token in
    // VideoCommentsSheet, captured once on open); hosts only anchor
    // it to the bottom via the backdrop, exactly like Watch.
    sheetHost: { backgroundColor: colors.background },
  });

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.playerBackground },
    // SW v148 top bar (YouTube Shorts parity): wordmark left,
    // search right, floating over the stage's top band.
    topBar: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.md,
      paddingTop: spacing.sm,
      zIndex: 5,
    },
    topBarTitle: {
      color: '#FFFFFF',
      fontSize: 19,
      fontWeight: '700',
      textShadowColor: 'rgba(0,0,0,0.6)',
      textShadowOffset: { width: 0, height: 1 },
      textShadowRadius: 3,
    },
    topBarButton: {
      width: 44,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
    },
    navButtons: {
      position: 'absolute',
      left: 14,
      top: '50%',
      marginTop: -52,
      gap: 10,
    },
    navButton: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: 'rgba(0,0,0,0.45)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    page: { width: '100%', backgroundColor: colors.playerBackground, overflow: 'hidden' },
    // SW v108: the centred 9:16 slide column (see shortsColW in
    // the screen). flex:1 = the page's full height; width is the
    // window's own below 1024, the column's on wide screens.
    slideCol: { flex: 1, width: '100%', alignSelf: 'center' },
    heartBurst: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: 'center',
      justifyContent: 'center',
    },
    pausedGlyph: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: 'center',
      justifyContent: 'center',
    },
    soundPillWrap: {
      position: 'absolute',
      top: 12,
      left: 0,
      right: 0,
      alignItems: 'center',
    },
    soundPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      backgroundColor: 'rgba(0,0,0,0.65)',
      borderRadius: 999,
      paddingHorizontal: 12,
      paddingVertical: 7,
      // 44px tap floor (deepest-audit fix): the pill was ~31px tall.
      minHeight: 44,
      justifyContent: 'center',
    },
    soundPillText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600' },
    overlay: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      flexDirection: 'row',
      alignItems: 'flex-end',
      paddingHorizontal: spacing.md,
      // The stage already excludes the bottom nav (and the mini
      // dock when present) — the old nav-height padding dated from
      // the full-bleed stage and floated the title block far above
      // the player's own progress bar (fix round 5, N-6).
      // SW v109 (#34): 48, not spacing.xl — the embed paints its
      // own bottom chrome band inside the iframe (the "0:00/0:50"
      // readout and its progress line), and at spacing.xl the
      // app's channel/title text sat IN that band. 48 lifts the
      // app's whole text stack clear of the embed's band; the
      // app's own 3px progress bar stays at the very edge below.
      paddingBottom: 48,
      gap: spacing.md,
    },
    metaBlock: { flex: 1, minWidth: 0 },
    // minHeight 44 = the tap floor (deepest-audit fix): the row was
    // a 32px target with no hitSlop.
    channelRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginBottom: spacing.sm, minHeight: 44 },
    // SW v148: the channel identity (avatar + name) is its own
    // pressable inside the row now, so the Subscribe pill can
    // sit beside it as a separate target (YouTube Shorts puts
    // the pill right after the channel name).
    channelIdentity: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexShrink: 1, minHeight: 44 },
    subscribePill: {
      backgroundColor: '#FFFFFF',
      borderRadius: 999,
      paddingHorizontal: 12,
      minHeight: 34,
      justifyContent: 'center',
      flexShrink: 0,
    },
    subscribePillOn: { backgroundColor: 'rgba(255,255,255,0.18)' },
    subscribeText: { color: '#0F0F0F', fontSize: 13, fontWeight: '600' },
    subscribeTextOn: { color: '#FFFFFF' },
    channelAvatar: { width: 32, height: 32, borderRadius: 16, backgroundColor: colors.surfaceVariant },
    avatarFallback: { alignItems: 'center', justifyContent: 'center' },
    avatarInitial: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
    channelName: {
      color: '#FFFFFF',
      fontSize: 14,
      fontWeight: '600',
      flexShrink: 1,
      textShadowColor: 'rgba(0,0,0,0.6)',
      textShadowOffset: { width: 0, height: 1 },
      textShadowRadius: 3,
    },
    title: {
      color: '#FFFFFF',
      fontSize: 14,
      lineHeight: 19,
      textShadowColor: 'rgba(0,0,0,0.6)',
      textShadowOffset: { width: 0, height: 1 },
      textShadowRadius: 3,
    },
    metaLine: {
      color: 'rgba(255,255,255,0.85)',
      fontSize: 12,
      marginTop: 4,
      textShadowColor: 'rgba(0,0,0,0.6)',
      textShadowOffset: { width: 0, height: 1 },
      textShadowRadius: 3,
    },
    stateWrap: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.xl,
      gap: spacing.sm,
    },
    stateTitle: { color: '#FFFFFF', fontSize: 17, fontWeight: '600', textAlign: 'center' },
    stateText: { color: 'rgba(255,255,255,0.75)', fontSize: 14, textAlign: 'center' },
    retryButton: {
      marginTop: spacing.md,
      backgroundColor: '#FFFFFF',
      borderRadius: 999,
      paddingHorizontal: spacing.xl,
      minHeight: 44,
      justifyContent: 'center',
    },
    retryText: { color: '#0F0F0F', fontSize: 14, fontWeight: '600' },
  });

import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { goBackOrTab } from '../../navigation/safeBack';
import { StackHeader } from '../../components/layout/StackHeader';
import { StackTabBar } from '../../components/layout/StackTabBar';
import { EmptyState } from '../../components/common/EmptyState';
import { CardActionSheet } from '../../components/common/CardActionSheet';
import { RequireAuthSheet } from '../../components/common/RequireAuthSheet';
import { AddToPlaylistSheet } from '../../features/library';
import { SessionCard } from '../../features/sessions/components/SessionCard';
import { SkeletonCard } from '../../components/video/SkeletonCard';
import { useServerClock } from '../../features/sessions/hooks/useServerClock';
import {
  getMyJoinedSessionIds,
  getSessionJoinTotals,
  listSessionsWithVideos,
  subscribeToSessionList,
  unsubscribe,
  type SessionWithVideo,
} from '../../features/sessions/sessionService';
import { deriveStatus, isJustEnded, sessionControlOf } from '../../features/sessions/stateMachine';
import { useAuth } from '../../features/auth';
import { isSupabaseConfigured } from '../../lib/supabase';
import { fetchVideosMetadata, peekCachedMetadata } from '../../lib/youtube';
import { useMetadataRepaint } from '../../lib/useMetadataRepaint';
import { useDockInset } from '../../features/playback/useDockInset';
import type { RootStackParamList } from '../../navigation/types';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../theme';
import type { SessionStatus } from '../../types/database';

/**
 * Route contract for the sessions stream. These routes are registered
 * in the root navigator and folded into RootStackParamList
 * (src/navigation/types.ts); this alias is kept for the stream's
 * consumers.
 *   Sessions: undefined
 *   SessionWatch: { sessionId: string }
 */
export type SessionsRouteParamList = Pick<
  RootStackParamList,
  'Sessions' | 'SessionWatch'
>;

type Props = NativeStackScreenProps<RootStackParamList, 'Sessions'>;

type VisibleStatus = Exclude<SessionStatus, 'cancelled'>;

/**
 * Catalogue #9 (SW v111): 'just_ended' is a SECTION-ONLY pseudo
 * status — a completed session whose effective end was within the
 * last 30 minutes gets its own section above COMPLETED so the flip
 * from NOW PLAYING is visible, not silent. The session's real
 * status stays 'completed' everywhere (state machine untouched);
 * SessionCard layers the JUST ENDED badge on top itself.
 */
type SectionStatus = VisibleStatus | 'just_ended';

interface Section {
  status: SectionStatus;
  title: string;
  data: SessionWithVideo[];
}

/**
 * One row of the wide-screen grid (SW v111 steer): the sections
 * flattened into header rows, rows of up to `columns` cards, and
 * empty-line rows — the exact structure Home's Sessions chip grid
 * (SW v109) renders, because a SectionList is single-column by
 * construction and cannot lay its items out side by side.
 */
type SessionRow =
  | { kind: 'header'; key: string; status: SectionStatus; title: string; count: number }
  | { kind: 'cards'; key: string; status: SectionStatus; items: SessionWithVideo[] }
  | { kind: 'empty'; key: string; status: SectionStatus };

const SECTION_TITLES: Record<SectionStatus, string> = {
  now_playing: 'NOW PLAYING',
  just_ended: 'JUST ENDED',
  upcoming: 'UPCOMING',
  completed: 'COMPLETED',
};

/**
 * Samagam sessions list — real rows from the `sessions` table joined
 * with their recordings, grouped by the EFFECTIVE status derived from
 * the server clock (state machine), so every device groups identically.
 * Cancelled sessions are not promoted in the list.
 */
export function SessionsListScreen({ navigation, route }: Props) {
  const { colors } = useTheme();
  const dockInset = useDockInset();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // Route param (Home "Live" tab / ?filter=live deep link): 'live' is
  // the ONLY recognised filter and it maps to the real NOW PLAYING
  // status vocabulary — there is no 'live' session status. Any other
  // value (or none) means the full, unfiltered list; an unexpected
  // param must never crash or blank this screen.
  const liveOnly = route.params?.filter === 'live';
  // Presence key hint for the NOW PLAYING cards' count OBSERVERS
  // (never tracked — see useWatchingCount): the signed-in viewer's
  // own id, so opening a session from here reuses the channel the
  // card already opened.
  const { user, isAdmin } = useAuth();
  const presenceKeyHint = user?.id ?? null;
  // SW v137: Save-to-playlist from a session card's ⋯ — sessions
  // always carry a real videos row, so the target is the row id
  // itself; a guest routes to the standard auth sheet.
  const [menuVideoId, setMenuVideoId] = useState<string | null>(null);
  const [playlistVideoId, setPlaylistVideoId] = useState<string | null>(null);
  const [authAction, setAuthAction] = useState<string | null>(null);
  const handleSaveToPlaylist = useCallback(
    (videoId: string) => {
      if (user) setMenuVideoId(videoId);
      else setAuthAction('save this samagam to a playlist');
    },
    [user],
  );
  // Completed-session join totals (APK v3 item 5): batch-fetched for
  // the completed set. When the totals come from the 0017 definer RPC
  // (totalsVerified) they are TRUE totals, displayed to every viewer;
  // the direct-read fallback is displayed ONLY when this viewer may
  // read that session's full roster (admin, or a participant of it —
  // the RLS gate documented in sessionService). Guests and
  // non-participant members see no figure rather than a partial one.
  const [joinTotals, setJoinTotals] = useState<Map<string, number>>(new Map());
  const [totalsVerified, setTotalsVerified] = useState(false);
  const [myJoinedIds, setMyJoinedIds] = useState<Set<string>>(new Set());
  // 15s tick: labels on this screen are minute-granularity, but the
  // UPCOMING → NOW PLAYING flip itself must be SEEN by a user sitting
  // on this screen — the derived sections below re-compute from this
  // tick (server-clock corrected), so the flip lands within one tick
  // with no reload and no manual trigger.
  const { nowMs } = useServerClock(15_000);
  const [items, setItems] = useState<SessionWithVideo[]>([]);
  // When the backend is not configured there is nothing to load.
  const [loading, setLoading] = useState(isSupabaseConfigured);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadingRef = useRef(false);

  const load = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    try {
      const rows = await listSessionsWithVideos();
      setItems(rows);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load Samagams.');
    } finally {
      loadingRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!isSupabaseConfigured) return;
    let cancelled = false;
    listSessionsWithVideos()
      .then((rows) => {
        if (!cancelled) {
          setItems(rows);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'Could not load Samagams.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    // Realtime is a refresh accelerator, never a screen dependency:
    // a subscription failure must degrade to the already-fetched
    // list, never blank the screen (P10 leftover fix — the old
    // fixed-topic subscribe could throw synchronously on remount;
    // see sessionService.uniqueTopic for the verified root cause).
    let channel: ReturnType<typeof subscribeToSessionList> | null = null;
    try {
      channel = subscribeToSessionList(() => void load());
    } catch {
      channel = null;
    }
    return () => {
      cancelled = true;
      void unsubscribe(channel);
    };
  }, [load]);

  const sections = useMemo<Section[]>(() => {
    const grouped: Record<VisibleStatus, SessionWithVideo[]> = {
      now_playing: [],
      upcoming: [],
      completed: [],
    };
    for (const item of items) {
      const effective = deriveStatus({
        storedStatus: item.session.status,
        scheduledStartAt: item.session.scheduled_start_at,
        scheduledEndAt: item.session.scheduled_end_at,
        durationSeconds: item.video?.duration_seconds ?? null,
        nowMs,
      });
      if (effective === 'cancelled') continue;
      grouped[effective].push(item);
    }
    // Completed repeats of the same video collapse to the EARLIEST
    // run (fault 30): the same recording scheduled over and over
    // (test sessions) filled the history with identical rows. A
    // finished samagam is history — it is shown once. Upcoming
    // repeats are NOT deduped: a future re-run is a real event.
    grouped.completed.sort((a, b) =>
      a.session.scheduled_start_at.localeCompare(b.session.scheduled_start_at),
    );
    const seenCompletedVideos = new Set<string>();
    grouped.completed = grouped.completed.filter((item) => {
      const videoId = item.session.video_id;
      if (!videoId) return true;
      if (seenCompletedVideos.has(videoId)) return false;
      seenCompletedVideos.add(videoId);
      return true;
    });
    // Deterministic in-section order: playing/upcoming soonest first
    // (the server query order is not relied on after grouping),
    // completed most-recent first.
    grouped.now_playing.sort((a, b) =>
      a.session.scheduled_start_at.localeCompare(b.session.scheduled_start_at),
    );
    grouped.upcoming.sort((a, b) =>
      a.session.scheduled_start_at.localeCompare(b.session.scheduled_start_at),
    );
    grouped.completed.sort((a, b) =>
      b.session.scheduled_start_at.localeCompare(a.session.scheduled_start_at),
    );
    // Catalogue #9: pull the just-ended sessions out of COMPLETED
    // into their own section (same isJustEnded helper SessionCard
    // uses, control shift included for hosted sessions), so minutes
    // after a session was live the list says JUST ENDED with its
    // real count instead of silently inflating COMPLETED.
    const justEnded = grouped.completed.filter((item) =>
      isJustEnded({
        storedStatus: item.session.status,
        scheduledStartAt: item.session.scheduled_start_at,
        scheduledEndAt: item.session.scheduled_end_at,
        durationSeconds: item.video?.duration_seconds ?? null,
        nowMs,
        control: sessionControlOf(item.session),
      }),
    );
    if (justEnded.length > 0) {
      const justEndedIds = new Set(justEnded.map((i) => i.session.id));
      grouped.completed = grouped.completed.filter((i) => !justEndedIds.has(i.session.id));
    }
    const order: SectionStatus[] = liveOnly
      ? ['now_playing']
      : ['now_playing', 'just_ended', 'upcoming', 'completed'];
    // All three sections always render (fix round 4, Chat 2 #29):
    // with only finished sessions in the data, the page used to
    // show a lone COMPLETED heading and read as if nothing else
    // existed. Empty sections now render with an honest empty line
    // (see renderSectionFooter) — the page structure tells the
    // truth about what is live, what is coming, and what finished.
    if (liveOnly) {
      return grouped.now_playing.length > 0
        ? [{ status: 'now_playing' as VisibleStatus, title: SECTION_TITLES.now_playing, data: grouped.now_playing }]
        : [];
    }
    // The JUST ENDED section renders ONLY when it has rows (catalogue
    // #9): an always-present empty fourth section would be noise the
    // other three sections' honest empty lines already cover.
    return order
      .filter((status) => status !== 'just_ended' || justEnded.length > 0)
      .map((status) => ({
        status,
        title: SECTION_TITLES[status],
        data: status === 'just_ended' ? justEnded : grouped[status],
      }));
  }, [items, nowMs, liveOnly]);

  const handlePressSession = useCallback(
    (sessionId: string) => navigation.navigate('SessionWatch', { sessionId }),
    [navigation],
  );

  // The completed set as a stable string key: the totals effect
  // refetches only when the SET changes (a session flipping to
  // completed), not on every 15s clock tick.
  const completedIdsKey = useMemo(() => {
    const ids: string[] = [];
    for (const item of items) {
      const effective = deriveStatus({
        storedStatus: item.session.status,
        scheduledStartAt: item.session.scheduled_start_at,
        scheduledEndAt: item.session.scheduled_end_at,
        durationSeconds: item.video?.duration_seconds ?? null,
        nowMs,
      });
      if (effective === 'completed') ids.push(item.session.id);
    }
    return ids.sort().join(',');
  }, [items, nowMs]);

  useEffect(() => {
    // State is set only inside the async callback below (never
    // synchronously in the effect body — the set-state-in-effect
    // rule): the empty case clears through the same path.
    const ids = completedIdsKey ? completedIdsKey.split(',') : [];
    let cancelled = false;
    void (async () => {
      if (ids.length === 0) {
        if (!cancelled) {
          setJoinTotals(new Map());
          setTotalsVerified(false);
          setMyJoinedIds(new Set());
        }
        return;
      }
      // RPC-first (migration 0017): verified totals are true totals
      // for everyone — guests included — so the fetch runs without a
      // signed-in user too. The fallback path keeps the roster gate,
      // which needs the viewer's own joined set.
      const res = await getSessionJoinTotals(ids);
      if (cancelled) return;
      setJoinTotals(res.totals);
      setTotalsVerified(res.verified);
      if (res.verified || !user) {
        setMyJoinedIds(new Set());
        return;
      }
      const mine = isAdmin
        ? new Set<string>(ids)
        : await getMyJoinedSessionIds(ids, user.id);
      if (cancelled) return;
      setMyJoinedIds(mine);
    })();
    return () => {
      cancelled = true;
    };
  }, [completedIdsKey, user, isAdmin]);

  // Steer #26 (SW v112): the recordings' own YouTube view counts
  // for the completed set — one batched videos.list call per
  // completed-set change, keyed by session id for the card prop.
  // Hosted sessions (no YouTube id) and unavailable counts simply
  // never enter the map; their cards show no views line.
  const [recordingViews, setRecordingViews] = useState<Map<string, number>>(new Map());
  // SW v113 (#26): funnel landings re-run the resolution below —
  // a batch that failed or came back without a count is retried
  // from the funnel instead of staying missing.
  const funnelTick = useMetadataRepaint();
  useEffect(() => {
    const pairs: { sessionId: string; ytId: string }[] = [];
    for (const item of items) {
      const ytId = item.video?.youtube_video_id ?? null;
      if (!ytId) continue;
      const effective = deriveStatus({
        storedStatus: item.session.status,
        scheduledStartAt: item.session.scheduled_start_at,
        scheduledEndAt: item.session.scheduled_end_at,
        durationSeconds: item.video?.duration_seconds ?? null,
        nowMs,
      });
      if (effective === 'completed') pairs.push({ sessionId: item.session.id, ytId });
    }
    if (pairs.length === 0) return;
    let cancelled = false;
    void fetchVideosMetadata([...new Set(pairs.map((p) => p.ytId))])
      .then((metas) => {
        if (cancelled) return;
        const byYt = new Map(
          metas
            .filter((m) => m.viewCount != null)
            .map((m) => [m.youtubeVideoId, m.viewCount as number] as const),
        );
        // SW v113 (#26 remainder): a pair whose batch copy came
        // back without a viewCount falls back to the funnel's
        // freshest copy (peekCachedMetadata) — another surface
        // (the session's own Watch page, Home) may already hold
        // the real figure. And when the whole batch failed
        // (the .catch below used to swallow it silently), the
        // funnel-repaint subscription under this effect retries
        // the resolution when any fresher copy lands, instead of
        // the line staying missing until the list reloads.
        for (const p of pairs) {
          if (!byYt.has(p.ytId)) {
            const peeked = peekCachedMetadata(p.ytId)?.meta.viewCount;
            if (peeked != null) byYt.set(p.ytId, peeked);
          }
        }
        setRecordingViews((prev) => {
          const next = new Map(prev);
          for (const p of pairs) {
            const v = byYt.get(p.ytId);
            if (v != null) next.set(p.sessionId, v);
          }
          return next;
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [items, nowMs, funnelTick]);

  // Wide screens (audit sweep fix, 28 Nov 2026): SectionList has
  // no multi-column mode in this RN version, so the single-column
  // list instead sits in a centred, width-capped column — session
  // cards stop stretching ~1900px wide with 650px-tall thumbnails.
  // Phones (under the cap) are untouched. At ≥1024 the flattened
  // grid below takes over from this cap entirely.
  const { width: windowWidth } = useWindowDimensions();
  const wideCap = windowWidth >= 900;

  // Wide grid (SW v111 steer, TV ground truth): below 1024 the
  // page is the single-column SectionList exactly as before. At
  // ≥1024 the sections render as a multi-column GRID mirroring
  // Home's Sessions chip grid contract (SW v109): 3 columns at
  // ≥1024, 4 at ≥1600, cards in cells carrying flexBasis /
  // maxWidth of 100/columns % (never bare flex:1, so a short last
  // row cannot stretch a cell to full width). The v110 TV re-check
  // caught this page still showing ONE ~1035×590 card per screen
  // because the v109 grid was applied only to Home's chip strip.
  const columns = windowWidth >= 1600 ? 4 : windowWidth >= 1024 ? 3 : 1;

  // The flattened grid rows: one header row per section, then its
  // cards chunked `columns` per row, or its empty line as a row.
  // Section order, titles and the JUST ENDED section's
  // only-when-non-empty rule are the sections memo's, untouched.
  const sessionRows = useMemo<SessionRow[]>(() => {
    if (columns <= 1) return [];
    const rows: SessionRow[] = [];
    for (const section of sections) {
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
          key: `sc-${section.status}-${chunk[0].session.id}`,
          status: section.status,
          items: chunk,
        });
      }
    }
    return rows;
  }, [sections, columns]);

  // Scroll re-anchor on focus return (catalogue #11, SW v111 —
  // the behaviour Home's Sessions lists shipped with, kept
  // equivalent here across the restructure): returning from
  // SessionWatch can otherwise restore an offset whose section
  // boundaries have shifted (sections mount/unmount as sessions
  // flip), landing mid-heading. Once layout has had a moment to
  // settle, the visible list re-anchors to its top — a clean
  // section boundary. Whichever list is mounted answers; the
  // other ref is null and its call is skipped.
  const sectionListRef = useRef<SectionList<SessionWithVideo, Section> | null>(null);
  const gridListRef = useRef<FlatList<SessionRow> | null>(null);
  useFocusEffect(
    useCallback(() => {
      const t = setTimeout(() => {
        try {
          sectionListRef.current?.scrollToLocation({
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
          gridListRef.current?.scrollToOffset({ offset: 0, animated: false });
        } catch {
          // Grid not mounted (phone layout) — nothing to anchor.
        }
      }, 350);
      return () => clearTimeout(t);
    }, []),
  );

  // Minute-bucketed clock for the CARDS (deepest-audit fix):
  // renderItem used to depend on the raw 15s tick, defeating
  // SessionCard's memo — every card re-rendered every 15s. Card
  // labels are minute-granularity, so they get a minute clock;
  // section grouping above keeps the real 15s value.
  const nowMinute = Math.floor(nowMs / 60_000) * 60_000;
  // One card renderer shared by the phone SectionList and the
  // wide grid — the wrappers differ, the card never does.
  const renderCard = useCallback(
    (item: SessionWithVideo, status: SectionStatus) => (
      <SessionCard
        item={item}
        // Catalogue #9: JUST ENDED rows are completed sessions —
        // the card receives the real status and adds its own
        // just-ended badge/line from the same helper.
        effectiveStatus={status === 'just_ended' ? 'completed' : status}
        nowMs={nowMinute}
        onPress={handlePressSession}
        onSaveToPlaylist={handleSaveToPlaylist}
        presenceKeyHint={presenceKeyHint}
        totalJoined={
          (status === 'completed' || status === 'just_ended') &&
          (totalsVerified || isAdmin || myJoinedIds.has(item.session.id))
            ? (joinTotals.get(item.session.id) ?? null)
            : undefined
        }
        recordingViews={
          status === 'completed' || status === 'just_ended'
            ? (recordingViews.get(item.session.id) ?? null)
            : undefined
        }
      />
    ),
    [
      nowMinute,
      handlePressSession,
      handleSaveToPlaylist,
      presenceKeyHint,
      isAdmin,
      myJoinedIds,
      joinTotals,
      totalsVerified,
      recordingViews,
    ],
  );
  const renderItem = useCallback(
    ({ item, section }: { item: SessionWithVideo; section: Section }) =>
      renderCard(item, section.status),
    [renderCard],
  );

  // Section chrome shared by the phone SectionList and the wide
  // grid's flattened rows — one header and one empty line, so both
  // layouts read identically.
  const sectionEmptyLine = useCallback(
    (status: SectionStatus): string =>
      status === 'now_playing'
        ? 'No samagam is playing right now.'
        : status === 'upcoming'
          ? 'No samagam is scheduled right now — new sessions appear here when they are announced.'
          : status === 'just_ended'
            ? 'No samagam has just ended.'
            : 'No finished samagams yet.',
    [],
  );

  const headerNode = useCallback(
    (status: SectionStatus, title: string, count: number) => (
      <View style={styles.sectionHeader}>
        <Text
          style={[
            styles.sectionTitle,
            // Catalogue #9: JUST ENDED gets the accent title too —
            // it is the section a returning viewer is looking for.
            (status === 'now_playing' || status === 'just_ended') &&
              styles.sectionTitlePlaying,
          ]}
        >
          {title}
        </Text>
        {/* Real section size — a count of the rows actually in this
            group, never a stored or invented number. */}
        <Text style={styles.sectionCount}>{count}</Text>
      </View>
    ),
    [styles],
  );

  const emptyNode = useCallback(
    (status: SectionStatus) => (
      <View style={styles.sectionEmpty}>
        <Text style={styles.sectionEmptyText}>{sectionEmptyLine(status)}</Text>
      </View>
    ),
    [styles, sectionEmptyLine],
  );

  const renderSectionFooter = useCallback(
    ({ section }: { section: Section }) => {
      if (section.data.length > 0) return null;
      return emptyNode(section.status);
    },
    [emptyNode],
  );

  const renderSectionHeader = useCallback(
    ({ section }: { section: Section }) =>
      headerNode(section.status, section.title, section.data.length),
    [headerNode],
  );

  // Wide grid rows: headers and empty lines reuse the SectionList
  // chrome above; card rows lay their cells out with Home's grid
  // contract — gridCell + an inline flexBasis/maxWidth percentage
  // per column count. The SessionCard inside a cell is constrained
  // by the cell (its margin box fills the cell width), so it no
  // longer stretches to the page's centred ~1100 column.
  const renderGridRow = useCallback(
    ({ item: row }: { item: SessionRow }) => {
      if (row.kind === 'header') return headerNode(row.status, row.title, row.count);
      if (row.kind === 'empty') return emptyNode(row.status);
      return (
        <View style={styles.sessionsGridRow}>
          {row.items.map((item) => (
            <View
              key={item.session.id}
              style={[
                styles.gridCell,
                { flexBasis: `${100 / columns}%`, maxWidth: `${100 / columns}%` },
              ]}
            >
              {renderCard(item, row.status)}
            </View>
          ))}
        </View>
      );
    },
    [headerNode, emptyNode, renderCard, styles, columns],
  );

  // Every state of this screen renders under the same top bar. Before
  // this fix the screen had NO header and NO back button in any state:
  // users who arrived from Home (or a shared URL) had no on-screen way
  // out, and the error state told them to "pull down to retry" on a
  // non-scrollable surface with no retry control — a dead end.
  // Bottom bar: activeTab is deliberately null in every state of
  // this screen — Sessions belongs to no main tab, so NO tab may
  // render selected here (P10 leftover fix; it previously passed
  // "Home", which lit the Home slot while the user was on Sessions).
  const topBar = (
    <StackHeader title="Samagam Sessions" onBack={() => goBackOrTab(navigation, 'Home')} />
  );

  if (!isSupabaseConfigured) {
    return (
      <View style={styles.screen}>
        {topBar}
        <EmptyState
          title="Samagams are not available yet"
          message="The backend is not configured in this build, so no sessions can be shown."
        />
        <StackTabBar navigation={navigation} activeTab={null} />
      </View>
    );
  }

  if (loading) {
    // Skeleton cards in the real list geometry (QA issue 16) — the
    // previous state was a lone spinner on an empty page.
    return (
      <View style={styles.screen}>
        {topBar}
        <View style={styles.loadingPad}>
          {/* Same centred column as the loaded list (contentWide) —
              the skeletons used to stretch to the full window width
              on wide screens while the real cards sit in the column
              (loading-state audit, 28 Nov 2026). */}
          <View style={styles.contentWide}>
            <Text style={styles.loadingLabel}>Loading sessions…</Text>
            {/* Section-header skeletons (deepest-audit fix): the
                loaded page opens with NOW PLAYING / UPCOMING /
                COMPLETED headers + count pills; without them the
                headers popped in and every card shifted on load. */}
            {[0, 1].map((s) => (
              <View key={s}>
                <View style={styles.skelHeader}>
                  <View style={styles.skelHeaderTitle} />
                  <View style={styles.skelHeaderCount} />
                </View>
                <SkeletonCard variant="shelf" />
                {s === 0 ? <SkeletonCard variant="shelf" /> : null}
              </View>
            ))}
          </View>
        </View>
        <StackTabBar navigation={navigation} activeTab={null} />
      </View>
    );
  }

  if (error) {
    return (
      <View style={styles.screen}>
        {topBar}
        <EmptyState
          title="Could not load Samagams"
          message={error}
          actionLabel="Try again"
          onAction={() => {
            setLoading(true);
            void load();
          }}
        />
        <StackTabBar navigation={navigation} activeTab={null} />
      </View>
    );
  }

  // Shared by both list variants below, so the wide grid and the
  // phone SectionList behave identically apart from layout.
  const refreshControl = (
    <RefreshControl
      refreshing={refreshing}
      onRefresh={() => {
        setRefreshing(true);
        void load();
      }}
    />
  );
  const listEmptyComponent = liveOnly ? (
    <EmptyState
      title="No live Samagam right now"
      message="No Samagam Session is NOW PLAYING at the moment. Scheduled Samagams appear here as UPCOMING and start playing for everyone together at their scheduled time."
      actionLabel="View all sessions"
      onAction={() => navigation.setParams({ filter: undefined })}
    />
  ) : (
    <EmptyState
      title="No Samagams scheduled"
      message="Samagam Sessions are live samagam broadcasts for the whole sangat — at the scheduled time the samagam plays live for everyone together and everyone joins at the same point: a pre-recorded kirtan samagam played live at that time, or a live channel stream. When one is scheduled it will appear here as UPCOMING, then NOW PLAYING while it runs. Until then, you can watch any samagam from the home feed."
      actionLabel="Browse recordings"
      onAction={() => navigation.navigate('MainTabs', { screen: 'Home' })}
    />
  );

  return (
    <View style={styles.screen}>
      {topBar}
      {columns > 1 ? (
        // Wide grid (SW v111 steer): the sections flattened into
        // header / card-row / empty-line rows (sessionRows), cards
        // in Home's grid cells — a TV shows a real grid of sessions
        // instead of one giant card per screen. No centred column
        // cap here: the cells ARE the width contract, exactly as on
        // Home's grid.
        <FlatList
          ref={gridListRef}
          key={`sessions-grid-${columns}`}
          data={sessionRows}
          keyExtractor={(row) => row.key}
          style={styles.list}
          contentContainerStyle={[sections.length === 0 ? styles.emptyContainer : styles.content, dockInset ? { paddingBottom: dockInset + spacing.xxl } : null]}
          refreshControl={refreshControl}
          renderItem={renderGridRow}
          windowSize={7}
          initialNumToRender={6}
          maxToRenderPerBatch={6}
          updateCellsBatchingPeriod={50}
          removeClippedSubviews
          ListEmptyComponent={listEmptyComponent}
        />
      ) : (
        // Phone / narrow: the single-column SectionList, byte-for-
        // byte the layout this page has always had (centred wide
        // cap included, from 900px up).
        <SectionList
          ref={sectionListRef}
          onScrollToIndexFailed={() => {
            // Re-anchor fallback (catalogue #11, as on Home): if
            // the anchored location cannot be measured (empty
            // first section), land on offset 0 — still a clean
            // top, never mid-heading.
            try {
              sectionListRef.current?.getScrollResponder()?.scrollTo({ y: 0, animated: false });
            } catch {
              // No responder yet — the list is at its top anyway.
            }
          }}
          sections={sections}
          keyExtractor={(item) => item.session.id}
          style={styles.list}
          contentContainerStyle={[sections.length === 0 ? styles.emptyContainer : wideCap ? [styles.content, styles.contentWide] : styles.content, dockInset ? { paddingBottom: dockInset + spacing.xxl } : null]}
          refreshControl={refreshControl}
          renderSectionHeader={renderSectionHeader}
          renderSectionFooter={renderSectionFooter}
          renderItem={renderItem}
          windowSize={7}
          initialNumToRender={6}
          maxToRenderPerBatch={6}
          updateCellsBatchingPeriod={50}
          removeClippedSubviews
          ListEmptyComponent={listEmptyComponent}
          stickySectionHeadersEnabled={false}
        />
      )}
      <StackTabBar navigation={navigation} activeTab={null} />
      <CardActionSheet
        visible={menuVideoId != null}
        onClose={() => setMenuVideoId(null)}
        actions={[
          {
            key: 'playlist',
            label: 'Save to playlist',
            icon: 'playlist-add',
            onPress: () => {
              setPlaylistVideoId(menuVideoId);
              setMenuVideoId(null);
            },
          },
        ]}
      />
      <AddToPlaylistSheet
        visible={playlistVideoId != null}
        userId={user?.id ?? null}
        videoId={playlistVideoId}
        onClose={() => setPlaylistVideoId(null)}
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
  screen: { flex: 1, backgroundColor: colors.background },
  list: { flex: 1, backgroundColor: colors.background },
  content: { paddingTop: spacing.lg, paddingBottom: spacing.xxl },
  contentWide: { width: '100%', maxWidth: 1100, alignSelf: 'center' },
  emptyContainer: { flexGrow: 1 },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.background,
  },
  // No horizontal padding (deepest-audit fix): real SessionCards
  // carry their own marginHorizontal, so the pad's 16px doubled
  // the inset and the skeleton cards sat narrower than the real
  // ones.
  loadingPad: { flex: 1, backgroundColor: colors.background, paddingTop: spacing.lg },
  skelHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.md,
  },
  skelHeaderTitle: { width: 130, height: 20, borderRadius: 4, backgroundColor: colors.surfaceVariant },
  skelHeaderCount: { width: 28, height: 20, borderRadius: 10, backgroundColor: colors.surfaceVariant },
  loadingLabel: { ...typography.body, color: colors.textSecondary, marginBottom: spacing.lg, paddingHorizontal: spacing.lg },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.md,
  },
  sectionCount: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
    backgroundColor: colors.surfaceVariant,
    // Tokenised (deepest-audit fix): pill radius + spacing scale
    // instead of literals. paddingVertical stays 1 — no spacing
    // token exists at that size and bumping it would fatten the pill.
    borderRadius: radii.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: 1,
    overflow: 'hidden',
  },
  sectionEmpty: { paddingHorizontal: spacing.lg, paddingBottom: spacing.md },
  sectionEmptyText: { fontSize: 13, lineHeight: 18, color: colors.textSecondary },
  sectionTitle: {
    ...typography.sectionTitle,
    color: colors.text,
    letterSpacing: 0.3,
  },
  sectionTitlePlaying: { color: colors.accent },
  // Wide grid (SW v111 steer) — Home's grid contract verbatim: a
  // row of session cards with the feed grid's horizontal padding;
  // cells inside carry gridCell + the inline percentage
  // flexBasis/maxWidth. NEVER bare flex:1 on a cell — a short last
  // row would stretch its cells to the full row width.
  sessionsGridRow: { flexDirection: 'row', paddingHorizontal: 10 },
  gridCell: { flexGrow: 0, flexShrink: 0, paddingHorizontal: 6 },
});

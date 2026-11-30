import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { goBackOrTab } from '../../navigation/safeBack';
import { StackHeader } from '../../components/layout/StackHeader';
import { StackTabBar } from '../../components/layout/StackTabBar';
import { EmptyState } from '../../components/common/EmptyState';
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

  // Wide screens (audit sweep fix, 28 Nov 2026): SectionList has
  // no multi-column mode in this RN version, so the list instead
  // sits in a centred, width-capped column — session cards stop
  // stretching ~1900px wide with 650px-tall thumbnails. Phones
  // (under the cap) are untouched.
  const { width: windowWidth } = useWindowDimensions();
  const wideCap = windowWidth >= 900;

  // Minute-bucketed clock for the CARDS (deepest-audit fix):
  // renderItem used to depend on the raw 15s tick, defeating
  // SessionCard's memo — every card re-rendered every 15s. Card
  // labels are minute-granularity, so they get a minute clock;
  // section grouping above keeps the real 15s value.
  const nowMinute = Math.floor(nowMs / 60_000) * 60_000;
  const renderItem = useCallback(
    ({ item, section }: { item: SessionWithVideo; section: Section }) => (
      <SessionCard
        item={item}
        // Catalogue #9: JUST ENDED rows are completed sessions —
        // the card receives the real status and adds its own
        // just-ended badge/line from the same helper.
        effectiveStatus={section.status === 'just_ended' ? 'completed' : section.status}
        nowMs={nowMinute}
        onPress={handlePressSession}
        presenceKeyHint={presenceKeyHint}
        totalJoined={
          (section.status === 'completed' || section.status === 'just_ended') &&
          (totalsVerified || isAdmin || myJoinedIds.has(item.session.id))
            ? (joinTotals.get(item.session.id) ?? null)
            : undefined
        }
      />
    ),
    [
      nowMinute,
      handlePressSession,
      presenceKeyHint,
      isAdmin,
      myJoinedIds,
      joinTotals,
      totalsVerified,
    ],
  );

  const renderSectionFooter = useCallback(
    ({ section }: { section: Section }) => {
      if (section.data.length > 0) return null;
      const line =
        section.status === 'now_playing'
          ? 'No samagam is playing right now.'
          : section.status === 'upcoming'
            ? 'No samagam is scheduled right now — new sessions appear here when they are announced.'
            : section.status === 'just_ended'
              ? 'No samagam has just ended.'
              : 'No finished samagams yet.';
      return (
        <View style={styles.sectionEmpty}>
          <Text style={styles.sectionEmptyText}>{line}</Text>
        </View>
      );
    },
    [styles],
  );

  const renderSectionHeader = useCallback(
    ({ section }: { section: Section }) => (
      <View style={styles.sectionHeader}>
        <Text
          style={[
            styles.sectionTitle,
            // Catalogue #9: JUST ENDED gets the accent title too —
            // it is the section a returning viewer is looking for.
            (section.status === 'now_playing' || section.status === 'just_ended') &&
              styles.sectionTitlePlaying,
          ]}
        >
          {section.title}
        </Text>
        {/* Real section size — a count of the rows actually in this
            group, never a stored or invented number. */}
        <Text style={styles.sectionCount}>{section.data.length}</Text>
      </View>
    ),
    [styles],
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

  return (
    <View style={styles.screen}>
      {topBar}
    <SectionList
      sections={sections}
      keyExtractor={(item) => item.session.id}
      style={styles.list}
      contentContainerStyle={[sections.length === 0 ? styles.emptyContainer : wideCap ? [styles.content, styles.contentWide] : styles.content, dockInset ? { paddingBottom: dockInset + spacing.xxl } : null]}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            void load();
          }}
        />
      }
      renderSectionHeader={renderSectionHeader}
      renderSectionFooter={renderSectionFooter}
      renderItem={renderItem}
      windowSize={7}
      initialNumToRender={6}
      maxToRenderPerBatch={6}
      updateCellsBatchingPeriod={50}
      removeClippedSubviews
      ListEmptyComponent={
        liveOnly ? (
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
        )
      }
      stickySectionHeadersEnabled={false}
    />
      <StackTabBar navigation={navigation} activeTab={null} />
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
});

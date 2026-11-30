/**
 * Open-a-video navigation with dock awareness (Experiment B,
 * SW v112).
 *
 * SW v111 taught HistoryScreen's rows to EXPAND the mini when the
 * tapped video is the one currently docked. The TV Test re-check
 * proved the fix never fired in the live flow: the testers tapped
 * the card in the LIBRARY History shelf (and the Continue
 * Watching rail), whose presses navigated plainly — no store
 * consultation, and by videoRowId alone, so WatchScreen froze a
 * `row:<id>` playerKey that did not match the docked item's key
 * (opened from Home by youtubeVideoId). The hand-off then read as
 * a brand-new item: fresh Watch load (black player, spinner,
 * skeleton) while the mini kept playing, the mini vanishing only
 * when the fresh page's open() finally landed. The harness repro
 * (verify-player-ownership, Exp B section) drives both paths
 * against the real store.
 *
 * This helper is now the ONE way library-style surfaces (Library
 * shelves + rail, History, Home feed, Playlist, Saved) open a
 * video:
 *  - the tapped video IS the live store item (either id form) →
 *    expand() the dock and navigate with ONLY the param form that
 *    produced the docked item's key (watchRouteParamsForItem), so
 *    WatchScreen re-derives exactly that key and its focus
 *    hand-off lands as the same-item expand the store implements.
 *    A docked SESSION item returns to its SessionWatch surface,
 *    exactly as the dock's own expand does.
 *  - anything else → the caller's plain fresh-open navigation,
 *    unchanged.
 *
 * SW v114 (Exp B): the v113 re-check watched the rail tap on a
 * DOCKED video do the full ~10 s /watch reload anyway — the
 * match evidently failed for the rail's key form. The rail's
 * history entries carry the catalogue ROW id; a docked item can
 * hold only the YouTube id (opened from a feed card) with a null
 * row id, and the sync comparison then has no shared identifier
 * to compare. The choke point now bridges through the catalogue
 * row: when the sync match fails and either side is missing its
 * counterpart id, the row is resolved (target's row id, or the
 * docked item's), the store is re-read after the lookup (the
 * dock may have changed meanwhile), and only a true non-match
 * falls through to the plain navigation — exactly one navigation
 * either way. `startSeconds` on the target carries a deliberate
 * resume (History / rail "Left at m:ss") into the plain Watch
 * navigation for plain videos; a docked match ignores it (the
 * dock IS the position) and completed sessions keep their own
 * sessionProgress resume.
 */
import {
  playbackItemMatchesVideo,
  usePlaybackStore,
  watchRouteParamsForItem,
  type PlaybackItem,
} from './playbackStore';
import { fetchVideoByRowId } from '../../lib/videos';

export interface OpenVideoTarget {
  videoRowId?: string | null;
  youtubeVideoId?: string | null;
  /**
   * Deliberate resume position (seconds) for a plain video —
   * the history entry's saved "Left at" place. Carried into
   * the plain Watch navigation; the host's plain player seeks
   * to it at ready. Ignored for docked matches and sessions.
   */
  startSeconds?: number | null;
}

type NavigateFn = (route: string, params?: Record<string, unknown>) => void;

export function openVideoWithDockAwareness(
  navigate: NavigateFn,
  target: OpenVideoTarget,
): void {
  // SW v113 (#53c): device-local history entries for HOSTED
  // videos key on the `hosted:<rowId>` sentinel in their
  // youtubeVideoId field. That sentinel is a storage key, never
  // a YouTube id — strip it here, the one choke point every
  // library-style open passes through, so it can never reach
  // Watch (or a dock match) as a video id. The rowId carries
  // the hosted video's identity on its own.
  const ytId =
    target.youtubeVideoId && !target.youtubeVideoId.startsWith('hosted:')
      ? target.youtubeVideoId
      : null;
  const rowId =
    target.videoRowId ??
    (target.youtubeVideoId?.startsWith('hosted:')
      ? target.youtubeVideoId.slice('hosted:'.length)
      : null);
  const startSeconds =
    target.startSeconds != null && target.startSeconds > 1 ? target.startSeconds : null;

  const navigatePlain = () => {
    if (rowId) {
      navigate('Watch', {
        videoRowId: rowId,
        ...(startSeconds != null ? { startSeconds } : {}),
      });
    } else if (ytId) {
      navigate('Watch', {
        youtubeVideoId: ytId,
        ...(startSeconds != null ? { startSeconds } : {}),
      });
    }
  };
  const expandDocked = (docked: PlaybackItem) => {
    usePlaybackStore.getState().expand();
    if (docked.sessionId) {
      navigate('SessionWatch', { sessionId: docked.sessionId });
    } else {
      navigate('Watch', watchRouteParamsForItem(docked));
    }
  };

  const st = usePlaybackStore.getState();
  const docked = st.item;
  if (
    docked &&
    st.mode !== 'closed' &&
    playbackItemMatchesVideo(docked, rowId, ytId)
  ) {
    expandDocked(docked);
    return;
  }
  // SW v114 bridge: the sync match failed, but one side may
  // simply be missing the identifier the other side carries —
  // the rail's row id against a dock keyed by YouTube id alone,
  // or the reverse. Resolve the catalogue row (the target's row
  // id when present, else the docked item's) and re-match on the
  // row's YouTube id before falling back to a plain navigation.
  const bridgeRowId =
    docked && st.mode !== 'closed'
      ? (rowId ?? (docked.videoRowId && !ytId ? docked.videoRowId : null))
      : null;
  if (docked && bridgeRowId) {
    void fetchVideoByRowId(bridgeRowId)
      .then((row) => {
        const bridgedYt = row?.youtube_video_id ?? null;
        const now = usePlaybackStore.getState();
        // Direction matters: when the TARGET carried the row id,
        // the bridged YouTube id must name the docked item (the
        // match helper checks both id forms). When the DOCK
        // carried the row id, the bridged id must equal the
        // TARGET's YouTube id, and the dock must still be the
        // item the row was bridged from — passing the dock's own
        // row id to the helper would trivially self-match.
        const matches =
          bridgedYt != null &&
          now.item != null &&
          now.mode !== 'closed' &&
          (rowId != null
            ? playbackItemMatchesVideo(now.item, rowId, bridgedYt)
            : now.item.videoRowId === bridgeRowId && bridgedYt === ytId);
        if (matches && now.item) {
          expandDocked(now.item);
        } else {
          navigatePlain();
        }
      })
      .catch(() => navigatePlain());
    return;
  }
  navigatePlain();
}

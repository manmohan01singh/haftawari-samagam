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
 */
import {
  playbackItemMatchesVideo,
  usePlaybackStore,
  watchRouteParamsForItem,
} from './playbackStore';

export interface OpenVideoTarget {
  videoRowId?: string | null;
  youtubeVideoId?: string | null;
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
  const st = usePlaybackStore.getState();
  const docked = st.item;
  if (
    docked &&
    st.mode !== 'closed' &&
    playbackItemMatchesVideo(docked, target.videoRowId ?? null, ytId)
  ) {
    st.expand();
    if (docked.sessionId) {
      navigate('SessionWatch', { sessionId: docked.sessionId });
    } else {
      navigate('Watch', watchRouteParamsForItem(docked));
    }
    return;
  }
  if (target.videoRowId) {
    navigate('Watch', { videoRowId: target.videoRowId });
  } else if (ytId) {
    navigate('Watch', { youtubeVideoId: ytId });
  }
}

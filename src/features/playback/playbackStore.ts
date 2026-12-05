/**
 * Persistent playback store (Phase E — the YouTube-style mini
 * player). ONE player lives at the app root (PlaybackHost) and is
 * never unmounted while an item is active; screens come and go
 * underneath it. This store is the whole contract:
 *
 * - `item`    — what is playing (YouTube embed or hosted file).
 * - `mode`    — 'full' (player sits over the Watch page's slot),
 *               'mini' (YouTube: bar + parked embed; hosted: small
 *               floating view), 'closed' (nothing mounted).
 * - `playing` — last known transport state, fed by the players'
 *               own state events (and by bar taps); the mini bar's
 *               icon reads it.
 * - `slotRect`— the Watch page's measured player slot (window
 *               coordinates + the item key it belongs to). The host
 *               positions the single player exactly over it in full
 *               mode; a stale rect for another item is ignored.
 * - `routeName` — current route, fed by App's NavigationContainer
 *               state changes; the host hides the mini bar on the
 *               session/admin surfaces (design: sessions are the
 *               live event itself and stay self-contained).
 *
 * Session watches (Watch route WITH a sessionId) deliberately do
 * NOT use this store WHILE WATCHING: presence, chat and group sync
 * belong to their screen, so they keep their in-screen player.
 *
 * SessionWatch (YouTube source) DOES use this store while watching
 * since the seamless-player fix (29 Nov 2026): the screen keeps
 * all session logic but owns only a measured slot — the host's
 * single player sits over it, so leaving (dock) and returning
 * (expand) are geometry changes of one instance, never a reload
 * hand-off between the screen's embed and the host's player. The
 * screen drives the instance through playerBridge.ts.
 *
 * Hosted sessions joined that arrangement in the player-system
 * fix (30 Nov 2026): previously SessionWatch mounted its OWN
 * HostedPlayer while the host mounted a second one for the dock,
 * and the two could play the same item at once (full-screen live
 * + floating mini in the user's screenshot). Now the screen owns
 * only a measured slot for hosted sessions too, and drives the
 * host's one instance through the bridge's hosted side.
 *
 * Ownership (playerOwnership.ts): every item key has at most one
 * OWNER — the only mount allowed to be audible/visible. The host
 * owns its items; the Watch rescue, Watch session watches and
 * the active Short claim their keys and displace the host to a
 * parked, paused standby for the duration.
 */
import { create } from 'zustand';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  claimOwnership as claimOwnershipPure,
  releaseOwnership as releaseOwnershipPure,
  type PlayerOwnerId,
} from './playerOwnership';

/**
 * Dock persistence (fix round 6, R5-7): a full page load used to
 * silently delete the docked video — the store is memory-only, so
 * arriving by URL (or any reload) vapourised it. The docked item
 * (and its last position, written by the host every few seconds)
 * now persists; on boot the dock is restored PAUSED at that
 * position — the hand-back rule in PlaybackHost (a mount with a
 * rescuePosition inherits `playing`) keeps it from auto-starting,
 * and its onReady seeks to the saved spot. Close clears it.
 */
const DOCK_STORE_KEY = 'haftawari.dock.v1';

interface PersistedDock {
  item: PlaybackItem;
  seconds: number | null;
}

/** Validate a stored dock payload (shared by the web sync read and
 *  the native async restore below — one acceptance rule for both). */
function parsePersistedDock(raw: string | null): PersistedDock | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PersistedDock;
    if (!parsed.item?.key || parsed.item.kind !== 'youtube' || !parsed.item.youtubeVideoId) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readPersistedDockSync(): PersistedDock | null {
  if (Platform.OS !== 'web') return null;
  try {
    return parsePersistedDock(window.localStorage.getItem(DOCK_STORE_KEY));
  } catch {
    return null;
  }
}

// The last position this module wrote (fix round 6.1, #12):
// minimize() used to persist seconds:null in a separate async
// write that could land AFTER a position write and wipe it — the
// restored dock then had no hand-back and autoplay restarted it
// from 0, playing. One module-level value is now the single
// source every persist carries.
let lastDockSeconds: number | null = null;

function persistDock(item: PlaybackItem | null, seconds?: number | null): void {
  if (item === null) {
    lastDockSeconds = null;
    if (Platform.OS === 'web') {
      try {
        window.localStorage.removeItem(DOCK_STORE_KEY);
      } catch {
        // Private-mode storage denial: persistence is best-effort.
      }
    } else {
      AsyncStorage.removeItem(DOCK_STORE_KEY).catch(() => undefined);
    }
    return;
  }
  if (typeof seconds === 'number') lastDockSeconds = seconds;
  const payload = JSON.stringify({ item, seconds: lastDockSeconds });
  if (Platform.OS === 'web') {
    // Synchronous on web (fix round 6.2, #12): the read side is a
    // sync localStorage read at store creation, and the write now
    // lands in the same tick minimize() runs — an async write
    // racing a fast full reload could be lost, and a lost write
    // reads exactly like "the dock was never restored".
    try {
      window.localStorage.setItem(DOCK_STORE_KEY, payload);
    } catch {
      // Best-effort (see above).
    }
    return;
  }
  AsyncStorage.setItem(DOCK_STORE_KEY, payload).catch(() => undefined);
}

/** The host calls this while the dock plays, so a reload restores
 *  roughly where the listener left off (not from 0). */
export function persistDockPosition(seconds: number): void {
  if (Platform.OS === 'web') {
    const raw = readPersistedDockSync();
    if (!raw) return;
    persistDock(raw.item, Math.floor(seconds));
    return;
  }
  // Native (APK v2): the sync read is web-only, so this used to
  // no-op and the position never reached AsyncStorage — the item
  // the store currently holds IS the docked one, persist against it.
  const item = usePlaybackStore.getState().item;
  if (!item || item.kind !== 'youtube') return;
  persistDock(item, Math.floor(seconds));
}

const restoredDock = readPersistedDockSync();
if (restoredDock?.seconds != null) lastDockSeconds = restoredDock.seconds;

export interface PlaybackItem {
  /** Stable identity of the playing video (player key). */
  key: string;
  kind: 'youtube' | 'hosted';
  youtubeVideoId: string | null;
  videoRowId: string | null;
  title: string;
  channelLine: string;
  thumbnailUrl: string | null;
  /**
   * Session identity, set only when the item was docked FROM a
   * SessionWatch (session docking, 29 Nov 2026): the dock then
   * belongs to that Samagam session — expanding it returns to the
   * Session page (not the plain Watch page), and a still-live
   * session keeps its live-edge discipline in the mini player
   * (PlaybackHost polices the position against the derived edge).
   * Plain Watch items leave all three unset.
   */
  sessionId?: string | null;
  /** The session's scheduled start (ISO) — the edge derives from it. */
  sessionStartedAt?: string | null;
  /**
   * The recording's real duration (seconds), when known — the
   * live edge's cap (live-controls redesign, 29 Nov 2026):
   * PlaybackHost's on-picture live overlay derives the edge from
   * sessionStartedAt + this, exactly as the below-player bar it
   * replaced did. NOT mount-captured by the embed, so
   * SessionWatch may patch it in without an epoch bump.
   */
  sessionDurationSeconds?: number | null;
  /**
   * The session's REAL watching count (presence), patched in by
   * SessionWatch exactly like sessionDurationSeconds — NOT
   * mount-captured, no epoch bump (live-controls redesign v2,
   * 29 Nov 2026): the host overlay's top-left eye chip reads it.
   * Null = not known yet; the overlay then shows its LIVE badge
   * alone and never invents a number.
   *
   * SW v150: this field now carries only the MOUNT-TIME seed.
   * The live value is published to the telemetry store below
   * (usePlaybackTelemetry) — patching it here replaced the whole
   * item object on every presence sync and re-rendered the
   * 5k-line host on a playback cadence (2026-12-05 audit, P1).
   */
  sessionWatchingCount?: number | null;
  /** True when the session was NOW PLAYING at dock time. */
  sessionLive?: boolean;
  /**
   * The instance's last reported position (seconds), patched in
   * by PlaybackHost's position writers at their 5 s cadence (SW
   * v114, TV-test re-check Exp B(c)): the Continue Watching rail
   * merges it over the history entry's stored position, so a
   * video still docked and playing appears in the rail with its
   * live position even before the next history write lands.
   * NOT mount-captured; patching it never bumps an epoch.
   *
   * SW v150: mount-time seed only, like sessionWatchingCount
   * above — the writers publish the live value to the telemetry
   * store, never to this object (2026-12-05 audit, P1).
   */
  lastPositionSeconds?: number | null;
  /**
   * Session presentation (seamless-player fix, 29 Nov 2026): a
   * session item's player is mounted BY THE HOST even while the
   * SessionWatch surface is up — the screen owns a measured slot,
   * never a second player — so the mount-time presentation the
   * session screen used to bake into its own embed travels on the
   * item instead: the frozen start offset (the embed's ?start=)
   * and the chromeless live presentation (controls=0 while NOW
   * PLAYING). Both are mount-captured by the embed, so they may
   * only change together with a `playerEpoch` bump.
   */
  startSeconds?: number;
  /** Chromeless embed (controls=0) — the NOW PLAYING presentation. */
  hideControls?: boolean;
  /**
   * Hosted session presentation (player-system fix, 30 Nov
   * 2026): the hosted player's live-edge cap and the admin
   * pause hold travel on the item now that PlaybackHost owns
   * the instance — SessionWatch patches them in at its existing
   * cadence (the edge ticks once a second while NOW PLAYING;
   * the pause flag changes rarely). Neither is mount-captured
   * by the hosted player, so no epoch bump is needed for them.
   */
  hostedLiveEdgeSeconds?: number | null;
  /** True while an admin pause holds the hosted session. */
  hostedSessionPaused?: boolean;
  // (SW v150: hostedLiveEdgeSeconds above is the mount-time seed
  // only since this round — SessionWatch's 1 s edge writer
  // publishes the live value to the telemetry store below, so
  // the tick no longer replaces this object every second.)
  /**
   * Presentation generation. The host keys a session item's player
   * by `key:playerEpoch`; SessionWatch bumps it ONLY when the
   * presentation itself must change — the live→replay flip when a
   * Samagam ends, or a forced sync too far from the target for a
   * seek (the field-proven remount path). Dock/expand NEVER touch
   * it: those transitions are pure geometry of the one instance.
   */
  playerEpoch?: number;
}

/**
 * Playback telemetry (SW v150 — the 2026-12-05 player audit, P1).
 *
 * The hot fields that change on a PLAYBACK CADENCE — the live
 * position the history writers publish (5 s), a hosted session's
 * live edge (1 s), the presence watching count (per sync) — used
 * to be patched onto the item object above via updateItem. Every
 * patch replaced the item, and PlaybackHost subscribes to the
 * whole item, so the entire 5k-line host (stage tree, overlay,
 * every derivation) re-rendered on those ticks for the whole
 * playback — the JS thread that also services control taps paid
 * a full stage re-render every second, forever. The fields now
 * live HERE, in a separate ephemeral store keyed to the item
 * they belong to:
 *
 * - Writers patch telemetry (keyed by the item key they serve);
 *   a patch for a stale key is dropped, so a late writer can
 *   never paint one item's numbers onto another.
 * - Only the small consumers subscribe: the live overlay's eye
 *   chip (through SessionLiveOverlay's own selector) and the
 *   hosted player's edge cap (through the host's memoized
 *   HostedStagePlayer). The host's stage tree never subscribes,
 *   so a tick re-renders nothing but the reader.
 * - open() seeds telemetry from the new item's mount-time field
 *   values (the item fields above are seeds now); a same-item
 *   re-open leaves telemetry untouched; close() clears it.
 * - Nothing here persists: a restored dock re-seeds from its
 *   item exactly as the item itself is restored.
 */
export interface PlaybackTelemetry {
  lastPositionSeconds: number | null;
  hostedLiveEdgeSeconds: number | null;
  sessionWatchingCount: number | null;
}

interface PlaybackTelemetryState extends PlaybackTelemetry {
  /** The item key the values belong to (null = no item). */
  itemKey: string | null;
  patchTelemetry: (itemKey: string, patch: Partial<PlaybackTelemetry>) => void;
}

export const usePlaybackTelemetry = create<PlaybackTelemetryState>((set) => ({
  itemKey: restoredDock?.item.key ?? null,
  lastPositionSeconds: restoredDock?.item.lastPositionSeconds ?? null,
  hostedLiveEdgeSeconds: restoredDock?.item.hostedLiveEdgeSeconds ?? null,
  sessionWatchingCount: restoredDock?.item.sessionWatchingCount ?? null,
  patchTelemetry: (itemKey, patch) =>
    set((s) => (s.itemKey === itemKey ? { ...s, ...patch } : s)),
}));

/** Re-seed telemetry for a newly opened item (or clear it). */
function resetTelemetryForItem(item: PlaybackItem | null): void {
  usePlaybackTelemetry.setState({
    itemKey: item?.key ?? null,
    lastPositionSeconds: item?.lastPositionSeconds ?? null,
    hostedLiveEdgeSeconds: item?.hostedLiveEdgeSeconds ?? null,
    sessionWatchingCount: item?.sessionWatchingCount ?? null,
  });
}

/**
 * Route params that reproduce an item's key on the Watch surface
 * (Experiment B, SW v111): WatchScreen freezes its playerKey from
 * the route params — the youtubeVideoId when one is passed, else
 * `row:<videoRowId>` — so the SAME video arrives under two
 * different keys depending on which param form the caller used.
 * A docked item opened via one form and re-opened via the other
 * (a History row always passes videoRowId alone) therefore read
 * as a brand-new item in open() below: the mini was killed and
 * the Watch page did a fresh load instead of expanding the dock.
 * A return trip to an item that is already alive must pass ONLY
 * the param form that produced its key, so every downstream key
 * (store item, slotRect, coveredKey, expandKey) stays the docked
 * item's own. Items whose key matches neither form (none today —
 * Watch and SessionWatch build keys in exactly these two forms)
 * fall back to the both-params navigation used before.
 */
export function watchRouteParamsForItem(item: PlaybackItem): {
  videoRowId?: string;
  youtubeVideoId?: string;
} {
  if (item.youtubeVideoId != null && item.key === item.youtubeVideoId) {
    return { youtubeVideoId: item.youtubeVideoId };
  }
  if (item.videoRowId != null && item.key === `row:${item.videoRowId}`) {
    return { videoRowId: item.videoRowId };
  }
  return {
    videoRowId: item.videoRowId ?? undefined,
    youtubeVideoId: item.youtubeVideoId ?? undefined,
  };
}

/**
 * True when a caller-side video reference (either id form, as
 * history rows carry them) names the SAME video as a live store
 * item — matched on whichever identifier both sides actually
 * have, never on the item key alone (see the key-divergence note
 * above: the key is only one of the two id forms, frozen).
 */
export function playbackItemMatchesVideo(
  item: PlaybackItem,
  videoRowId: string | null,
  youtubeVideoId: string | null,
): boolean {
  if (youtubeVideoId != null && item.youtubeVideoId === youtubeVideoId) return true;
  if (videoRowId != null && item.videoRowId === videoRowId) return true;
  return false;
}

export interface SlotRect {
  key: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PlaybackMode = 'closed' | 'full' | 'mini';

interface PlaybackState {
  item: PlaybackItem | null;
  mode: PlaybackMode;
  playing: boolean;
  slotRect: SlotRect | null;
  routeName: string | null;
  /**
   * Which flavour of Watch screen is focused: 'plain' (the
   * persistent player's own screen) or 'session' (a session watch,
   * which has its own in-screen player). A session Watch sits at
   * the same screen position as a plain one, so without this flag
   * the host could draw the persistent player over the session's
   * own player when a session watch is pushed over a plain watch.
   */
  watchKind: 'plain' | 'session';
  /**
   * The session the SessionWatch surface is currently showing
   * (set by SessionWatchScreen on mount, cleared on unmount).
   * The host renders a session item FULL over that screen's slot
   * only when the item's sessionId matches — a docked item from
   * any other session (or a plain video) stays parked/paused
   * there, exactly as before.
   */
  activeSessionId: string | null;
  setActiveSessionId: (sessionId: string | null) => void;
  /**
   * Patch the current item in place (session presentation
   * changes: live→replay flip, forced-sync remount). Identity
   * (key) never changes through this — only presentation fields
   * and the epoch.
   */
  updateItem: (patch: Partial<PlaybackItem>) => void;
  /**
   * The item key the host is actually rendering visibly right now
   * (set by PlaybackHost when its player is on screen in the Watch
   * slot). The Watch screen watches this: if its hand-off is not
   * covered within a few seconds it mounts a rescue player in its
   * own slot rather than leaving a dead poster.
   */
  coveredKey: string | null;
  setCoveredKey: (key: string | null) => void;
  /**
   * The item key whose mini → full EXPAND is still settling
   * (APK v3 item 3b): set by expand() (and by a same-item open()
   * out of mini) to the item's key, cleared when the host reports
   * the item covered in its full slot (setCoveredKey), on
   * minimize/close, and when a different item opens. While it
   * matches, the Watch/SessionWatch surfaces hold their meta
   * content back and keep the slot an empty black box — the
   * player lands FIRST, the title/thumbnail poster after — so an
   * expand reads as one motion (YouTube) instead of the meta
   * popping in ahead of the player (user report, 30 Nov 2026).
   */
  expandKey: string | null;
  /**
   * Playback ownership registry (player-system fix, 30 Nov
   * 2026; playerOwnership.ts holds the pure semantics): item
   * key → the ONE owner allowed to be audible/visible. This
   * replaces the old bare `suppressedKey` flag, which recorded
   * only the rescue case and left every other mount path to
   * folklore. The host reads it to know when it has been
   * displaced to standby (parked + paused) by the Watch rescue
   * or a session watch; claiming is how a hand-off is declared,
   * releasing is how it is handed back.
   */
  ownerByKey: Record<string, PlayerOwnerId>;
  claimOwnership: (key: string, owner: PlayerOwnerId) => void;
  releaseOwnership: (key: string, owner: PlayerOwnerId) => void;
  /**
   * Rescue hand-back position: when the Watch screen's rescue
   * player unmounts, it leaves the position it had reached here;
   * the host's fresh player for the same item seeks to it on
   * ready instead of restarting the recording from 0 (the mini
   * discontinuity Chat 2's runs exposed — a fresh instance also
   * jumps a live stream to the live edge).
   */
  rescuePosition: { key: string; seconds: number } | null;
  setRescuePosition: (position: { key: string; seconds: number } | null) => void;
  /**
   * Whether the mini DOCK is on screen right now (set by
   * PlaybackHost). Tab screens add its height as bottom padding
   * so the dock never covers content or eats its taps (N-3).
   */
  dockVisible: boolean;
  setDockVisible: (visible: boolean) => void;
  /**
   * True while the current mini item is the PERSISTED dock
   * restored at app launch (SW v109, catalogue #2): the dock
   * simply being there on first load read as a bug — nothing
   * said it was yesterday's listening, resumed. The mini chrome
   * prefixes its channel line with "Resumed ·" while this is
   * set. Cleared by any deliberate open/expand/close; a minimize
   * of the same viewing keeps it (it is still the same resumed
   * dock, just re-docked).
   */
  dockRestored: boolean;
  /**
   * The item key whose DOCK-LEAVE animation is in flight (SW
   * v150, the 2026-12-05 audit B1): set by beginDockLeave when
   * the viewer backs out of the Watch surface — the navigation
   * pop is dispatched FIRST, and PlaybackHost animates the
   * stage from the slot geometry to the dock geometry as ONE
   * motion with that transition; only when the animation lands
   * does minimize() flip the mode (the mini chrome mounts on
   * the underlying screen, never settled on the Watch page).
   * Cleared by minimize()/open()/close() — any other landing
   * cancels the flight.
   */
  dockLeaveKey: string | null;
  /**
   * The slot rect the dock-leave flight starts from, captured
   * by beginDockLeave in the same transition as the mark (the
   * leaving screen's cleanup takes the live slotRect away
   * mid-flight; the flight needs the geometry it started
   * from). Null when the slot was not this item's at mark time
   * — the host then lands the dock immediately. Cleared with
   * the mark.
   */
  dockLeaveFrom: SlotRect | null;
  beginDockLeave: () => void;
  open: (item: PlaybackItem) => void;
  /**
   * Land an item DIRECTLY in the dock in one transition (SW
   * v150, audit B3): the Watch beforeRemove fallback for a Back
   * that arrives before the focus hand-off stored the item.
   * The old path ran open() (a full 'full'-mode transition —
   * coveredKey/expand/slot churn) and minimize() back-to-back
   * inside the remove handler; this is the same landing as a
   * single set, with open()'s new-item hygiene (hand-back and
   * settle state cleared, telemetry re-seeded, dock persisted).
   */
  openDocked: (item: PlaybackItem) => void;
  minimize: () => void;
  expand: () => void;
  close: () => void;
  setPlaying: (playing: boolean) => void;
  setSlotRect: (rect: SlotRect | null) => void;
  setRouteName: (name: string | null) => void;
  setWatchKind: (kind: 'plain' | 'session') => void;
}

export const usePlaybackStore = create<PlaybackState>((set, get) => ({
  item: restoredDock?.item ?? null,
  mode: restoredDock ? 'mini' : 'closed',
  playing: false,
  slotRect: null,
  routeName: null,
  watchKind: 'plain',
  activeSessionId: null,
  setActiveSessionId: (activeSessionId) => set({ activeSessionId }),
  updateItem: (patch) =>
    set((s) => (s.item ? { item: { ...s.item, ...patch } } : s)),
  coveredKey: null,
  expandKey: null,
  setCoveredKey: (coveredKey) =>
    set((s) => ({
      coveredKey,
      // The host landing in the full slot ENDS the expand settle.
      expandKey:
        coveredKey != null && coveredKey === s.expandKey ? null : s.expandKey,
    })),
  ownerByKey: {},
  claimOwnership: (key, owner) =>
    set((s) => ({ ownerByKey: claimOwnershipPure(s.ownerByKey, key, owner).owners })),
  releaseOwnership: (key, owner) =>
    set((s) => ({ ownerByKey: releaseOwnershipPure(s.ownerByKey, key, owner) })),
  // A restored dock ALWAYS hands back (fix round 6.1, #12):
  // with a rescuePosition on file, PlaybackHost's hand-back rule
  // mounts the player PAUSED (autoplay = the paused state) and
  // seeks to the saved spot. When the position was lost, the
  // hand-back still applies with 0 — paused at the start beats
  // auto-playing from the start.
  rescuePosition: restoredDock
    ? { key: restoredDock.item.key, seconds: restoredDock.seconds ?? 0 }
    : null,
  setRescuePosition: (rescuePosition) => set({ rescuePosition }),
  dockVisible: false,
  setDockVisible: (dockVisible) => set({ dockVisible }),
  dockRestored: restoredDock != null,
  dockLeaveKey: null,
  dockLeaveFrom: null,
  beginDockLeave: () =>
    set((s) =>
      s.item && s.mode === 'full'
        ? {
            dockLeaveKey: s.item.key,
            dockLeaveFrom:
              s.slotRect != null && s.slotRect.key === s.item.key ? s.slotRect : null,
          }
        : s,
    ),
  open: (item) => {
    // SW v150: telemetry follows the item — a genuinely new
    // item re-seeds it from its mount-time values; a same-item
    // re-open (the focus hand-off) leaves the live values be.
    const prev = get();
    const sameOpen = prev.item?.key === item.key && prev.mode !== 'closed';
    if (!sameOpen) resetTelemetryForItem(item);
    set((s) => {
      const same = s.item?.key === item.key && s.mode !== 'closed';
      return {
        item,
        mode: 'full',
        watchKind: 'plain' as const,
        // A genuinely new item starts from the players' own
        // behaviour (hosted autoplays; the YouTube embed waits for
        // its own tap / API state) — `playing` is corrected by the
        // players' state events as soon as they report.
        playing: same ? s.playing : false,
        // Keep a rect that was already measured FOR THIS ITEM
        // (fix round 6, mini restart): the Watch slot measures on
        // layout/focus, which on a slow phone happens BEFORE the
        // resolve finishes and open() runs — nulling that rect
        // left the host parked forever, the rescue player took
        // over, and minimising then restarted the video in a
        // fresh host player. A rect keyed to this item is this
        // item's slot, whenever it was measured.
        slotRect: same || s.slotRect?.key === item.key ? s.slotRect : null,
        coveredKey: same ? s.coveredKey : null,
        rescuePosition: same ? s.rescuePosition : null,
        // A same-item open() out of mini is an expand (the Watch
        // focus hand-off): mark the settle so the surface holds
        // its meta back until the host covers the slot. A new
        // item clears any stale settle.
        expandKey: same && s.mode === 'mini' ? item.key : same ? s.expandKey : null,
        // Any deliberate open ends the "restored dock" labelling:
        // from here the viewer chose what is on screen.
        dockRestored: false,
        // An open cancels any dock-leave flight (the viewer came
        // back, or a new item replaced the leaving one).
        dockLeaveKey: null,
        dockLeaveFrom: null,
      };
    });
  },
  openDocked: (item) => {
    // SW v150 (audit B3): the single-set dock landing — see the
    // interface note. Telemetry re-seeds for a not-held item;
    // the dock persists exactly as minimize() would persist it.
    const prev = get();
    if (prev.item?.key !== item.key) resetTelemetryForItem(item);
    if (item.kind === 'youtube') persistDock(item);
    set((s) => ({
      item,
      mode: 'mini',
      watchKind: 'plain' as const,
      playing: s.item?.key === item.key ? s.playing : false,
      slotRect: s.slotRect?.key === item.key ? s.slotRect : null,
      coveredKey: null,
      rescuePosition: null,
      expandKey: null,
      dockRestored: false,
      dockLeaveKey: null,
      dockLeaveFrom: null,
    }));
  },
  minimize: () =>
    set((s) => {
      if (!s.item) return s;
      if (s.item.kind === 'youtube') persistDock(s.item);
      // Landing in the dock also completes any dock-leave flight.
      return { mode: 'mini', expandKey: null, dockLeaveKey: null, dockLeaveFrom: null };
    }),
  expand: () =>
    set((s) =>
      s.item
        ? {
            mode: 'full',
            expandKey: s.mode === 'mini' ? s.item.key : s.expandKey,
            dockRestored: false,
          }
        : s,
    ),
  close: () => {
    resetTelemetryForItem(null);
    set((s) => {
      persistDock(null, null);
      // Release the host's claim on the closing item — a claim
      // must never outlive the item it names. Other owners'
      // claims (a rescue mid-hand-back) are theirs to release.
      const ownerByKey = s.item
        ? releaseOwnershipPure(s.ownerByKey, s.item.key, 'host')
        : s.ownerByKey;
      return { item: null, mode: 'closed', playing: false, slotRect: null, coveredKey: null, ownerByKey, rescuePosition: null, expandKey: null, dockRestored: false, dockLeaveKey: null, dockLeaveFrom: null };
    });
  },
  setPlaying: (playing) => set({ playing }),
  setSlotRect: (slotRect) => set({ slotRect }),
  setRouteName: (routeName) => set({ routeName }),
  setWatchKind: (watchKind) => set({ watchKind }),
}));

// Native dock restore (APK v2): persistDock has always WRITTEN to
// AsyncStorage on native, but the read side was web-only (the sync
// localStorage read at store creation), so a docked video never
// came back after an app kill on the phone — the write was dead.
// Restore it here with the web semantics (dock returns PAUSED in
// mini mode, hand-back position on file), but only into a store
// nobody has touched yet: if the user already opened something in
// the moments after launch, their action wins and the stored dock
// is left for persistDock to overwrite as usual.
if (Platform.OS !== 'web' && !restoredDock) {
  void AsyncStorage.getItem(DOCK_STORE_KEY)
    .then((raw) => {
      const dock = parsePersistedDock(raw);
      if (!dock) return;
      const state = usePlaybackStore.getState();
      if (state.item !== null || state.mode !== 'closed') return;
      if (dock.seconds != null) lastDockSeconds = dock.seconds;
      resetTelemetryForItem(dock.item);
      usePlaybackStore.setState({
        item: dock.item,
        mode: 'mini',
        playing: false,
        rescuePosition: { key: dock.item.key, seconds: dock.seconds ?? 0 },
        dockRestored: true,
      });
    })
    .catch(() => undefined);
}

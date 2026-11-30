import { usePlaybackStore } from './playbackStore';

/**
 * Legacy export: the OLD full-width mini strip was 64 tall. The
 * mini is a floating BOX since 30 Nov 2026 (user order — a proper
 * 16:9 box, not a strip), so it no longer reserves any layout
 * space; the constant stays exported for its existing importers.
 */
export const MINI_DOCK_HEIGHT = 64;

/**
 * Bottom inset a tab screen adds to its scroll content while the
 * mini dock is visible. The dock used to be a full-width strip
 * sitting ON the content (fix round 5, N-3 — it covered the
 * Sessions row in You, lower Settings rows, and the bottom row
 * of Home cards, and ate their taps), so screens padded their
 * last rows clear of it. The floating box overlays one corner of
 * the screen instead — exactly like real YouTube's miniplayer,
 * which reserves no space either — so the inset is now always 0
 * and the box simply floats over the feed's corner. The store
 * subscription stays so callers keep their re-render timing.
 */
export function useDockInset(): number {
  usePlaybackStore((s) => s.dockVisible);
  return 0;
}

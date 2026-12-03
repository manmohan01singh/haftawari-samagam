/**
 * Native fullscreen presentation (SW v134 — the deepest
 * fullscreen fix, the user's third device strike).
 *
 * THE DEVICE FACT (APK v13, v14-era and v15 screenshots, pixel
 * measured): on the user's phone the app-level fullscreen
 * engages, the activity rotates, the host's stage takes the
 * landscape fit's ORIGIN — but the PICTURE keeps exactly the
 * portrait stage size (portrait window width × that width ×
 * 9/16), a complete small frame in the top-left of a black
 * landscape screen. The stale layer is the wrapper page inside
 * the WebView: it keeps the layout size of its FIRST layout
 * (the frozen stage size at mount) and neither the RN box's
 * resize nor SW v130's in-page explicit sizing changed the
 * painted result on his engine. Two fix rounds (v128
 * orientation, v130 in-page push) patched around that resize
 * dependency; the dependency itself is the defect.
 *
 * THE REPLACEMENT: on native, a fullscreen embed player is
 * never RESIZED into fullscreen — it is REMOUNTED into it. A
 * page's first layout is the one layout this WebView
 * generation has never failed to honour (every screenshot's
 * small picture is a first-layout size), so the fullscreen
 * mount's wrapper page is BORN at the fullscreen fit: the
 * player element's key carries the presentation, and the
 * presentation flips to 'fs' only once the window has
 * actually rotated to landscape (the orientation lock's work
 * is done), in the same render whose stage/content boxes
 * already carry the landscape fit. Leaving fullscreen flips
 * back and the stage mount is born at the stage size again.
 * Position continuity across the remount is the host's job
 * (its ready-time seek from the continuous time mirrors);
 * this module is only the pure derivation of WHICH
 * presentation a render is in, and of the position a
 * remount should resume at — both testable in plain Node
 * (scripts/verify-v134-flows.mjs).
 *
 * Web is untouched by construction: the presentation is
 * 'stage' there whatever the fullscreen state, so every web
 * element key, prop and code path is byte-identical to
 * SW v133.
 */

export type FsPresentation = 'stage' | 'fs';

export interface FsPresentationArgs {
  /** True on web (Platform.OS === 'web' at the call site). */
  isWeb: boolean;
  /** The host's derived app-level fullscreen state. */
  nativeFs: boolean;
  /** Current window width (dp) — useWindowDimensions. */
  windowWidth: number;
  /** Current window height (dp). */
  windowHeight: number;
}

/**
 * The presentation a render is in. 'fs' requires the window
 * to BE landscape: at the engage tap the window is still
 * portrait (the orientation lock rotates it over the next
 * few hundred ms), and a mount born in that gap would be
 * born at the portrait size — the exact failure being
 * fixed. While the gap lasts the presentation stays
 * 'stage', whose boxes in that same render already carry
 * the portrait fullscreen fit (identical size, no visual
 * step). On a landscape-native window (TV, tablet) the
 * flip is immediate.
 */
export function fsPresentation(args: FsPresentationArgs): FsPresentation {
  if (args.isWeb || !args.nativeFs) return 'stage';
  return args.windowWidth > args.windowHeight ? 'fs' : 'stage';
}

/**
 * The position a fullscreen (or fullscreen-return) remount
 * resumes at, or null when there is nothing to resume:
 * - a LIVE item never resumes at a stored position — a
 *   fresh embed joins at the live edge by itself;
 * - otherwise the freshest continuous mirror wins (the
 *   player's own reports, at most a couple of seconds
 *   stale), then the item's deliberate resume point;
 * - positions of a second or less are not positions —
 *   the mount simply starts at the beginning.
 */
export function fsResumeSeconds(args: {
  live: boolean;
  mirrored: number | null;
  fallback: number | null;
}): number | null {
  if (args.live) return null;
  for (const v of [args.mirrored, args.fallback]) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 1) {
      return Math.floor(v);
    }
  }
  return null;
}

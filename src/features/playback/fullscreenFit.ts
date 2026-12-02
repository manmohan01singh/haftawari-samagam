/**
 * Fullscreen stage fit (SW v130) — the pure geometry the
 * PlaybackHost's app-level fullscreen renders by, extracted so
 * the derivation is testable in plain Node
 * (scripts/verify-v130-flows.mjs) and so every consumer — the
 * RN stage box, the stage's content box, and the size pushed
 * into the native players' wrapper pages — works from the SAME
 * numbers.
 *
 * The fit is the largest centred 16:9 box inside the CURRENT
 * window. It is a pure function of the live window dimensions:
 * callers pass the dimensions of the render they are in, so a
 * rotation after fullscreen engages (window 412×915 → 915×412)
 * yields the landscape fit on the very next render — nothing is
 * captured at engage time and nothing is stored.
 *
 * The arithmetic is byte-for-byte the derivation the host has
 * run since SW v106 (fsFitW / fsFitH and the centred offsets in
 * the fullscreen placement branch); v130 only moves it here and
 * carries it across the native WebView boundary (see the
 * setFullscreenBox note in PlaybackHost).
 */
export interface FullscreenFit {
  /** Stage box width (dp). */
  w: number;
  /** Stage box height (dp). */
  h: number;
  /** Stage box left offset inside the window (dp, centred). */
  left: number;
  /** Stage box top offset inside the window (dp, centred). */
  top: number;
}

export function fullscreenFit(windowWidth: number, windowHeight: number): FullscreenFit {
  const w = Math.min(windowWidth, Math.floor((windowHeight * 16) / 9));
  const h = Math.floor((w * 9) / 16);
  return {
    w,
    h,
    left: Math.round((windowWidth - w) / 2),
    top: Math.round((windowHeight - h) / 2),
  };
}

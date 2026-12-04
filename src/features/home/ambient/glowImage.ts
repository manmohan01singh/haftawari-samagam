/**
 * Pre-rendered glow asset — BASE (native) stub (SW v144).
 *
 * Native does not use this pipeline: its glow image is the
 * thumbnail itself with expo-image's load-time blurRadius
 * (a cached decode-time transform, not a per-frame filter),
 * lightened by AMBIENT_GLOW_NATIVE_OPACITY and shaped by the
 * native backdrop's own ground overlays. This stub exists so
 * the shared import resolves on native with the same
 * signature; the real implementation is glowImage.web.ts.
 */

/** The glow frame's geometry in CSS px (see glowImage.web.ts). */
export interface GlowBakeGeometry {
  frameW: number;
  frameH: number;
  groundColor: string;
  leftX: number;
  rightX: number;
  topY: number;
  runX: number;
  runTop: number;
  runBottom: number;
}

export async function resolveGlowImage(
  _url: string,
  _geom: GlowBakeGeometry,
): Promise<string | null> {
  return null;
}

/** Native stub: no scroll-quiet gate off web. */
export async function whenScrollQuiet(): Promise<void> {
  return;
}

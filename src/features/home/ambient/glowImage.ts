/**
 * Pre-rendered glow asset — BASE (native) stub (SW v144).
 *
 * Native does not use this pipeline: its glow is the field's
 * average colour shaped by the native backdrop's own ground
 * overlays (AmbientBackdrop.tsx). This stub exists so the
 * shared import resolves on native with the same signature;
 * the real implementation is glowImage.web.ts.
 */

/** The glow frame's geometry in CSS px (see glowImage.web.ts). */
export interface GlowBakeGeometry {
  frameW: number;
  frameH: number;
  groundColor: string;
  bleedX: number;
  bleedTop: number;
  bleedBottom: number;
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

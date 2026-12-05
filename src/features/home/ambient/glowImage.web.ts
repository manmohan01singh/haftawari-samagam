/**
 * Pre-rendered glow asset — WEB (SW v144; source rebuilt
 * SW v152).
 *
 * WHY PRE-RENDERED: the v142 web glow was a full-card-size
 * <img> carrying a live CSS `filter: blur(48px)…` inside the
 * scrolling feed. The v144 ablation profile (throttled real
 * browser, identical scripted scroll) measured that layer as
 * the feed's dominant scroll cost: 30 long tasks / 2,765 ms
 * with it, 1 long task / 64 ms without. A CSS mask over the
 * layer re-rastered too (17 / 1,296 ms); an alpha-textured
 * asset broke the bars' backdrop-filter (33 / 2,622 ms). So
 * the painted layer is a plain OPAQUE <img> whose texture is
 * baked ONCE per thumbnail + geometry: no filter, no mask,
 * no alpha — the compositor's fast texture path everywhere.
 * That discipline is unchanged in v152.
 *
 * THE v152 BAKE — the source is the colour FIELD, never the
 * picture (research L1; the v142–v148 glow blurred the
 * thumbnail itself, and its surviving shapes read as dirt):
 * the thumbnail's 10×6 dominant-colour grid (ambientMath's
 * buildFieldGrid — saturation-capped, lightened toward
 * white) is drawn into the frame, softened by a downscale→
 * upscale round trip until no cell structure remains, and
 * then the falloff is BLENDED INTO ITS PIXELS toward the
 * page ground: ground gradients over the four bleed runs,
 * sampled from fieldRunStops, painted horizontal-axis then
 * vertical-axis so the two compose multiplicatively to
 * exactly AMBIENT_FIELD_PEAK · visX · visY — peak 0.50 at
 * the thumbnail's edge, EXACTLY the ground colour at every
 * outer edge of the frame, so the rectangle has no visible
 * boundary and the glow is geometrically confined to the
 * text-free bleed strips (26 px above, 14 px below with a
 * hard zero, 20 px into grid gutters).
 *
 * Results are cached in module memory only (a data URL per
 * thumbnail + geometry, capped at MAX_ENTRIES with oldest-
 * first eviction) — deliberately NOT persisted: the tint
 * cache's AsyncStorage lesson (SW v119 quota) says bulk
 * per-URL payloads stay out of storage; re-baking after a
 * relaunch costs a few ms per card off the cached field.
 *
 * FAILURE = null, never an error state: no field (the
 * sample read failed — CORS, network, decode) or a canvas
 * failure → null, and the backdrop falls back to the field
 * colour blob, or to no glow.
 */
import {
  AMBIENT_FIELD_GRID_H,
  AMBIENT_FIELD_GRID_W,
  fieldRunStops,
  type AmbientField,
} from './ambientMath';
import { resolveAmbientField } from './ambientCache';

export interface GlowBakeGeometry {
  /** The glow frame's size (CSS px) — SW v152: the frame is
   *  the thumbnail's box grown by the bleeds (26 above, 14
   *  below, the side bleed into grid gutters). */
  frameW: number;
  frameH: number;
  /** The theme's page ground (#RRGGBB) — the fades blend
   *  toward it, so the asset is ground-specific. */
  groundColor: string;
  /** Bleed run lengths (frame px), each anchored AT the
   *  thumbnail's edge and reaching full ground at the
   *  frame's edge. bleedX is 0 on full-bleed cards (the
   *  field runs off the screen edge; no horizontal fade is
   *  painted). */
  bleedX: number;
  bleedTop: number;
  bleedBottom: number;
}

const BAKE_W = 200;
const MAX_ENTRIES = 200;

const resolved = new Map<string, string | null>();
const inFlight = new Map<string, Promise<string | null>>();

/**
 * Bakes run OFF the scroll path: serialized one at a time,
 * each waiting for an idle slot AND for scroll quiet. The
 * v144 profile's lessons, in order: with the assets already
 * baked, the full glow scrolls at 0 long tasks — the entire
 * residual cost was mount-time bake work (canvas + JPEG
 * encode) landing inside scroll frames; and a plain
 * requestIdleCallback was not enough, because its timeout
 * forces execution mid-scroll anyway. So a bake starts only
 * when no scroll/wheel/touch activity has been seen for
 * ~300 ms: during a fling no halos bake at all, and they
 * settle in just after the user stops — which is when they
 * are looking at the cards. At load (no scroll yet) bakes
 * proceed at the first idle slot.
 */
let lastScrollActivityAt = -Infinity;
if (typeof window !== 'undefined') {
  const note = () => {
    lastScrollActivityAt = performance.now();
  };
  // Capture phase: RN Web scrolls a nested element, whose
  // scroll events do not bubble but are seen on the way down.
  window.addEventListener('scroll', note, { capture: true, passive: true });
  window.addEventListener('wheel', note, { passive: true });
  window.addEventListener('touchmove', note, { passive: true });
}
const SCROLL_QUIET_MS = 300;
/**
 * Resolves once scrolling has been quiet for ~300 ms. The
 * backdrop also holds each finished asset until this fires
 * before painting it in, so neither the bake NOR the
 * paint-in of a glow layer ever lands inside a scroll frame.
 */
export async function whenScrollQuiet(): Promise<void> {
  for (;;) {
    const quietFor = performance.now() - lastScrollActivityAt;
    if (quietFor >= SCROLL_QUIET_MS) return;
    await new Promise((r) => setTimeout(r, Math.min(SCROLL_QUIET_MS - quietFor + 20, 160)));
  }
}

const idleWait: () => Promise<void> =
  typeof window !== 'undefined' && 'requestIdleCallback' in window
    ? () =>
        new Promise((resolve) => {
          (
            window as unknown as {
              requestIdleCallback: (fn: () => void, opts?: { timeout: number }) => void;
            }
          ).requestIdleCallback(() => resolve(), { timeout: 600 });
        })
    : () => new Promise((resolve) => setTimeout(resolve, 50));

let bakeChain: Promise<unknown> = Promise.resolve();
function enqueueBake<T>(task: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    await whenScrollQuiet();
    await idleWait();
    return task();
  };
  const result = bakeChain.then(run, run);
  bakeChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function cacheKey(url: string, g: GlowBakeGeometry): string {
  const bucket = (n: number) => Math.round(n / 4);
  return `${url}|f152|${bucket(g.frameW)}x${bucket(g.frameH)}|${bucket(g.bleedX)}|${bucket(g.bleedTop)}|${bucket(g.bleedBottom)}|${g.groundColor}`;
}

function remember(key: string, value: string | null): void {
  resolved.delete(key);
  resolved.set(key, value);
  while (resolved.size > MAX_ENTRIES) {
    const oldest = resolved.keys().next().value;
    if (oldest === undefined) break;
    resolved.delete(oldest);
  }
}

/**
 * Bake the glow asset for a thumbnail URL at a frame
 * geometry: a data URL of the thumbnail's colour FIELD with
 * the bleed falloffs dissolved into its pixels toward the
 * page ground — or null when the field cannot be sampled or
 * the canvas fails. Deduplicated per URL + geometry; never
 * rejects. The field resolution rides the shared ambient
 * extraction (its own concurrency limiter); only the canvas
 * work joins the scroll-quiet bake queue.
 */
export function resolveGlowImage(url: string, geom: GlowBakeGeometry): Promise<string | null> {
  const key = cacheKey(url, geom);
  const known = resolved.get(key);
  if (known !== undefined) {
    remember(key, known);
    return Promise.resolve(known);
  }
  const existing = inFlight.get(key);
  if (existing) return existing;
  const promise = (async () => {
    try {
      const field = await resolveAmbientField(url);
      if (!field) {
        remember(key, null);
        return null;
      }
      return await enqueueBake(async () => {
        try {
          const dataUrl = bake(field, geom);
          remember(key, dataUrl);
          return dataUrl;
        } catch {
          remember(key, null);
          return null;
        }
      });
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, promise);
  return promise;
}

/** Parse a #RRGGBB theme token into rgb components (the
 *  backdrop passes the theme's page ground; anything else
 *  falls back to the standard light ground). */
function parseGround(hex: string): { r: number; g: number; b: number } {
  const m = hex.match(/^#([0-9a-f]{6})$/i);
  if (!m) return { r: 248, g: 248, b: 248 };
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function runStops(
  gradient: CanvasGradient,
  r: number,
  g: number,
  b: number,
  peakAxis: boolean,
): void {
  for (const s of fieldRunStops(peakAxis)) {
    gradient.addColorStop(s.offset, `rgba(${r}, ${g}, ${b}, ${s.ground})`);
  }
}

function bake(field: AmbientField, g: GlowBakeGeometry): string | null {
  if (g.frameW <= 0 || g.frameH <= 0) return null;
  const scale = BAKE_W / g.frameW;
  const W = BAKE_W;
  const H = Math.max(2, Math.round(g.frameH * scale));
  const main = document.createElement('canvas');
  main.width = W;
  main.height = H;
  const ctx = main.getContext('2d');
  if (!ctx) return null;

  // 1 — THE FIELD: the 10×6 cell grid drawn over the whole
  // frame with high-quality smoothing. The cells are already
  // pure colour (the averaging destroyed the picture); the
  // upscale interpolation is the field's own gradient.
  const grid = document.createElement('canvas');
  grid.width = AMBIENT_FIELD_GRID_W;
  grid.height = AMBIENT_FIELD_GRID_H;
  const gtx = grid.getContext('2d');
  if (!gtx) return null;
  field.cells.forEach((cell, i) => {
    gtx.fillStyle = `rgb(${cell.r}, ${cell.g}, ${cell.b})`;
    gtx.fillRect(i % AMBIENT_FIELD_GRID_W, Math.floor(i / AMBIENT_FIELD_GRID_W), 1, 1);
  });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(grid, 0, 0, W, H);

  // 2 — SOFTEN: downscale by 3, then draw back up with
  // smoothing — the classic cheap blur, and enough that no
  // cell boundary can survive into the painted halo.
  const small = document.createElement('canvas');
  small.width = Math.max(2, Math.floor(W / 3));
  small.height = Math.max(2, Math.floor(H / 3));
  const sctx = small.getContext('2d');
  if (sctx) {
    sctx.drawImage(main, 0, 0, small.width, small.height);
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(small, 0, 0, W, H);
  }

  // 3 — THE FALLOFF, blended toward the page ground. Each
  // gradient runs from the thumbnail's edge (its run's
  // inner end) out to the frame's edge, sampled from
  // fieldRunStops; painting the horizontal pair first and
  // the vertical pair second multiplies the two axes'
  // visibilities, so the composite field strength is
  // exactly AMBIENT_FIELD_PEAK · visX · visY — and at every
  // frame edge the pixels ARE the ground colour, so the
  // rectangle has no visible boundary. The asset stays
  // OPAQUE (alpha layers are what the bars' backdrop-filter
  // chokes on — the v144 measurement).
  const { r, g: gg, b } = parseGround(g.groundColor);
  const bleedX = g.bleedX * scale;
  if (bleedX >= 1) {
    const gradL = ctx.createLinearGradient(bleedX, 0, 0, 0);
    runStops(gradL, r, gg, b, false);
    ctx.fillStyle = gradL;
    ctx.fillRect(0, 0, bleedX, H);
    const gradR = ctx.createLinearGradient(W - bleedX, 0, W, 0);
    runStops(gradR, r, gg, b, false);
    ctx.fillStyle = gradR;
    ctx.fillRect(W - bleedX, 0, bleedX, H);
  }
  const bleedTop = Math.max(1, g.bleedTop * scale);
  const gradT = ctx.createLinearGradient(0, bleedTop, 0, 0);
  runStops(gradT, r, gg, b, true);
  ctx.fillStyle = gradT;
  ctx.fillRect(0, 0, W, bleedTop);
  const bleedBottom = Math.max(1, g.bleedBottom * scale);
  const gradB = ctx.createLinearGradient(0, H - bleedBottom, 0, H);
  runStops(gradB, r, gg, b, true);
  ctx.fillStyle = gradB;
  ctx.fillRect(0, H - bleedBottom, W, H);

  // Opaque JPEG — small, and on the compositor's fast path.
  return main.toDataURL('image/jpeg', 0.85);
}

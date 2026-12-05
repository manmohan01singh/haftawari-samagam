/**
 * Pre-rendered glow asset — WEB (SW v144).
 *
 * WHY THIS EXISTS: the v142 web glow was a full-card-size
 * <img> carrying a live CSS `filter: blur(48px) saturate(…)
 * brightness(…)` inside the scrolling feed. The v144 ablation
 * profile (throttled real browser, identical scripted scroll)
 * measured that layer as the feed's dominant scroll cost:
 * 30 long tasks / 2,765 ms with it, 1 long task / 64 ms with
 * the glow layers merely display:none'd. A first fix attempt
 * (pre-blurred asset + a CSS radial mask for the fade) still
 * cost 17 long tasks / 1,296 ms — the MASK over the big layer
 * re-rasters on scroll too; with the mask removed the same
 * asset scrolled at 0 long tasks. And the fade could not
 * live in the asset's ALPHA either (see WHY BLENDED below).
 * So the fade lives HERE, blended into the texture's pixels,
 * and the painted layer is a plain opaque <img>.
 *
 * THE BAKE, once per thumbnail + frame geometry: the
 * thumbnail (the same small mqdefault variant the tint
 * extraction already fetches) is drawn into a small canvas
 * at the glow frame's aspect, softened by a downscale→
 * upscale round trip plus a small canvas blur, lifted
 * (saturate/brightness) and washed toward white
 * (AMBIENT_GLOW_WASH_ALPHA — the lightness bound that keeps
 * the halo from ever reading as a dark shadow), and finally
 * the separable edge fades are BLENDED INTO ITS PIXELS
 * toward the page ground (gradients of the ground colour
 * sampled from AMBIENT_GLOW_EDGE_STOPS): visibility is the
 * product of a horizontal and a vertical smoothstep factor,
 * each reaching exactly zero at the glow box's edges, where
 * the asset's pixels ARE the ground colour — so its
 * rectangular boundary is invisible on the ground.
 *
 * WHY BLENDED, NOT ALPHA: the first v144 bake dissolved
 * into transparency (an alpha WebP) — and the profile
 * caught the bars' backdrop-filter re-rendering
 * expensively against the big alpha layers (33 long tasks /
 * 2,622 ms; the same assets flattened opaque in-page: 4 /
 * 280 ms, the residue being the flattening observer's own
 * work). An OPAQUE asset takes the compositor's fast
 * texture path everywhere, backdrop-filter included. The
 * one compromise: where the glow box overlaps a neighbour's
 * body (the crown strip), the fade zone's pixels are
 * ground-tinted rather than truly transparent — the two
 * light grounds sit within ~3% of the card surface, and the
 * fade there is already ≥ 84% ground, so the difference is
 * below perception (the same trade v142's overlays made,
 * without their incomplete bottom fade or linear ramps).
 *
 * Results are cached in module memory only (a data URL per
 * thumbnail + geometry, capped at MAX_ENTRIES with oldest-
 * first eviction) — deliberately NOT persisted: the tint
 * cache's AsyncStorage lesson (SW v119 quota) says bulk
 * per-URL payloads stay out of storage; re-baking after a
 * relaunch costs a few ms per card off cached image bytes.
 *
 * FAILURE = null, never an error state: a host that refuses
 * CORS taints the canvas and the bake throws — the backdrop
 * then falls back to the extracted pastel blob, or to no
 * glow (extraction has the same CORS limit, so the two fall
 * together, exactly as tint behaviour has worked since v135).
 */
import {
  AMBIENT_GLOW_EDGE_STOPS,
  AMBIENT_GLOW_WASH_ALPHA,
  extractionUrlFor,
} from './ambientMath';

export interface GlowBakeGeometry {
  /** The glow frame's size (CSS px) — SW v148: the frame IS
   *  the glow box (the thumbnail's box + the halo on every
   *  side); the bake canvas takes its aspect from this. */
  frameW: number;
  frameH: number;
  /** The theme's page ground (#RRGGBB) — the fades blend
   *  toward it, so the asset is ground-specific. */
  groundColor: string;
  /** Fade run lengths (frame px), each anchored AT the
   *  frame's own edge and reaching full strength one run
   *  inward — SW v148: every run is the halo's width, so the
   *  falloff is the same distance in all four directions
   *  from the thumbnail the frame surrounds. runX is the
   *  side bleed (0 on full-bleed cards: the halo runs off
   *  the screen edge and no horizontal fade is painted). */
  runX: number;
  runTop: number;
  runBottom: number;
}

const BAKE_W = 200;
const MAX_ENTRIES = 200;
const LOAD_TIMEOUT_MS = 6000;

const resolved = new Map<string, string | null>();
const inFlight = new Map<string, Promise<string | null>>();

/**
 * Bakes run OFF the scroll path: serialized one at a time,
 * each waiting for an idle slot AND for scroll quiet. The
 * v144 profile's lessons, in order: with the assets already
 * baked, the full glow + bars scroll at 0 long tasks — the
 * entire residual cost was mount-time bake work (canvas +
 * JPEG encode) landing inside scroll frames; and a plain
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
  return `${url}|${bucket(g.frameW)}x${bucket(g.frameH)}|${bucket(g.runX)}|${bucket(g.runTop)}|${g.groundColor}`;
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

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error('glow image load timeout')), LOAD_TIMEOUT_MS);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      clearTimeout(timer);
      reject(new Error('glow image load failed'));
    };
    if (!src.startsWith('data:')) {
      img.crossOrigin = 'anonymous';
    }
    img.src = src;
  });
}

/**
 * Bake the glow asset for a thumbnail URL at a frame
 * geometry: a data URL of the softened, lifted, white-washed
 * thumbnail with the edge fades dissolved into its alpha —
 * or null when the pixels cannot be read (CORS) or the image
 * cannot load. Deduplicated per URL + geometry; never
 * rejects.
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
  const promise = enqueueBake(async () => {
    try {
      const img = await loadImage(extractionUrlFor(url));
      const dataUrl = bake(img, geom);
      remember(key, dataUrl);
      return dataUrl;
    } catch {
      remember(key, null);
      return null;
    } finally {
      inFlight.delete(key);
    }
  });
  inFlight.set(key, promise);
  return promise;
}

function groundStops(gradient: CanvasGradient, r: number, g: number, b: number): void {
  for (const s of AMBIENT_GLOW_EDGE_STOPS) {
    gradient.addColorStop(s.offset, `rgba(${r}, ${g}, ${b}, ${s.ground})`);
  }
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

function bake(img: HTMLImageElement, g: GlowBakeGeometry): string | null {
  if (g.frameW <= 0 || g.frameH <= 0) return null;
  const scale = BAKE_W / g.frameW;
  const W = BAKE_W;
  const H = Math.max(2, Math.round(g.frameH * scale));
  const main = document.createElement('canvas');
  main.width = W;
  main.height = H;
  const ctx = main.getContext('2d');
  if (!ctx) return null;

  // Cover-draw with a slight overscan, so the softening steps
  // never pull a hard image edge (or transparency) into frame.
  const drawScale = Math.max(W / img.naturalWidth, H / img.naturalHeight) * 1.08;
  const dw = img.naturalWidth * drawScale;
  const dh = img.naturalHeight * drawScale;
  const dx = (W - dw) / 2;
  const dy = (H - dh) / 2;
  try {
    // Canvas filter support varies; where it exists it gives
    // the lift + a first softening in the same pass. Where it
    // does not, the draw is plain and the resampling below
    // still softens — the bake never depends on it.
    if ('filter' in ctx) {
      ctx.filter = 'saturate(1.35) brightness(1.07) blur(2px)';
    }
  } catch {
    /* plain draw */
  }
  ctx.drawImage(img, dx, dy, dw, dh);
  try {
    if ('filter' in ctx) ctx.filter = 'none';
  } catch {
    /* noop */
  }

  // Soften: downscale by 2, then draw back up with smoothing —
  // the classic cheap blur, and all the glow ever needs (its
  // destination is a halo, not a picture).
  const small = document.createElement('canvas');
  small.width = Math.max(2, Math.floor(W / 2));
  small.height = Math.max(2, Math.floor(H / 2));
  const sctx = small.getContext('2d');
  if (sctx) {
    sctx.drawImage(main, 0, 0, small.width, small.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(small, 0, 0, W, H);
  }

  // The lightness bound: wash toward white so the halo's
  // darkest pixel is bounded — a soft light aura on the light
  // grounds, never a dark shadow (the user's v142 verdict).
  ctx.fillStyle = `rgba(255, 255, 255, ${AMBIENT_GLOW_WASH_ALPHA})`;
  ctx.fillRect(0, 0, W, H);

  // The separable edge fades, blended toward the page
  // ground. Each gradient runs from a box edge (full ground —
  // the glow is dissolved there) inward over its run (no
  // ground — the glow is at full strength); painting the
  // horizontal pair and the vertical pair in sequence
  // multiplies the two axes' visibility factors, exactly the
  // shared profile. The asset stays OPAQUE (see the header:
  // alpha layers are what the bars' backdrop-filter chokes
  // on), and at the box edges its pixels are the ground
  // colour itself, so the rectangle has no visible boundary.
  const { r, g: gg, b } = parseGround(g.groundColor);
  // SW v148: every fade is anchored AT the frame's own edge —
  // the frame IS the halo box, so full ground at the edge and
  // full strength one run inward, on all four sides alike.
  const runX = g.runX * scale;
  if (runX >= 1) {
    const gradL = ctx.createLinearGradient(0, 0, runX, 0);
    groundStops(gradL, r, gg, b);
    ctx.fillStyle = gradL;
    ctx.fillRect(0, 0, runX, H);
    const gradR = ctx.createLinearGradient(W, 0, W - runX, 0);
    groundStops(gradR, r, gg, b);
    ctx.fillStyle = gradR;
    ctx.fillRect(W - runX, 0, runX, H);
  }
  const runTop = g.runTop * scale;
  const gradT = ctx.createLinearGradient(0, 0, 0, runTop);
  groundStops(gradT, r, gg, b);
  ctx.fillStyle = gradT;
  ctx.fillRect(0, 0, W, runTop);
  const runBottom = g.runBottom * scale;
  const gradB = ctx.createLinearGradient(0, H, 0, H - runBottom);
  groundStops(gradB, r, gg, b);
  ctx.fillStyle = gradB;
  ctx.fillRect(0, H - runBottom, W, runBottom);

  // Opaque JPEG — small, and on the compositor's fast path.
  // Throws on a tainted canvas (non-CORS host) — the caller
  // turns that into the null fallback.
  return main.toDataURL('image/jpeg', 0.85);
}

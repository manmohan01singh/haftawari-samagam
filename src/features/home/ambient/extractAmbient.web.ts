/**
 * Ambient tint extraction — WEB (SW v135).
 *
 * The thumbnail is drawn into a tiny off-screen canvas (24×14 —
 * colour truth needs a handful of pixels, not the full frame) and
 * the pixels are aggregated by the shared ambientMath. The image
 * is requested with crossOrigin='anonymous': i.ytimg.com serves
 * `Access-Control-Allow-Origin: *` (verified 3 Dec 2026), and
 * data-URI thumbnails are same-origin by nature. If a host ever
 * refuses CORS the canvas taints, getImageData throws, and the
 * card simply gets NO tint — a silent fallback, never an error
 * state (the user's locked rule for this feature).
 */
import {
  analysePixels,
  buildFieldGrid,
  extractionUrlFor,
  type AmbientField,
  type AmbientTint,
} from './ambientMath';

/** The shared sample read (SW v152): the frame is drawn once
 *  at this width — small enough to be cheap, large enough for
 *  the 10×6 field grid's box averages to be honest. */
const FRAME_W = 160;
const LOAD_TIMEOUT_MS = 6000;

export interface AmbientSample {
  tint: AmbientTint;
  field: AmbientField;
}

/**
 * One image load + one canvas read producing BOTH ambient
 * products (SW v152): the extracted tint (unchanged contract
 * — the diagnostics subject and the fallbacks' colour
 * source) and the colour FIELD the v152 glow paints from.
 * They share the read because they share its failure mode:
 * a host that refuses CORS taints the canvas and both fall
 * together, exactly as tint behaviour has worked since v135.
 */
export async function extractAmbientSample(url: string): Promise<AmbientSample | null> {
  if (typeof document === 'undefined') return null;
  const src = extractionUrlFor(url);
  try {
    const img = await loadImage(src);
    const scale = Math.min(1, FRAME_W / Math.max(1, img.naturalWidth));
    const w = Math.max(2, Math.round(img.naturalWidth * scale));
    const h = Math.max(2, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const imageData = ctx.getImageData(0, 0, w, h);
    const tint = analysePixels(imageData.data, w * h);
    const field = buildFieldGrid(imageData.data, w, h);
    if (!tint || !field) return null;
    return { tint, field };
  } catch {
    // CORS taint, network failure, decode failure — no sample.
    return null;
  }
}

export async function extractAmbientColours(url: string): Promise<AmbientTint | null> {
  const sample = await extractAmbientSample(url);
  return sample ? sample.tint : null;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error('ambient image load timeout')), LOAD_TIMEOUT_MS);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      clearTimeout(timer);
      reject(new Error('ambient image load failed'));
    };
    if (!src.startsWith('data:')) {
      img.crossOrigin = 'anonymous';
    }
    img.src = src;
  });
}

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
import { analysePixels, extractionUrlFor, type AmbientTint } from './ambientMath';

const SAMPLE_W = 24;
const SAMPLE_H = 14;
const LOAD_TIMEOUT_MS = 6000;

export async function extractAmbientColours(url: string): Promise<AmbientTint | null> {
  if (typeof document === 'undefined') return null;
  const src = extractionUrlFor(url);
  try {
    const img = await loadImage(src);
    const canvas = document.createElement('canvas');
    canvas.width = SAMPLE_W;
    canvas.height = SAMPLE_H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, SAMPLE_W, SAMPLE_H);
    const imageData = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H);
    return analysePixels(imageData.data, SAMPLE_W * SAMPLE_H);
  } catch {
    // CORS taint, network failure, decode failure — no tint.
    return null;
  }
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

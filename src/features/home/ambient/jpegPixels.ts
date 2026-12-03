/**
 * JPEG → RGBA pixels, pure JS (SW v135; direct-bytes path v139).
 *
 * The ambient extractor needs a thumbnail's actual pixels.
 * jpeg-js is a pure-JS codec — no native module, no dev client —
 * so the APK can do this on-device. Since SW v139 the native
 * extractor decodes the downloaded JPEG bytes directly and
 * stride-samples the decoded buffer (the v135 route through
 * expo-file-system + expo-image-manipulator was two extra native
 * legs whose failures were indistinguishable from "no tint").
 * This file is platform-free on purpose: the verify harness
 * drives it for real in Node against generated JPEG fixtures.
 */
import { decode } from 'jpeg-js';

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP: Record<string, number> = {};
for (let i = 0; i < B64_ALPHABET.length; i += 1) {
  B64_LOOKUP[B64_ALPHABET[i]] = i;
}

/**
 * Base64 → bytes without a Buffer/atob dependency (Hermes has no
 * Buffer; atob is not guaranteed). Whitespace is skipped, padding
 * handled; invalid characters throw (callers treat as no-tint).
 */
export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  const out = new Uint8Array(Math.max(0, Math.floor((clean.length * 3) / 4) - padding));
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64_LOOKUP[clean[i]];
    const b = B64_LOOKUP[clean[i + 1]];
    const c = clean[i + 2] === '=' || clean[i + 2] === undefined ? 0 : B64_LOOKUP[clean[i + 2]];
    const d = clean[i + 3] === '=' || clean[i + 3] === undefined ? 0 : B64_LOOKUP[clean[i + 3]];
    if (a === undefined || b === undefined || c === undefined || d === undefined) {
      throw new Error('invalid base64');
    }
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    if (o < out.length) {
      out[o] = (triple >> 16) & 0xff;
      o += 1;
    }
    if (o < out.length) {
      out[o] = (triple >> 8) & 0xff;
      o += 1;
    }
    if (o < out.length) {
      out[o] = triple & 0xff;
      o += 1;
    }
  }
  return out;
}

export interface DecodedPixels {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Decode a base64 JPEG into RGBA pixels; null on any failure. */
export function pixelsFromJpegBase64(base64: string): DecodedPixels | null {
  try {
    return pixelsFromJpegBytes(base64ToBytes(base64));
  } catch {
    return null;
  }
}

/** Decode raw JPEG bytes into RGBA pixels; null on any failure. */
export function pixelsFromJpegBytes(bytes: Uint8Array): DecodedPixels | null {
  try {
    const image = decode(bytes, { useTArray: true });
    if (!image || image.width <= 0 || image.height <= 0) return null;
    return { data: image.data, width: image.width, height: image.height };
  } catch {
    return null;
  }
}

/**
 * Stride-sample a decoded frame down to roughly `targetWidth`
 * columns: colour aggregation needs a handful of pixels, not
 * the full frame, and sampling the decoded buffer in JS is what
 * lets the native extractor skip the manipulator round-trip.
 * Returns a fresh contiguous RGBA buffer + its pixel count, in
 * exactly the shape analysePixels consumes.
 */
export function strideSamplePixels(
  pixels: DecodedPixels,
  targetWidth: number,
): { data: Uint8Array; pixelCount: number } {
  const step = Math.max(1, Math.floor(pixels.width / Math.max(1, targetWidth)));
  const cols = Math.ceil(pixels.width / step);
  const rows = Math.ceil(pixels.height / step);
  const out = new Uint8Array(cols * rows * 4);
  let o = 0;
  for (let y = 0; y < pixels.height; y += step) {
    for (let x = 0; x < pixels.width; x += step) {
      const i = (y * pixels.width + x) * 4;
      out[o] = pixels.data[i];
      out[o + 1] = pixels.data[i + 1];
      out[o + 2] = pixels.data[i + 2];
      out[o + 3] = pixels.data[i + 3];
      o += 4;
    }
  }
  return { data: out, pixelCount: cols * rows };
}

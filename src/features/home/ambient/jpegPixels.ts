/**
 * JPEG → RGBA pixels, pure JS (SW v135).
 *
 * The native ambient extractor shrinks a thumbnail to a 24px-wide
 * JPEG via expo-image-manipulator (which returns base64) and then
 * needs the actual pixels. jpeg-js is a pure-JS codec — no native
 * module, no dev client — so the APK can do this on-device. This
 * file is platform-free on purpose: the verify harness drives it
 * for real in Node against a generated JPEG fixture.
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
    const bytes = base64ToBytes(base64);
    const image = decode(bytes, { useTArray: true });
    if (!image || image.width <= 0 || image.height <= 0) return null;
    return { data: image.data, width: image.width, height: image.height };
  } catch {
    return null;
  }
}

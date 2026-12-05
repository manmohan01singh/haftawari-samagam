/**
 * Ambient tint extraction — NATIVE (SW v135; simplified v139).
 *
 * Same contract as the web extractor, one leg since v139: fetch
 * the thumbnail's JPEG bytes (a data-URI thumbnail decodes from
 * its own base64 payload), decode them with the pure-JS jpeg-js
 * codec, stride-sample the decoded buffer to ~24px wide, and
 * aggregate with the shared ambientMath. The v135 route —
 * expo-file-system download + expo-image-manipulator shrink +
 * decode — carried two native-module legs whose failures were
 * all swallowed into the same silent "no tint", impossible to
 * distinguish from a working-but-weak tint (audit
 * ambient-not-showing-audit-2026-12-04.md, cause 3); the audit
 * proved jpeg-js decodes the real ytimg bytes directly, so the
 * legs are gone and native now matches the web path's shape.
 * Any failure still resolves to null: the card simply gets no
 * tint, never an error state — but the resolver now counts the
 * outcome (ambientStats), so a dead pipeline can no longer hide.
 */
import {
  analysePixels,
  buildFieldGrid,
  extractionUrlFor,
  type AmbientField,
  type AmbientTint,
} from './ambientMath';
import { base64ToBytes, pixelsFromJpegBytes, strideSamplePixels } from './jpegPixels';

export interface AmbientSample {
  tint: AmbientTint;
  field: AmbientField;
}

const SAMPLE_WIDTH = 24;
const FETCH_TIMEOUT_MS = 6000;

async function fetchJpegBytes(url: string): Promise<Uint8Array | null> {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    if (comma < 0) return null;
    try {
      return base64ToBytes(url.slice(comma + 1));
    } catch {
      return null;
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(extractionUrlFor(url), { signal: controller.signal });
    if (!response.ok) return null;
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One fetch + one decode producing BOTH ambient products
 * (SW v152): the extracted tint (unchanged contract) and the
 * colour FIELD the v152 glow paints from — the field's box
 * averages run over the full decoded frame, the tint's over
 * the stride sample, exactly as each pipeline has always
 * read. Both fall together on any failure.
 */
export async function extractAmbientSample(url: string): Promise<AmbientSample | null> {
  try {
    const bytes = await fetchJpegBytes(url);
    if (!bytes) return null;
    const pixels = pixelsFromJpegBytes(bytes);
    if (!pixels) return null;
    const sampled = strideSamplePixels(pixels, SAMPLE_WIDTH);
    const tint = analysePixels(sampled.data, sampled.pixelCount);
    const field = buildFieldGrid(pixels.data, pixels.width, pixels.height);
    if (!tint || !field) return null;
    return { tint, field };
  } catch {
    return null;
  }
}

export async function extractAmbientColours(url: string): Promise<AmbientTint | null> {
  const sample = await extractAmbientSample(url);
  return sample ? sample.tint : null;
}

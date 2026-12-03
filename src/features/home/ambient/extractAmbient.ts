/**
 * Ambient tint extraction — NATIVE (SW v135).
 *
 * Same contract as the web extractor, built from modules the app
 * already ships: the thumbnail is fetched to a local file
 * (expo-file-system; data-URI thumbnails are written out from
 * their base64 payload), shrunk to a 24px-wide JPEG by
 * expo-image-manipulator, and decoded to pixels by the pure-JS
 * jpeg-js codec (jpegPixels.ts) — no new native code, no dev
 * client. Any failure at any step resolves to null: the card
 * simply gets no tint, never an error state.
 */
import * as FileSystem from 'expo-file-system/legacy';
import * as ImageManipulator from 'expo-image-manipulator';

import { analysePixels, extractionUrlFor, type AmbientTint } from './ambientMath';
import { pixelsFromJpegBase64 } from './jpegPixels';

const SAMPLE_WIDTH = 24;

/** Small stable filename per source URL (djb2 hash, hex). */
function cacheFileName(url: string): string {
  let hash = 5381;
  for (let i = 0; i < url.length; i += 1) {
    hash = ((hash << 5) + hash + url.charCodeAt(i)) | 0;
  }
  return `ambient-${(hash >>> 0).toString(16)}.img`;
}

async function localUriFor(url: string): Promise<string | null> {
  const dir = FileSystem.cacheDirectory;
  if (!dir) return null;
  const path = `${dir}${cacheFileName(url)}`;
  try {
    const info = await FileSystem.getInfoAsync(path);
    if (info.exists && info.size > 0) return path;
  } catch {
    // Fall through and fetch it.
  }
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    if (comma < 0) return null;
    const base64 = url.slice(comma + 1);
    await FileSystem.writeAsStringAsync(path, base64, {
      encoding: FileSystem.EncodingType.Base64,
    });
    return path;
  }
  const result = await FileSystem.downloadAsync(extractionUrlFor(url), path);
  return result.status === 200 ? result.uri : null;
}

export async function extractAmbientColours(url: string): Promise<AmbientTint | null> {
  try {
    const localUri = await localUriFor(url);
    if (!localUri) return null;
    const shrunk = await ImageManipulator.manipulateAsync(
      localUri,
      [{ resize: { width: SAMPLE_WIDTH } }],
      { compress: 0.7, format: ImageManipulator.SaveFormat.JPEG, base64: true },
    );
    if (!shrunk.base64) return null;
    const pixels = pixelsFromJpegBase64(shrunk.base64);
    if (!pixels) return null;
    return analysePixels(pixels.data, pixels.width * pixels.height);
  } catch {
    return null;
  }
}

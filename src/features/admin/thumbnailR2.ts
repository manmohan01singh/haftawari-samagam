/**
 * The R2 leg of a custom-thumbnail save (SW v146) — uploads the
 * high-quality JPEG (1280×720 q0.85, produced by the crop sheet
 * alongside the permanent 640 base64) to Cloudflare R2 under
 * `hosted/thumbs/<video_id>.jpg`, verifies it server-side, and
 * mints the 3-day presigned GET URL that surfaces then prefer.
 *
 * CONTRACT: this module NEVER throws and never blocks the
 * thumbnail save. Its result is a status:
 *   'stored'      — HQ copy is in R2 and `url`/`expiresAt` are set;
 *   'unavailable' — the deployed r2-upload predates the thumbnail
 *                   actions (UNSUPPORTED_MEDIA_TYPE / UNKNOWN_ACTION)
 *                   or R2 is not configured: the feature is simply
 *                   not live yet (r2-upload v4 deploy is blocked on
 *                   the parked Supabase token — see the design note);
 *   'failed'      — something else went wrong (network, verify).
 * In every non-'stored' case the base64 save that already happened
 * stands untouched — the app behaves exactly as before v146.
 *
 * The deterministic per-video key means replacing a thumbnail
 * overwrites the same object: no orphans accumulate per video.
 */

import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { requireSupabase } from '../../lib/supabase';
import { HQ_TTL_SECONDS, type HqThumbEntry } from '../../lib/thumbnailHqLogic';

export type ThumbnailHqStatus = 'stored' | 'unavailable' | 'failed';

export interface ThumbnailHqResult {
  status: ThumbnailHqStatus;
  entry: HqThumbEntry | null;
}

const UNAVAILABLE_CODES = new Set(['UNSUPPORTED_MEDIA_TYPE', 'UNKNOWN_ACTION', 'R2_NOT_CONFIGURED']);

interface SignResponse {
  url?: string;
  expires_in?: number;
  expires_at?: string;
  exists?: boolean;
  error?: string;
  detail?: string;
}

/** Same invocation + error-code extraction as hostedUpload's
 *  callR2Upload (kept local so this module stands alone). */
async function callR2Upload(body: Record<string, unknown>): Promise<SignResponse> {
  const supabase = requireSupabase();
  const { data, error } = await supabase.functions.invoke<SignResponse>('r2-upload', { body });
  if (error) {
    let code: string | undefined;
    try {
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.clone === 'function') {
        const parsed = (await ctx.clone().json()) as SignResponse;
        code = parsed.error;
      }
    } catch {
      // fall through
    }
    if (code) throw new Error(code);
    throw error;
  }
  if (data?.error) throw new Error(data.detail ? `${data.error}: ${data.detail}` : data.error);
  return data ?? {};
}

function errorCode(e: unknown): string {
  return e instanceof Error ? e.message.split(':')[0].trim() : String(e);
}

export function thumbnailHqKey(videoId: string): string {
  return `hosted/thumbs/${videoId}.jpg`;
}

function dataUriParts(dataUri: string): { base64: string; byteLength: number } {
  const comma = dataUri.indexOf(',');
  const base64 = comma >= 0 ? dataUri.slice(comma + 1) : dataUri;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return { base64, byteLength: Math.floor((base64.length * 3) / 4) - padding };
}

async function putBytes(presignedUrl: string, dataUri: string): Promise<void> {
  if (Platform.OS === 'web') {
    const blob = await (await fetch(dataUri)).blob();
    const res = await fetch(presignedUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: blob,
    });
    if (!res.ok) throw new Error(`R2 PUT failed with HTTP ${res.status}`);
    return;
  }
  // Native: materialise the JPEG in the cache dir, then a one-shot
  // binary PUT (the legacy uploadAsync the hosted pipeline uses).
  const { base64 } = dataUriParts(dataUri);
  const fileUri = `${FileSystem.cacheDirectory}thumb-hq-${Date.now()}.jpg`;
  await FileSystem.writeAsStringAsync(fileUri, base64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  try {
    const result = await FileSystem.uploadAsync(presignedUrl, fileUri, {
      httpMethod: 'PUT',
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: { 'Content-Type': 'image/jpeg' },
    });
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`R2 PUT failed with HTTP ${result.status}`);
    }
  } finally {
    await FileSystem.deleteAsync(fileUri, { idempotent: true }).catch(() => undefined);
  }
}

/**
 * Upload the HQ JPEG for a video and mint its read URL. Soft-fail
 * by contract (module header): the caller records the status in
 * the audit log and moves on.
 */
export async function uploadThumbnailHq(
  videoId: string,
  hqDataUri: string,
): Promise<ThumbnailHqResult> {
  try {
    const key = thumbnailHqKey(videoId);
    const { byteLength } = dataUriParts(hqDataUri);
    const { url: putUrl } = await callR2Upload({
      action: 'presign-put',
      key,
      content_type: 'image/jpeg',
      size_bytes: byteLength,
    });
    if (!putUrl) return { status: 'failed', entry: null };
    await putBytes(putUrl, hqDataUri);
    const verified = await callR2Upload({ action: 'verify-object', key });
    if (!verified.exists) return { status: 'failed', entry: null };
    const got = await callR2Upload({
      action: 'presign-get',
      key,
      expires_seconds: HQ_TTL_SECONDS,
    });
    if (!got.url) return { status: 'failed', entry: null };
    const expiresAtMs = got.expires_at
      ? Date.parse(got.expires_at)
      : Date.now() + (got.expires_in ?? HQ_TTL_SECONDS) * 1000;
    if (!Number.isFinite(expiresAtMs)) return { status: 'failed', entry: null };
    return { status: 'stored', entry: { url: got.url, expiresAtMs } };
  } catch (e) {
    if (UNAVAILABLE_CODES.has(errorCode(e))) return { status: 'unavailable', entry: null };
    return { status: 'failed', entry: null };
  }
}

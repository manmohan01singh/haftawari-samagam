/**
 * Persisted resumable-upload session records (Phase 5 design §1).
 *
 * One record per in-flight multipart upload, kept in web
 * localStorage under `haftawari.hostedUpload.v1` as a JSON object
 * mapping videoId → session (the admin flow manages one video at a
 * time). Worst case ≈ 512 parts × ~90 bytes ≈ 46 KB — far under
 * the localStorage quota.
 *
 * The record is a CACHE of what the client believes; R2's ListParts
 * is the server truth and every resume reconciles against it
 * (design §1.2). Writes are synchronous and happen at the moments
 * that matter: immediately after create-multipart returns, after
 * EVERY completed part, and on every pause/fail transition — so a
 * tab close or app kill loses at most the one part whose write was
 * in flight, and reconciliation recovers even that.
 *
 * Web-only by construction: off-web every read returns null and
 * every write is a no-op (the native uploader's parity pass is a
 * follow-up, design §6.4 — it will swap this storage backend for
 * AsyncStorage behind the same schema).
 */

export const HOSTED_UPLOAD_STORAGE_KEY = 'haftawari.hostedUpload.v1';

/** A session untouched for this long is "probably expired" — the
 *  bucket lifecycle rule reaps incomplete uploads after 7 days
 *  (design §1.3). The client still asks R2 first; this only drives
 *  the banner wording. */
export const HOSTED_UPLOAD_STALE_MS = 7 * 24 * 60 * 60 * 1000;

export interface HostedUploadPartRecord {
  partNumber: number;
  /** ETag exactly as R2 returned it (quoted) — what `complete` sends. */
  etag: string;
  size: number;
  /** Hex MD5 of the part's bytes (== the normalised ETag). */
  md5: string;
}

export interface HostedUploadFingerprint {
  name: string;
  size: number;
  lastModified: number;
  type: string;
}

export interface HostedUploadSession {
  version: 1;
  videoId: string;
  key: string;
  uploadId: string;
  fingerprint: HostedUploadFingerprint;
  partSize: number;
  partCount: number;
  parts: HostedUploadPartRecord[];
  /** Whole-file SHA-256 from the pre-pass; null when not computed. */
  sha256: string | null;
  state: 'uploading' | 'paused' | 'failed';
  failureReason: string | null;
  createdAt: number;
  updatedAt: number;
}

type SessionMap = Record<string, HostedUploadSession>;

function storage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function readAll(): SessionMap {
  const store = storage();
  if (!store) return {};
  try {
    const raw = store.getItem(HOSTED_UPLOAD_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: SessionMap = {};
    for (const [videoId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isSession(value)) out[videoId] = value;
    }
    return out;
  } catch {
    // Corrupt value: start fresh rather than break the upload pane.
    return {};
  }
}

function isSession(value: unknown): value is HostedUploadSession {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<HostedUploadSession>;
  return (
    s.version === 1 &&
    typeof s.videoId === 'string' &&
    typeof s.key === 'string' &&
    typeof s.uploadId === 'string' &&
    typeof s.partSize === 'number' &&
    typeof s.partCount === 'number' &&
    Array.isArray(s.parts) &&
    !!s.fingerprint &&
    typeof s.fingerprint === 'object'
  );
}

function writeAll(map: SessionMap): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(HOSTED_UPLOAD_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Quota / private mode: the upload itself continues; only
    // cross-reload resumability is lost, and the mount probe's
    // list-uploads attach path (design §1.3) can still find the
    // server-side upload afterwards.
  }
}

/** The stored session for one video, or null. */
export function loadHostedUploadSession(videoId: string): HostedUploadSession | null {
  return readAll()[videoId] ?? null;
}

/** Synchronously persist a session (create / part / transition). */
export function saveHostedUploadSession(session: HostedUploadSession): void {
  const map = readAll();
  map[session.videoId] = { ...session, updatedAt: Date.now() };
  writeAll(map);
}

/** Drop a video's record (complete / cancel / discard). */
export function clearHostedUploadSession(videoId: string): void {
  const map = readAll();
  if (!(videoId in map)) return;
  delete map[videoId];
  writeAll(map);
}

/** The deterministic R2 object key for a video's original — the
 *  same sanitisation the admin screen has always used. Determinism
 *  is what lets a resumed upload (and the list-uploads attach
 *  search) find its parts again; it is also why the fingerprint
 *  gate exists (a different file renamed to match lands on the
 *  same key). */
export function hostedObjectKey(videoId: string, fileName: string): string {
  const safeName = fileName.replace(/[^A-Za-z0-9._-]+/g, '_');
  return `hosted/${videoId}/${safeName}`;
}

/** The identity a picked file must match before its parts may be
 *  adopted into an existing upload (design §1.2 step 3). */
export function fileFingerprint(file: File): HostedUploadFingerprint {
  return {
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    type: file.type,
  };
}

export function fingerprintsMatch(a: HostedUploadFingerprint, b: HostedUploadFingerprint): boolean {
  return a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
}

/** Expected byte size of a 1-based part of `totalBytes`. */
export function expectedPartSize(totalBytes: number, partSize: number, partNumber: number): number {
  const start = (partNumber - 1) * partSize;
  return Math.max(0, Math.min(partSize, totalBytes - start));
}

export function sessionIsStale(session: HostedUploadSession, now = Date.now()): boolean {
  return now - session.createdAt > HOSTED_UPLOAD_STALE_MS;
}

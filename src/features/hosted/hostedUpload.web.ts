import { requireSupabase } from '../../lib/supabase';
import { HostedNotConfiguredError } from './hostedService';
import type { UploadProgress } from './hostedUpload';
import {
  HashCancelledError,
  md5HexOfBytes,
  normaliseEtag,
  sha256HexOfFile,
} from './hostedHash';
import {
  clearHostedUploadSession,
  expectedPartSize,
  fileFingerprint,
  fingerprintsMatch,
  hostedObjectKey,
  loadHostedUploadSession,
  saveHostedUploadSession,
  type HostedUploadPartRecord,
  type HostedUploadSession,
} from './hostedUploadSession';

export type { UploadProgress };

/**
 * Web upload of an ORIGINAL file (from the rights holder — never a
 * YouTube download) straight from the browser to Cloudflare R2.
 * Signing is done by the r2-upload Edge Function (admin-only); the
 * file bytes go browser -> R2 directly and never touch Supabase.
 *
 * Small files (<= 64 MiB): one presigned PUT with XHR progress —
 * unchanged, small enough to restart from scratch.
 *
 * Larger files: the Phase 5 resumable multipart engine —
 *   * 16 MiB parts uploaded by a pool of 3 workers, URLs batch-
 *     signed 6 ahead via the signer's `sign-parts` action;
 *   * a whole-file SHA-256 pre-pass (progress + cancel) whose hash
 *     is the resume fingerprint and the asset's integrity record;
 *   * every part's bytes are MD5-checked against the ETag R2
 *     returns — a corrupted or wrong-slice part fails the attempt,
 *     never the verification later;
 *   * the session (uploadId, parts, hash) is persisted to
 *     localStorage after create and after EVERY part, so a reload,
 *     tab close or app kill loses nothing: on return, R2's
 *     ListParts is reconciled against the record and only the
 *     missing parts are uploaded;
 *   * failure NO LONGER aborts — parts stay in R2 and the session
 *     stays on disk until the admin resumes or explicitly
 *     discards. Cancel is the only destructive path and it calls
 *     the signer's `abort` action.
 *
 * Deployment note: the R2 bucket needs a CORS policy allowing PUT
 * from the app origin and exposing the ETag header, or the browser
 * will block these requests (see docs/HOSTED_VIDEO.md).
 */

/** Files up to this size use the single-PUT path; above it, the
 *  resumable multipart engine. Exported for useHostedUpload. */
export const SINGLE_PUT_MAX = 64 * 1024 * 1024;
const PART_SIZE = 16 * 1024 * 1024;
/** Design §2.1: 3 workers × 16 MiB = at most ~48 MiB in flight. */
const UPLOAD_CONCURRENCY = 3;
/** Batch-sign look-ahead: 2 × concurrency part URLs. */
const SIGN_WINDOW = 6;
/** Part URLs live 3600 s; one older than this is re-signed, never used. */
const URL_MAX_AGE_MS = 50 * 60 * 1000;
const MAX_PART_ATTEMPTS = 3;

interface SignResponse {
  url?: string;
  upload_id?: string;
  ok?: boolean;
  exists?: boolean;
  size_bytes?: number;
  content_type?: string | null;
  urls?: { part_number: number; url: string; expires_in: number }[];
  parts?: { part_number: number; etag: string; size: number }[];
  uploads?: { key: string; upload_id: string; initiated_at: string | null }[];
  error?: string;
  detail?: string;
}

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
    if (code === 'R2_NOT_CONFIGURED') throw new HostedNotConfiguredError();
    if (code) throw new Error(code);
    throw error;
  }
  if (data?.error === 'R2_NOT_CONFIGURED') throw new HostedNotConfiguredError();
  if (data?.error) throw new Error(data.detail ? `${data.error}: ${data.detail}` : data.error);
  return data ?? {};
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isUploadNotFound(e: unknown): boolean {
  return e instanceof Error && e.message === 'UPLOAD_NOT_FOUND';
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Signer helpers (Phase 5 actions) ────────────────────────────────

async function signPartSingle(key: string, uploadId: string, partNumber: number): Promise<string> {
  const { url } = await callR2Upload({
    action: 'sign-part',
    key,
    upload_id: uploadId,
    part_number: partNumber,
  });
  if (!url) throw new Error('The upload signer returned no part URL.');
  return url;
}

async function signPartsBatch(
  key: string,
  uploadId: string,
  partNumbers: number[],
): Promise<{ partNumber: number; url: string }[]> {
  const { urls } = await callR2Upload({
    action: 'sign-parts',
    key,
    upload_id: uploadId,
    part_numbers: partNumbers,
  });
  return (urls ?? []).map((u) => ({ partNumber: u.part_number, url: u.url }));
}

interface ServerPart {
  partNumber: number;
  etag: string;
  size: number;
}

/** R2 ListParts via the signer. Throws Error('UPLOAD_NOT_FOUND')
 *  when the multipart upload is gone (aborted or reaped). */
async function listPartsRemote(key: string, uploadId: string): Promise<ServerPart[]> {
  const { parts } = await callR2Upload({ action: 'list-parts', key, upload_id: uploadId });
  return (parts ?? []).map((p) => ({ partNumber: p.part_number, etag: p.etag, size: p.size }));
}

export interface ServerUploadCandidate {
  key: string;
  uploadId: string;
  initiatedAt: string | null;
}

/** In-progress multipart uploads for one video (attach discovery,
 *  design §1.3), newest first. */
export async function listHostedServerUploads(videoId: string): Promise<ServerUploadCandidate[]> {
  const { uploads } = await callR2Upload({
    action: 'list-uploads',
    prefix: `hosted/${videoId}/`,
  });
  return (uploads ?? [])
    .map((u) => ({ key: u.key, uploadId: u.upload_id, initiatedAt: u.initiated_at }))
    .sort((a, b) => (b.initiatedAt ?? '').localeCompare(a.initiatedAt ?? ''));
}

/** Discard a session that is not running: abort it server-side and
 *  clear the local record. Resolves true when the server confirmed
 *  the abort; false when the record was cleared but the abort could
 *  not be confirmed (the bucket lifecycle rule reaps leftovers
 *  within 7 days — the UI says exactly that). */
export async function discardHostedUploadSession(
  videoId: string,
  target: { key: string; uploadId: string },
): Promise<boolean> {
  let confirmed = true;
  try {
    await callR2Upload({ action: 'abort', key: target.key, upload_id: target.uploadId });
  } catch {
    confirmed = false;
  }
  clearHostedUploadSession(videoId);
  return confirmed;
}

// ── XHR PUT ─────────────────────────────────────────────────────────

function xhrPut(
  url: string,
  body: Blob,
  onProgress?: (loaded: number) => void,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.getResponseHeader('ETag'));
      } else {
        reject(new Error(`Upload failed with HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error('Upload failed (network or bucket CORS policy).'));
    xhr.send(body);
  });
}

// ── Small files: the original single-PUT path, unchanged ───────────

export async function uploadSmallOriginalToR2(
  file: File,
  key: string,
  onProgress?: (p: UploadProgress) => void,
): Promise<void> {
  const total = file.size;
  // size_bytes is advisory at signing time (the signer refuses a
  // declared size over the 8 GiB cap); the hard, server-measured
  // check happens later via the signer's verify-object action.
  const { url } = await callR2Upload({
    action: 'presign-put',
    key,
    content_type: file.type,
    size_bytes: file.size,
  });
  if (!url) throw new Error('The upload signer returned no URL.');
  await xhrPut(url, file, (loaded) => onProgress?.({ loadedBytes: loaded, totalBytes: total }));
  onProgress?.({ loadedBytes: total, totalBytes: total });
}

// ── The resumable multipart engine ──────────────────────────────────

export type HostedUploadEvent =
  | { type: 'hashing'; hashedBytes: number; totalBytes: number }
  | { type: 'uploading'; progress: UploadProgress; partsDone: number; partsTotal: number }
  | { type: 'paused'; session: HostedUploadSession }
  | { type: 'failed'; message: string; session: HostedUploadSession | null }
  | {
      type: 'uploaded';
      key: string;
      sha256: string | null;
      parts: { partNumber: number; etag: string }[];
    }
  | { type: 'cancelled'; cleanupUnconfirmed: boolean };

/** A server-side upload with no local record, offered for attach. */
export interface AttachCandidate {
  key: string;
  uploadId: string;
  initiatedAt: string | null;
  /** Older uploads for the same key, aborted when the attach lands
   *  (design §1.3: keep only the newest). */
  supersededUploadIds: string[];
}

export class HostedUploadEngine {
  private readonly videoId: string;
  private readonly emit: (e: HostedUploadEvent) => void;

  private file: File | null = null;
  private session: HostedUploadSession | null = null;
  private readonly doneParts = new Map<number, HostedUploadPartRecord>();
  private readonly partsInFlight = new Set<number>();
  private readonly inFlightLoaded = new Map<number, number>();
  private readonly urlCache = new Map<number, { url: string; issuedAt: number }>();
  private readonly xhrs = new Set<XMLHttpRequest>();
  private signChain: Promise<void> = Promise.resolve();

  private pauseRequested = false;
  private cancelRequested = false;
  private disposed = false;
  private stopError: Error | null = null;
  private terminalEmitted = false;
  private completedBytes = 0;
  private lastEmittedLoaded = 0;

  constructor(videoId: string, emit: (e: HostedUploadEvent) => void) {
    this.videoId = videoId;
    this.emit = emit;
  }

  // ── Public control surface ──

  /** Start a brand-new upload of `file`. Any earlier session for
   *  this video is aborted and replaced — picking a new file with
   *  the upload button means "start over with this file"; keeping
   *  the old parts is what Resume is for. */
  async startFresh(file: File): Promise<void> {
    const existing = loadHostedUploadSession(this.videoId);
    if (existing) {
      await callR2Upload({
        action: 'abort',
        key: existing.key,
        upload_id: existing.uploadId,
      }).catch(() => undefined);
      clearHostedUploadSession(this.videoId);
    }
    await this.startFreshInternal(file, null);
  }

  /** Resume the stored session (or attach to a server-found upload)
   *  with the admin's re-picked file. Refuses — without touching
   *  the stored session — when the file is not the same file. */
  async resume(file: File, attach?: AttachCandidate): Promise<void> {
    this.file = file;
    let session = loadHostedUploadSession(this.videoId);

    if (!session && attach) {
      if (attach.key !== hostedObjectKey(this.videoId, file.name)) {
        this.emitTerminal({
          type: 'failed',
          message:
            'That file does not match the unfinished upload found on the server (the file name differs). Re-select the original file, or discard the server upload.',
          session: null,
        });
        return;
      }
      for (const oldId of attach.supersededUploadIds) {
        await callR2Upload({ action: 'abort', key: attach.key, upload_id: oldId }).catch(
          () => undefined,
        );
      }
      session = {
        version: 1,
        videoId: this.videoId,
        key: attach.key,
        uploadId: attach.uploadId,
        fingerprint: fileFingerprint(file),
        partSize: PART_SIZE,
        partCount: Math.ceil(file.size / PART_SIZE),
        parts: [],
        sha256: null,
        state: 'paused',
        failureReason: null,
        createdAt: attach.initiatedAt ? Date.parse(attach.initiatedAt) || Date.now() : Date.now(),
        updatedAt: Date.now(),
      };
      saveHostedUploadSession(session);
    }

    if (!session) {
      this.emitTerminal({
        type: 'failed',
        message: 'There is no paused upload to resume.',
        session: null,
      });
      return;
    }
    this.session = session;

    // Fingerprint gate (design §1.2 step 3): never mix parts from
    // two different files under one uploadId. The deterministic
    // key makes a renamed different file the dangerous case, so
    // name + size + modified time must all match.
    if (!fingerprintsMatch(session.fingerprint, fileFingerprint(file))) {
      this.emitTerminal({
        type: 'failed',
        message:
          'That is not the same file as the paused upload (name, size or modified time differ). Resume needs the exact same file — or discard the paused upload and start again.',
        session,
      });
      return;
    }

    // SHA-256 resume gate (design §4.2): when the session carries a
    // hash, the re-picked file is re-hashed and must match before
    // any part is adopted — same name AND same size is not enough.
    if (session.sha256) {
      let digest: string;
      try {
        digest = await this.hashFile(file);
      } catch (e) {
        if (e instanceof HashCancelledError) {
          this.emitTerminal({ type: 'paused', session });
          return;
        }
        this.emitTerminal({ type: 'failed', message: errorMessage(e), session });
        return;
      }
      if (digest !== session.sha256) {
        this.emitTerminal({
          type: 'failed',
          message:
            'That file’s contents do not match the paused upload (its SHA-256 differs) even though the name and size match. Resume is refused so parts from two different files are never mixed.',
          session,
        });
        return;
      }
    }

    // Reconciliation (design §1.2 step 4): R2 ListParts is truth.
    let serverParts: ServerPart[];
    try {
      serverParts = await listPartsRemote(session.key, session.uploadId);
    } catch (e) {
      if (isUploadNotFound(e)) {
        // Aborted elsewhere or reaped by the lifecycle rule: clear
        // the record and fall through to a fresh create, keeping
        // any hash already computed for this exact file.
        clearHostedUploadSession(this.videoId);
        this.session = null;
        await this.startFreshInternal(file, session.sha256);
        return;
      }
      this.emitTerminal({ type: 'failed', message: errorMessage(e), session });
      return;
    }

    this.doneParts.clear();
    for (const sp of serverParts) {
      const expected = expectedPartSize(file.size, PART_SIZE, sp.partNumber);
      if (sp.partNumber >= 1 && sp.partNumber <= session.partCount && sp.size === expected) {
        this.doneParts.set(sp.partNumber, {
          partNumber: sp.partNumber,
          etag: sp.etag,
          size: sp.size,
          md5: normaliseEtag(sp.etag),
        });
      }
      // A server part with the wrong size is distrusted and simply
      // not adopted — it will be re-uploaded over itself.
    }
    session.parts = this.sortedParts();
    session.state = 'uploading';
    session.failureReason = null;
    saveHostedUploadSession(session);

    this.resetRunState();
    if (this.doneParts.size >= session.partCount) {
      // Complete-retry (design §3.2): every part is already in R2;
      // go straight to finishing, re-uploading nothing.
      await this.completeNow();
      return;
    }
    const missing: number[] = [];
    for (let n = 1; n <= session.partCount; n++) {
      if (!this.doneParts.has(n)) missing.push(n);
    }
    await this.runPool(missing);
  }

  /** Pause: workers finish the part in hand, then stop. Parts and
   *  the session record stay exactly where they are. */
  pause(): void {
    this.pauseRequested = true;
  }

  /** Cancel: the only destructive path. Stops the pool, aborts
   *  in-flight XHRs, calls the signer's abort, clears the record.
   *  When a pool is running its settle path performs the abort;
   *  during hashing (nothing created yet) this just stops the pass. */
  cancel(): void {
    this.cancelRequested = true;
    for (const xhr of this.xhrs) {
      try {
        xhr.abort();
      } catch {
        // already settled
      }
    }
  }

  /** The screen went away mid-run: stop quietly and leave the
   *  session persisted as paused (the reload path, design §3.3 —
   *  nothing is aborted, the banner offers resume on return). */
  dispose(): void {
    this.disposed = true;
    for (const xhr of this.xhrs) {
      try {
        xhr.abort();
      } catch {
        // already settled
      }
    }
    if (this.session && !this.terminalEmitted) {
      this.persistTransition('paused');
    }
  }

  // ── Run internals ──

  private async startFreshInternal(file: File, precomputedSha256: string | null): Promise<void> {
    this.file = file;
    let sha256 = precomputedSha256;
    if (!sha256) {
      try {
        sha256 = await this.hashFile(file);
      } catch (e) {
        if (e instanceof HashCancelledError) {
          // Hash-cancel leaves zero server state (create-multipart
          // has not been called yet) — straight back to idle.
          this.emitTerminal({ type: 'cancelled', cleanupUnconfirmed: false });
          return;
        }
        this.emitTerminal({ type: 'failed', message: errorMessage(e), session: null });
        return;
      }
    }

    const key = hostedObjectKey(this.videoId, file.name);
    let uploadId: string | undefined;
    try {
      ({ upload_id: uploadId } = await callR2Upload({
        action: 'create-multipart',
        key,
        content_type: file.type,
        size_bytes: file.size,
      }));
    } catch (e) {
      this.emitTerminal({ type: 'failed', message: errorMessage(e), session: null });
      return;
    }
    if (!uploadId) {
      this.emitTerminal({
        type: 'failed',
        message: 'The upload signer returned no upload id.',
        session: null,
      });
      return;
    }

    const now = Date.now();
    this.session = {
      version: 1,
      videoId: this.videoId,
      key,
      uploadId,
      fingerprint: fileFingerprint(file),
      partSize: PART_SIZE,
      partCount: Math.ceil(file.size / PART_SIZE),
      parts: [],
      sha256,
      state: 'uploading',
      failureReason: null,
      createdAt: now,
      updatedAt: now,
    };
    // Persisted synchronously the moment the upload exists — a
    // crash from here on is resumable (design §1.1).
    saveHostedUploadSession(this.session);

    this.doneParts.clear();
    this.resetRunState();
    const all: number[] = [];
    for (let n = 1; n <= this.session.partCount; n++) all.push(n);
    await this.runPool(all);
  }

  private hashFile(file: File): Promise<string> {
    return sha256HexOfFile(file, {
      onProgress: (hashedBytes, totalBytes) =>
        this.emitEvent({ type: 'hashing', hashedBytes, totalBytes }),
      isCancelled: () => this.pauseRequested || this.cancelRequested || this.disposed,
    });
  }

  private resetRunState(): void {
    this.completedBytes = 0;
    for (const p of this.doneParts.values()) this.completedBytes += p.size;
    this.inFlightLoaded.clear();
    this.partsInFlight.clear();
    this.urlCache.clear();
    this.stopError = null;
    this.pauseRequested = false;
    this.lastEmittedLoaded = this.completedBytes;
  }

  private async runPool(missing: number[]): Promise<void> {
    const queue = [...missing].sort((a, b) => a - b);
    let cursor = 0;
    const takeNext = (): number | null => (cursor < queue.length ? queue[cursor++] : null);

    this.emitProgress();
    const worker = async (): Promise<void> => {
      for (;;) {
        if (this.cancelRequested || this.pauseRequested || this.disposed || this.stopError) return;
        const partNumber = takeNext();
        if (partNumber == null) return;
        try {
          await this.uploadPartWithRetries(partNumber);
        } catch (e) {
          if (this.cancelRequested || this.disposed) return;
          if (!this.stopError) {
            this.stopError = e instanceof Error ? e : new Error(String(e));
          }
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: UPLOAD_CONCURRENCY }, () => worker()));
    await this.signChain.catch(() => undefined);

    if (this.cancelRequested) {
      await this.finishCancel();
      return;
    }
    if (this.disposed) {
      this.persistTransition('paused');
      return;
    }
    if (this.stopError) {
      // Failure is no longer destruction (design §3.2): no abort,
      // parts stay in R2, the record stays on disk.
      this.persistTransition('failed', this.stopError.message);
      this.emitTerminal({
        type: 'failed',
        message: `Upload paused by a failure: ${this.stopError.message} The parts already uploaded are kept — resume when the connection is back.`,
        session: this.session,
      });
      return;
    }
    if (this.pauseRequested) {
      this.persistTransition('paused');
      if (this.session) this.emitTerminal({ type: 'paused', session: this.session });
      return;
    }
    if (this.session && this.doneParts.size >= this.session.partCount) {
      await this.completeNow();
      return;
    }
    // Queue drained without every part done and no stop reason —
    // treat as paused rather than claim a completion that is not.
    this.persistTransition('paused');
    if (this.session) this.emitTerminal({ type: 'paused', session: this.session });
  }

  private async uploadPartWithRetries(partNumber: number): Promise<void> {
    const file = this.file;
    const session = this.session;
    if (!file || !session) throw new Error('Upload engine lost its file or session.');
    this.partsInFlight.add(partNumber);
    try {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < MAX_PART_ATTEMPTS; attempt++) {
        if (this.cancelRequested || this.disposed) throw new Error('Upload stopped.');
        if (attempt > 0) {
          // Backoff 1 s / 2 s with jitter (design §2.3); every
          // attempt signs a fresh URL.
          await sleep(1000 * 2 ** (attempt - 1) + Math.random() * 250);
          if (this.cancelRequested || this.disposed) throw new Error('Upload stopped.');
        }
        try {
          const start = (partNumber - 1) * PART_SIZE;
          const slice = file.slice(start, Math.min(file.size, start + PART_SIZE));
          // The exact bytes hashed are the exact bytes sent: one
          // buffer, MD5 over it, then the same buffer as the PUT
          // body. A mismatch against R2's ETag fails the attempt.
          const bytes = new Uint8Array(await slice.arrayBuffer());
          const md5 = md5HexOfBytes(bytes);
          const url =
            attempt === 0
              ? await this.urlForPart(partNumber)
              : await signPartSingle(session.key, session.uploadId, partNumber);
          const etag = await this.putPartBytes(partNumber, url, bytes);
          if (!etag) {
            throw new Error(
              `Part ${partNumber} returned no ETag (bucket CORS must expose ETag).`,
            );
          }
          if (normaliseEtag(etag) !== md5) {
            throw new Error(
              `Part ${partNumber} failed its integrity check — the bytes R2 received do not match the bytes that were sent.`,
            );
          }
          this.doneParts.set(partNumber, { partNumber, etag, size: slice.size, md5 });
          this.inFlightLoaded.delete(partNumber);
          this.completedBytes += slice.size;
          session.parts = this.sortedParts();
          // Synchronous per-part persistence (design §1.1): the
          // record is durable BEFORE the part counts in progress.
          saveHostedUploadSession(session);
          this.emitProgress();
          return;
        } catch (e) {
          if (this.cancelRequested || this.disposed) throw e;
          lastError = e;
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new Error(`Part ${partNumber} failed after ${MAX_PART_ATTEMPTS} attempts.`);
    } finally {
      this.partsInFlight.delete(partNumber);
    }
  }

  private putPartBytes(partNumber: number, url: string, bytes: Uint8Array): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      this.xhrs.add(xhr);
      const settle = () => this.xhrs.delete(xhr);
      xhr.open('PUT', url);
      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        const prev = this.inFlightLoaded.get(partNumber) ?? 0;
        if (e.loaded > prev) {
          // High-water mark per part: a restarted attempt never
          // drags the reported total backwards (design §2.3).
          this.inFlightLoaded.set(partNumber, e.loaded);
          this.emitProgress();
        }
      };
      xhr.onload = () => {
        settle();
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(xhr.getResponseHeader('ETag'));
        } else {
          reject(new Error(`Part ${partNumber} upload failed with HTTP ${xhr.status}`));
        }
      };
      xhr.onerror = () => {
        settle();
        reject(new Error(`Part ${partNumber} upload failed (network or bucket CORS policy).`));
      };
      xhr.onabort = () => {
        settle();
        reject(new Error('Upload stopped.'));
      };
      xhr.send(bytes);
    });
  }

  /** A fresh signed URL for a part, from the batch-signed window. */
  private async urlForPart(partNumber: number): Promise<string> {
    const cached = this.urlCache.get(partNumber);
    if (cached && Date.now() - cached.issuedAt < URL_MAX_AGE_MS) return cached.url;
    await this.topUpUrls();
    const after = this.urlCache.get(partNumber);
    if (after && Date.now() - after.issuedAt < URL_MAX_AGE_MS) return after.url;
    const session = this.session;
    if (!session) throw new Error('Upload engine lost its session.');
    return signPartSingle(session.key, session.uploadId, partNumber);
  }

  /** Keep SIGN_WINDOW upcoming parts pre-signed (design §2.1).
   *  Serialised on signChain so concurrent workers share one
   *  batch call instead of racing three. The window counts parts
   *  in flight too: a worker takes its part and THEN asks for the
   *  URL, so excluding in-flight parts would push every wave's
   *  first parts back onto single signs. A failed batch must not
   *  poison the chain — the catch resets it, and urlForPart's
   *  single-sign fallback covers the gap. */
  private topUpUrls(): Promise<void> {
    this.signChain = this.signChain
      .catch(() => undefined)
      .then(async () => {
        const session = this.session;
        if (!session || this.cancelRequested || this.disposed) return;
        const now = Date.now();
        const wanted: number[] = [];
        for (let n = 1; n <= session.partCount && wanted.length < SIGN_WINDOW; n++) {
          if (this.doneParts.has(n)) continue;
          const cached = this.urlCache.get(n);
          if (cached && now - cached.issuedAt < URL_MAX_AGE_MS) continue;
          wanted.push(n);
        }
        if (wanted.length === 0) return;
        const signed = await signPartsBatch(session.key, session.uploadId, wanted);
        const issuedAt = Date.now();
        for (const s of signed) this.urlCache.set(s.partNumber, { url: s.url, issuedAt });
      });
    return this.signChain;
  }

  private async completeNow(): Promise<void> {
    const session = this.session;
    if (!session) return;
    const parts = this.sortedParts().map((p) => ({ partNumber: p.partNumber, etag: p.etag }));
    try {
      await callR2Upload({
        action: 'complete',
        key: session.key,
        upload_id: session.uploadId,
        parts,
        ...(session.sha256 ? { sha256: session.sha256 } : {}),
      });
    } catch (e) {
      this.persistTransition('failed', errorMessage(e));
      this.emitTerminal({
        type: 'failed',
        message: `Every part is uploaded, but finishing the upload failed (${errorMessage(e)}). Resume retries the finish without re-uploading anything.`,
        session,
      });
      return;
    }
    clearHostedUploadSession(this.videoId);
    this.emitTerminal({
      type: 'uploaded',
      key: session.key,
      sha256: session.sha256,
      parts,
    });
  }

  private async finishCancel(): Promise<void> {
    const session = this.session;
    let cleanupUnconfirmed = false;
    if (session) {
      try {
        await callR2Upload({ action: 'abort', key: session.key, upload_id: session.uploadId });
      } catch {
        // The record is still cleared locally; the bucket lifecycle
        // rule reaps the orphan within 7 days, and the UI says so.
        cleanupUnconfirmed = true;
      }
      clearHostedUploadSession(this.videoId);
    }
    this.emitTerminal({ type: 'cancelled', cleanupUnconfirmed });
  }

  private persistTransition(state: 'paused' | 'failed', reason?: string): void {
    if (!this.session) return;
    this.session.state = state;
    this.session.failureReason = reason ?? null;
    this.session.parts = this.sortedParts();
    saveHostedUploadSession(this.session);
  }

  private sortedParts(): HostedUploadPartRecord[] {
    return [...this.doneParts.values()].sort((a, b) => a.partNumber - b.partNumber);
  }

  private emitProgress(): void {
    const session = this.session;
    const file = this.file;
    if (!session || !file) return;
    let inFlight = 0;
    for (const [partNumber, loaded] of this.inFlightLoaded) {
      const size = expectedPartSize(file.size, PART_SIZE, partNumber);
      inFlight += Math.min(loaded, size);
    }
    let loaded = this.completedBytes + inFlight;
    if (loaded < this.lastEmittedLoaded) loaded = this.lastEmittedLoaded;
    else this.lastEmittedLoaded = loaded;
    this.emitEvent({
      type: 'uploading',
      progress: { loadedBytes: Math.min(loaded, file.size), totalBytes: file.size },
      partsDone: this.doneParts.size,
      partsTotal: session.partCount,
    });
  }

  private emitEvent(e: HostedUploadEvent): void {
    if (this.disposed || this.terminalEmitted) return;
    this.emit(e);
  }

  private emitTerminal(e: HostedUploadEvent): void {
    if (this.terminalEmitted) return;
    this.terminalEmitted = true;
    if (this.disposed) return;
    this.emit(e);
  }
}

// ── Back-compat entry point ─────────────────────────────────────────
// The pre-Phase-5 signature, kept so the two hostedUpload modules
// stay interchangeable for Metro's platform resolution. On web the
// Admin screen now drives HostedUploadEngine through
// useHostedUpload; this wrapper runs the same engine one-shot
// (fresh upload, no resume UI) and throws on failure, exactly the
// contract the old sequential uploader had — minus its auto-abort:
// a failed run now leaves a resumable session behind instead of
// throwing the parts away.

export async function uploadOriginalToR2(
  file: File,
  key: string,
  onProgress?: (p: UploadProgress) => void,
): Promise<void> {
  const total = file.size;
  if (total <= SINGLE_PUT_MAX) {
    await uploadSmallOriginalToR2(file, key, onProgress);
    return;
  }
  const segments = key.split('/');
  const videoId = segments.length >= 3 && segments[0] === 'hosted' ? segments[1] : '';
  if (!videoId || hostedObjectKey(videoId, file.name) !== key) {
    throw new Error('uploadOriginalToR2 needs the deterministic hosted/<videoId>/<file> key.');
  }
  let failure: string | null = null;
  const engine = new HostedUploadEngine(videoId, (e) => {
    if (e.type === 'uploading') onProgress?.(e.progress);
    else if (e.type === 'failed') failure = e.message;
    else if (e.type === 'cancelled') failure = 'Upload was cancelled.';
    else if (e.type === 'paused') failure = 'Upload was paused.';
  });
  await engine.startFresh(file);
  if (failure) throw new Error(failure);
  onProgress?.({ loadedBytes: total, totalBytes: total });
}

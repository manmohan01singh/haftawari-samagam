import type { UploadProgress } from './hostedUpload';

/**
 * UI state machine for the admin hosted-upload pane (Phase 5
 * design §6.1), shared by the web implementation of
 * useHostedUpload (the real engine) and the native stub (native
 * parity is a follow-up, design §6.4 — the phone keeps its
 * existing one-shot uploader and this hook simply never leaves
 * `idle` there).
 *
 *   idle ──pick──▶ hashing ──▶ uploading ──all parts──▶ uploaded
 *     ▲              │             │  ▲                     (unverified;
 *     │           cancel        pause  resume-with-file      the screen's
 *     │              │             ▼  │                      existing
 *     └────discard───┴────────  paused                       Verify step
 *     └────discard───────────  failed ──resume──▶ hashing…   follows)
 *
 * `verifying` / `done` from the design's diagram are the screen's
 * existing asset states (verifyHostedAsset + the bundle's asset
 * status), not upload-engine states, so they stay with the screen.
 */

/** What the resumable banner renders for a paused/failed upload. */
export interface ResumableSummary {
  /** 'local': a persisted session record. 'server': an in-progress
   *  upload found via list-uploads with no local record (the
   *  localStorage-eviction attach path, design §1.3). */
  source: 'local' | 'server';
  key: string;
  uploadId: string;
  /** Null for a server-found upload until the file is re-picked. */
  fileName: string | null;
  totalBytes: number | null;
  partsDone: number | null;
  partsTotal: number | null;
  /** Epoch ms the upload was started, when known. */
  createdAt: number | null;
  /** Older than the 7-day lifecycle window — banner says the
   *  server copy is probably already reaped; resume still tries. */
  stale: boolean;
  failureReason: string | null;
}

export type UploadUiState =
  | { kind: 'idle' }
  | { kind: 'hashing'; hashedBytes: number; totalBytes: number }
  | {
      kind: 'uploading';
      progress: UploadProgress;
      partsDone: number;
      partsTotal: number;
      /** True while the multipart engine runs (Pause/Cancel are
       *  meaningful); false for the small-file single PUT, which
       *  is one request and simply runs to its end. */
      resumable: boolean;
    }
  | { kind: 'paused'; summary: ResumableSummary }
  | { kind: 'failed'; message: string; summary: ResumableSummary | null }
  | { kind: 'uploaded'; key: string; sha256: string | null };

export interface UploadedResult {
  key: string;
  sha256: string | null;
}

export interface UseHostedUpload {
  state: UploadUiState;
  /** Fresh upload of a newly picked file (web engine). */
  start: (file: File) => void;
  /** Resume the banner's upload with the re-picked same file. */
  resume: (file: File) => void;
  pause: () => void;
  cancel: () => void;
  /** Abort the paused/failed upload server-side and forget it. */
  discard: () => void;
}

export interface UseHostedUploadOptions {
  /** Fires once per completed upload, after the terminal state is
   *  set — the screen upserts the hosted_assets row from here. */
  onUploaded?: (result: UploadedResult) => void;
  /** Fires when a cancel lands, with whether server cleanup was
   *  confirmed (false → leftovers are reaped by the bucket
   *  lifecycle rule within 7 days; the screen words it honestly). */
  onCancelled?: (cleanupUnconfirmed: boolean) => void;
  /** Fires when a paused/failed upload is discarded, with the
   *  same cleanup-confirmation meaning as onCancelled. */
  onDiscarded?: (cleanupUnconfirmed: boolean) => void;
}

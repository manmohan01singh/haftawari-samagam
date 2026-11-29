import { useCallback, useEffect, useRef, useState } from 'react';
import {
  HostedUploadEngine,
  SINGLE_PUT_MAX,
  discardHostedUploadSession,
  listHostedServerUploads,
  uploadSmallOriginalToR2,
  type AttachCandidate,
  type HostedUploadEvent,
} from './hostedUpload.web';
import {
  hostedObjectKey,
  loadHostedUploadSession,
  sessionIsStale,
  type HostedUploadSession,
} from './hostedUploadSession';
import type {
  ResumableSummary,
  UploadUiState,
  UseHostedUpload,
  UseHostedUploadOptions,
} from './useHostedUpload.types';

export type {
  ResumableSummary,
  UploadUiState,
  UploadedResult,
  UseHostedUpload,
  UseHostedUploadOptions,
} from './useHostedUpload.types';

/**
 * Web implementation of the Phase 5 upload state machine
 * (design §6.2): owns one HostedUploadEngine per video pane,
 * probes on mount for a resumable session (local record first,
 * then the list-uploads attach fallback), and renders the engine's
 * events as UploadUiState. The screen stays a renderer.
 *
 * Mounting is per-video (the screen keys the pane by video id), so
 * the local-record probe can run synchronously in the state
 * initialiser — a reload lands directly on the resumable banner,
 * never on a flash of idle.
 */

function summaryFromSession(session: HostedUploadSession): ResumableSummary {
  return {
    source: 'local',
    key: session.key,
    uploadId: session.uploadId,
    fileName: session.fingerprint.name,
    totalBytes: session.fingerprint.size,
    partsDone: session.parts.length,
    partsTotal: session.partCount,
    createdAt: session.createdAt,
    stale: sessionIsStale(session),
    failureReason: session.failureReason,
  };
}

function stateFromSession(session: HostedUploadSession): UploadUiState {
  const summary = summaryFromSession(session);
  if (session.state === 'failed') {
    return {
      kind: 'failed',
      message:
        session.failureReason ??
        'The last upload attempt failed. The parts already uploaded are kept.',
      summary,
    };
  }
  // 'paused', or 'uploading' left behind by a closed tab — both
  // render as the resumable banner.
  return { kind: 'paused', summary };
}

function initialState(videoId: string): UploadUiState {
  const local = loadHostedUploadSession(videoId);
  return local ? stateFromSession(local) : { kind: 'idle' };
}

export function useHostedUpload(
  videoId: string,
  options?: UseHostedUploadOptions,
): UseHostedUpload {
  const [state, setState] = useState<UploadUiState>(() => initialState(videoId));
  const engineRef = useRef<HostedUploadEngine | null>(null);
  const attachRef = useRef<AttachCandidate | null>(null);
  const optionsRef = useRef(options);
  const stateRef = useRef(state);

  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // Attach probe (design §1.3): only when no local record exists —
  // a server-side upload for this video may have outlived an
  // evicted localStorage. Best-effort: any failure (signer down,
  // R2 not configured) leaves the pane idle, and a real upload
  // attempt surfaces the error properly.
  useEffect(() => {
    if (loadHostedUploadSession(videoId)) return;
    let cancelled = false;
    void (async () => {
      try {
        const candidates = await listHostedServerUploads(videoId);
        if (cancelled || candidates.length === 0) return;
        if (stateRef.current.kind !== 'idle') return;
        const newest = candidates[0];
        const createdAt = newest.initiatedAt ? Date.parse(newest.initiatedAt) : NaN;
        attachRef.current = {
          key: newest.key,
          uploadId: newest.uploadId,
          initiatedAt: newest.initiatedAt,
          supersededUploadIds: candidates
            .slice(1)
            .filter((c) => c.key === newest.key)
            .map((c) => c.uploadId),
        };
        setState({
          kind: 'paused',
          summary: {
            source: 'server',
            key: newest.key,
            uploadId: newest.uploadId,
            fileName: newest.key.split('/').pop() ?? null,
            totalBytes: null,
            partsDone: null,
            partsTotal: null,
            createdAt: Number.isFinite(createdAt) ? createdAt : null,
            stale: Number.isFinite(createdAt)
              ? Date.now() - createdAt > 7 * 24 * 60 * 60 * 1000
              : false,
            failureReason: null,
          },
        });
      } catch {
        // probe is advisory only — see the comment above
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [videoId]);

  // Leaving the pane mid-run: the engine persists the session as
  // paused and stops quietly (nothing is aborted — design §3.3).
  useEffect(() => {
    return () => {
      engineRef.current?.dispose();
      engineRef.current = null;
    };
  }, []);

  const handleEvent = useCallback((e: HostedUploadEvent) => {
    switch (e.type) {
      case 'hashing':
        setState({ kind: 'hashing', hashedBytes: e.hashedBytes, totalBytes: e.totalBytes });
        break;
      case 'uploading':
        setState({
          kind: 'uploading',
          progress: e.progress,
          partsDone: e.partsDone,
          partsTotal: e.partsTotal,
          resumable: true,
        });
        break;
      case 'paused':
        setState({ kind: 'paused', summary: summaryFromSession(e.session) });
        break;
      case 'failed':
        setState({
          kind: 'failed',
          message: e.message,
          summary: e.session ? summaryFromSession(e.session) : null,
        });
        break;
      case 'uploaded':
        setState({ kind: 'uploaded', key: e.key, sha256: e.sha256 });
        optionsRef.current?.onUploaded?.({ key: e.key, sha256: e.sha256 });
        break;
      case 'cancelled':
        setState({ kind: 'idle' });
        optionsRef.current?.onCancelled?.(e.cleanupUnconfirmed);
        break;
    }
  }, []);

  const start = useCallback(
    (file: File) => {
      if (file.size <= SINGLE_PUT_MAX) {
        // Small files keep the one-shot PUT (design non-goal). No
        // engine, no session — a failure simply starts over.
        const key = hostedObjectKey(videoId, file.name);
        setState({
          kind: 'uploading',
          progress: { loadedBytes: 0, totalBytes: file.size },
          partsDone: 0,
          partsTotal: 1,
          resumable: false,
        });
        void (async () => {
          try {
            await uploadSmallOriginalToR2(file, key, (p) =>
              setState({
                kind: 'uploading',
                progress: p,
                partsDone: 0,
                partsTotal: 1,
                resumable: false,
              }),
            );
            setState({ kind: 'uploaded', key, sha256: null });
            optionsRef.current?.onUploaded?.({ key, sha256: null });
          } catch (err) {
            setState({
              kind: 'failed',
              message: err instanceof Error ? err.message : String(err),
              summary: null,
            });
          }
        })();
        return;
      }
      const engine = new HostedUploadEngine(videoId, handleEvent);
      engineRef.current = engine;
      void engine.startFresh(file);
    },
    [videoId, handleEvent],
  );

  const resume = useCallback(
    (file: File) => {
      const current = stateRef.current;
      if (current.kind !== 'paused' && current.kind !== 'failed') return;
      const engine = new HostedUploadEngine(videoId, handleEvent);
      engineRef.current = engine;
      const attach =
        current.kind === 'paused' && current.summary.source === 'server'
          ? (attachRef.current ?? undefined)
          : undefined;
      void engine.resume(file, attach);
    },
    [videoId, handleEvent],
  );

  const pause = useCallback(() => {
    engineRef.current?.pause();
  }, []);

  const cancel = useCallback(() => {
    engineRef.current?.cancel();
  }, []);

  const discard = useCallback(() => {
    const current = stateRef.current;
    if (current.kind !== 'paused' && current.kind !== 'failed') return;
    const summary = current.summary;
    setState({ kind: 'idle' });
    attachRef.current = null;
    if (!summary) return;
    void (async () => {
      const confirmed = await discardHostedUploadSession(videoId, {
        key: summary.key,
        uploadId: summary.uploadId,
      });
      optionsRef.current?.onDiscarded?.(!confirmed);
    })();
  }, [videoId]);

  return { state, start, resume, pause, cancel, discard };
}

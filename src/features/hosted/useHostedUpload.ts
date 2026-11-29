import type { UseHostedUpload, UseHostedUploadOptions } from './useHostedUpload.types';

export type {
  ResumableSummary,
  UploadUiState,
  UploadedResult,
  UseHostedUpload,
  UseHostedUploadOptions,
} from './useHostedUpload.types';

/**
 * Native stub of the resumable-upload hook (Phase 5 design §6.4):
 * the phone app keeps its existing one-shot uploader
 * (hostedUpload.ts) in this phase, so this hook never leaves
 * `idle` and its controls are inert. Metro resolves
 * useHostedUpload.web.ts instead on web builds, where the real
 * engine lives. The admin screen only consults this hook on web.
 */
export function useHostedUpload(
  _videoId: string,
  _options?: UseHostedUploadOptions,
): UseHostedUpload {
  return {
    state: { kind: 'idle' },
    start: () => undefined,
    resume: () => undefined,
    pause: () => undefined,
    cancel: () => undefined,
    discard: () => undefined,
  };
}

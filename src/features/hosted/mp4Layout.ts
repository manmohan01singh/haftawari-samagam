/**
 * MP4 layout classification + live-readiness warnings (pure —
 * verified by scripts/verify-mp4-layout.mjs).
 *
 * WHY (field evidence, 30 Nov 2026): the "Karta ghar aya" hosted
 * live stuttered badly. The file itself was a large part of it —
 * its MP4 index (the `moov` atom) sat at byte 50,456,920, AFTER
 * all 50.4 MB of media data (`mdat`), i.e. NOT "faststart". A
 * player opening such a file over HTTP must first fetch the tail
 * to learn where every sample lives before it can play or seek,
 * and every source reload repeats that dance; combined with a
 * dipping network the playback never settles. Files produced by
 * download sites and many editors ship moov-at-end; the same file
 * re-wrapped with `ffmpeg -movflags +faststart` (a lossless copy)
 * puts moov up front where streaming players need it.
 *
 * This module classifies a file from two small slices (head +
 * tail) — the upload flow reads them from the picked file at pick
 * time, never the whole file — and turns the classification plus
 * the file's bitrate into plain-language warnings for the admin
 * BEFORE the recording goes live. Nothing here blocks an upload:
 * the admin may have no better copy. It makes the risk visible.
 */

export type Mp4LayoutKind = 'faststart' | 'moov-at-end' | 'unknown';

export interface Mp4Layout {
  kind: Mp4LayoutKind;
  /** Absolute byte offset of the moov atom, when found. */
  moovOffset: number | null;
  /** Top-level box types seen in the head slice, in order. */
  headBoxes: string[];
}

const MAX_BOXES = 16;

function readBox(
  buf: Uint8Array,
  at: number,
): { type: string; size: number; headerSize: number } | null {
  if (at + 8 > buf.length) return null;
  const size32 =
    buf[at] * 2 ** 24 + buf[at + 1] * 2 ** 16 + buf[at + 2] * 2 ** 8 + buf[at + 3];
  const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
  if (!/^[a-z0-9 ]{4}$/.test(type)) return null;
  if (size32 === 1) {
    // 64-bit largesize follows the type.
    if (at + 16 > buf.length) return null;
    let size = 0;
    for (let i = 0; i < 8; i++) size = size * 256 + buf[at + 8 + i];
    return { type, size, headerSize: 16 };
  }
  if (size32 === 0) return { type, size: 0, headerSize: 8 }; // extends to EOF
  if (size32 < 8) return null;
  return { type, size: size32, headerSize: 8 };
}

function findFourcc(buf: Uint8Array, fourcc: string): number {
  const a = fourcc.charCodeAt(0);
  const b = fourcc.charCodeAt(1);
  const c = fourcc.charCodeAt(2);
  const d = fourcc.charCodeAt(3);
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === a && buf[i + 1] === b && buf[i + 2] === c && buf[i + 3] === d) {
      return i - 4; // box start (size field precedes the type)
    }
  }
  return -1;
}

/**
 * Classify from a head slice (the file's first bytes) and,
 * optionally, a tail slice with the absolute offset it starts at.
 * A file is 'faststart' when a top-level `moov` box appears in the
 * head walk BEFORE `mdat` (or the head walk ends having seen moov
 * with no mdat at all — a tiny file fully inside the head slice).
 * It is 'moov-at-end' when the head walk passes `mdat` without
 * moov and the tail slice contains the moov box. Anything else
 * (not an MP4, slices too small, moov in neither) is 'unknown' —
 * the warnings stay silent rather than guess.
 */
export function parseMp4Layout(
  head: Uint8Array,
  tail: Uint8Array | null,
  tailStartOffset: number,
): Mp4Layout {
  const headBoxes: string[] = [];
  let at = 0;
  let sawMdat = false;
  for (let n = 0; n < MAX_BOXES; n++) {
    const box = readBox(head, at);
    if (!box) break;
    headBoxes.push(box.type);
    if (box.type === 'moov') {
      return { kind: 'faststart', moovOffset: at, headBoxes };
    }
    if (box.type === 'mdat') {
      sawMdat = true;
      break; // media data runs to (near) EOF — moov cannot follow in the head
    }
    if (box.size === 0) break;
    at += box.size;
    if (at >= head.length) break;
  }
  if (sawMdat && tail && tail.length > 0) {
    const inTail = findFourcc(tail, 'moov');
    if (inTail >= 0) {
      return { kind: 'moov-at-end', moovOffset: tailStartOffset + inTail, headBoxes };
    }
  }
  return { kind: 'unknown', moovOffset: null, headBoxes };
}

/** Bitrate above which a single-rendition hosted live is risky. */
export const HOSTED_LIVE_BITRATE_WARN_BPS = 2_500_000;

export function hostedBitrateBps(
  sizeBytes: number | null | undefined,
  durationSeconds: number | null | undefined,
): number | null {
  if (!sizeBytes || !durationSeconds || durationSeconds <= 0) return null;
  return (sizeBytes * 8) / durationSeconds;
}

/**
 * Plain-language warnings for the admin, from the layout + the
 * file's numbers. Empty array = nothing to warn about (or nothing
 * could be determined — unknown layout stays silent).
 */
export function hostedFileWarnings(args: {
  layout: Mp4LayoutKind;
  sizeBytes: number | null | undefined;
  durationSeconds: number | null | undefined;
}): string[] {
  const warnings: string[] = [];
  if (args.layout === 'moov-at-end') {
    warnings.push(
      "This file's index (moov) is at the END of the file, not the front — it is not " +
        '"faststart". Viewers\' players must fetch the end of the file before they can ' +
        'start or seek, so a live Samagam from this file can stutter and recover slowly ' +
        'on weak networks. If you can, re-wrap a copy with faststart and upload that ' +
        'instead (no quality loss): ffmpeg -i input.mp4 -c copy -movflags +faststart output.mp4',
    );
  }
  const bps = hostedBitrateBps(args.sizeBytes, args.durationSeconds);
  if (bps != null && bps > HOSTED_LIVE_BITRATE_WARN_BPS) {
    warnings.push(
      `High bitrate (≈${(bps / 1_000_000).toFixed(1)} Mbps): a hosted recording has ONE ` +
        'quality only — unlike YouTube it cannot step down on a slow connection, so ' +
        'viewers below this bitrate will stall. For live Samagams a 720p encode around ' +
        '1–1.5 Mbps plays far more smoothly.',
    );
  }
  return warnings;
}

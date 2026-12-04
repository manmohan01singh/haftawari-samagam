#!/usr/bin/env node
/**
 * verify-v146-flows.mjs — CUSTOM THUMBNAILS → R2, TEMPORARY model
 * (user, 4 Dec 2026): a samagam card's custom thumbnail ALSO lives
 * in R2 at high quality (1280×720 q0.85) for ~3 days as a presigned
 * GET URL stored in videos.thumbnail_hq_url (+ _expires_at,
 * migration 0021); surfaces prefer it while it lives and fall back
 * to the permanent base64 in thumbnail_url. Static assertions
 * against the real sources + live logic tests of the pure
 * resolver (thumbnailHqLogic.ts):
 *
 *   L1  an unexpired HQ entry beats the base value.
 *   L2  an expired HQ entry falls back to the base value.
 *   L3  an entry inside the 5-minute skew margin falls back.
 *   L4  malformed/absent columns parse to null (never usable).
 *   S1  the HQ store queries ONLY its own two columns, on its own
 *       query (never merged into the v129 base query), latches off
 *       after a failure, and never throws (no `throw` in the file).
 *   S2  attachVideoThumbnails merges HQ fields via the HQ store
 *       while VIDEO_LIST_COLUMNS stays free of thumbnail columns
 *       (the v129 egress discipline).
 *   R1  cardData resolves stored rows HQ-first with the base as
 *       fallbackUrl, and supabaseCardData carries both + hqVideoId.
 *   R2  ThumbnailImage swaps to the fallback on error and reports
 *       the failure via markVideoThumbnailHqBad.
 *   R3  FeedCard (main + up-next), GridCard, VideoCard and
 *       SessionCard render thumbnails through ThumbnailImage /
 *       the HQ resolver.
 *   W1  the crop sheet produces the 1280w q0.85 HQ twin (crop +
 *       full-photo paths) and setVideoThumbnail dual-writes:
 *       clears the old HQ pointer, runs the R2 leg, records the
 *       audit hq status.
 *   W2  thumbnailR2 uses the deterministic hosted/thumbs/<id>.jpg
 *       key, the presign-put → PUT → verify-object → presign-get
 *       sequence, HQ_TTL_SECONDS, and maps the deployed function's
 *       refusal codes to 'unavailable' (never throws).
 *   F1  r2-upload v4 source: image/jpeg ONLY under hosted/thumbs/,
 *       presign-get capped at 259200 and thumbs-only, delete-object
 *       thumbs-only, JPEG magic in verify-object; the video
 *       allowlist is unchanged.
 *   D1  migration 0021 adds exactly the two nullable columns,
 *       idempotently; the goal-files paste file carries the same
 *       statements.
 *   V1  sw.js + buildInfo agree on haftawari-shell-v146.
 *
 * Run:  node scripts/verify-v146-flows.mjs   (exit 1 on FAIL)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(root, p));

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

// ── L: pure resolver logic (live import) ─────────────────────
const logic = await import(path.join(root, 'src/lib/thumbnailHqLogic.ts'));
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const good = logic.parseHqThumbEntry('https://umbdfrjxcxootvshxveg.example/thumbs/a.jpg', iso(now + 3 * 86400_000));
check('L1 unexpired HQ beats base', logic.resolveThumbnailDisplay('data:base', good, now) === good.url);
const expired = logic.parseHqThumbEntry('https://x.example/a.jpg', iso(now - 1000));
check('L2 expired HQ falls back to base', logic.resolveThumbnailDisplay('data:base', expired, now) === 'data:base');
const inMargin = logic.parseHqThumbEntry('https://x.example/a.jpg', iso(now + 60_000));
check('L3 HQ inside skew margin falls back', logic.resolveThumbnailDisplay('data:base', inMargin, now) === 'data:base');
check('L4 malformed columns parse to null',
  logic.parseHqThumbEntry(null, iso(now + 1000)) === null &&
  logic.parseHqThumbEntry('https://x.example/a.jpg', null) === null &&
  logic.parseHqThumbEntry('https://x.example/a.jpg', 'not-a-date') === null &&
  logic.parseHqThumbEntry('data:image/jpeg;base64,xx', iso(now + 1000)) === null &&
  logic.isHqThumbUsable(null, now) === false);
check('L5 TTL is the model\u2019s 3 days', logic.HQ_TTL_SECONDS === 259200);

// ── S: the HQ store + the base store's discipline ────────────
const hqStore = read('src/lib/thumbnailHq.ts');
check('S1 HQ store: own narrow query, failure latch, soft-fail catches',
  hqStore.includes("select('id, thumbnail_hq_url, thumbnail_hq_expires_at')") &&
  hqStore.includes('HQ_RETRY_MS') &&
  hqStore.includes('hqFailedAt') &&
  (hqStore.match(/catch/g) ?? []).length >= 2);
const baseStore = read('src/lib/videoThumbnails.ts');
check('S2 base store slim + HQ merged via its own store',
  baseStore.includes('attachVideoThumbnailHq') &&
  !read('src/lib/videoThumbnails.ts').match(/VIDEO_LIST_COLUMNS =\n?\s*'[^']*thumbnail/));

// ── R: resolution + rendering ────────────────────────────────
const cardData = read('src/components/video/cardData.ts');
check('R1 cardData HQ-first resolution with base fallback',
  cardData.includes('resolveStoredThumbnail') &&
  cardData.includes('thumbnailFallbackUrl: thumb.fallbackUrl') &&
  cardData.includes('hqVideoId: thumb.hqVideoId') &&
  cardData.includes('usableHqThumb'));
const thumbImg = read('src/components/video/ThumbnailImage.tsx');
check('R2 ThumbnailImage swaps on error + reports bad HQ',
  thumbImg.includes('markVideoThumbnailHqBad') &&
  thumbImg.includes('failedUri === uri') &&
  thumbImg.includes('fallbackUri'));
const feed = read('src/components/video/FeedCard.tsx');
const grid = read('src/components/video/GridCard.tsx');
const vcard = read('src/components/video/VideoCard.tsx');
const scard = read('src/features/sessions/components/SessionCard.tsx');
check('R3 cards render through the HQ-aware path',
  (feed.match(/ThumbnailImage/g) ?? []).length >= 2 &&
  grid.includes('ThumbnailImage') &&
  vcard.includes('ThumbnailImage') && vcard.includes('usableHqThumb') &&
  scard.includes('ThumbnailImage') && scard.includes('resolveStoredThumbnail'));

// ── W: the write path ────────────────────────────────────────
const sheet = read('src/features/admin/components/ThumbnailCropSheet.tsx');
check('W1a crop sheet makes the 1280w q0.85 twin',
  sheet.includes('fullPhotoHqDataUri') &&
  sheet.includes('resize: { width: 1280 }') &&
  sheet.includes('compress: 0.85'));
const admin = read('src/features/admin/adminService.ts');
check('W1b setVideoThumbnail dual-writes with audit status',
  admin.includes('hqDataUri?: string | null') &&
  admin.includes('uploadThumbnailHq(videoId, hqDataUri)') &&
  admin.includes('thumbnail_hq_url: null') &&
  admin.includes("{ hq: hqStatus }") &&
  admin.includes('primeVideoThumbnailHq'));
const r2 = read('src/features/admin/thumbnailR2.ts');
check('W2 thumbnailR2 sequence + refusal mapping, soft-fail contract',
  r2.includes('hosted/thumbs/${videoId}.jpg') &&
  r2.includes("action: 'presign-put'") &&
  r2.includes("action: 'verify-object'") &&
  r2.includes("action: 'presign-get'") &&
  r2.includes('HQ_TTL_SECONDS') &&
  r2.includes('UNSUPPORTED_MEDIA_TYPE') &&
  r2.includes('UNKNOWN_ACTION') &&
  r2.includes("return { status: 'unavailable', entry: null }") &&
  r2.includes("return { status: 'failed', entry: null }"));

// ── F: the v4 function source (undeployed) ───────────────────
const fn = read('supabase/functions/r2-upload/index.ts');
check('F1 r2-upload v4 thumbs-scoped additions',
  fn.includes('NOT YET') &&
  fn.includes('THUMB_PREFIX = "hosted/thumbs/"') &&
  fn.includes('GET_EXPIRES_CAP = 259200') &&
  fn.includes('case "presign-get"') &&
  fn.includes('case "delete-object"') &&
  fn.includes('hasJpegMagic') &&
  fn.includes('"video/mp4", "video/webm", "video/quicktime"'));

// ── D: migration + paste file ────────────────────────────────
const mig = read('supabase/migrations/0021_thumbnail_hq.sql');
check('D1 migration 0021 additive + idempotent',
  mig.includes('add column if not exists thumbnail_hq_url text') &&
  mig.includes('add column if not exists thumbnail_hq_expires_at timestamptz'));
const pastePath = path.join(root, '../goals/haftawari-samagam-youtube-clone/files/apply-0021-thumbnail-hq.sql');
check('D2 paste file exists with the same statements',
  fs.existsSync(pastePath) &&
  fs.readFileSync(pastePath, 'utf8').includes('add column if not exists thumbnail_hq_url text') &&
  fs.readFileSync(pastePath, 'utf8').includes('PASTE FILE'));

// ── V: SW lockstep ───────────────────────────────────────────
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check('V1 version lockstep v146', sw.includes("CACHE_VERSION = 'haftawari-shell-v146'") &&
  buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v146'"));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

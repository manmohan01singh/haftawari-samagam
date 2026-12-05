#!/usr/bin/env node
/**
 * verify-v151-flows.mjs — SW v151: egress fixes 1–4 from the
 * 2026-12-05 audit (hidden_files/egress-driver-audit-2026-12-05.md).
 * Static assertions against the real sources; the behavioural
 * proof (the audit's own CDP journey rerun on the v151 export —
 * per-request ledger before/after) lives in the round record
 * in ~/memory/2026-12-05.md.
 *
 *   Fix 1 — thumbnail in-flight collapse (videoThumbnails):
 *   A1  A per-id in-flight map + shared batch helper exist.
 *   A2  fetchVideoThumbnails routes its missing ids through the
 *       shared helper (no direct queryThumbnails call left).
 *   A3  The v136 background revalidation uses the shared path.
 *
 *   Fix 2 — metas per-id dedupe + description dropped from the
 *   funnel leg (catalogueDb + youtube):
 *   B1  The per-SET memo is gone; a per-id memo exists.
 *   B2  The batch selects list columns by default and full
 *       columns only on the explicit 'full' option; the
 *       known-absent answer is memoised per id.
 *   B3  youtube.ts: the single-video path asks full; the batch
 *       funnel call does not.
 *
 *   Fix 3 — uploads-page result memo (catalogueDb):
 *   C1  fetchCatalogueUploadsPage consults + writes a result
 *       memo around the in-flight collapse.
 *   C2  The live-discovery leg carries no result memo (its
 *       authority path is untouched).
 *
 *   Fix 4 — sessions-list memo (sessionService + HomeScreen):
 *   D1  In-flight + memo wrapper and the invalidate export exist.
 *   D2  subscribeToSessionList invalidates before the callback.
 *   D3  Home invalidates on its realtime event and on focus.
 *
 *   V1  sw.js + buildInfo agree on haftawari-shell-v151.
 *
 * Run:  node scripts/verify-v151-flows.mjs   (exit 1 on FAIL)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

/** Slice of `src` between two markers ('' when not found). */
function between(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  if (a < 0) return '';
  const b = src.indexOf(endMarker, a + startMarker.length);
  return b < 0 ? src.slice(a) : src.slice(a, b);
}

const thumbs = read('src/lib/videoThumbnails.ts');
const catalogue = read('src/lib/catalogueDb.ts');
const youtube = read('src/lib/youtube.ts');
const sessions = read('src/features/sessions/sessionService.ts');
const home = read('src/screens/home/HomeScreen.tsx');
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');

// ── Fix 1: thumbnail in-flight collapse ──────────────────────
check(
  'A1 per-id in-flight map + shared batch helper',
  thumbs.includes('const thumbnailInflight = new Map<string, Promise<void>>()') &&
    thumbs.includes('async function queryThumbnailsShared('),
);
const fetchThumbsBody = between(
  thumbs,
  'export async function fetchVideoThumbnails(',
  '/**\n * Attach cached/fetched thumbnails',
);
check(
  'A2 foreground fetch routes missing ids through the shared helper only',
  fetchThumbsBody.includes('await queryThumbnailsShared(missing)') &&
    !fetchThumbsBody.includes('await queryThumbnails(missing)'),
);
check(
  'A3 background revalidation uses the shared path',
  between(thumbs, 'function revalidateThumbnails(', 'export async function fetchVideoThumbnails(')
    .includes('await queryThumbnailsShared(due)'),
);

// ── Fix 2: metas per-id dedupe + list columns ────────────────
check(
  'B1 per-id memo replaced the per-set memo',
  catalogue.includes('const metasByIdMemo = new Map<string, MetasMemoEntry>()') &&
    !catalogue.includes('const metasMemo = new Map(') &&
    !catalogue.includes('dedupe(`metas:${memoKey}`'),
);
const batchBody = between(catalogue, 'function startMetasBatch(', 'export async function fetchCatalogueMetasByIds(');
check(
  'B2 batch: list columns default, full only on request; known-absent memoised',
  batchBody.includes('full ? VIDEO_COLUMNS : VIDEO_LIST_COLUMNS') &&
    batchBody.includes('results.set(id, null)') &&
    batchBody.includes('metasByIdMemo.set(id, { at, full, entry })'),
);
check(
  'B3 youtube funnel: single-video path full, batch path not',
  youtube.includes('await fetchCatalogueMetasForFunnel([youtubeVideoId], { full: true })') &&
    youtube.includes('const dbMetas = await fetchCatalogueMetasForFunnel(toFetch);'),
);

// ── Fix 3: uploads result memo ───────────────────────────────
const uploadsBody = between(
  catalogue,
  'export async function fetchCatalogueUploadsPage(',
  '// ── Live discovery',
);
check(
  'C1 uploads page: result memo consulted + written around the collapse',
  catalogue.includes('const uploadsMemo = new Map<') &&
    uploadsBody.includes('const memo = uploadsMemo.get(memoKey)') &&
    uploadsBody.includes('uploadsMemo.set(memoKey, { at: Date.now(), value: page })'),
);
check(
  'C2 live-discovery leg untouched by the uploads memo',
  !between(catalogue, 'export async function fetchCatalogueLiveEntries(', '// ── Search').includes('uploadsMemo'),
);

// ── Fix 4: sessions-list memo + invalidation ─────────────────
check(
  'D1 sessions list: memo + in-flight wrapper + invalidate export',
  sessions.includes('let sessionsListMemo: { at: number; value: SessionWithVideo[] } | null = null') &&
    sessions.includes('let sessionsListInflight: Promise<SessionWithVideo[]> | null = null') &&
    sessions.includes('export function invalidateSessionsListCache(): void') &&
    sessions.includes('async function fetchSessionsWithVideosUncached()'),
);
check(
  'D2 subscribeToSessionList invalidates before the callback',
  between(sessions, 'export function subscribeToSessionList(', '/** Subscribe to roster changes')
    .includes('invalidateSessionsListCache();\n        onChange();'),
);
check(
  'D3 Home invalidates on realtime + on focus',
  home.includes("table: 'sessions' }, () => {\n            // SW v151") &&
    home.includes('invalidateSessionsListCache();\n            void check();') &&
    home.includes('invalidateSessionsListCache();\n      void sessionsCheckRef.current?.();'),
);

// ── Version lockstep ─────────────────────────────────────────
check(
  'V1 sw.js + buildInfo agree on haftawari-shell-v151',
  sw.includes("CACHE_VERSION = 'haftawari-shell-v151'") &&
    buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v151'"),
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

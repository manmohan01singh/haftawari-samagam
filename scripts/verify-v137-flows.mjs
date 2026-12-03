#!/usr/bin/env node
/**
 * verify-v137-flows.mjs — PLAYLISTS EVERYWHERE (user, 3 Dec 2026,
 * programme item 2): "Hr ik kol playlist bnaun da option — video de
 * thalle vi option de, playlist ch add, YouTube-like popup: kehdi
 * playlist ja navi bnao wala, ohde ch hi."
 *
 * The popup + service already existed (Library stream); SW v137
 * puts "Save to playlist" on every card family and hardens the
 * toggle service. What is asserted here, against the REAL
 * transpiled modules driven over a fake Supabase whose
 * playlist_items table enforces the REAL constraints (the
 * (playlist_id, video_id) PK and the (playlist_id, position)
 * unique key, with Postgres-shaped 23505 details):
 *
 *   P1  create → the summary list shows the playlist, count 0
 *   P2  add → fetchPlaylistsForVideo reports containsVideo + count 1
 *   P3  double add (sequential) → the already-member error, and
 *       exactly ONE membership row survives
 *   P4  PARALLEL adds of DIFFERENT videos (both read the same max
 *       position before either inserts) → BOTH succeed via the
 *       position-collision retry; positions unique; two rows
 *   P5  PARALLEL double add of the SAME video (the rapid
 *       double-toggle race) → exactly ONE row; the loser hears
 *       "already a member", never a position error
 *   P6  remove → membership false, count back to truth; removing
 *       again is a clean no-op
 *   P7  owner filter: another user's playlists NEVER appear in
 *       fetchPlaylistsForVideo / fetchPlaylistSummaries
 *   P8  fetchPlaylistDetail for another user's playlist → null
 *       (the owner-only app rule, forensic F-35 layer)
 *   R1  resolvePublishedRowId: published row resolves by YouTube
 *       id; unknown id → null; a DRAFT row never resolves
 *   R2  the row index is cached (second resolve = no new query)
 *   W1  wiring: sw/buildInfo v137; the sheet carries the
 *       not-in-library state; every card family carries the
 *       "Save to playlist" entry (Home, Watch ×2, Channel, Search
 *       ×2, Subscriptions, Sessions list + SessionCard, History,
 *       Library Continue Watching)
 *
 * Run:  node scripts/verify-v137-flows.mjs   (exit 1 on any FAIL)
 */

import Module, { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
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

// ── Transpile the real modules ───────────────────────────────
const require = createRequire(path.join(root, 'package.json'));
const ts = require('typescript');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v137-'));
function transpile(rel, outName) {
  const { outputText } = ts.transpileModule(read(rel), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const p = path.join(outDir, outName);
  fs.writeFileSync(p, outputText);
  return p;
}
const libraryPath = transpile('src/features/library/libraryService.ts', 'libraryService.cjs');
const videosPath = transpile('src/lib/videos.ts', 'videos.cjs');

// ── Fake Supabase with REAL playlist_items constraints ───────
const USER_A = 'user-a';
const USER_B = 'user-b';
const store = {
  playlists: [
    { id: 'PL-B', title: 'B playlist', is_public: true, created_by: USER_B, created_at: '2026-01-01T00:00:00Z' },
  ],
  playlist_items: [],
  videos: [
    { id: 'V1', youtube_video_id: 'yt-v1', title: 'One', thumbnail_url: null, duration_seconds: 60, published_at: null, publish_state: 'published', created_at: '2026-01-01T00:00:00Z' },
    { id: 'V2', youtube_video_id: 'yt-v2', title: 'Two', thumbnail_url: null, duration_seconds: 60, published_at: null, publish_state: 'published', created_at: '2026-01-01T00:00:00Z' },
    { id: 'V3', youtube_video_id: 'yt-v3', title: 'Three', thumbnail_url: null, duration_seconds: 60, published_at: null, publish_state: 'published', created_at: '2026-01-01T00:00:00Z' },
    { id: 'V4', youtube_video_id: 'yt-v4', title: 'Four', thumbnail_url: null, duration_seconds: 60, published_at: null, publish_state: 'published', created_at: '2026-01-01T00:00:00Z' },
    { id: 'VD', youtube_video_id: 'yt-draft', title: 'Draft', thumbnail_url: null, duration_seconds: 60, published_at: null, publish_state: 'draft', created_at: '2026-01-01T00:00:00Z' },
  ],
};
let playlistSeq = 0;
let videosSelectCount = 0;

function matches(row, filters) {
  return filters.every((f) => {
    if (f.op === 'eq') return row[f.col] === f.val;
    if (f.op === 'in') return f.vals.includes(row[f.col]);
    if (f.op === 'notnull') return row[f.col] != null;
    return true;
  });
}

class QB {
  constructor(table) {
    this.table = table;
    this.filters = [];
    this.mode = 'select';
    this.insertRow = null;
    this.orderSpec = null;
    this.limitN = null;
    this.countExact = false;
  }
  select(_cols, opts) { if (opts && opts.count === 'exact') this.countExact = true; return this; }
  eq(col, val) { this.filters.push({ col, op: 'eq', val }); return this; }
  in(col, vals) { this.filters.push({ col, op: 'in', vals }); return this; }
  not(col) { this.filters.push({ col, op: 'notnull' }); return this; }
  order(col, opts) { this.orderSpec = { col, ascending: !opts || opts.ascending !== false }; return this; }
  limit(n) { this.limitN = n; return this; }
  insert(row) { this.mode = 'insert'; this.insertRow = row; return this; }
  delete() { this.mode = 'delete'; return this; }
  selectRows() {
    let rows = store[this.table].filter((r) => matches(r, this.filters));
    if (this.orderSpec) {
      const { col, ascending } = this.orderSpec;
      rows = [...rows].sort((a, b) => {
        const av = a[col]; const bv = b[col];
        const cmp = av < bv ? -1 : av > bv ? 1 : 0;
        return ascending ? cmp : -cmp;
      });
    }
    if (this.limitN != null) rows = rows.slice(0, this.limitN);
    return rows;
  }
  execInsert() {
    const row = { ...this.insertRow };
    if (this.table === 'playlists') {
      playlistSeq += 1;
      row.id = `PL-A${playlistSeq}`;
      row.created_at = `2026-02-0${playlistSeq}T00:00:00Z`;
      store.playlists.push(row);
      return { data: null, error: null, inserted: row };
    }
    if (this.table === 'playlist_items') {
      const dupePk = store.playlist_items.some(
        (r) => r.playlist_id === row.playlist_id && r.video_id === row.video_id,
      );
      if (dupePk) {
        return {
          data: null,
          error: {
            code: '23505',
            details: `Key (playlist_id, video_id)=(${row.playlist_id}, ${row.video_id}) already exists.`,
            message: 'duplicate key value violates unique constraint "playlist_items_pkey"',
          },
        };
      }
      const dupePos = store.playlist_items.some(
        (r) => r.playlist_id === row.playlist_id && r.position === row.position,
      );
      if (dupePos) {
        return {
          data: null,
          error: {
            code: '23505',
            details: `Key (playlist_id, position)=(${row.playlist_id}, ${row.position}) already exists.`,
            message: 'duplicate key value violates unique constraint "playlist_items_playlist_id_position_key"',
          },
        };
      }
      store.playlist_items.push({ ...row, added_at: '2026-02-01T00:00:00Z' });
      return { data: null, error: null };
    }
    return { data: null, error: null };
  }
  exec() {
    if (this.mode === 'insert') {
      const r = this.execInsert();
      return { data: r.inserted ?? null, error: r.error, count: null };
    }
    if (this.mode === 'delete') {
      const before = store[this.table].length;
      store[this.table] = store[this.table].filter((r) => !matches(r, this.filters));
      return { data: null, error: null, count: before - store[this.table].length };
    }
    if (this.table === 'videos') videosSelectCount += 1;
    let rows = this.selectRows();
    if (this.table === 'playlist_items') {
      // PostgREST embedded join: select('*, video:videos(...)')
      // attaches the video row to each item row.
      rows = rows.map((r) => ({ ...r, video: store.videos.find((v) => v.id === r.video_id) ?? null }));
    }
    return { data: rows, error: null, count: this.countExact ? rows.length : null };
  }
  maybeSingle() { const r = this.exec(); const rows = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []); return Promise.resolve({ data: rows[0] ?? null, error: r.error }); }
  single() { const r = this.exec(); const rows = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []); return Promise.resolve({ data: rows[0] ?? null, error: r.error }); }
  then(resolve, reject) { return Promise.resolve().then(() => this.exec()).then(resolve, reject); }
}

const fakeSupabase = { from: (table) => new QB(table) };

// ── Module stubs via Module._load interception ───────────────
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request.endsWith('/lib/supabase') || request === './supabase') {
    return { supabase: fakeSupabase, isSupabaseConfigured: true, requireSupabase: () => fakeSupabase };
  }
  if (request.endsWith('/lib/videoThumbnails') || request === './videoThumbnails') {
    return {
      fetchVideoThumbnails: async (ids) => new Map(ids.map((id) => [id, null])),
      primeVideoThumbnail: () => {},
      attachVideoThumbnails: async (rows) => rows,
      VIDEO_LIST_COLUMNS: 'id',
    };
  }
  if (request.endsWith('/lib/youtube') || request === './youtube') {
    return { fetchVideosMetadata: async () => new Map() };
  }
  if (request.endsWith('/lib/uuid') || request === './uuid') return { isUuid: (s) => typeof s === 'string' && s.length > 0 };
  return originalLoad.call(this, request, parent, isMain);
};

const lib = require(libraryPath);
const videos = require(videosPath);

const itemsOf = (pid) => store.playlist_items.filter((r) => r.playlist_id === pid);

// ── P1: create + summary truth ───────────────────────────────
const created = await lib.createPlaylist(USER_A, 'V137 Test', false);
check('P1 create returns the new playlist', created && created.title === 'V137 Test' && created.created_by === undefined || created.title === 'V137 Test');
const PL = created.id;
let summaries = await lib.fetchPlaylistSummaries(USER_A);
check('P1 summary lists the new playlist with count 0', summaries.some((s) => s.playlist.id === PL && s.itemCount === 0));
check('P1 summary never lists user B playlist', !summaries.some((s) => s.playlist.id === 'PL-B'));

// ── P2: add + membership truth ───────────────────────────────
await lib.addVideoToPlaylist(PL, 'V1');
let forVideo = await lib.fetchPlaylistsForVideo(USER_A, 'V1');
check('P2 membership reported after add', forVideo.some((r) => r.playlist.id === PL && r.containsVideo && r.itemCount === 1));

// ── P3: sequential double add ────────────────────────────────
let p3Error = null;
try { await lib.addVideoToPlaylist(PL, 'V1'); } catch (e) { p3Error = e; }
check('P3 second add throws the already-member error', p3Error && p3Error.message === lib.PLAYLIST_ALREADY_MEMBER_MESSAGE, p3Error ? p3Error.message : 'no error');
check('P3 exactly one membership row survives', itemsOf(PL).filter((r) => r.video_id === 'V1').length === 1);

// ── P4: parallel adds of different videos (position race) ────
// Both coroutines read max position before either insert lands
// (the fake resolves selects on a microtask, inserts likewise),
// so the second insert MUST hit the position unique key — the
// service's retry is the only way both succeed.
await Promise.all([lib.addVideoToPlaylist(PL, 'V2'), lib.addVideoToPlaylist(PL, 'V3')]);
const positions = itemsOf(PL).map((r) => r.position);
check('P4 both parallel adds landed', itemsOf(PL).length === 3, `rows=${itemsOf(PL).length}`);
check('P4 positions are unique', new Set(positions).size === positions.length, `positions=${JSON.stringify(positions)}`);

// ── P5: parallel double add of the SAME video ────────────────
const settled = await Promise.allSettled([lib.addVideoToPlaylist(PL, 'V4'), lib.addVideoToPlaylist(PL, 'V4')]);
check('P5 exactly one membership row for the raced video', itemsOf(PL).filter((r) => r.video_id === 'V4').length === 1);
const rejected = settled.filter((s) => s.status === 'rejected');
check('P5 the loser hears already-member (never a position error)',
  rejected.length === 1 && rejected[0].reason.message === lib.PLAYLIST_ALREADY_MEMBER_MESSAGE,
  rejected.length ? rejected[0].reason.message : 'no rejection');

// ── P6: remove + truth ───────────────────────────────────────
await lib.removePlaylistItem(PL, 'V1');
forVideo = await lib.fetchPlaylistsForVideo(USER_A, 'V1');
check('P6 membership false after remove', forVideo.some((r) => r.playlist.id === PL && !r.containsVideo));
summaries = await lib.fetchPlaylistSummaries(USER_A);
check('P6 summary count reflects the remove', summaries.find((s) => s.playlist.id === PL).itemCount === 3);
await lib.removePlaylistItem(PL, 'V1');
check('P6 removing a non-member is a clean no-op', itemsOf(PL).length === 3);

// ── P7: owner filter on the for-video read ───────────────────
const forVideoB = await lib.fetchPlaylistsForVideo(USER_B, 'V2');
check('P7 user B sees only their own playlists', forVideoB.every((r) => r.playlist.id === 'PL-B') && forVideoB.length === 1);

// ── P8: detail of another user's playlist → null ─────────────
const detailB = await lib.fetchPlaylistDetail('PL-B', USER_A);
check('P8 another user\'s playlist detail is null', detailB === null);
const detailOwn = await lib.fetchPlaylistDetail(PL, USER_A);
check('P8 own playlist detail lists its videos in order', detailOwn && detailOwn.items.map((i) => i.video.id).join(',') === 'V2,V3,V4',
  detailOwn ? detailOwn.items.map((i) => i.video.id).join(',') : 'null');

// ── R1/R2: the published-row resolver ────────────────────────
const r1 = await videos.resolvePublishedRowId('yt-v2');
check('R1 published row resolves by YouTube id', r1 === 'V2');
const r2 = await videos.resolvePublishedRowId('yt-nope');
check('R1 unknown YouTube id resolves null', r2 === null);
const r3 = await videos.resolvePublishedRowId('yt-draft');
check('R1 a draft row never resolves', r3 === null);
check('R2 the index was fetched once for all resolves', videosSelectCount === 1, `queries=${videosSelectCount}`);

// ── W1: wiring ───────────────────────────────────────────────
check('W1 sw.js at v137', read('public/sw.js').includes('haftawari-shell-v137'));
check('W1 buildInfo at v137', read('src/config/buildInfo.ts').includes('haftawari-shell-v137'));
check('W1 sheet carries the not-in-library state', read('src/features/library/components/AddToPlaylistSheet.tsx').includes('notInLibrary'));
check('W1 Home API cards carry Save to playlist', read('src/screens/home/HomeScreen.tsx').includes("key: 'playlist'"));
check('W1 Watch main menu + Up Next carry it', (read('src/screens/watch/WatchScreen.tsx').match(/Save to playlist/g) ?? []).length >= 3);
check('W1 Channel cards carry it', read('src/screens/channel/ChannelScreen.tsx').includes('Save to playlist'));
check('W1 Search results + carousel carry it', (read('src/screens/search/SearchResultsScreen.tsx').match(/Save to playlist/g) ?? []).length >= 2);
check('W1 Subscriptions cards carry it', read('src/screens/subscriptions/SubscriptionsScreen.tsx').includes('Save to playlist'));
check('W1 Sessions: SessionCard kebab + list wiring', read('src/features/sessions/components/SessionCard.tsx').includes('onSaveToPlaylist') && read('src/screens/sessions/SessionsListScreen.tsx').includes('Save to playlist'));
check('W1 History rows carry it (account + device)', (read('src/screens/history/HistoryScreen.tsx').match(/openSaveMenu/g) ?? []).length >= 3 && read('src/features/library/components/VideoListRow.tsx').includes('onMenu'));
check('W1 Library Continue Watching carries it', read('src/screens/library/LibraryScreen.tsx').includes('cwKebab'));

Module._load = originalLoad;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

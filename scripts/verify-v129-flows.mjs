/**
 * SW v129 verification — the egress cuts (audit:
 * hidden_files/egress-driver-audit-2026-12-02.md).
 *
 * The contract under test:
 *
 *   A. Thumbnail store (lib/videoThumbnails): list queries carry
 *      VIDEO_LIST_COLUMNS (no thumbnail_url, no description);
 *      thumbnails resolve through ONE narrow id+thumbnail_url
 *      query per id per app session (cached, known-null cached,
 *      failures NOT cached so a later list retries); prime/drop
 *      keep the cache truthful; attach merges onto copies.
 *   B. Sessions list (sessionService.listSessionsWithVideos):
 *      the embedded video select excludes thumbnail_url +
 *      description, the returned rows still carry the custom
 *      thumbnail (merged from the store), and a second list
 *      call issues NO second thumbnail query. The single-row
 *      getSessionWithVideo keeps the full-row select.
 *   C. Catalogue (lib/catalogueDb): the uploads-page and
 *      title-match legs select WITHOUT description; the
 *      metas-by-ids (detail) leg still selects it.
 *      (SW v151 SUPERSESSION, egress fix 2: the metas-by-ids
 *      DEFAULT — the funnel's batch leg — now also selects
 *      WITHOUT description; the full select survives behind
 *      the explicit { columns: 'full' } option that Watch's
 *      single-video path passes. C3/C4 assert the v151 shape,
 *      C3b/C4b assert the full path still carries the real
 *      description.)
 *   D. Metadata funnel (lib/youtube.noteVideosMetadataAt): a
 *      description-less seed (the C legs' entries) never erases
 *      a known description; a later real description still lands.
 *   E. Home poll (source shape): the 30 s NETWORK poll is gone;
 *      the tick re-projects the already-fetched rows locally;
 *      realtime + focus re-checks still call the fetch check.
 *   F. Admin/library list shapes (source shape): slim selects +
 *      thumbnail merges in place; dbSearch recall cap is 60.
 *
 * The Supabase side is a recording fake builder over in-memory
 * tables. Run: node scripts/verify-v129-flows.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

process.env.EXPO_PUBLIC_YOUTUBE_API_KEYS = 'verify-key-1';

const repoRoot = process.env.REPO_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');
const reactModule = require('react');

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ── Recording fake Supabase ─────────────────────────────────────
const fake = {
  calls: [],
  failTables: new Set(),
  tables: { videos: [], sessions: [], catalogue_videos: [], catalogue_channels: [] },
};
function resetFake() {
  fake.calls = [];
  fake.failTables = new Set();
  fake.tables = { videos: [], sessions: [], catalogue_videos: [], catalogue_channels: [] };
}
const callsTo = (table) => fake.calls.filter((c) => c.table === table);

class FakeBuilder {
  constructor(table) {
    this.table = table;
    this.ops = [];
    this.head = false;
    this.single = false;
  }
  select(cols, opts) {
    this.selectCols = cols;
    this.head = Boolean(opts?.head);
    fake.calls.push({ table: this.table, select: String(cols) });
    return this;
  }
  eq(c, v) { this.ops.push(['eq', c, v]); return this; }
  in(c, vs) { this.ops.push(['in', c, vs]); return this; }
  or() { return this; }
  not() { return this; }
  order() { return this; }
  limit() { return this; }
  range() { return this; }
  abortSignal() { return this; }
  maybeSingle() { this.single = true; return this; }
  single() { this.single = true; return this; }
  then(onFulfilled, onRejected) { return this.execute().then(onFulfilled, onRejected); }
  async execute() {
    if (fake.failTables.has(this.table)) {
      return { data: null, error: { message: 'fake failure' }, count: null };
    }
    if (this.head) {
      return { data: null, error: null, count: (fake.tables[this.table] ?? []).length };
    }
    let rows = [...(fake.tables[this.table] ?? [])];
    for (const [op, c, v] of this.ops) {
      if (op === 'eq') rows = rows.filter((r) => r[c] === v);
      else if (op === 'in') rows = rows.filter((r) => v.includes(r[c]));
    }
    // PostgREST projects the selected columns — a plain column
    // list (no '*', no embeds) means the row arrives WITHOUT the
    // unselected keys, which is exactly what C6 asserts on.
    if (
      typeof this.selectCols === 'string' &&
      !this.selectCols.includes('*') &&
      !this.selectCols.includes('(')
    ) {
      const cols = this.selectCols.split(',').map((s) => s.trim());
      rows = rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]])));
    }
    if (this.single) return { data: rows[0] ?? null, error: null, count: null };
    return { data: rows, error: null, count: null };
  }
}
const fakeClient = {
  from: (table) => new FakeBuilder(table),
  rpc: async () => ({ data: null, error: { message: 'no rpc in fake' } }),
  channel: () => { throw new Error('no realtime in fake'); },
  removeChannel: async () => undefined,
};
const supabaseFakeModule = {
  __esModule: true,
  supabase: fakeClient,
  isSupabaseConfigured: true,
  requireSupabase: () => fakeClient,
};

// ── AsyncStorage stub ───────────────────────────────────────────
const backing = new Map();
const asyncStorageStub = {
  __esModule: true,
  default: {
    getItem: async (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: async (k, v) => void backing.set(k, String(v)),
    removeItem: async (k) => void backing.delete(k),
    getAllKeys: async () => [...backing.keys()],
    multiRemove: async (keys) => { for (const k of keys) backing.delete(k); },
  },
};
const rnStub = { Platform: { OS: 'web' } };

// ── Module loading with stubs (v127 pattern) ────────────────────
let loaded = {};
const origLoad = Module._load;
Module._load = function (request, parent, ...rest) {
  if (request === 'react-native') return rnStub;
  if (request === '@react-native-async-storage/async-storage') return asyncStorageStub;
  if (request === 'react') return reactModule;
  if (/(^|\/)lib\/supabase$|(^|\/)supabase$/.test(request) && !request.includes('supabase-js')) {
    return supabaseFakeModule;
  }
  for (const [name, mod] of Object.entries(loaded)) {
    if (mod && new RegExp(`(^|/)${name}$`).test(request)) return mod;
  }
  return origLoad.call(this, request, parent, ...rest);
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v129-'));
function loadTs(absPath, outName, fresh = false) {
  const p = path.join(outDir, outName);
  if (fresh) delete require.cache[p];
  const source = fs.readFileSync(absPath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  fs.writeFileSync(p, outputText);
  return require(p);
}
const srcPath = (rel) => path.join(repoRoot, rel);
const read = (rel) => fs.readFileSync(srcPath(rel), 'utf8');

loaded['lib/format'] = loadTs(srcPath('src/lib/format.ts'), 'format.js');
loaded['lib/youtubeKeys'] = loadTs(srcPath('src/lib/youtubeKeys.ts'), 'youtubeKeys.js');
loaded['lib/quotaPrune'] = loadTs(srcPath('src/lib/quotaPrune.ts'), 'quotaPrune.js');
loaded['lib/uuid'] = loadTs(srcPath('src/lib/uuid.ts'), 'uuid.js');
loaded['sessions/stateMachine'] = loadTs(srcPath('src/features/sessions/stateMachine.ts'), 'stateMachine.js');
// SW v146: videoThumbnails now also merges the HQ store's fields.
loaded['thumbnailHqLogic'] = loadTs(srcPath('src/lib/thumbnailHqLogic.ts'), 'thumbnailHqLogic.js');
loaded['thumbnailHq'] = loadTs(srcPath('src/lib/thumbnailHq.ts'), 'thumbnailHq.js');
loaded['lib/videoThumbnails'] = loadTs(srcPath('src/lib/videoThumbnails.ts'), 'videoThumbnails.js');
loaded['lib/catalogueDb'] = loadTs(srcPath('src/lib/catalogueDb.ts'), 'catalogueDb.js');

const thumbs = loaded['lib/videoThumbnails'];

// ── A. Thumbnail store ──────────────────────────────────────────
{
  resetFake();
  fake.tables.videos = [
    { id: 'v1', thumbnail_url: 'data:image/jpeg;base64,AAA' },
    { id: 'v2', thumbnail_url: null },
  ];
  const cols = thumbs.VIDEO_LIST_COLUMNS.split(',');
  check('A1: VIDEO_LIST_COLUMNS excludes thumbnail_url', !cols.includes('thumbnail_url'));
  check('A2: VIDEO_LIST_COLUMNS excludes description', !cols.includes('description'));
  check(
    'A3: VIDEO_LIST_COLUMNS keeps every other video column',
    ['id', 'youtube_video_id', 'source', 'title', 'category_id', 'duration_seconds',
      'channel_id', 'channel_title', 'publish_state', 'is_featured', 'published_at',
      'created_by', 'created_at', 'updated_at'].every((c) => cols.includes(c)),
  );

  const m1 = await thumbs.fetchVideoThumbnails(['v1', 'v2', 'v3']);
  check('A4: stored data URI resolves', m1.get('v1') === 'data:image/jpeg;base64,AAA');
  check('A5: explicit null resolves as known-null', m1.has('v2') && m1.get('v2') === null);
  check('A6: absent row resolves as known-null (no re-query)', m1.has('v3') && m1.get('v3') === null);
  check(
    'A7: exactly one narrow query, selecting only id+thumbnail_url',
    callsTo('videos').length === 1 && callsTo('videos')[0].select === 'id, thumbnail_url',
    JSON.stringify(callsTo('videos')),
  );
  const m2 = await thumbs.fetchVideoThumbnails(['v1', 'v2', 'v3']);
  check('A8: second resolve is fully cached (zero new queries)', callsTo('videos').length === 1 && m2.get('v1') === m1.get('v1'));

  fake.failTables.add('videos');
  const m3 = await thumbs.fetchVideoThumbnails(['v9']);
  check('A9: a failed fetch leaves the id unknown (not cached)', !m3.has('v9'));
  fake.failTables.delete('videos');
  fake.tables.videos.push({ id: 'v9', thumbnail_url: 'data:image/jpeg;base64,BBB' });
  const m4 = await thumbs.fetchVideoThumbnails(['v9']);
  check('A10: the next call retries and resolves', m4.get('v9') === 'data:image/jpeg;base64,BBB');

  thumbs.primeVideoThumbnail('v7', 'data:image/jpeg;base64,CCC');
  const before = callsTo('videos').length;
  const m5 = await thumbs.fetchVideoThumbnails(['v7']);
  check('A11: prime() serves without a query', m5.get('v7') === 'data:image/jpeg;base64,CCC' && callsTo('videos').length === before);
  thumbs.dropVideoThumbnail('v7');
  const m6 = await thumbs.fetchVideoThumbnails(['v7']);
  check('A12: drop() forces a re-read (absent row → known-null)', callsTo('videos').length === before + 1 && m6.get('v7') === null);

  const input = [{ id: 'v1', title: 'Kirtan' }];
  const attached = await thumbs.attachVideoThumbnails(input);
  check(
    'A13: attach merges onto a copy, input untouched',
    attached[0].thumbnail_url === 'data:image/jpeg;base64,AAA' && !('thumbnail_url' in input[0]),
  );
}

// ── B. Sessions list ────────────────────────────────────────────
{
  resetFake();
  fake.tables.videos = [
    { id: 'v1', thumbnail_url: 'data:image/jpeg;base64,AAA' },
    { id: 'v2', thumbnail_url: null },
  ];
  const slimVideo = (id) => ({
    id, title: `Title ${id}`, youtube_video_id: `yt-${id}`, source: 'youtube',
    duration_seconds: 3600, channel_id: null, channel_title: null,
    category_id: null, publish_state: 'published', is_featured: false,
    published_at: null, created_by: null, created_at: 'x', updated_at: 'x',
  });
  fake.tables.sessions = [
    { id: 's1', status: 'upcoming', video: slimVideo('v1') },
    { id: 's2', status: 'upcoming', video: slimVideo('v2') },
    { id: 's3', status: 'upcoming', video: null },
  ];
  const sessionService = loadTs(srcPath('src/features/sessions/sessionService.ts'), 'sessionService.js', true);
  const rows = await sessionService.listSessionsWithVideos();
  const sessionsCall = callsTo('sessions')[0];
  check(
    'B1: sessions embed excludes thumbnail_url + description',
    sessionsCall.select.includes('video:videos(') &&
      !sessionsCall.select.includes('thumbnail_url') &&
      !sessionsCall.select.includes('description'),
    sessionsCall.select,
  );
  check('B2: custom thumbnail merged back onto the row', rows[0].video.thumbnail_url === 'data:image/jpeg;base64,AAA');
  check('B3: thumbnail-less video merges null', rows[1].video.thumbnail_url === null);
  check('B4: video-less session passes through', rows[2].video === null);
  const thumbCalls = callsTo('videos').length;
  await sessionService.listSessionsWithVideos();
  check('B5: a repeat list call issues NO new thumbnail query', callsTo('videos').length === thumbCalls);

  const src = read('src/features/sessions/sessionService.ts');
  const singleStart = src.indexOf('export async function getSessionWithVideo');
  const singleBody = src.slice(singleStart, src.indexOf('\n}', singleStart));
  check(
    'B6: getSessionWithVideo (Watch) keeps the FULL row select',
    singleBody.includes("select('*, video:videos(*)')"),
  );
}

// ── C. Catalogue column split ───────────────────────────────────
{
  resetFake();
  const nowIso = new Date().toISOString();
  fake.tables.catalogue_channels = [{
    youtube_channel_id: 'CHAN1', title: 'Chan One', handle: null, avatar_url: null,
    uploads_playlist_id: 'UUx', subscriber_count: null, video_count: null,
    is_active: true, fetched_at: nowIso,
  }];
  fake.tables.catalogue_videos = [{
    youtube_video_id: 'yt000000001', channel_id: 'CHAN1', title: 'Simran Sadhna Live',
    description: 'THE FULL DESCRIPTION', thumbnail_url: 'https://i.ytimg.com/vi/x/hq.jpg',
    published_at: nowIso, duration_seconds: 3600, view_count: 10, like_count: 1,
    live_broadcast_content: 'none', live_scheduled_start_at: null,
    live_actual_start_at: null, live_actual_end_at: null, concurrent_viewers: null,
    embeddable: true, unavailable: false, fetched_at: nowIso,
  }];
  const catalogueDb = loadTs(srcPath('src/lib/catalogueDb.ts'), 'catalogueDb.js', true);
  loaded['lib/catalogueDb'] = catalogueDb;

  const page = await catalogueDb.fetchCatalogueUploadsPage('CHAN1', 0, 50);
  const pageSelect = callsTo('catalogue_videos').map((c) => c.select).find((s) => s.includes('channel_id'));
  check('C1: uploads page returns entries', page && page.entries.length === 1);
  check('C2: uploads-page select drops description', pageSelect && !pageSelect.includes('description'), pageSelect);

  const metas = await catalogueDb.fetchCatalogueMetasByIds(['yt000000001']);
  const metaSelect = callsTo('catalogue_videos').map((c) => c.select).filter((s) => s.includes('channel_id')).pop();
  // SW v151 (egress fix 2): the default funnel leg drops the
  // description; the full select lives behind the explicit
  // option Watch's single-video path passes.
  check('C3: metas-by-ids DEFAULT select drops description (SW v151)', metaSelect && !metaSelect.includes('description'), metaSelect);
  check('C4: funnel entry carries an empty description (SW v151)', metas?.get('yt000000001')?.meta.description === '');
  const fullMetas = await catalogueDb.fetchCatalogueMetasByIds(['yt000000001'], { columns: 'full' });
  const fullSelect = callsTo('catalogue_videos').map((c) => c.select).filter((s) => s.includes('channel_id')).pop();
  check('C3b: metas-by-ids FULL select KEEPS description', fullSelect && fullSelect.includes('description'), fullSelect);
  check('C4b: full entry carries the real description', fullMetas?.get('yt000000001')?.meta.description === 'THE FULL DESCRIPTION');

  const matches = await catalogueDb.queryCatalogueTitleMatches(['simran'], ['CHAN1'], 60);
  const searchSelect = callsTo('catalogue_videos').map((c) => c.select).filter((s) => s.includes('channel_id')).pop();
  check('C5: title-match select drops description', searchSelect && !searchSelect.includes('description'), searchSelect);
  check('C6: title-match entries build with empty description', matches && matches[0].meta.description === '');
}

// ── D. Funnel description preservation ──────────────────────────
{
  const yt = loadTs(srcPath('src/lib/youtube.ts'), 'youtube.js', true);
  const base = {
    youtubeVideoId: 'ytDescTest1', title: 'T', channelId: 'CHAN1', channelTitle: 'C',
    publishedAt: '2026-12-01T00:00:00Z', thumbnailUrl: null, durationSeconds: 60,
    duration: 'PT1M0S', viewCount: 5, likeCount: null, liveBroadcastContent: 'none',
    concurrentViewers: null,
  };
  yt.noteVideosMetadataAt([{ ...base, description: 'Real description' }], 2000);
  check('D1: full seed lands', yt.peekCachedMetadata('ytDescTest1')?.meta.description === 'Real description');
  yt.noteVideosMetadataAt([{ ...base, description: '', viewCount: 9 }], 3000);
  const after = yt.peekCachedMetadata('ytDescTest1')?.meta;
  check('D2: empty-description seed does NOT erase the known description', after?.description === 'Real description');
  check('D3: the rest of the newer seed still lands (viewCount)', after?.viewCount === 9);
  yt.noteVideosMetadataAt([{ ...base, description: 'Updated description' }], 4000);
  check('D4: a fresher REAL description still replaces', yt.peekCachedMetadata('ytDescTest1')?.meta.description === 'Updated description');
}

// ── E. Home poll removal (source shape) ─────────────────────────
{
  const home = read('src/screens/home/HomeScreen.tsx');
  check('E1: the 30 s network poll is gone', !home.includes('setInterval(() => void check(), 30_000)'));
  check(
    'E2: the tick re-projects the already-fetched rows locally',
    home.includes('sessionsRowsRef') && home.includes('if (rows) project(rows)'),
  );
  check(
    'E3: realtime session events still trigger the fetch check',
    home.includes("table: 'sessions'") && home.includes('void check();'),
  );
  check('E4: focus still re-runs the fetch check', home.includes('void sessionsCheckRef.current?.()'));
  check('E5: check() still fetches + stores rows before projecting',
    home.includes('sessionsRowsRef.current = rows;') && home.includes('project(rows);'));
}

// ── F. List shapes across services (source shape) ───────────────
{
  const admin = read('src/features/admin/adminService.ts');
  const library = read('src/features/library/libraryService.ts');
  const videosLib = read('src/lib/videos.ts');
  const localCat = read('src/features/search/localCatalogue.ts');
  const dbSearch = read('src/features/search/dbSearch.ts');

  const listAllStart = admin.indexOf('export async function listAllVideos');
  check('F1: admin listAllVideos uses the slim columns',
    admin.slice(listAllStart, listAllStart + 700).includes('VIDEO_LIST_COLUMNS'));
  check('F2: admin session-video ref select has no thumbnail_url',
    /SESSION_VIDEO_REF_SELECT =\s*\n?\s*'videos \( id, title, youtube_video_id, duration_seconds, source \)'/.test(admin));
  check('F3: setVideoThumbnail primes the thumbnail store',
    admin.slice(admin.indexOf('export async function setVideoThumbnail'), admin.indexOf('export async function deleteVideo')).includes('primeVideoThumbnail'));
  const overviewSessions = admin.slice(admin.indexOf("from('sessions')"), admin.indexOf('getServerNow'));
  check('F4: overview sessions embed carries no thumbnail_url', !overviewSessions.includes('thumbnail_url'));
  check('F5: library embeds are slim (no videos(*) left)',
    !library.includes('video:videos(*)') && library.includes('video:videos(${VIDEO_LIST_COLUMNS})'));
  check('F6: playlist summaries no longer embed thumbnails',
    library.includes("select('playlist_id, position, video_id')"));
  check('F7: lib/videos list fetches are slim',
    !videosLib.includes("from('videos')\n    .select('*')\n    .eq('publish_state', 'published')\n    // Deterministic") &&
    videosLib.includes('attachVideoThumbnails'));
  check('F8: local catalogue fetch is slim + merged',
    localCat.includes('VIDEO_LIST_COLUMNS') && localCat.includes('attachVideoThumbnails'));
  check('F9: search recall cap is 60', /TITLE_MATCH_LIMIT = 60/.test(dbSearch));

  const allSrc = fs.readdirSync(srcPath('src'), { recursive: true })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => read(`src/${f}`).split('video:videos(*)').length - 1)
    .reduce((a, b) => a + b, 0);
  check('F10: exactly ONE full-row embed remains in src (getSessionWithVideo)', allSrc === 1, `found ${allSrc}`);
}

console.log(`\nverify-v129-flows: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

#!/usr/bin/env node
/**
 * verify-youtube-url-parser.mjs — exercises parseYouTubeVideoId
 * (src/lib/youtube.ts), the one parser behind both admin paste-a-link
 * flows: Admin → Videos "Fetch & add as draft" (addVideoFromYouTube)
 * and Admin → Sessions Quick Create (resolveVideoForQuickCreate).
 *
 * Field report (30 Nov 2026): the admin pasted a share link of the
 * form youtube.com/live/<id>?si=... and the add failed. This script
 * pins every accepted form — watch?v=, youtu.be/, /live/, /shorts/,
 * /embed/, bare ID — plus the strict 11-character ID rule and
 * garbage rejection, so a URL form can never silently fall out
 * again. youtube.ts's own imports (./format, ./youtubeKeys) are
 * import-free pure modules, so the three files are transpiled with
 * the project's own TypeScript and the REAL parser is required —
 * the same pattern as verify-overlay-autohide.mjs.
 *
 * SW v115: youtube.ts also imports AsyncStorage now (the durable
 * view-count pins) — stubbed below with the flow harnesses' Map
 * stub; the parser under test never touches it.
 *
 * Run:  node scripts/verify-youtube-url-parser.mjs   (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

const storageData = new Map();
const asyncStorageStub = {
  getItem: async (k) => (storageData.has(k) ? storageData.get(k) : null),
  setItem: async (k, v) => void storageData.set(k, v),
  removeItem: async (k) => void storageData.delete(k),
};

// SW v127: lib/youtube.ts (and channelCache / youtubeSearch) now
// import lib/catalogueDb for the DB-first catalogue leg. This
// harness predates it: stub the module with its "mirror cannot
// answer" shape (every helper returns null), which is exactly
// the behaviour these flows were verified against.
const catalogueDbStub = {
  CATALOGUE_META_MAX_AGE_MS: 6 * 60 * 60 * 1000,
  CATALOGUE_LIVE_META_MAX_AGE_MS: 30 * 60 * 1000,
  CATALOGUE_LIVE_AUTHORITY_MS: 20 * 60 * 1000,
  CATALOGUE_UPLOADS_FRESH_MS: 6 * 60 * 60 * 1000,
  catalogueReady: async () => false,
  fetchCatalogueChannels: async () => null,
  fetchCatalogueMetasByIds: async () => null,
  fetchCatalogueUploadsPage: async () => null,
  fetchCatalogueLiveEntries: async () => null,
  queryCatalogueTitleMatches: async () => null,
  fetchCatalogueChannelRecents: async () => null,
  fetchCatalogueChannelTitles: async () => null,
  catalogueChannelTitle: async () => '',
  isCatalogueEntryUsable: () => false,
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (/(^|\/)catalogueDb$/.test(request)) return catalogueDbStub;
  if (request === '@react-native-async-storage/async-storage') return asyncStorageStub;
  return origLoad.call(this, request, ...rest);
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-urlparser-'));
for (const name of ['youtube', 'format', 'youtubeKeys', 'quotaPrune']) {
  const source = fs.readFileSync(path.join(repoRoot, 'src', 'lib', `${name}.ts`), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  // .js (not .cjs): youtube.js requires './format' extensionlessly,
  // and Node's CJS resolution only probes .js/.json/.node for that.
  fs.writeFileSync(path.join(outDir, `${name}.js`), outputText);
}
const { parseYouTubeVideoId } = require(path.join(outDir, 'youtube.js'));

let passed = 0;
let failed = 0;
function check(name, input, expected) {
  const actual = parseYouTubeVideoId(input);
  const ok = actual === expected;
  if (ok) passed += 1;
  else failed += 1;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}  → ${JSON.stringify(actual)}${ok ? '' : ` (expected ${JSON.stringify(expected)})`}`,
  );
}

const ID = 'VKf_8uaQZ6w'; // the exact video from the 30 Nov field report

// ── Accepted forms ────────────────────────────────────────────────
check('bare ID', ID, ID);
check('bare ID with surrounding spaces', `  ${ID}  `, ID);
check('watch?v=', `https://www.youtube.com/watch?v=${ID}`, ID);
check('watch?v= with extra params', `https://www.youtube.com/watch?v=${ID}&t=42s&list=WL`, ID);
check('mobile watch?v=', `https://m.youtube.com/watch?v=${ID}`, ID);
check('youtu.be/', `https://youtu.be/${ID}`, ID);
check('youtu.be/ with ?si=', `https://youtu.be/${ID}?si=8ptXOGiAbCdEfGh`, ID);
check('/live/ (field report form)', `https://www.youtube.com/live/${ID}?si=8ptXOGiAbCdEfGh`, ID);
check('/live/ bare', `https://www.youtube.com/live/${ID}`, ID);
check('/shorts/', `https://www.youtube.com/shorts/${ID}`, ID);
check('/shorts/ with ?si=', `https://www.youtube.com/shorts/${ID}?si=8ptXOGiAbCdEfGh`, ID);
check('/embed/', `https://www.youtube.com/embed/${ID}`, ID);

// ── Rejected: garbage and near-misses ─────────────────────────────
check('empty string', '', null);
check('whitespace only', '   ', null);
check('plain text', 'not a url', null);
check('non-YouTube host with /live/', `https://example.com/live/${ID}`, null);
check('YouTube home page', 'https://www.youtube.com/', null);
check('playlist link (no video id)', 'https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf', null);
check('too-short id in /live/', 'https://www.youtube.com/live/abc', null);
check('too-short id in watch?v=', 'https://www.youtube.com/watch?v=short', null);
check('12-char bare token is not an ID', `${ID}x`, null);
check('illegal characters in bare token', 'VKf_8uaQZ6!', null);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

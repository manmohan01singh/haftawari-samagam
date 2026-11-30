#!/usr/bin/env node
/**
 * verify-mp4-layout.mjs — exercises the MP4 layout classifier
 * (src/features/hosted/mp4Layout.ts) that powers the admin
 * upload-time faststart/bitrate warnings. Pure TS module,
 * transpiled with the project's own TypeScript — same pattern as
 * verify-hosted-drift-policy.mjs.
 *
 * Cases are built from synthetic box layouts, including the EXACT
 * layout measured on the real "Karta ghar aya" file (30 Nov 2026):
 * ftyp@0 (32) · free@32 (8) · mdat@40 (50,456,880) ·
 * moov@50,456,920 (295,251) in a 50,752,171-byte file — classified
 * from a 128 KB head slice + a 512 KB tail slice, exactly what the
 * upload flow reads. Plus: a faststart file (moov before mdat),
 * a small file fully inside the head slice, garbage bytes, and
 * the bitrate warning maths (the real file: 50,752,171 B / 309 s
 * ≈ 1.31 Mbps → NO bitrate warning; a 4 Mbps file → warning).
 *
 * Run:  node scripts/verify-mp4-layout.mjs   (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-mp4-'));
const source = fs.readFileSync(
  path.join(repoRoot, 'src', 'features', 'hosted', 'mp4Layout.ts'),
  'utf8',
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const modulePath = path.join(outDir, 'mp4Layout.cjs');
fs.writeFileSync(modulePath, outputText);
const { parseMp4Layout, hostedBitrateBps, hostedFileWarnings } = require(modulePath);

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  → ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

function box(type, size) {
  const b = new Uint8Array(Math.max(8, Math.min(size, 4096)));
  b[0] = (size >>> 24) & 0xff;
  b[1] = (size >>> 16) & 0xff;
  b[2] = (size >>> 8) & 0xff;
  b[3] = size & 0xff;
  for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
  return b;
}
function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ── 1. The real "Karta ghar aya" layout (measured via range GETs) ──
{
  // Head slice (128 KB): ftyp(32) · free(8) · mdat header, then media.
  const head = concat(box('ftyp', 32), box('free', 8), box('mdat', 50456880), new Uint8Array(128 * 1024));
  // Tail slice: the last 512 KB of the 50,752,171-byte file. moov
  // starts at 50,456,920; the tail starts at 50,752,171−524,288 =
  // 50,227,883, so inside the tail moov's box starts at 229,037.
  const tailStart = 50752171 - 512 * 1024;
  const tail = new Uint8Array(512 * 1024);
  tail.set(box('moov', 295251), 50456920 - tailStart);
  const layout = parseMp4Layout(head, tail, tailStart);
  check('real file: classified moov-at-end', layout.kind, 'moov-at-end');
  check('real file: moov offset exact', layout.moovOffset, 50456920);
  check('real file: head boxes', layout.headBoxes.join(','), 'ftyp,free,mdat');
  const warnings = hostedFileWarnings({
    layout: layout.kind,
    sizeBytes: 50752171,
    durationSeconds: 309,
  });
  check('real file: faststart warning shown', warnings.length, 1);
  check('real file: warning names faststart', warnings[0]?.includes('faststart') ?? false, true);
}

// ── 2. A faststart file: moov before mdat ──────────────────────────
{
  const head = concat(box('ftyp', 32), box('moov', 200000), box('mdat', 50000000));
  const layout = parseMp4Layout(head, null, 0);
  check('faststart: kind', layout.kind, 'faststart');
  check('faststart: moov offset', layout.moovOffset, 32);
  const warnings = hostedFileWarnings({ layout: layout.kind, sizeBytes: 10000000, durationSeconds: 309 });
  check('faststart + modest bitrate: no warnings', warnings.length, 0);
}

// ── 3. Small file entirely inside the head slice ───────────────────
{
  const head = concat(box('ftyp', 24), box('free', 8), box('moov', 900), box('mdat', 5000));
  const layout = parseMp4Layout(head, null, 0);
  check('small file: faststart', layout.kind, 'faststart');
}

// ── 4. Garbage / not an MP4 ────────────────────────────────────────
{
  const layout = parseMp4Layout(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), null, 0);
  check('garbage: unknown', layout.kind, 'unknown');
  check('garbage: no warnings', hostedFileWarnings({ layout: 'unknown', sizeBytes: null, durationSeconds: null }).length, 0);
}

// ── 5. Bitrate maths + the high-bitrate warning ────────────────────
{
  const bps = hostedBitrateBps(50752171, 309);
  check('real file bitrate ≈ 1.31 Mbps', Math.round(bps / 10000), 131);
  const warnings = hostedFileWarnings({ layout: 'faststart', sizeBytes: 155000000, durationSeconds: 309 });
  check('4 Mbps file: bitrate warning fires', warnings.length, 1);
  check('no duration: no bitrate judgement', hostedBitrateBps(1000, null), null);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

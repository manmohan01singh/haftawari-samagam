#!/usr/bin/env node
/**
 * verify-live-line.mjs — exercises the live progress-line
 * stability rule (src/features/playback/liveLineStability.ts,
 * player-system fix item D, 30 Nov 2026).
 *
 * The fault: both live players drew the red line as
 * reportedPosition / liveEdge from raw reports, and the line
 * jumped back and forth ("age pichhe"). The rule under test:
 * the rendered fraction is MONOTONIC within a session (a floor
 * that only deliberate seeks reset), scrubbing previews the raw
 * fraction without moving the floor, and seek floors are
 * clamped fractions of the edge.
 *
 * The module is pure TS (no imports), transpiled with the
 * project's own TypeScript — the verify-player-bridge.mjs
 * pattern. Run: node scripts/verify-live-line.mjs (exit 1 on
 * any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-liveline-'));
const source = fs.readFileSync(
  path.join(repoRoot, 'src', 'features', 'playback', 'liveLineStability.ts'),
  'utf8',
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const modulePath = path.join(outDir, 'liveLineStability.cjs');
fs.writeFileSync(modulePath, outputText);
const line = require(modulePath);

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  → ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

// Drive a report sequence through render+floor exactly as the
// components do, returning the rendered fractions.
function drive(raws, scrubbingFlags = []) {
  let floor = 0;
  return raws.map((raw, i) => {
    const scrubbing = scrubbingFlags[i] ?? false;
    const rendered = line.liveLineRenderFraction(floor, raw, scrubbing);
    floor = line.liveLineNextFloor(floor, raw, scrubbing);
    return rendered;
  });
}

// ── Report jitter: regressions between polls never move the line back ──
const jitter = drive([0.5, 0.52, 0.51, 0.53, 0.52, 0.55]);
check('jitter sequence renders monotonically', jitter.join(','), '0.5,0.52,0.52,0.53,0.53,0.55');

// ── Stall: position frozen while the edge advances (raw falls) ──────
const stall = drive([0.9, 0.88, 0.85, 0.8]);
check('stall holds the line at the last rendered fraction', stall.join(','), '0.9,0.9,0.9,0.9');

// ── Resume: reports past the floor advance the line again ────────────
const resume = drive([0.9, 0.85, 0.92, 0.97]);
check('resume catches up past the floor', resume.join(','), '0.9,0.9,0.92,0.97');

// ── At the edge: a few seconds of lag stays pinned at the edge ───────
const edge = drive([1, 0.97, 0.96, 0.98, 1]);
check('edge lag stays pinned at 1', edge.join(','), '1,1,1,1,1');

// ── Scrubbing previews raw and leaves the floor untouched ────────────
let floor = 0.8;
const scrubRender = line.liveLineRenderFraction(floor, 0.3, true);
check('scrub preview follows the finger', scrubRender, 0.3);
floor = line.liveLineNextFloor(floor, 0.3, true);
check('scrub does not move the floor', floor, 0.8);
check('after scrub, render resumes from the floor', line.liveLineRenderFraction(floor, 0.5, false), 0.8);

// ── Seek floors: the deliberate way back ──────────────────────────────
check('seek floor is the committed fraction', line.liveLineSeekFloor(30, 120), 0.25);
check('seek floor at the edge is 1', line.liveLineSeekFloor(120, 120), 1);
check('seek floor past the edge clamps to 1', line.liveLineSeekFloor(150, 120), 1);
check('seek floor with a zero edge is 0', line.liveLineSeekFloor(30, 0), 0);
check('seek floor with a negative target clamps to 0', line.liveLineSeekFloor(-5, 120), 0);

// ── Clamps and degenerate inputs ──────────────────────────────────────
check('raw above 1 clamps to 1', line.liveLineRenderFraction(0, 1.4, false), 1);
check('raw below 0 clamps to 0', line.liveLineRenderFraction(0, -0.2, false), 0);
check('NaN raw renders 0', line.liveLineRenderFraction(0, Number.NaN, false), 0);
check('NaN floor is treated as 0', line.liveLineRenderFraction(Number.NaN, 0.4, false), 0.4);
check('floor above 1 clamps to 1', line.liveLineNextFloor(1.5, 0.2, false), 1);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

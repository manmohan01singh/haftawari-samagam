#!/usr/bin/env node
/**
 * verify-embed-errors.mjs — exercises the embed error policy and
 * facade deadline state machine (src/features/sessions/
 * embedErrors.ts, Phase 2 prep F-15/F-16).
 *
 * The faults under test: (1) onError codes 101/150 (owner forbids
 * embedding) were never surfaced — the viewer sat on a spinner
 * or a dead frame instead of a card + Watch-on-YouTube link-out;
 * (2) a blocked iframe_api load produces NO event of any kind,
 * so without a deadline the spinner is infinite. The machine's
 * deadline-expired path — driven here with zero preceding
 * events — is the F-15 root-cause case.
 *
 * The module is pure TS (no imports), transpiled with the
 * project's own TypeScript — the verify-live-line.mjs pattern.
 * Run: node scripts/verify-embed-errors.mjs (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-embed-errors-'));
const source = fs.readFileSync(
  path.join(repoRoot, 'src', 'features', 'sessions', 'embedErrors.ts'),
  'utf8',
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const modulePath = path.join(outDir, 'embedErrors.cjs');
fs.writeFileSync(modulePath, outputText);
const e = require(modulePath);

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  → ${actual}${ok ? '' : ` (expected ${expected})`}`);
}
const kind = (state) => state.kind;

// ── Deadline constant (report §8: tune 8–10 s) ───────────────────────
check('FACADE_DEADLINE_MS is 9000', e.FACADE_DEADLINE_MS, 9000);
check('deadline sits inside the 8–10 s tuning band', e.FACADE_DEADLINE_MS >= 8000 && e.FACADE_DEADLINE_MS <= 10000, true);
check('MAX_EMBED_RETRIES is exactly 1', e.MAX_EMBED_RETRIES, 1);

// ── onError code → action mapping (§3.3) ──────────────────────────────
check('101 → terminal-not-embeddable', e.embedErrorAction(101), 'terminal-not-embeddable');
check('150 → terminal-not-embeddable (101 in disguise)', e.embedErrorAction(150), 'terminal-not-embeddable');
check('100 → unavailable', e.embedErrorAction(100), 'unavailable');
check('153 → config-retry-once', e.embedErrorAction(153), 'config-retry-once');
check('2 → retry-once', e.embedErrorAction(2), 'retry-once');
check('5 → retry-once', e.embedErrorAction(5), 'retry-once');
check('unknown 999 → retry-once', e.embedErrorAction(999), 'retry-once');
check('NaN code → retry-once', e.embedErrorAction(Number.NaN), 'retry-once');
check('terminal action links out to YouTube', e.embedErrorLinksOut(e.embedErrorAction(101)), true);
check('unavailable action flags catalogue prune', e.embedErrorFlagsPrune(e.embedErrorAction(100)), true);
check('terminal action never retries', e.embedErrorAllowsRetry(e.embedErrorAction(150)), false);
check('unavailable action never retries', e.embedErrorAllowsRetry(e.embedErrorAction(100)), false);
check('153 allows its one retry', e.embedErrorAllowsRetry(e.embedErrorAction(153)), true);

// ── Happy path ────────────────────────────────────────────────────────
let s = e.initialEmbedFacadeState();
check('facade starts awaiting-ready', kind(s), 'awaiting-ready');
s = e.embedFacadeOnReady(s);
check('ready event → ready', kind(s), 'ready');
check('late deadline after ready is ignored', kind(e.embedFacadeOnDeadline(s)), 'ready');

// ── THE F-15 ROOT CAUSE: no event at all, deadline fires ─────────────
s = e.initialEmbedFacadeState();
s = e.embedFacadeOnDeadline(s); // blocked iframe_api: ready never came, error never came
check('silence + deadline → deadline-expired', kind(s), 'deadline-expired');
check('deadline expiry may retry once', e.embedFacadeCanRetry(s, 0), true);
s = e.embedFacadeBeginRetry(s, 0);
check('begin-retry → retrying', kind(s), 'retrying');
s = e.embedFacadeOnDeadline(s); // the fresh player is silent too
check('second silence → deadline-expired again', kind(s), 'deadline-expired');
check('retry budget is now spent', e.embedFacadeCanRetry(s, 1), false);
s = e.embedFacadeBeginRetry(s, 1);
check('begin-retry with spent budget → failed', kind(s), 'failed');
check('deadline failure reason is honest', s.reason, 'deadline-retries-exhausted');
check('failed is absorbing for ready', kind(e.embedFacadeOnReady(s)), 'failed');

// ── Deadline retry that succeeds ──────────────────────────────────────
s = e.embedFacadeBeginRetry(e.embedFacadeOnDeadline(e.initialEmbedFacadeState()), 0);
check('retry after deadline can still become ready', kind(e.embedFacadeOnReady(s)), 'ready');

// ── 101/150: terminal, no retry, straight to failed on begin-retry ───
s = e.embedFacadeOnError(e.initialEmbedFacadeState(), 101);
check('101 → errored', kind(s), 'errored');
check('errored carries the code', s.code, 101);
check('101 can never retry', e.embedFacadeCanRetry(s, 0), false);
s = e.embedFacadeBeginRetry(s, 0);
check('101 begin-retry → failed', kind(s), 'failed');
check('101 failure reason is terminal-not-embeddable', s.reason, 'terminal-not-embeddable');

// ── 100: unavailable, prune flag, no retry ────────────────────────────
s = e.embedFacadeBeginRetry(e.embedFacadeOnError(e.initialEmbedFacadeState(), 100), 0);
check('100 begin-retry → failed', kind(s), 'failed');
check('100 failure reason is unavailable', s.reason, 'unavailable');

// ── 153 / 5: one retry, then failed ───────────────────────────────────
s = e.embedFacadeOnError(e.initialEmbedFacadeState(), 153);
check('153 can retry once', e.embedFacadeCanRetry(s, 0), true);
s = e.embedFacadeBeginRetry(s, 0);
check('153 begin-retry → retrying', kind(s), 'retrying');
s = e.embedFacadeOnError(s, 153);
check('153 again → errored', kind(s), 'errored');
s = e.embedFacadeBeginRetry(s, 1);
check('153 second begin-retry → failed', kind(s), 'failed');
check('153 failure reason is retries-exhausted', s.reason, 'retries-exhausted');

s = e.embedFacadeOnError(e.initialEmbedFacadeState(), 5);
s = e.embedFacadeBeginRetry(s, 0);
check('5 retry can recover to ready', kind(e.embedFacadeOnReady(s)), 'ready');

// ── Error after ready (mid-playback) still surfaces ──────────────────
s = e.embedFacadeOnError(e.embedFacadeOnReady(e.initialEmbedFacadeState()), 150);
check('error after ready → errored', kind(s), 'errored');
check('mid-playback 150 keeps its code', s.code, 150);

// ── Stray events in failure states are ignored ───────────────────────
s = e.embedFacadeOnError(e.initialEmbedFacadeState(), 2);
check('deadline after an error does not overwrite it', kind(e.embedFacadeOnDeadline(s)), 'errored');
check('begin-retry from awaiting-ready is a no-op', kind(e.embedFacadeBeginRetry(e.initialEmbedFacadeState(), 0)), 'awaiting-ready');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

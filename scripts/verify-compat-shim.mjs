#!/usr/bin/env node
/**
 * verify-compat-shim.mjs — exercises src/lib/compat.ts, the
 * old-browser shim imported first by index.ts (smart-TV fault,
 * 30 Nov 2026: the TV browser's old Chromium threw the app's
 * full-screen error boundary at first paint because dependencies
 * call Object.hasOwn / Array.prototype.findLast / crypto.randomUUID
 * / .at with no polyfills in the app).
 *
 * Part A runs the REAL shim (transpiled with the project's own
 * TypeScript, the verify-youtube-url-parser.mjs pattern) inside a
 * Node VM context whose globals have had the modern methods DELETED
 * and whose crypto has getRandomValues but no randomUUID — the TV
 * situation — and asserts every method is restored and behaves.
 * Part B requires the shim in this (modern) realm and asserts it is
 * a strict no-op: every pre-existing implementation keeps its
 * identity.
 *
 * Run:  node scripts/verify-compat-shim.mjs   (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import { randomFillSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-compat-'));
const source = fs.readFileSync(path.join(repoRoot, 'src', 'lib', 'compat.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const shimPath = path.join(outDir, 'compat.js');
fs.writeFileSync(shimPath, outputText);

let passed = 0;
let failed = 0;
function report(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

// ── Part A: old-engine sandbox ────────────────────────────────────
const sandbox = {
  // The TV situation: entropy exists, randomUUID does not.
  crypto: { getRandomValues: (arr) => randomFillSync(arr) },
  exports: {},
  module: { exports: {} },
  console,
};
const ctx = vm.createContext(sandbox);

const setupResult = vm.runInContext(
  `(() => {
     delete Object.hasOwn;
     delete Array.prototype.findLast;
     delete Array.prototype.findLastIndex;
     delete Array.prototype.at;
     delete String.prototype.at;
     return [
       typeof Object.hasOwn,
       typeof Array.prototype.findLast,
       typeof Array.prototype.findLastIndex,
       typeof Array.prototype.at,
       typeof String.prototype.at,
       typeof crypto.randomUUID,
     ].join(',');
   })()`,
  ctx,
);
report(
  'sandbox starts without the modern methods',
  setupResult === 'undefined,undefined,undefined,undefined,undefined,undefined',
  setupResult,
);

vm.runInContext(outputText, ctx, { filename: 'compat.js' });

const checks = JSON.parse(
  vm.runInContext(
    `(() => {
       const out = [];
       const t = (name, fn) => {
         try { out.push([name, fn() === true, '']); }
         catch (e) { out.push([name, false, String(e && e.message || e)]); }
       };
       // Object.hasOwn
       t('hasOwn restored', () => typeof Object.hasOwn === 'function');
       t('hasOwn own property', () => Object.hasOwn({ a: 1 }, 'a') === true);
       t('hasOwn missing property', () => Object.hasOwn({ a: 1 }, 'b') === false);
       t('hasOwn ignores inherited', () => Object.hasOwn(Object.create({ x: 1 }), 'x') === false);
       // Array.prototype.findLast
       t('findLast restored', () => typeof Array.prototype.findLast === 'function');
       t('findLast finds from the end', () => [1, 2, 3, 4].findLast((v) => v % 2 === 0) === 4);
       t('findLast no match is undefined', () => [1, 3].findLast((v) => v % 2 === 0) === undefined);
       t('findLast predicate gets (value, index, array)', () => {
         let seen = null;
         const found = [5, 6, 7].findLast((v, i, a) => { seen = [v, i, a.length]; return v === 6; });
         return found === 6 && seen[0] === 6 && seen[1] === 1 && seen[2] === 3;
       });
       t('findLast honours thisArg', () =>
         [1, 2].findLast(function (v) { return v === this.target; }, { target: 2 }) === 2);
       t('findLast skips holes', () => {
         let calls = 0;
         const found = [1, , 3].findLast(() => { calls += 1; return true; });
         return found === 3 && calls === 1 && [,].findLast(() => true) === undefined;
       });
       t('findLast rejects a non-callable predicate', () => {
         try { [1].findLast(null); return false; }
         catch (e) { return e instanceof TypeError && e.message.includes('hs-compat-shim'); }
       });
       // Array.prototype.findLastIndex
       t('findLastIndex restored', () => typeof Array.prototype.findLastIndex === 'function');
       t('findLastIndex finds from the end', () => [1, 2, 3, 4].findLastIndex((v) => v % 2 === 0) === 3);
       t('findLastIndex no match is -1', () => [1, 3].findLastIndex((v) => v % 2 === 0) === -1);
       // Array.prototype.at
       t('array at restored', () => typeof Array.prototype.at === 'function');
       t('at(-1) is the last element', () => [10, 20, 30].at(-1) === 30);
       t('at(0) and at() are the first element', () => [10, 20, 30].at(0) === 10 && [10, 20, 30].at() === 10);
       t('at out of range is undefined', () => [10].at(1) === undefined && [10].at(-2) === undefined);
       // String.prototype.at
       t('string at restored', () => typeof String.prototype.at === 'function');
       t('string at(-1) is the last char', () => 'abc'.at(-1) === 'c' && 'abc'.at(0) === 'a');
       t('string at out of range is undefined', () => 'abc'.at(3) === undefined);
       // crypto.randomUUID
       t('randomUUID restored', () => typeof crypto.randomUUID === 'function');
       t('randomUUID is a valid v4 UUID', () =>
         /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(crypto.randomUUID()));
       t('randomUUID unique over 1000 draws', () => {
         const seen = new Set();
         for (let i = 0; i < 1000; i += 1) seen.add(crypto.randomUUID());
         return seen.size === 1000;
       });
       return JSON.stringify(out);
     })()`,
    ctx,
  ),
);
for (const [name, ok, detail] of checks) report(name, ok, detail);

// ── Part B: modern realm — the shim must be a strict no-op ───────
const before = {
  hasOwn: Object.hasOwn,
  findLast: Array.prototype.findLast,
  findLastIndex: Array.prototype.findLastIndex,
  arrayAt: Array.prototype.at,
  stringAt: String.prototype.at,
  randomUUID: globalThis.crypto.randomUUID,
};
require(shimPath);
report('no-op: Object.hasOwn identity preserved', Object.hasOwn === before.hasOwn);
report('no-op: findLast identity preserved', Array.prototype.findLast === before.findLast);
report('no-op: findLastIndex identity preserved', Array.prototype.findLastIndex === before.findLastIndex);
report('no-op: Array.prototype.at identity preserved', Array.prototype.at === before.arrayAt);
report('no-op: String.prototype.at identity preserved', String.prototype.at === before.stringAt);
report('no-op: crypto.randomUUID identity preserved', globalThis.crypto.randomUUID === before.randomUUID);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

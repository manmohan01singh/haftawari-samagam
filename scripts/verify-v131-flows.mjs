#!/usr/bin/env node
/**
 * verify-v131-flows.mjs — the TV live-session controls fix
 * (user's TV ground truth + TV Test catalogue, 2026-12-02).
 *
 * The defect (proven by a keyboard-only CDP repro against the
 * LIVE "Live Evening Diwan (2/12/26)" session at 1920×1080,
 * and independently by the TV Test catalogue): the session
 * player itself was correct — the embed mounts with
 * controls=0 and the app overlay renders — but the overlay
 * woke on POINTER activity only. After the ~3 s auto-hide a
 * remote viewer had nothing: 25–32 Tab presses never woke it,
 * the fullscreen control (unmounted while hidden) never became
 * focusable, and Enter on a focused control produced no click
 * (Space did — the remote's OK key is Enter). What the user
 * saw as "YouTube's controls" is the chromeless embed's own
 * pause-state paint, which is all that remains when our
 * controls cannot be summoned.
 *
 * What is asserted here:
 *   K1  planOverlayHide (driven for real): the default budget
 *       stays 3000 ms; an explicit wide budget plans 8000 ms;
 *       an expired deadline under the wide budget re-plans a
 *       full wide window.
 *   K2  Host wake feed (source shape): the document listener
 *       registers keydown + focusin alongside mousemove /
 *       pointermove, feeding the SAME overlayActivityRef; the
 *       keydown scoping (stage target / stage focus / body)
 *       is present.
 *   K3  Overlay (source shape): the hide plan receives
 *       budgetMs from the ≥1024 wide derivation; hideSuspended
 *       includes focusWithin; the focusin/focusout tracking
 *       effect exists; the summon guard (600 ms, wide only)
 *       gates playPress and is armed only by toggleVisible.
 *   K4  Raw activation (source shape): the overlay's binding
 *       effect binds BOTH click and keydown on each element;
 *       the keydown path checks for Enter, preventDefaults,
 *       and funnels through fireOnce; the element map is
 *       Set-valued (both 'play' controls bound); the sheet
 *       keys (sheetClose/sheetQuality/sheetBack/quality:) are
 *       bound; PlainPlayerFullscreenChrome binds Enter too.
 *   K5  Focus visibility (source shape): withFocusRing exists
 *       and is applied to the shield, centre cluster, row
 *       controls, exit chip, sheet rows and the plain chrome;
 *       the four focus styles are defined.
 *   K6  Guardrails: the v128 fullscreen chain is untouched
 *       (toggleStageFullscreen still viewport → webFsKey, no
 *       embed goFullscreen leg); the overlay still renders
 *       only under fullVisible && sessionRouteOwns && live;
 *       OVERLAY_AUTOHIDE_MS is still 3000.
 *   K7  sw.js + buildInfo in lockstep at v131.
 *
 * The remote-only behaviour itself is proven in a real
 * browser (keyboard-only CDP pass at 1920×1080 against the
 * live session) — this harness pins the wiring so it cannot
 * silently regress.
 *
 * Run:  node scripts/verify-v131-flows.mjs   (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

// ── K1: the pure hide plan, driven for real ─────────────────
const ts = require('typescript');
function loadTsModule(rel) {
  const src = read(rel);
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, require);
  return mod.exports;
}
const autoHide = loadTsModule('src/features/playback/overlayAutoHide.ts');
const { planOverlayHide, OVERLAY_AUTOHIDE_MS, OVERLAY_AUTOHIDE_WIDE_MS } = autoHide;

check('K1 default budget constant stays 3000', OVERLAY_AUTOHIDE_MS === 3000);
check('K1 wide budget constant is 8000', OVERLAY_AUTOHIDE_WIDE_MS === 8000);
const planDefault = planOverlayHide({ visible: true, playing: true, deadline: null, now: 10000 });
check('K1 default plan arms 3000 ms', planDefault.delayMs === 3000 && planDefault.deadline === 13000);
const planWide = planOverlayHide({ visible: true, playing: true, deadline: null, now: 10000, budgetMs: OVERLAY_AUTOHIDE_WIDE_MS });
check('K1 wide plan arms 8000 ms', planWide.delayMs === 8000 && planWide.deadline === 18000);
const planWideExpired = planOverlayHide({ visible: true, playing: true, deadline: 5000, now: 10000, budgetMs: OVERLAY_AUTOHIDE_WIDE_MS });
check('K1 expired wide deadline re-plans a full wide window', planWideExpired.delayMs === 8000);
const planWideKept = planOverlayHide({ visible: true, playing: true, deadline: 15000, now: 10000, budgetMs: OVERLAY_AUTOHIDE_WIDE_MS });
check('K1 live wide deadline is honoured, not extended', planWideKept.delayMs === 5000 && planWideKept.deadline === 15000);
const planPaused = planOverlayHide({ visible: true, playing: false, deadline: null, now: 10000, budgetMs: OVERLAY_AUTOHIDE_WIDE_MS });
check('K1 paused still never arms a timer', planPaused.delayMs === null);

// ── Source shapes ────────────────────────────────────────────
const host = read('src/components/video/PlaybackHost.tsx');

// K2: host wake feed
check('K2 keydown listener registered', host.includes("doc.addEventListener('keydown', onKey)"));
check('K2 focusin listener registered', host.includes("doc.addEventListener('focusin', onFocusIn)"));
check('K2 pointer feeds still registered', host.includes("doc.addEventListener('mousemove', onMove)") && host.includes("doc.addEventListener('pointermove', onMove)"));
check('K2 keydown feeds the overlay activity channel', /const onKey =[\s\S]{0,900}?overlayActivityRef\.current\?\.\(\)/.test(host));
check('K2 keydown scoping (stage target / stage focus / body)', /const onKey =[\s\S]{0,900}?vp\.contains\(e\.target\)/.test(host) && /const onKey =[\s\S]{0,900}?ae === d\.body/.test(host));

// K3: overlay hide suspension + budget + summon guard
check('K3 hide plan receives budgetMs', host.includes('budgetMs: hideBudgetMs'));
check('K3 wide derivation at the 1024 breakpoint', host.includes('overlayWindowWidth >= 1024') && host.includes('OVERLAY_AUTOHIDE_WIDE_MS : OVERLAY_AUTOHIDE_MS'));
// SW v150: the scrubbing flag is now lineScrubbing — reported
// up from LiveLineLayer, which owns the scrub since the
// overlay split. The suspension contract is unchanged.
check('K3 hideSuspended includes focusWithin', host.includes('hideSuspended = lineScrubbing || volumeDragging || sheetOpen || focusWithin'));
check('K3 focus tracking effect present', host.includes("doc.addEventListener('focusin', onFocusIn);") && host.includes('setFocusWithin(true)') && host.includes('setFocusWithin(false)'));
check('K3 summon guard: wide + 600 ms window in playPress', /const playPress = useCallback\(\(\) => \{\s*if \(wideControls && Date\.now\(\) - summonedAtRef\.current < 600\)/.test(host));
check('K3 summon stamp armed by toggleVisible', /const toggleVisible = useCallback\(\(\) => \{\s*if \(!visible\) summonedAtRef\.current = Date\.now\(\);/.test(host));

// K4: raw activation
check('K4 element map is Set-valued', host.includes('new Map<string, Set<unknown>>()'));
check('K4 binding adds a keydown listener per element', host.includes("el.addEventListener('keydown', keydown)"));
check('K4 keydown path is Enter-only + preventDefault + fireOnce', /const keydown = \(e: Event\) => \{\s*const ke = e as KeyboardEvent;\s*if \(ke\.key !== 'Enter'\) return;\s*ke\.preventDefault\(\);\s*fireOnce\(key, handler\);/.test(host));
check('K4 sheet keys bound', host.includes("bindWebClickEl('sheetClose')") && host.includes("bindWebClickEl('sheetQuality')") && host.includes("bindWebClickEl('sheetBack')") && host.includes('bindWebClickEl(`quality:${level}`)'));
check('K4 dynamic quality handlers built in the effect', host.includes("key.startsWith('quality:')"));
// SW v132: the plain chrome's raw binding now defers to its
// actionRef (visible → the fullscreen toggle, hidden → the
// summon) — the Enter path's intent is unchanged (Enter fires
// exactly one funnelled action after preventDefault), so the
// assertion follows the dispatch.
check('K4 plain chrome binds Enter', /const key = \(e: Event\) => \{\s*const ke = e as KeyboardEvent;\s*if \(ke\.key !== 'Enter'\) return;\s*ke\.preventDefault\(\);\s*actionRef\.current\(\);/.test(host));

// K5: focus visibility
check('K5 withFocusRing helper defined', host.includes('const withFocusRing ='));
check('K5 ring applied to shield', host.includes('withFocusRing(StyleSheet.absoluteFill, stylesLiveOverlay.focusShield)'));
check('K5 ring applied to centre + row controls', (host.match(/withFocusRing\(stylesLiveOverlay\.(centreButton|centreSideButton|rowButton|volumeButton)/g) || []).length >= 5);
check('K5 ring applied to exit chip (both components)', (host.match(/withFocusRing\(stylesLiveOverlay\.exitFsChip/g) || []).length === 2);
check('K5 ring applied to sheet rows', (host.match(/withFocusRing\(stylesLiveOverlay\.sheet(Row|BackRow)/g) || []).length === 3);
check('K5 ring applied to plain chrome button', host.includes('withFocusRing(stylesPlainFs.button, stylesLiveOverlay.focusRingRow)'));
check('K5 focus styles defined', host.includes('focusRing: { borderWidth: 2') && host.includes('focusRingRow: { borderWidth: 2') && host.includes('focusSheetRow: { backgroundColor:') && host.includes('focusShield: { borderWidth: 2'));

// K6: guardrails
const toggleFn = host.slice(host.indexOf('const toggleStageFullscreen'), host.indexOf('const toggleStageFullscreen') + 2600);
check('K6 fullscreen chain still viewport-first', toggleFn.includes('requestFullscreen'));
check('K6 no embed goFullscreen leg in the stage toggle', !/\.goFullscreen\?\.\(\)|\.goFullscreen\(\)/.test(toggleFn), 'comments may mention it; no call may exist');
check('K6 overlay render gate unchanged', host.includes('fullVisible && sessionRouteOwns && item.sessionLive && item.youtubeVideoId'));

// K7: version lockstep
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check('K7 sw.js at v131', sw.includes("haftawari-shell-v131"));
check('K7 buildInfo at v131', buildInfo.includes("haftawari-shell-v131"));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

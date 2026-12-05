#!/usr/bin/env node
/**
 * verify-v132-flows.mjs — the blocks-watching slot fix + the
 * plain-chrome auto-hide / replay summon shield (TV Test
 * re-check of v131, 2026-12-02).
 *
 * THE MAIN DEFECT (proven by instrumented CDP repro against
 * the live "Live Evening Diwan (2/12/26)" session, on BOTH the
 * v130 and v131 builds — a pre-existing timing race, NOT a
 * v131 regression): with a restored session dock in the mini
 * (the persisted dock from a previous viewing), opening the
 * session via the mini expand or the Home card never promoted
 * the player into the stage. The store went 'full' correctly,
 * SessionWatch loaded and rendered its slot — but slotRect was
 * never published: the slot renders only once the session data
 * + join gate land (seconds after mount), every one-shot
 * measure attempt (focus effect, rect-missing effect, and the
 * slot's own onLayout, which does not reliably deliver for a
 * branch-swap mount — the instrumented run showed the ref live
 * at 1292×727 with onLayout never firing) was spent before the
 * slot existed, and nothing ever retried. The host bridged
 * forever at mini geometry, paused; the stage stayed black.
 *
 * What is asserted here:
 *   M1  SessionWatch's rect-missing effect RETRIES on an
 *       interval until the rect lands (source shape): the
 *       one-shot setTimeout form is gone from that effect, a
 *       500 ms setInterval drives measureSlot, and the cleanup
 *       clears it; the effect still gates on focus + this
 *       item held + no rect for it yet.
 *   C1  PlainPlayerFullscreenChrome runs the auto-hide
 *       discipline (source shape): visible state + the shared
 *       planOverlayHide with the ≥1024 wide budget derivation,
 *       registration into the host activity feed, focus-within
 *       suspension, the render-phase re-show on fullscreen
 *       flip / pause, and a hidden state that renders no disc
 *       and no Exit pill.
 *   C2  The replay summon shield (source shape): rendered
 *       only while hidden AND summonShield is set, labelled
 *       "Show player controls", its press summons only; the
 *       host's render site wires playing + activityRef
 *       through. (SW v150: the render site now passes the
 *       shield unconditionally — plain Watch included; the
 *       v132 session-only scoping is superseded, see the C2
 *       check itself.)
 *   C3  The chrome's raw DOM binding (click + Enter) defers
 *       to actionRef, which maps visible → the fullscreen
 *       toggle and hidden → the summon — exactly one funnelled
 *       action per press on every engine.
 *   G1  Guardrails: the live overlay's render gate and the
 *       v128 fullscreen chain are unchanged; the live overlay
 *       still carries the v131 hide suspension.
 *   V1  sw.js + buildInfo in lockstep at v132.
 *
 * The behaviour itself is proven in a real browser (the
 * original failing sequence — restored session dock → mini
 * expand / Home card → stage promotes and plays — plus the
 * replay summon/hide legs) — this harness pins the wiring so
 * it cannot silently regress.
 *
 * Run:  node scripts/verify-v132-flows.mjs   (exit 1 on any FAIL)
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

const sws = read('src/screens/sessions/SessionWatchScreen.tsx');
const host = read('src/components/video/PlaybackHost.tsx');

// ── M1: the measurement retry ────────────────────────────────
const rectEffect = sws.slice(
  sws.indexOf('SW v132 (blocks-watching fix)'),
  sws.indexOf('SW v132 (blocks-watching fix)') + 2600,
);
check('M1 rect-missing effect documented as the v132 fix', rectEffect.length > 500);
check('M1 retry runs on a 500 ms interval', rectEffect.includes('const t = setInterval(measureSlot, 500);'));
check('M1 interval is cleared on cleanup', rectEffect.includes('return () => clearInterval(t);'));
check('M1 one-shot 300 ms form is gone from the effect', !rectEffect.includes('setTimeout(measureSlot, 300)'));
check(
  'M1 effect still gates on focus + held item + missing rect',
  rectEffect.includes("if (!itemKey || storeItemKey !== itemKey || storeRectKey === itemKey) return;"),
);

// ── C1: plain chrome auto-hide ───────────────────────────────
const chrome = host.slice(
  host.indexOf('function PlainPlayerFullscreenChrome'),
  host.indexOf('const stylesPlainFs'),
);
check('C1 chrome carries a visible state', chrome.includes('const [visible, setVisible] = useState(true);'));
check('C1 chrome plans its hide with the shared planner', chrome.includes('planOverlayHide({') && chrome.includes('budgetMs: hideBudgetMs'));
check('C1 wide budget derivation at the 1024 breakpoint', chrome.includes('chromeWindowWidth >= 1024 ? OVERLAY_AUTOHIDE_WIDE_MS : OVERLAY_AUTOHIDE_MS'));
check('C1 chrome registers into the host activity feed', chrome.includes('activityRef.current = summon;'));
check('C1 hide suspended while focus is inside', chrome.includes('if (focusWithin) return;') && chrome.includes('setFocusWithin(true)'));
check('C1 re-show is a render-phase gate adjustment', chrome.includes('prevChromeGate') && chrome.includes('if (fsChanged || !playing)'));
check('C1 fullscreen branch renders no pill while hidden', /isFullscreen\) \{\s*return \(\s*<>\s*\{shield\}\s*\{visible \?/.test(chrome));
check('C1 windowed branch renders no disc while hidden', /\{shield\}\s*\{visible \? \(\s*<View pointerEvents="box-none" style=\{stylesPlainFs\.row\}>/.test(chrome));

// ── C2: the summon shield ────────────────────────────────────
check('C2 shield exists only while hidden + summonShield', chrome.includes('const shield = !visible && summonShield ? ('));
check('C2 shield is labelled as a controls summon', chrome.includes('accessibilityLabel="Show player controls"'));
check('C2 shield press only summons', /const shield = !visible && summonShield \? \(\s*<Pressable\s*ref=\{bindWebEl\}\s*onPress=\{summon\}/.test(chrome));
check(
  // SW v150 (2026-12-05 audit, FS1) SUPERSEDES the v132
  // scoping: the shield is now unconditional at the render
  // site — plain Watch included — because the v132 auto-hide
  // plus the web-only activity feed left the hidden disc
  // unreachable on native. The mount condition still excludes
  // the live case (the live overlay carries its own shield),
  // which the G1 gate below continues to pin.
  'C2 render site passes the shield unconditionally (SW v150)',
  host.includes('summonShield\n              />') &&
    !host.includes('summonShield={sessionRouteOwns'),
);
check(
  'C2 render site wires playing + the shared activity ref',
  host.includes('playing={playing}') && host.includes('activityRef={overlayActivityRef}'),
);

// ── C3: raw binding defers to actionRef ──────────────────────
check('C3 actionRef maps visible → toggle, hidden → summon', chrome.includes('actionRef.current = visible ? fireOnce : summon;'));
check('C3 raw click defers to actionRef', chrome.includes('const fn = () => actionRef.current();'));
check(
  'C3 raw Enter defers to actionRef after preventDefault',
  /const key = \(e: Event\) => \{\s*const ke = e as KeyboardEvent;\s*if \(ke\.key !== 'Enter'\) return;\s*ke\.preventDefault\(\);\s*actionRef\.current\(\);/.test(chrome),
);

// ── G1: guardrails ───────────────────────────────────────────
check('G1 live overlay render gate unchanged', host.includes('fullVisible && sessionRouteOwns && item.sessionLive && item.youtubeVideoId'));
const toggleFn = host.slice(host.indexOf('const toggleStageFullscreen'), host.indexOf('const toggleStageFullscreen') + 2600);
check('G1 fullscreen chain still viewport-first', toggleFn.includes('requestFullscreen'));
check('G1 no embed goFullscreen leg in the stage toggle', !/\.goFullscreen\?\.\(\)|\.goFullscreen\(\)/.test(toggleFn));
// SW v150: scrubbing is lineScrubbing now (reported up from
// LiveLineLayer); the suspension contract is unchanged.
check('G1 live overlay hide suspension intact (v131)', host.includes('hideSuspended = lineScrubbing || volumeDragging || sheetOpen || focusWithin'));

// ── V1: version lockstep ─────────────────────────────────────
check('V1 sw.js at v132', read('public/sw.js').includes('haftawari-shell-v132'));
check('V1 buildInfo at v132', read('src/config/buildInfo.ts').includes('haftawari-shell-v132'));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

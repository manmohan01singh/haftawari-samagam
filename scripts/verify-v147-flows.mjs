#!/usr/bin/env node
/**
 * verify-v147-flows.mjs — BARS BACK TO SOLID (user reversal,
 * 4 Dec 2026, confirmed via options widget: "Header / nav bar —
 * blur hata ke solid white kar de"). The v143/v144 frosted-glass
 * material is REMOVED from both bars; every bar renders the theme's
 * SOLID background tone. The v143 hide-on-scroll behaviour is NOT
 * part of the reversal and must survive intact. Static assertions
 * against the real sources:
 *
 *   B1  BarBlurBackground renders a plain solid View — no
 *       BlurView, no expo-blur import, no backdrop-filter, no
 *       intensity constants — filled with colors.background.
 *   B2  No file under src/ imports expo-blur or renders a
 *       BlurView (the material had exactly one home; it is gone).
 *   B3  HomeScreen's headerBlock (AppHeader + chips) is solid:
 *       colors.background, NOT the translucent
 *       headerBlockBackground token.
 *   B4  All four historical call sites still render the shared
 *       bar layer (AppHeader, BottomNav variant="nav",
 *       StackHeader, SubscriptionsScreen header zone).
 *   H1  Hide-on-scroll machinery intact in HomeScreen: the
 *       headerHidden state pair, the collapse clip + slide styles
 *       wrapping the header block, the scroll handler, and the
 *       wide/TV static guard (headerHideEnabled = width < 1024).
 *   H2  The bottom nav never hides: BottomNav carries no
 *       headerHidden/collapse wiring.
 *   U1  Untouched neighbours: greeting assets still ship
 *       (public/greeting/signin-greeting.webm + .mp4 exist), the
 *       ambient baked-glow module still exists, and the v146 HQ
 *       thumbnail resolver still exists.
 *   V1  sw.js + buildInfo agree on haftawari-shell-v147.
 *
 * Run:  node scripts/verify-v147-flows.mjs   (exit 1 on FAIL)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(root, p));

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

// ── B: solid bars ────────────────────────────────────────────
const barRaw = read('src/components/layout/BarBlurBackground.tsx');
// Strip comments: the file's history prose NAMES the old material
// (BlurView / backdrop-filter) while recording its removal — the
// assertions below are about code, not prose.
const bar = barRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
check('B1 bar layer is a solid View on colors.background',
  !bar.includes('BlurView') &&
  !bar.includes('expo-blur') &&
  !bar.includes('backdrop') &&
  !bar.includes('BLUR_INTENSITY') &&
  bar.includes('backgroundColor: colors.background') &&
  bar.includes('<View'));

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}
const srcFiles = walk(path.join(root, 'src'));
const blurOffenders = srcFiles.filter((f) => {
  const s = fs.readFileSync(f, 'utf8');
  return s.includes("from 'expo-blur'") || s.includes('<BlurView');
});
check('B2 no expo-blur import / BlurView anywhere in src',
  blurOffenders.length === 0,
  blurOffenders.map((f) => path.relative(root, f)).join(', '));

const home = read('src/screens/home/HomeScreen.tsx');
check('B3 Home headerBlock is solid colors.background',
  home.includes('headerBlock: { backgroundColor: colors.background }') &&
  !home.includes('headerBlock: { backgroundColor: colors.headerBlockBackground }'));

const appHeader = read('src/components/layout/AppHeader.tsx');
const bottomNav = read('src/components/layout/BottomNav.tsx');
const stackHeader = read('src/components/layout/StackHeader.tsx');
const subs = read('src/screens/subscriptions/SubscriptionsScreen.tsx');
check('B4 all four call sites still render the shared bar layer',
  appHeader.includes('<BarBlurBackground />') &&
  bottomNav.includes('<BarBlurBackground variant="nav" />') &&
  stackHeader.includes('<BarBlurBackground />') &&
  subs.includes('<BarBlurBackground />'));

// ── H: hide-on-scroll survives ───────────────────────────────
check('H1 Home hide-on-scroll machinery intact',
  home.includes('const [headerHidden, setHeaderHidden] = useState(false)') &&
  home.includes('headerClipStyle') &&
  home.includes('headerSlideStyle') &&
  home.includes('handleFeedScrollForHeader') &&
  home.includes('const headerHideEnabled = windowWidth < 1024;'));
check('H2 bottom nav carries no hide wiring',
  !bottomNav.includes('headerHidden') && !bottomNav.includes('headerHideEnabled'));

// ── U: untouched neighbours ──────────────────────────────────
check('U1 greeting + ambient + thumbnail-HQ machinery untouched',
  exists('public/greeting/signin-greeting.webm') &&
  exists('public/greeting/signin-greeting.mp4') &&
  exists('src/features/home/ambient/glowImage.web.ts') &&
  exists('src/lib/thumbnailHqLogic.ts'));

// ── V: SW lockstep ───────────────────────────────────────────
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check('V1 version lockstep v147', sw.includes("CACHE_VERSION = 'haftawari-shell-v147'") &&
  buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v147'"));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

/**
 * SW v143 static flow checks: header + bottom-nav BLUR and the
 * Home header HIDE-ON-SCROLL, plus the greeting bottom-edge
 * correction. Run: node scripts/verify-v143-flows.mjs
 */
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0;
let fail = 0;
const check = (name, ok) => {
  if (ok) { pass += 1; console.log(`  ok  ${name}`); }
  else { fail += 1; console.log(`FAIL  ${name}`); }
};

const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check('W1 version lockstep v143', sw.includes("CACHE_VERSION = 'haftawari-shell-v143'") && buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v143'"));

const bar = read('src/components/layout/BarBlurBackground.tsx');
check('B1 nav variant renders a BlurView (no solid early return)', !bar.includes("if (variant === 'nav')"));
check('B2 nav tint is the theme bar tone (headerBlockBackground)', bar.includes("variant === 'nav'") && bar.includes('colors.headerBlockBackground'));
check('B3 blur intensities: header 48, nav lightened to 26 (SW v144)', bar.includes('BAR_BLUR_INTENSITY = 48') && bar.includes('NAV_BLUR_INTENSITY = 26') && bar.includes("variant === 'nav' ? NAV_BLUR_INTENSITY : BAR_BLUR_INTENSITY"));
check('B4 dimezis Android blur kept', bar.includes('experimentalBlurMethod="dimezisBlurView"'));

const home = read('src/screens/home/HomeScreen.tsx');
check('H1 header rides a collapse clip (animated height)', home.includes('headerClipStyle') && home.includes('inputRange: [0, 1]') && home.includes('overflow: \'hidden\' as const'));
check('H2 inner slide translateY mirrors the clip', home.includes('headerSlideStyle') && home.includes('outputRange: [0, -headerBlockH]'));
check('H3 hide is gated OFF on wide/TV (>=1024)', home.includes('const headerHideEnabled = windowWidth < 1024'));
check('H4 top always shows the header (y <= 48)', home.includes('if (y <= 48)'));
check('H5 direction thresholds (dy > 8 deep / dy < -8 back)', home.includes('dy > 8 && y > 140') && home.includes('dy < -8'));
check('H6 feed onScroll composes with pull-to-refresh', home.includes('ptr.listProps.onScroll?.(e);') && home.includes('handleFeedScrollForHeader(e);'));
check('H7 sessions grid + section lists wired', (home.match(/onScroll={handleFeedScrollForHeader}/g) ?? []).length === 2);
check('H8 scrollEventThrottle 16 on all three lists', (home.match(/scrollEventThrottle=\{16\}/g) ?? []).length === 3);
check('H9 chip change restores the header', home.includes('setHeaderHiddenBoth(false);') && home.includes('lastFeedYRef.current = 0;'));
check('H10 header height measured via onLayout', home.includes('onLayout={handleHeaderBlockLayout}'));
check('H11 state flips only through the ref-guarded setter', home.includes('headerHiddenRef.current === hidden'));

const overlay = read('src/features/auth/SignInGreetingOverlay.tsx');
const playerWeb = read('src/features/auth/GreetingPlayer.web.tsx');
const playerNative = read('src/features/auth/GreetingPlayer.tsx');
check('G1 greeting overlay full-screen, nav reserve retired (SW v145)', !overlay.includes('GREETING_NAV_GAP') && !overlay.includes('navReserve') && overlay.includes('bottom: 0'));
check('G2 web player centres the frame (SW v145)', playerWeb.includes("objectPosition: '50% 50%'"));
check('G3 native canvas centres the frame (SW v145)', playerNative.includes('object-position:50% 50%'));

console.log(`\nverify-v143-flows: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

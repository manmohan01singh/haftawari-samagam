/**
 * SW v144 static flow checks: scroll-stability repair (the
 * ambient glow's live CSS filter replaced by a pre-rendered
 * asset), the lighter nav blur, and the ambient separable
 * edge-fade redo. The fade PROFILE itself (monotonic, zero at
 * the box edge, lightness bound) is asserted for real in
 * verify-v135-flows.mjs A3; the perf evidence lives in
 * ~/workspace/v144/profile-*.json.
 * Run: node scripts/verify-v144-flows.mjs
 *
 * SW v152 SUPERSESSION NOTE: the ambient pipeline checks
 * (P2/P7/F1/F4/F5 and friends) describe the v144–v148
 * picture-glow mechanisms, since replaced by the confined
 * colour-field design (verify-v152-flows.mjs carries the
 * live contract). The pre-render discipline this round
 * established (baked asset, no live filter/mask, scroll-
 * quiet gating) remains in force and is asserted there.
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
check('W1 version lockstep v144', sw.includes("CACHE_VERSION = 'haftawari-shell-v144'") && buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v144'"));

// ── Item 1: the glow no longer carries a live CSS filter ────
const glowImage = read('src/features/home/ambient/glowImage.web.ts');
check('P1 glow asset pipeline exists (canvas bake, deduplicated resolver)', glowImage.includes('resolveGlowImage') && glowImage.includes('document.createElement(\'canvas\')') && glowImage.includes('inFlight'));
check('P2 the bake applies the lightness wash', glowImage.includes('AMBIENT_GLOW_WASH_ALPHA') && glowImage.includes('rgba(255, 255, 255,'));
check('P3 the bake softens by resampling (downscale round trip)', glowImage.includes('Math.floor(W / 2)') && glowImage.includes('imageSmoothingEnabled = true'));
check('P4 glow assets are memory-only (no AsyncStorage import — the v119 quota lesson)', !glowImage.includes("from '@react-native-async-storage") && glowImage.includes('MAX_ENTRIES'));

const backdropWeb = read('src/features/home/ambient/AmbientBackdrop.web.tsx');
check('P5 web backdrop paints the baked asset as its primary glow', backdropWeb.includes('resolveGlowImage') && backdropWeb.includes("'glow-asset'"));
check('P6 the painted glow layer carries NO live filter and NO mask (both measured as scroll costs)', !backdropWeb.includes('filter:') && !backdropWeb.includes('maskImage') && !backdropWeb.includes('WebkitMaskImage'));
check('P7 the fades are baked into the asset pixels as ground blends (shared stops, opaque JPEG)', glowImage.includes('AMBIENT_GLOW_EDGE_STOPS') && glowImage.includes('parseGround') && glowImage.includes("'image/jpeg'") && !glowImage.includes('destination-out'));
check('P8 bakes are serialized, idle-scheduled and scroll-quiet-gated (off the scroll path)', glowImage.includes('enqueueBake') && glowImage.includes('requestIdleCallback') && glowImage.includes('bakeChain') && glowImage.includes('whenScrollQuiet'));
check('P9 the web glow container has no fade-in transition (an always-animating layer taxed every scroll)', !backdropWeb.includes('transition:'));

// ── Item 2: nav blur lighter, tint (readability) unchanged ──
const bar = read('src/components/layout/BarBlurBackground.tsx');
check('N1 nav intensity lightened (26) below the header (48)', bar.includes('NAV_BLUR_INTENSITY = 26') && bar.includes('BAR_BLUR_INTENSITY = 48'));
check('N2 nav tint unchanged (theme bar tone still wins for label contrast)', bar.includes("variant === 'nav'") && bar.includes('colors.headerBlockBackground'));
check('N3 dimezis Android blur kept', bar.includes('experimentalBlurMethod="dimezisBlurView"'));

// ── Item 3: separable edge fades, no strip mechanism left ──
check('F1 web fades come from the shared edge-stop table (baked, not painted strips)', backdropWeb.includes('AMBIENT_GLOW_EDGE_RUN_X_FRACTION') && glowImage.includes('AMBIENT_GLOW_EDGE_STOPS'));
check('F2 web backdrop has no fade strips left', !backdropWeb.includes('fade-top') && !backdropWeb.includes('fade-bottom') && !backdropWeb.includes('AMBIENT_GLOW_FADES'));
const backdropNative = read('src/features/home/ambient/AmbientBackdrop.tsx');
check('F3 native fades are the same profile as two ground overlays (horizontal + vertical)', backdropNative.includes('AMBIENT_GLOW_EDGE_STOPS') && backdropNative.includes('stopOpacity={s.ground}') && backdropNative.includes('LinearGradient'));
check('F4 native glow lightened by the shared opacity bound', backdropNative.includes('AMBIENT_GLOW_NATIVE_OPACITY'));
const math = read('src/features/home/ambient/ambientMath.ts');
check('F5 bleed grew for dissolve room (24/40/16) and the old fades exports are gone', math.includes('AMBIENT_GLOW_BLEED = { top: 24, bottom: 40, side: 16 }') && !math.includes('AMBIENT_GLOW_FADES') && !math.includes('AMBIENT_GLOW_FADE_STOPS'));
const card = read('src/components/video/FeedCard.tsx');
check('F6 FeedCard measures the card and passes the glow box size', card.includes('boxWidth={cardWidth + glowSideBleed * 2}') && card.includes('boxHeight={cardHeight + AMBIENT_GLOW_BLEED.top + AMBIENT_GLOW_BLEED.bottom}') && card.includes('setCardHeight'));

console.log(`\nverify-v144-flows: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

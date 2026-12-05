/**
 * Sign-in greeting animation (user, 4 Dec 2026, SW v141) — the
 * sky-khanda sevadar walks in, folds his hands and says
 * "Vaheguru Ji Ka Khalsa, Vaheguru Ji Ki Fateh" on EVERY explicit
 * sign-in, full-screen, with the post-sign-in page mounted behind
 * it. Processing + trigger design live in
 * src/features/auth/SignInGreetingOverlay.tsx.
 *
 * STORAGE: the processed files live in Cloudflare R2 — uploaded
 * 2026-12-04 to the private `haftawari-hosted` bucket under
 * `hosted/greeting/` (via the r2-upload Edge Function,
 * server-verified). SW v145 swapped the assets to the v2 clip
 * under the SAME file names; SW v149 (user's order, 5 Dec 2026)
 * RESTORED the v1 clip — the exact v142 re-bake files (clean
 * erode+despill matte) — under the same names again, in
 * public/greeting/ and in R2 alike. A public bucket (`haftawari-public`, r2.dev)
 * is the intended public home; the moment it exists, set
 * GREETING_CLOUDFLARE_BASE to its base URL (e.g.
 * 'https://pub-xxxx.r2.dev') and playback switches to Cloudflare
 * with no other change. Until then the SAME files are served
 * same-origin from the app's own deployment (public/greeting/),
 * which is also what the service worker / WebView cache keeps
 * on-device after the first fetch.
 */
import { Platform } from 'react-native';

export const GREETING_CLOUDFLARE_BASE: string = '';

/** Canonical deployed web origin — the APK loads web assets from
 *  here (share links already carry this address). */
const CANONICAL_WEB_ORIGIN = 'https://ytgurbani.vercel.app';
const GH_PAGES_BASE = '/haftawari-samagam';

const FILES = {
  webm: 'signin-greeting.webm',
  mp4: 'signin-greeting.mp4',
  plate: 'greeting-bg.jpg',
} as const;

export type GreetingAssetKind = keyof typeof FILES;

function appOriginBase(): string {
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    const { origin, pathname } = window.location;
    return origin + (pathname.startsWith(GH_PAGES_BASE) ? GH_PAGES_BASE : '');
  }
  return CANONICAL_WEB_ORIGIN;
}

/** The origin the greeting assets are served from (no path). */
export function greetingBaseOrigin(): string {
  if (GREETING_CLOUDFLARE_BASE) return GREETING_CLOUDFLARE_BASE.replace(/\/$/, '');
  return appOriginBase();
}

/** Absolute URL for one greeting asset. */
export function greetingAssetUrl(kind: GreetingAssetKind): string {
  if (GREETING_CLOUDFLARE_BASE) {
    return `${GREETING_CLOUDFLARE_BASE.replace(/\/$/, '')}/${FILES[kind]}`;
  }
  return `${appOriginBase()}/greeting/${FILES[kind]}`;
}

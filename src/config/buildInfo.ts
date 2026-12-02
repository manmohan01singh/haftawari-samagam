/**
 * The web build's service-worker version, shown in Settings →
 * About (SW v109, catalogue #56).
 *
 * Testers on the TV/phone could not verify WHICH build they were
 * looking at — the About section carried only the app.json
 * version ("1.0.0"), which never changes between web ships, so
 * every "is the fix live?" check was guesswork. This constant IS
 * the service-worker cache name in public/sw.js; the two are
 * bumped together on every web ship, and
 * scripts/verify-presence-ownership.mjs fails the gate if they
 * ever drift apart.
 */
export const WEB_BUILD_VERSION = 'haftawari-shell-v129';

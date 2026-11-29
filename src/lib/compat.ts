/* eslint-disable no-extend-native -- this module IS a polyfill: guarded
   prototype installs are its entire purpose (see the header below). */
/**
 * Old-browser compatibility shims — the smart-TV fault (30 Nov 2026).
 *
 * The user's TV browser (old Chromium, roughly 53–87) threw the app's
 * full-screen error boundary at first paint: long-standing
 * dependencies call modern JS APIs those engines never shipped, and
 * the app carried no polyfills:
 *   - Object.hasOwn (Chrome 93+) — react-native-svg web code;
 *     BottomNav renders an <Svg> icon on every tab screen, so the
 *     crash was deterministic at first paint.
 *   - Array.prototype.findLast / findLastIndex (Chrome 97+) —
 *     @react-navigation state/history helpers.
 *   - crypto.randomUUID (Chrome 92+) — the uuid package via
 *     @supabase/realtime-js, on the first realtime/presence join.
 *   - Array.prototype.at (Chrome 92+) — react-native-gesture-handler
 *     web callbacks.
 * Every install below is guarded by a typeof check: on any modern
 * browser nothing is touched and this module is a no-op. Imported
 * FIRST by index.ts so the shims land before App, navigation and the
 * supabase client are loaded.
 */

// Object.hasOwn — own-property test without the prototype-chain walk
// hazards of calling obj.hasOwnProperty directly.
if (typeof Object.hasOwn !== 'function') {
  Object.defineProperty(Object, 'hasOwn', {
    configurable: true,
    writable: true,
    value: (obj: object, prop: PropertyKey): boolean =>
      Object.prototype.hasOwnProperty.call(obj, prop),
  });
}

// Array.prototype.findLast / findLastIndex — reverse iteration,
// skipping holes, with the spec's (value, index, array) callback.
type FindPredicate = (value: unknown, index: number, obj: unknown[]) => unknown;

function findLastImpl(
  this: unknown[],
  predicate: FindPredicate,
  thisArg?: unknown,
): unknown {
  if (typeof predicate !== 'function') {
    throw new TypeError('hs-compat-shim: findLast predicate is not callable');
  }
  for (let i = this.length - 1; i >= 0; i -= 1) {
    if (i in this && predicate.call(thisArg, this[i], i, this)) return this[i];
  }
  return undefined;
}

function findLastIndexImpl(
  this: unknown[],
  predicate: FindPredicate,
  thisArg?: unknown,
): number {
  if (typeof predicate !== 'function') {
    throw new TypeError('hs-compat-shim: findLastIndex predicate is not callable');
  }
  for (let i = this.length - 1; i >= 0; i -= 1) {
    if (i in this && predicate.call(thisArg, this[i], i, this)) return i;
  }
  return -1;
}

if (typeof Array.prototype.findLast !== 'function') {
  Object.defineProperty(Array.prototype, 'findLast', {
    configurable: true,
    writable: true,
    value: findLastImpl,
  });
}
if (typeof Array.prototype.findLastIndex !== 'function') {
  Object.defineProperty(Array.prototype, 'findLastIndex', {
    configurable: true,
    writable: true,
    value: findLastIndexImpl,
  });
}

// Array.prototype.at / String.prototype.at — negative indices count
// back from the end; NaN behaves as 0; out of range is undefined.
function atOffset(length: number, index: number | undefined): number {
  const num = Number(index ?? 0);
  const int = Number.isNaN(num) ? 0 : Math.trunc(num);
  const k = int >= 0 ? int : length + int;
  return k < 0 || k >= length ? -1 : k;
}

if (typeof Array.prototype.at !== 'function') {
  Object.defineProperty(Array.prototype, 'at', {
    configurable: true,
    writable: true,
    value: function at(this: unknown[], index?: number): unknown {
      const k = atOffset(this.length, index);
      return k === -1 ? undefined : this[k];
    },
  });
}
if (typeof String.prototype.at !== 'function') {
  Object.defineProperty(String.prototype, 'at', {
    configurable: true,
    writable: true,
    value: function at(this: string, index?: number): string | undefined {
      const k = atOffset(this.length, index);
      return k === -1 ? undefined : this[k];
    },
  });
}

// crypto.randomUUID — v4 UUID built on crypto.getRandomValues, the
// one entropy source old engines do have. Only installed when crypto
// itself exists but randomUUID is missing; with no crypto at all
// there is nothing sane to fall back to, so it is left alone.
const webCrypto = typeof crypto !== 'undefined' ? crypto : undefined;
if (
  webCrypto &&
  typeof webCrypto.randomUUID !== 'function' &&
  typeof webCrypto.getRandomValues === 'function'
) {
  Object.defineProperty(webCrypto, 'randomUUID', {
    configurable: true,
    writable: true,
    value: (): string => {
      const bytes = new Uint8Array(16);
      webCrypto.getRandomValues(bytes);
      bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40; // version 4
      bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variant 10xx
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
  });
}

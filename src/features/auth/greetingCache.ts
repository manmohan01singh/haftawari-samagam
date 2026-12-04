import * as FileSystem from 'expo-file-system/legacy';
import { greetingAssetUrl } from '../../config/greeting';

/**
 * Device cache for the greeting assets (native, SW v141).
 *
 * The first greeting streams from the app's web origin (fast
 * start); in the background the same files are downloaded into
 * the OS cache directory, and every later greeting plays from
 * the device copy — instant, and it works on a flaky
 * connection. Nothing here is on the playback critical path:
 * every failure is swallowed, and the player falls back to the
 * streamed source. (Web needs no equivalent: the service
 * worker's same-origin stale-while-revalidate route caches the
 * files after the first fetch.)
 */
// SW v145: the directory carries the clip generation — the
// v2 greeting replaced v1 under the SAME file names, so a
// device that warmed the v1 files must not serve them
// forever; the old `greeting/` dir is simply abandoned (OS
// cache storage, reclaimed by the system).
const CACHE_DIR = `${FileSystem.cacheDirectory ?? ''}greeting-v2/`;
const FILES = ['signin-greeting.mp4', 'greeting-bg.jpg'] as const;

let inflight: Promise<void> | null = null;

async function cachedPath(name: string): Promise<string | null> {
  try {
    const info = await FileSystem.getInfoAsync(CACHE_DIR + name);
    return info.exists && !info.isDirectory && info.size > 0 ? CACHE_DIR + name : null;
  } catch {
    return null;
  }
}

/** The cache directory URI (with trailing slash) when BOTH
 *  files the canvas keyer needs are on-device, else null. */
export async function getCachedGreetingDir(): Promise<string | null> {
  if (!FileSystem.cacheDirectory) return null;
  for (const name of FILES) {
    if (!(await cachedPath(name))) return null;
  }
  return CACHE_DIR;
}

/** Download the greeting assets into the device cache if any
 *  are missing. Fire-and-forget by design. */
export function ensureGreetingCached(): void {
  if (!FileSystem.cacheDirectory || inflight) return;
  inflight = (async () => {
    try {
      await FileSystem.makeDirectoryAsync(CACHE_DIR, { intermediates: true }).catch(
        () => undefined,
      );
      for (const name of FILES) {
        if (await cachedPath(name)) continue;
        const kind = name.endsWith('.mp4') ? 'mp4' : 'plate';
        await FileSystem.downloadAsync(greetingAssetUrl(kind), CACHE_DIR + name);
      }
    } catch {
      // Cache warming is best-effort; streamed playback stands.
    } finally {
      inflight = null;
    }
  })();
}

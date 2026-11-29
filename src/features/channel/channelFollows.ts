import AsyncStorage from '@react-native-async-storage/async-storage';

import { fetchActiveChannels, type AppChannel } from '../channels/channelsService';

/**
 * Device-local follow SET over the per-channel keys that
 * useChannelFollow writes (`channel-follow:<id>` = '1' | '0'), plus
 * the default-follow seeding for the app's first 7 registry
 * channels (Phase 11, user order 27 Nov 2026; RESTORED 29 Nov 2026
 * — see the history on ensureDefaultFollows below).
 *
 * Seeding rules — one-time, honest, and never resurrecting:
 *  - A persisted record (SEEDED_KEY) lists every channel id that
 *    has already been seeded.
 *  - Seeding only fills an ABSENT follow key with '1'. A key that
 *    already exists ('1' or '0') is the user's own earlier choice
 *    and is left exactly as it is — a deliberate unfollow ('0') is
 *    never overridden.
 *  - The restore runs ONCE per device (RESTORE_DONE_KEY). After it
 *    has run, unfollowing writes '0' and nothing ever re-seeds —
 *    an unfollowed channel stays unfollowed.
 * These are real device-local follows (the same state the Channel
 * screen's Subscribe pill toggles) — no counts change and nothing
 * is presented as a YouTube subscription.
 */

export function channelFollowKey(youtubeChannelId: string): string {
  return `channel-follow:${youtubeChannelId}`;
}

const SEEDED_KEY = 'hs.seededDefaultFollows.v1';

async function readSeededIds(): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(SEEDED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * The default-follow set: EXACTLY the first 7 registry channels
 * (registry sortOrder 0–6, user order 29 Nov 2026). Amritvela TV
 * (sortOrder 7) and Bhai Guriqbal Singh Ji (sortOrder 8) are NOT
 * in the default set — they stay manual-follow only. The ids are
 * listed explicitly so the set is auditable and immune to DB-row
 * reordering; they match APP_REGISTRY_CHANNELS in registry order.
 */
export const DEFAULT_FOLLOW_CHANNEL_IDS: string[] = [
  'UCu7xpk9fOQRs4AvYEOakBfg', // 1. Bhai Gursharan Singh Ji
  'UCsWEj3uf31iAF_STEvO3A2A', // 2. Amritvela Trust Live
  'UCvo6eEtGT5LehydhnMo5sKw', // 3. Amritvela Trust
  'UCUTxhep53boGW8XTX7hEU5Q', // 4. Sakhiyan
  'UCYn6UEtQ771a_OWSiNBoG8w', // 5. SGPC Sri Amritsar
  'UCA1Jqo-WXVuMgs4WcD5f5Yw', // 6. Gurdwara Bangla Sahib
  'UCCn_noM0Hgi-IJ456T8w7RQ', // 7. Takhat Hazur Sahib
];

/**
 * Default-follow history:
 *  - Phase 11 (27 Nov 2026): the app's channels were seeded as
 *    followed by default (SEEDED_KEY record, fill-absent only).
 *  - Fix round 6 (28 Nov 2026): seeding was REMOVED on the user's
 *    "fix everything" order and a one-time cleanup
 *    (hs.removedDefaultFollows.v1) reset the seeded '1's back to
 *    never-followed. That cleanup is RETIRED here — the restore
 *    below supersedes it, and it must never run after a re-seed
 *    (it would clear the restored follows).
 *  - RESTORED (29 Nov 2026, the user's own reversal via the
 *    options widget — "7 default channel dobara default follow
 *    kar de", the one-message reversal the R6 settlement recorded):
 *    the first 7 registry channels are default-followed again.
 *
 * The restore is a ONE-TIME re-seed (RESTORE_DONE_KEY, v2): it
 * fills an ABSENT follow key with '1' for each of the 7 — which
 * covers fresh installs (all absent), devices the R6 cleanup
 * reset (seeded keys removed → absent again), guests included,
 * exactly as the original seeding behaved. An existing '0' is a
 * deliberate unfollow and is never overridden. Once the flag is
 * set the function is a no-op forever, so an unfollow after the
 * restore sticks. The seeded record is unioned with the 7 ids so
 * it stays a truthful record of what has been seeded.
 */
const RESTORE_DONE_KEY = 'hs.restoredDefaultFollows.v2';

export async function ensureDefaultFollows(_channels: AppChannel[]): Promise<void> {
  try {
    if (await AsyncStorage.getItem(RESTORE_DONE_KEY)) return;
    const entries = await AsyncStorage.multiGet(DEFAULT_FOLLOW_CHANNEL_IDS.map(channelFollowKey));
    const toSeed = entries.filter(([, v]) => v === null).map(([k]) => k);
    if (toSeed.length > 0) {
      await AsyncStorage.multiSet(toSeed.map((k) => [k, '1'] as [string, string]));
    }
    const seeded = await readSeededIds();
    const merged = Array.from(new Set([...seeded, ...DEFAULT_FOLLOW_CHANNEL_IDS]));
    await AsyncStorage.setItem(SEEDED_KEY, JSON.stringify(merged));
    await AsyncStorage.setItem(RESTORE_DONE_KEY, '1');
  } catch {
    // Best-effort only — a blocked/full store must not break a screen.
  }
}

/**
 * Runs the default-follow re-seed (kept under its historical name
 * — the screens that call it just need follow state settled
 * before they read it).
 */
export async function ensureDefaultFollowsSeeded(): Promise<void> {
  const channels = await fetchActiveChannels().catch(() => [] as AppChannel[]);
  await ensureDefaultFollows(channels);
}

/** The subset of the given channel ids currently followed on this device. */
export async function readFollowedChannelIds(channelIds: string[]): Promise<Set<string>> {
  const followed = new Set<string>();
  if (channelIds.length === 0) return followed;
  try {
    const entries = await AsyncStorage.multiGet(channelIds.map(channelFollowKey));
    for (const [key, value] of entries) {
      if (value === '1') followed.add(key.slice('channel-follow:'.length));
    }
  } catch {
    // Unreadable store: report "follows nothing" rather than crash;
    // the caller's empty state stays honest.
  }
  return followed;
}

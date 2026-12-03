/**
 * The app's channel panel, as data: WHICH YouTube channels appear in
 * the app is decided by the admin in the `channels` table
 * (supabase/migrations/0003_channels.sql) — Subscriptions and Search
 * read from here.
 *
 * Built-in registry (user order, 27 Nov 2026): the app ALWAYS carries
 * its sangat channels — Bhai Gursharan Singh Ji (official), Amritvela
 * Trust Live, Amritvela Trust, and Sakhiyan (Bhai Gursharan Singh Ji)
 * — even before migration 0003 is applied. DB rows, when the table
 * exists, are UNIONED with the registry (a DB row wins over the
 * registry entry for the same YouTube channel id, so the admin can
 * still rename/reorder). Before this order, the fallback was the
 * single official channel only.
 *
 * The Sakhiyan channel id is resolved from its handle at runtime
 * (channels.list?forHandle, one quota unit, cached with the module
 * cache below); if resolution fails (e.g. quota), that one channel
 * is skipped for the cycle and retried on the next.
 */

import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { supabase } from '../../lib/supabase';
import { fetchChannelByHandle } from '../../lib/youtube';
import { getChannelAvatarsCached } from './channelCache';
import { OFFICIAL_CHANNEL } from '../search/config';
import { SUGGESTED_CHANNELS } from './suggested';
import type { ChannelRecord } from '../../types/database';

/** UI-facing shape of one panel channel. */
export interface AppChannel {
  /** Supabase row id; null for the code-level fallback channel. */
  rowId: string | null;
  youtubeChannelId: string;
  handle: string | null;
  title: string;
  avatarUrl: string | null;
  /** Search-matching name forms (never displayed). */
  aliases: string[];
  sortOrder: number;
}

export const FALLBACK_CHANNEL: AppChannel = {
  rowId: null,
  youtubeChannelId: OFFICIAL_CHANNEL.id,
  handle: OFFICIAL_CHANNEL.handle,
  title: OFFICIAL_CHANNEL.title,
  avatarUrl: null,
  aliases: [...OFFICIAL_CHANNEL.aliases],
  sortOrder: 0,
};

/**
 * The built-in sangat channels (user order, 27 Nov 2026). The
 * Sakhiyan entry carries an empty youtubeChannelId until its handle
 * is resolved at runtime — see resolveRegistryChannels().
 */
export const APP_REGISTRY_CHANNELS: AppChannel[] = [
  FALLBACK_CHANNEL,
  ...SUGGESTED_CHANNELS.map((s, i) => ({
    rowId: null,
    youtubeChannelId: s.youtubeChannelId,
    handle: s.handle,
    title: s.title,
    avatarUrl: s.avatarUrl,
    aliases: [] as string[],
    sortOrder: i + 1,
  })),
  {
    // ID resolved live against the API on 2026-11-27 (handle kept for
    // display + as a fallback reference).
    rowId: null,
    youtubeChannelId: 'UCUTxhep53boGW8XTX7hEU5Q',
    handle: '@sakhiyanbhaigursharansinghji',
    title: 'Sakhiyan - Bhai Gursharan Singh Ji',
    avatarUrl: null,
    aliases: ['sakhiyan', 'sakhi', 'haadbiti', 'hadbiti'],
    sortOrder: 3,
  },
  // Gurbani channels added on the user's order, 27 Nov 2026 — every
  // id below was verified live against the YouTube Data API (title,
  // subscriber and video counts checked; two empty placeholder
  // channels with similar names were rejected on a 0-video count).
  {
    rowId: null,
    youtubeChannelId: 'UCYn6UEtQ771a_OWSiNBoG8w',
    handle: '@SGPCSriAmritsar',
    title: 'SGPC, Sri Amritsar (Darbar Sahib Live)',
    avatarUrl: null,
    aliases: ['sgpc', 'darbar sahib', 'harmandir sahib', 'golden temple', 'hukamnama'],
    sortOrder: 4,
  },
  {
    rowId: null,
    youtubeChannelId: 'UCA1Jqo-WXVuMgs4WcD5f5Yw',
    handle: '@gurdwarabanglasahib1313',
    title: 'Gurdwara Bangla Sahib Ji',
    avatarUrl: null,
    aliases: ['bangla sahib', 'dsgmc'],
    sortOrder: 5,
  },
  {
    rowId: null,
    youtubeChannelId: 'UCCn_noM0Hgi-IJ456T8w7RQ',
    handle: null,
    title: 'Takhat Sachkhand Sri Hazur Sahib Live',
    avatarUrl: null,
    aliases: ['hazur sahib', 'hazoor sahib', 'nanded', 'takhat'],
    sortOrder: 6,
  },
  {
    rowId: null,
    youtubeChannelId: 'UC2AHnxSbmtaKrk74noBMv-Q',
    handle: '@AmritvelaTV',
    title: 'Amritvela TV',
    avatarUrl: null,
    aliases: ['amritvela tv'],
    sortOrder: 7,
  },
  {
    // Bhai Guriqbal Singh Ji's OFFICIAL channel (user correction,
    // 30 Nov 2026). VERIFIED INDEPENDENTLY via YouTube Data API
    // channels.list(forHandle=@BhaiGuriqbalSinghofficial) on
    // 30 Nov 2026: ID UC1wecYlMxn33DPHrhHHUyVw, title "Bhai
    // Guriqbal Singh Ji Official Channel", 55,100 subscribers,
    // 683 videos, description "This is the Official Channel of
    // Bhai Guriqbal Singh Ji Bibi Kaulan Ji Bhalai Kendar Trust."
    // This REPLACES the small own-name channel (UCsOTSj…,
    // @bhaiguriqbalsinghji, 478 subs, 10 videos, added 2026-11-27)
    // — the user identified that as the wrong channel. Stays OUT
    // of the default-follow first-7 (sortOrder 8). Registry stays
    // exactly 9 channels.
    rowId: null,
    youtubeChannelId: 'UC1wecYlMxn33DPHrhHHUyVw',
    handle: '@bhaiguriqbalsinghofficial',
    title: 'Bhai Guriqbal Singh Ji Official Channel',
    avatarUrl: null,
    aliases: ['guriqbal', 'bhai guriqbal singh ji', 'guriqbal singh'],
    sortOrder: 8,
  },
];

/** Registry with the Sakhiyan handle resolved to a real channel id. */
async function resolveRegistryChannels(): Promise<AppChannel[]> {
  const out: AppChannel[] = [];
  for (const ch of APP_REGISTRY_CHANNELS) {
    if (ch.youtubeChannelId) {
      out.push(ch);
      continue;
    }
    if (!ch.handle) continue;
    try {
      const info = await fetchChannelByHandle(ch.handle);
      if (info?.channelId) {
        out.push({
          ...ch,
          youtubeChannelId: info.channelId,
          title: info.title || ch.title,
          avatarUrl: info.avatarUrl ?? ch.avatarUrl,
        });
      }
    } catch {
      // Quota / network: skip this channel for this cycle only.
    }
  }
  return out;
}

function toAppChannel(row: ChannelRecord): AppChannel {
  return {
    rowId: row.id,
    youtubeChannelId: row.youtube_channel_id,
    handle: row.handle,
    title: row.title,
    avatarUrl: row.avatar_url,
    aliases: row.aliases ?? [],
    sortOrder: row.sort_order,
  };
}

/**
 * Fill avatarUrl for channels that carry none (the built-in
 * registry stores no DP — Sakhiyan and the gurdwara channels all
 * shipped avatarUrl: null, so the Subscriptions rail and Home cards
 * showed initials instead of the channel DP). Resolved from the
 * YouTube API via the cached batch lookup in channelCache (one
 * channels.list call, 6h cache); on any failure the channel keeps
 * null and surfaces fall back to the letter/initial avatar.
 */
async function withResolvedAvatars(channels: AppChannel[]): Promise<AppChannel[]> {
  const missing = channels.filter((c) => !c.avatarUrl && c.youtubeChannelId);
  if (missing.length === 0) return channels;
  try {
    const avatars = await getChannelAvatarsCached(missing.map((c) => c.youtubeChannelId));
    return channels.map((c) =>
      c.avatarUrl ? c : { ...c, avatarUrl: avatars.get(c.youtubeChannelId) ?? null },
    );
  } catch {
    return channels;
  }
}

/**
 * SW v136 (APK↔PWA parity fix): the panel list used to be a
 * MOUNT-LIFETIME snapshot — the module TTL was 5 minutes, but
 * useActiveChannels only ever called fetchActiveChannels from
 * its mount effect, and nothing revalidated on focus or on
 * foreground return. The PWA masked this completely: its
 * document reloads on every service-worker ship, tab discard
 * and browser restart, so a fresh mount (and therefore a fresh
 * table read) happens constantly, and an admin's channel add
 * showed up "immediately". The native app's process — and its
 * always-mounted tab screens — stay alive for days, so the
 * snapshot effectively never refreshed and the same add was
 * invisible in the APK until a force-stop. Proven live
 * 2026-12-03: a test channel inserted through the admin path
 * was in the anon read-back instantly and in a fresh PWA load's
 * Subscriptions rail instantly, while an already-open PWA kept
 * showing a DELETED channel through SPA navigation until a
 * reload. The fix below gives the resident app the PWA's
 * effective freshness: a shorter TTL, publish/subscribe so
 * mounted screens update in place, and revalidation on screen
 * focus + AppState foreground with a 30 s floor. The channels
 * table read is a few rows from Supabase — no YouTube quota is
 * involved on any of these paths.
 */
const CACHE_TTL_MS = 60 * 1000;
const REVALIDATE_FLOOR_MS = 30 * 1000;
let cached: { fetchedAt: number; channels: AppChannel[] } | null = null;
let inflight: Promise<AppChannel[]> | null = null;

/** Change publication: mounted useActiveChannels hooks update
 *  in place when a (re)fetch lands a DIFFERENT panel — the
 *  signature covers membership, titles, avatars and order, so
 *  an unchanged revalidation costs no re-render anywhere. */
const channelListeners = new Set<(channels: AppChannel[]) => void>();
let lastPublishedSignature: string | null = null;

function panelSignature(channels: AppChannel[]): string {
  return channels
    .map((c) => `${c.youtubeChannelId}:${c.title}:${c.avatarUrl ?? ''}:${c.sortOrder}`)
    .join('|');
}

function publishChannels(channels: AppChannel[]): void {
  const signature = panelSignature(channels);
  if (signature === lastPublishedSignature) return;
  lastPublishedSignature = signature;
  for (const listener of [...channelListeners]) {
    try {
      listener(channels);
    } catch {
      // A broken subscriber must not break the fetch path.
    }
  }
}

export function subscribeToActiveChannels(
  listener: (channels: AppChannel[]) => void,
): () => void {
  channelListeners.add(listener);
  return () => {
    channelListeners.delete(listener);
  };
}

/** Drop the module cache (the admin panel calls this after a
 *  mutation) and immediately re-read the panel so every mounted
 *  screen — including the admin's own — converges on the new
 *  truth without waiting for the next focus/foreground pass. */
export function invalidateChannelsCache(): void {
  cached = null;
  void fetchActiveChannels().catch(() => undefined);
}

/**
 * Re-read the panel when the cached copy is older than the
 * floor; a no-op inside the floor so focus flapping can never
 * storm the table. Called on Home/Subscriptions focus and on
 * AppState foreground (wired lazily below). Publication happens
 * inside fetchActiveChannels when the panel actually changed.
 */
export async function revalidateActiveChannels(): Promise<void> {
  if (cached && Date.now() - cached.fetchedAt < REVALIDATE_FLOOR_MS) return;
  cached = null;
  await fetchActiveChannels().catch(() => undefined);
}

let foregroundWired = false;
function wireForegroundRevalidation(): void {
  if (foregroundWired) return;
  foregroundWired = true;
  try {
    AppState.addEventListener('change', (state) => {
      if (state === 'active') void revalidateActiveChannels();
    });
  } catch {
    // No AppState host (tests, SSR): the focus triggers in the
    // rail screens still drive revalidation.
  }
}

/** Active panel channels: built-in registry ∪ admin DB rows. */
export async function fetchActiveChannels(): Promise<AppChannel[]> {
  wireForegroundRevalidation();
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.channels;
  if (!inflight) {
    inflight = (async () => {
      const registry = await resolveRegistryChannels();
      if (!supabase) return registry;
      try {
        const { data, error } = await supabase
          .from('channels')
          .select('*')
          .eq('is_active', true)
          .order('sort_order', { ascending: true })
          .order('title', { ascending: true });
        if (error) throw error;
        const dbChannels = ((data ?? []) as ChannelRecord[]).map(toAppChannel);
        if (dbChannels.length === 0) return registry;
        // Union: DB row wins for the same YouTube channel id.
        const dbIds = new Set(dbChannels.map((c) => c.youtubeChannelId));
        return [
          ...dbChannels,
          ...registry.filter((c) => !dbIds.has(c.youtubeChannelId)),
        ].sort((a, b) => a.sortOrder - b.sortOrder);
      } catch {
        // Table missing (migration not applied yet) or backend
        // unreachable: the built-in registry still applies.
        return registry;
      }
    })()
      .then(async (channels) => {
        const filled = await withResolvedAvatars(channels);
        cached = { fetchedAt: Date.now(), channels: filled };
        publishChannels(filled);
        return filled;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** React hook form of fetchActiveChannels. */
export function useActiveChannels(): { channels: AppChannel[]; loading: boolean } {
  // Seed from the module cache when present (fetchActiveChannels
  // revalidates against its TTL in the effect below).
  //
  // SW v112 (#6 cold load): on a cold module the seed is the
  // STATIC registry itself. Every registry entry now carries its
  // baked youtubeChannelId (Sakhiyan's was resolved and baked on
  // 2026-11-27), so resolveRegistryChannels makes no network
  // calls and the registry IS the list fetchActiveChannels
  // returns whenever the DB is empty or unreachable — the pager
  // only ever needed the ids + uploads playlists, which are all
  // static. Home's feed previously waited on the Supabase
  // channels round-trip AND the avatar batch before its first
  // page could even start; now it starts on the seed immediately
  // and the effect below refines the list (DB union, avatars)
  // when it lands — the same rebuild the screens already
  // tolerate when the fetch lands after an empty start.
  const [channels, setChannels] = useState<AppChannel[]>(
    cached?.channels ?? APP_REGISTRY_CHANNELS.filter((c) => c.youtubeChannelId),
  );
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let active = true;
    void fetchActiveChannels().then((result) => {
      if (active) {
        setChannels(result);
        setLoading(false);
      }
    });
    // SW v136: stay live for the life of the mount — when a
    // focus/foreground/admin revalidation publishes a changed
    // panel, this screen updates in place instead of holding
    // its mount-time snapshot until a process restart.
    const unsubscribe = subscribeToActiveChannels((next) => {
      if (active) setChannels(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  return { channels, loading };
}

/** Uploads playlist id for a channel: "UU" + channel id minus "UC". */
export function uploadsPlaylistIdFor(youtubeChannelId: string): string {
  return `UU${youtubeChannelId.slice(2)}`;
}

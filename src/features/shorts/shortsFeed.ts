import { isShortVideo, type YouTubeVideoMetadata } from '../../lib/youtube';
import { dedupeByContentFuzzy, normaliseTitleHard } from '../../lib/contentDedupe';
import {
  fetchActiveChannels,
  getUploadsPageCached,
  uploadsPlaylistIdFor,
} from '../channels';

/**
 * Shorts feed (user, 28 Nov 2026 — Shorts return, but ONLY from the
 * app's own channels): every active panel channel's uploads are
 * scanned through the SWR uploads cache (first FIVE pages per
 * channel — no search.list, no extra quota beyond the cached pages
 * the rest of the app already fetches) and filtered with the app's
 * own isShortVideo rule (#shorts tag, or a real duration of 60 s or
 * less; live/upcoming broadcasts are never Shorts).
 *
 * Order (user, 28 Nov 2026): latest first, but CHANNEL-MIXED — the
 * feed must not run one channel's shorts in a block; a greedy
 * spread always takes the newest remaining short whose channel
 * differs from the previous pick, so swiping moves between channels
 * the way YouTube's Shorts feed does. The screen loops the pool, so
 * the feed never runs out.
 */
export interface ShortItem {
  meta: YouTubeVideoMetadata;
  channelId: string;
  channelTitle: string;
  channelAvatarUrl: string | null;
}

/** Newest-first with channel variety: never two in a row from the
 *  same channel while another channel still has shorts left. */
export function spreadByChannel(items: ShortItem[]): ShortItem[] {
  const remaining = [...items].sort(
    (a, b) => Date.parse(b.meta.publishedAt) - Date.parse(a.meta.publishedAt),
  );
  const out: ShortItem[] = [];
  let lastChannel: string | null = null;
  while (remaining.length > 0) {
    let idx = remaining.findIndex((it) => it.channelId !== lastChannel);
    if (idx === -1) idx = 0;
    const [picked] = remaining.splice(idx, 1);
    out.push(picked);
    lastChannel = picked.channelId;
  }
  return out;
}

type ActiveChannel = Awaited<ReturnType<typeof fetchActiveChannels>>[number];

function toShortItems(ch: ActiveChannel, videos: YouTubeVideoMetadata[]): ShortItem[] {
  return videos
    .filter(isShortVideo)
    .map((meta) => ({
      meta,
      channelId: ch.youtubeChannelId,
      channelTitle: ch.title,
      channelAvatarUrl: ch.avatarUrl,
    }));
}

/**
 * Fetch the pool in TWO phases (black-screen fix, 29 Nov 2026):
 * the screen used to wait for ALL five pages of ALL channels
 * before ANY Short rendered — pages 2–5 are sequential per
 * channel (each needs the previous page's token), so on a cold
 * SWR cache the loading skeleton sat for many seconds and read
 * as a dead black page. Now the FIRST pages (one round-trip per
 * channel, usually cache-served) build a partial pool that is
 * handed to `onPartial` the moment it is ready, and the deepened
 * pool (the same five-page sweep as before) resolves the promise.
 * The screen appends the deepened pool's new items after the
 * partial pool's, so a slide already on screen never moves.
 */
export async function fetchShorts(
  limit = 150,
  onPartial?: (items: ShortItem[]) => void,
): Promise<ShortItem[]> {
  const channels = (await fetchActiveChannels()).filter((ch) => ch.youtubeChannelId);
  const firstPages = await Promise.all(
    channels.map(async (ch) => {
      try {
        const first = await getUploadsPageCached(uploadsPlaylistIdFor(ch.youtubeChannelId));
        return { ch, first };
      } catch {
        return { ch, first: null };
      }
    }),
  );
  if (onPartial) {
    try {
      onPartial(
        buildPool(
          firstPages.map(({ ch, first }) => (first ? toShortItems(ch, first.videos) : [])),
          limit,
        ),
      );
    } catch {
      // A partial-pool hiccup must never sink the full fetch.
    }
    // SW v138: give the first Short a clear runway. The deepening
    // sweep below fires up to 36 further page fetches plus their
    // metadata enrichments; started the same tick as the partial
    // pool, it competes with the first Short's poster + embed for
    // bandwidth and main thread (measured 2026-12-04: the Shorts
    // phase opened with 107 Supabase requests around a 3.8 s
    // tap-to-first-Short). The partial pool already holds dozens
    // of Shorts — no swipe session reaches its end in 1.2 s —
    // and the sweep still appends the identical deepened pool,
    // just 1.2 s later.
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
  const perChannel = await Promise.all(
    firstPages.map(async ({ ch, first }): Promise<ShortItem[]> => {
      if (!first) return [];
      let videos = first.videos;
      // FIVE pages per channel (Round 2 / Part D3 — the user
      // wants a deep pool, ~50-60+ shorts, so a long swipe
      // doesn't cycle back): ~250 uploads scanned per channel
      // through the same SWR cache the app already keeps (the
      // extra pages are playlistItems calls the cache shares
      // with Home/Channel — no search.list, no new quota kind).
      let token = first.nextPageToken;
      for (let page = 0; page < 4 && token; page++) {
        try {
          const next = await getUploadsPageCached(
            uploadsPlaylistIdFor(ch.youtubeChannelId),
            token,
          );
          videos = [...videos, ...next.videos];
          token = next.nextPageToken;
        } catch {
          break; // Fewer pages is a fine pool for this channel.
        }
      }
      return toShortItems(ch, videos);
    }),
  );
  return buildPool(perChannel, limit);
}

/** Dedupe + cross-channel title dedupe + channel-spread + cap:
 *  the one pool-shaping pipeline, shared by the first-page pool
 *  and the deepened pool so both order identically. */
function buildPool(perChannel: ShortItem[][], limit: number): ShortItem[] {
  const seen = new Set<string>();
  const byId = perChannel.flat().filter((it) => {
    if (seen.has(it.meta.youtubeVideoId)) return false;
    seen.add(it.meta.youtubeVideoId);
    return true;
  });
  // Content dedupe (fault 23/N10): the same clip re-uploaded under
  // a different id appears ONCE — which also stops its like counts
  // "flapping" between copies, since only one copy is ever shown.
  // Fuzzy (fix round 4): ±3 s duration tolerance + hard title
  // normalisation — exact-second keys missed re-uploads trimmed
  // by a second or two, so one Hazoor Sahib clip showed 3×.
  const all = dedupeByContentFuzzy(byId, (it) => ({
    channelId: it.meta.channelId,
    title: it.meta.title,
    durationSeconds: it.meta.durationSeconds,
  }));
  // Cross-channel pass (fix round 5.1, #23; TITLE-ONLY in fix
  // round 6): the same clip is often carried by TWO sangat
  // channels under the identical title (the Takhat Sahib evening
  // kirtan showed twice — same channel AND across channels, at
  // different durations) — channel-keyed dedupe can never pair
  // those, and the ±15 s duration tolerance still let the pair
  // through when the copies were cut differently. For the Shorts
  // pool an identical hard title is the same clip to a viewer,
  // full stop: the first copy wins, every later one drops. Dated
  // series titles differ by their date text, so episodes stay
  // distinct.
  const titleSeen = new Set<string>();
  const crossDeduped = all.filter((it) => {
    const key = normaliseTitleHard(it.meta.title);
    if (!key) return true;
    if (titleSeen.has(key)) return false;
    titleSeen.add(key);
    return true;
  });
  return spreadByChannel(crossDeduped).slice(0, limit);
}

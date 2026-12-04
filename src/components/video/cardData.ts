import {
  OFFICIAL_CHANNEL_HANDLE,
  OFFICIAL_CHANNEL_ID,
  freshCachedMetadata,
  peekCachedMetadata,
  pinnedViewCount,
  type YouTubeVideoMetadata,
} from '../../lib/youtube';
import {
  ADMIN_PRESENTER_CHANNEL_ID,
  ADMIN_PRESENTER_TITLE,
  isAdminPresenter,
} from '../../features/channel/presenter';
import { formatCount, timeAgo } from '../../lib/format';
import {
  isHqThumbUsable,
  parseHqThumbEntry,
  type HqThumbEntry,
} from '../../lib/thumbnailHqLogic';
import type { Video } from '../../types/database';

/**
 * Normalized display data for video cards. Every field is a REAL value
 * from Supabase or the YouTube Data API — cards render exactly what
 * they are given and never invent counts, views or dates.
 */
export interface CardVideoData {
  /** Stable list key. */
  key: string;
  title: string;
  /**
   * Optional SECOND meta line under metaLine (SW v112, steer
   * #26): used by completed-session cards for the recording's own
   * YouTube view count, clearly labelled as the recording's views
   * ("▷ N views on YouTube") and kept apart from the session's
   * own "N joined" figure, which stays in metaLine. Renderers
   * show it only when set.
   */
  subMetaLine?: string | null;
  /** List-sized thumbnail (never a full-res original in lists). */
  thumbnailUrl: string | null;
  /**
   * SW v146: when thumbnailUrl is the temporary HQ copy (R2), this
   * is the permanent base thumbnail to swap to if the HQ image
   * errors (object deleted early) — renderers pass both to
   * ThumbnailImage so a card can never show a broken image.
   */
  thumbnailFallbackUrl?: string | null;
  /** SW v146: the DB video id whose HQ copy thumbnailUrl points
   *  at (renderers report a failed HQ load against it). */
  hqVideoId?: string | null;
  durationSeconds: number | null;
  /** The video's OWN YouTube broadcast state, from the API. Archive rows are 'none'. */
  broadcastState: 'none' | 'live' | 'upcoming';
  /**
   * This card IS the app's own Samagam session, playing now: the
   * thumbnail carries the red NOW PLAYING chip (the session is a
   * group playback of a recording, never labelled "LIVE"). Set only
   * by HomeScreen for the derived now_playing session — never for a
   * YouTube broadcast (those use broadcastState 'live').
   */
  nowPlayingSession?: boolean;
  /**
   * This card IS the app's own Samagam session, scheduled but not yet
   * started: the thumbnail carries a neutral UPCOMING chip and the
   * meta line carries the real scheduled start ("Today · 7:00 PM").
   * Set only by HomeScreen for the derived upcoming session.
   */
  upcomingSession?: boolean;
  /** @handle or channel name line. */
  channelLine: string;
  /** Real metadata line ("▷ 12K · 21 hr ago", "591 watching", a date…). */
  metaLine: string;
  channelAvatarUrl: string | null;
  /**
   * The presenter's BUILT-IN avatar pick (profiles.avatar_id) for
   * an admin-presented session card (player-system fix item E):
   * when set, card renderers draw the built-in avatar INSTEAD of
   * channelAvatarUrl — the pick is the DP the app header shows
   * for that user, and it outranks their photo URL everywhere.
   * Unset for channel cards (a channel's logo is a photo).
   */
  channelAvatarBuiltInId?: string | null;
  /**
   * The app session id when this card IS a Samagam session (live or
   * upcoming); unset for ordinary videos. A live session card uses it
   * to OBSERVE the session's real watching count for its meta line —
   * observing never joins, so the card never counts itself.
   */
  sessionId?: string | null;
  /** Scheduled start (epoch ms) of a session card — the real "Started … ago". */
  sessionStartAtMs?: number | null;
  /** Real YouTube video id (share / watch URLs are built from it). NULL for hosted rows (migration 0005) — they have no YouTube id and no YouTube URL may be built for them. */
  youtubeVideoId: string | null;
  /** Real channel id that published the video (avatar tap target). */
  channelId: string;
}

/**
 * List-sized thumbnail: mqdefault (320×180) derived from the video
 * id. QA issue 51: the previous hqdefault is 480×360 (4:3) — shown
 * cover-fit in a 16:9 frame it crops top/bottom, cutting off the
 * thumbnail's own in-image text. mqdefault is true 16:9, so the full
 * thumbnail art shows uncropped. The stored maxres original stays
 * reserved for hero/watch surfaces.
 */
export function listThumbnailUrl(youtubeVideoId: string | null, storedUrl: string | null): string | null {
  // A custom thumbnail set by the admin (user request, 29 Nov 2026)
  // wins over the derived YouTube image on every list surface.
  if (storedUrl && isCustomThumbnail(storedUrl, youtubeVideoId)) {
    return downgradeYouTubeThumbnailUrl(storedUrl);
  }
  if (youtubeVideoId) return `https://i.ytimg.com/vi/${youtubeVideoId}/mqdefault.jpg`;
  return storedUrl ? downgradeYouTubeThumbnailUrl(storedUrl) : null;
}

/**
 * SW v138: poster-sized variant for the Home Shorts shelf. The
 * shelf renders 108×192 CSS px (216×384 device px at DPR 2), but
 * the pool items carry the API's maxresdefault URL (1280×720,
 * ~150–400 KB each — 17 of them, ~1.9 MB, on one measured Home
 * load). hqdefault (480×360) centre-crops to 202×360 under the
 * shelf's cover fit — visually identical at that slot, ~5×
 * fewer bytes. Custom (non-ytimg) URLs and every other variant
 * pass through untouched.
 */
export function shelfThumbnailUrl(storedUrl: string | null): string | null {
  if (!storedUrl) return null;
  return storedUrl.replace(
    /^(https:\/\/i\.ytimg\.com\/vi\/[^/]+\/)(?:maxresdefault|sddefault)\.jpg/,
    '$1hqdefault.jpg',
  );
}

/** The HQ fields a row may carry (migration 0021 — absent on rows
 *  fetched before it is applied). */
export interface HqThumbFields {
  id?: string;
  thumbnail_hq_url?: string | null;
  thumbnail_hq_expires_at?: string | null;
}

/** SW v146: the row's HQ entry when it is usable RIGHT NOW, else
 *  null. The single preference rule for every surface. */
export function usableHqThumb(row: HqThumbFields): HqThumbEntry | null {
  const entry = parseHqThumbEntry(row.thumbnail_hq_url, row.thumbnail_hq_expires_at);
  return isHqThumbUsable(entry, Date.now()) ? entry : null;
}

export interface ResolvedThumbnail {
  url: string | null;
  fallbackUrl: string | null;
  hqVideoId: string | null;
}

/**
 * SW v146: resolve a stored row's display thumbnail — the HQ copy
 * (with the list-sized base as its error fallback) while it lives,
 * otherwise exactly what listThumbnailUrl produced before v146.
 */
export function resolveStoredThumbnail(
  video: HqThumbFields & { youtube_video_id: string | null; thumbnail_url: string | null },
): ResolvedThumbnail {
  const base = listThumbnailUrl(video.youtube_video_id, video.thumbnail_url);
  const hq = usableHqThumb(video);
  if (hq) return { url: hq.url, fallbackUrl: base, hqVideoId: video.id ?? null };
  return { url: base, fallbackUrl: null, hqVideoId: null };
}

/**
 * True when the stored thumbnail is NOT simply this video's own
 * YouTube image — i. an admin-set custom thumbnail (an uploaded data
 * URI, or any non-YouTube URL). A stored ytimg URL for the same video
 * id is the default, however it was written.
 */
export function isCustomThumbnail(storedUrl: string | null, youtubeVideoId: string | null): boolean {
  if (!storedUrl) return false;
  if (storedUrl.startsWith('data:')) return true;
  const match = storedUrl.match(/i\.ytimg\.com\/vi\/([^/]+)\//);
  if (!match) return true;
  return youtubeVideoId != null && match[1] !== youtubeVideoId;
}

/**
 * Rewrite a stored YouTube thumbnail URL to its list-sized mqdefault
 * (320×180) variant. Stored URLs are often maxresdefault (1280×720,
 * several× the bytes) — loading those in list rows was a real image-
 * weight problem (VideoListRow / PlaylistRow / SessionCard used the
 * stored URL directly). mqdefault is also the only true-16:9 small
 * variant, so rows keep the full thumbnail art uncropped (QA issue
 * 51). Non-YouTube URLs pass through unchanged.
 */
export function downgradeYouTubeThumbnailUrl(url: string): string {
  return url.replace(
    /(i\.ytimg\.com\/vi\/[^/]+\/)(?:maxresdefault|sddefault|hqdefault|mqdefault|default)(\.(?:jpg|webp))/,
    '$1mqdefault$2',
  );
}

export function formatDateLine(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function supabaseCardData(
  video: Video,
  channelAvatarUrl: string | null,
  liveMeta?: YouTubeVideoMetadata | null,
  viewCount?: number | null,
): CardVideoData {
  // One number everywhere (SW v112, TV-test re-check #12): when
  // the shared funnel holds a view count for this recording it
  // wins over the caller-passed figure — every fetch in the app
  // seeds the funnel, so the funnel copy is the freshest copy any
  // surface has seen, and two surfaces can no longer paint two
  // vintages of the same count in the same minute. The caller's
  // figure remains the fallback for ids the funnel has never
  // held. (Live counts keep their stricter rule below: only a
  // funnel copy inside its 25 s TTL may paint.)
  const funnelViewCount = video.youtube_video_id
    ? (peekCachedMetadata(video.youtube_video_id)?.meta.viewCount ?? null)
    : null;
  // SW v117 (Item 3): the durable pin floors the figure at paint
  // time — see pinnedViewCount. A first paint served from a
  // snapshot the funnel has not seen yet can no longer undercut
  // a figure this device has already served once.
  const pinFloor = video.youtube_video_id ? pinnedViewCount(video.youtube_video_id) : null;
  const rawViewCount = funnelViewCount ?? viewCount ?? null;
  const effectiveViewCount =
    rawViewCount != null && pinFloor != null
      ? Math.max(rawViewCount, pinFloor)
      : (rawViewCount ?? pinFloor);
  // QA issue 49: LIVE badge + "watching" count on Home cards. Archive
  // rows carry no live state, so this comes ONLY from a real YouTube
  // API live lookup for the same video id (fetchChannelLiveAndUpcoming)
  // passed in by the caller — never inferred or invented.
  // SW v116 (Item 2): the metadata funnel is a second real source —
  // when it holds a fresh copy calling this id live (seeded by any
  // surface's live check or uploads fetch), the card is live even
  // if this caller's own live map has not landed yet, and the
  // count resolves caller-map → funnel, both real lookups.
  const funnelLive =
    video.youtube_video_id != null
      ? freshCachedMetadata(video.youtube_video_id)
      : null;
  const funnelSaysLive =
    funnelLive?.liveBroadcastContent === 'live' &&
    funnelLive.youtubeVideoId === video.youtube_video_id;
  const isLive =
    (liveMeta?.liveBroadcastContent === 'live' &&
      liveMeta.youtubeVideoId === video.youtube_video_id) ||
    funnelSaysLive;
  const liveViewers = isLive
    ? (liveMeta?.concurrentViewers ?? funnelLive?.concurrentViewers ?? null)
    : null;
  const thumb = resolveStoredThumbnail(video);
  return {
    key: `sb-${video.id}`,
    title: video.title,
    thumbnailUrl: thumb.url,
    thumbnailFallbackUrl: thumb.fallbackUrl,
    hqVideoId: thumb.hqVideoId,
    durationSeconds: isLive ? null : video.duration_seconds,
    broadcastState: isLive ? 'live' : 'none',
    // Admin-presented recording (APK v3 item 10): the card says
    // "Uploaded by Admin" (the sentinel channel_id on the row) and
    // its channel tap is guarded by callers — never the official
    // handle. The avatar is forced null here (callers pass the
    // official channel's avatar unconditionally): an admin row must
    // never wear a channel's photo beside the presenter label, so
    // the card shows the standard initial fallback ('U').
    channelLine: isAdminPresenter(video.channel_id) ? ADMIN_PRESENTER_TITLE : OFFICIAL_CHANNEL_HANDLE,
    // Reference correction (screenshot 01): recorded-item metadata
    // lines open with the ▷ glyph ("▷ 12K · 21 hr ago"). Archive rows
    // carry no view count, so the real value shown after ▷ is the
    // recording's date — never an invented count. A genuinely live
    // item instead shows its real concurrent-viewer count.
    metaLine: isLive
      ? liveViewers != null
        ? `${formatCount(liveViewers)} watching`
        : 'Live now'
      : (() => {
          // Fault 5: catalogue rows used to show ONLY a date while
          // upload cards showed views — one card contract for the
          // whole feed. The caller backfills the row's real view
          // count (one batched statistics call); when it is known
          // the line is "▷ views · date", when genuinely unknown it
          // stays date-only — never an invented count.
          const date = formatDateLine(video.published_at ?? video.created_at);
          if (effectiveViewCount != null) {
            const views = `${formatCount(effectiveViewCount)} views`;
            return date ? `▷ ${views} · ${date}` : `▷ ${views}`;
          }
          return date ? `▷ ${date}` : '';
        })(),
    channelAvatarUrl: isAdminPresenter(video.channel_id) ? null : channelAvatarUrl,
    youtubeVideoId: video.youtube_video_id,
    channelId: isAdminPresenter(video.channel_id)
      ? ADMIN_PRESENTER_CHANNEL_ID
      : OFFICIAL_CHANNEL_ID,
  };
}

export function apiCardData(
  meta: YouTubeVideoMetadata,
  channelAvatarUrl: string | null,
  overrides?: { viewCount?: number | null; liveMeta?: YouTubeVideoMetadata | null },
): CardVideoData {
  // SW v116 (Item 2): the item's OWN broadcast state can be a
  // stale uploads-page snapshot — a stream that started after the
  // page was cached still says 'none' here, so the card rendered
  // VOD-style ("views · time ago") and was never even treated as
  // live (v115 re-check: Sukhmani, DSGMC, Nanded and SGPC live
  // cards on Subs/Home with no number, not even "Live now"). The
  // funnel's freshest copy inside its TTL is the authority for
  // STATE — the same copy the count below already trusts — with
  // the item's own state as the fallback when the funnel holds
  // nothing fresh. (An override that positively says 'live' for
  // this id also wins: a caller's live map is a discovery result.)
  const funnelFresh = freshCachedMetadata(meta.youtubeVideoId);
  const effectiveState: YouTubeVideoMetadata['liveBroadcastContent'] =
    overrides?.liveMeta?.liveBroadcastContent === 'live' &&
    overrides.liveMeta.youtubeVideoId === meta.youtubeVideoId
      ? 'live'
      : (funnelFresh?.liveBroadcastContent ?? meta.liveBroadcastContent);
  let metaLine: string;
  if (effectiveState === 'live') {
    // One live count everywhere (fix round 5, #5): the screen's
    // refreshed live map wins over the count frozen into the feed
    // item when it was gathered — the card and the Watch page read
    // the same live source, refreshed on a timer.
    //
    // SW v110 — the item's OWN meta must never supply the count:
    // it reaches this builder from the uploads cache, whose pages
    // are served stale-while-revalidate for up to 6 hours, so its
    // concurrentViewers is a snapshot from whenever that page was
    // gathered, and painting it as "watching" on first load
    // flashed a wrong figure (v109 re-sweep: the SGPC live card
    // opened at a subscriber-scale 2.31 lakh, then settled to the
    // real ~11K once the live map landed). A stale cached value
    // must never paint as the live count.
    //
    // SW v111 (TV-test re-check #41/#45): the override is no
    // longer the only fallback. Only Home ever built a live map —
    // Subscriptions and Channel passed no override, so their live
    // cards read "Live now" with no number FOREVER, even though
    // those screens DO run the same getLiveCached checks. The
    // builder now resolves the count itself from the shared
    // metadata funnel (freshCachedMetadata): a funnel copy inside
    // its 25 s live TTL is a current value by the funnel's own
    // contract — the same freshness base Home's live map is built
    // from (getLiveCached → fetchVideosMetadata → the funnel) —
    // never the 6 h SWR snapshot v110 banned. Outside the TTL the
    // funnel reads null and the card honestly stays "Live now"
    // until the surface's next live check lands.
    // SW v112 (#12): the funnel's FRESH copy now outranks the
    // caller's override. Every fetch that could have produced
    // the override (fetchVideosMetadata, the getLiveCached disk
    // seed) already passed through the funnel, so a funnel copy
    // inside its live TTL is never older than the override — it
    // is the same fetch, or a later one another surface made.
    // Preferring it makes Home's liveMap vintage and the funnel
    // vintage converge on ONE figure: whichever surface fetched
    // last wins everywhere, instead of Home/Subs painting the
    // discovery pair and Watch/Channel the funnel pair.
    const viewers =
      freshCachedMetadata(meta.youtubeVideoId)?.concurrentViewers ??
      overrides?.liveMeta?.concurrentViewers ??
      null;
    metaLine = viewers != null ? `${formatCount(viewers)} watching` : 'Live now';
  } else if (effectiveState === 'upcoming') {
    metaLine = `Upcoming · ${formatDateLine(meta.publishedAt)}`;
  } else {
    const parts: string[] = [];
    // SW v112 (#12): recorded counts read the funnel's newest
    // copy first (peekCachedMetadata — any age; view counts only
    // grow, and every fetch seeds the funnel, so the peeked copy
    // is the freshest any surface has). The override and the
    // item's own snapshot remain fallbacks in that order.
    const viewsRaw =
      peekCachedMetadata(meta.youtubeVideoId)?.meta.viewCount ??
      overrides?.viewCount ??
      meta.viewCount;
    // SW v117 (Item 3): durable pin floor at paint time (see
    // pinnedViewCount) — the item's own uploads-cache snapshot
    // can no longer paint below a figure already served once.
    const pinFloor = pinnedViewCount(meta.youtubeVideoId);
    const views =
      viewsRaw != null && pinFloor != null
        ? Math.max(viewsRaw, pinFloor)
        : (viewsRaw ?? pinFloor);
    // SW v109 (#3): the word "views" belongs to the count everywhere —
    // supabaseCardData, Watch and Search already say "▷ N views"; this
    // builder used to drop the word, so the same video read "▷ 67.8K"
    // on one page and "▷ 67.8K views" on another.
    if (views != null) parts.push(`▷ ${formatCount(views)} views`);
    const ago = timeAgo(meta.publishedAt);
    if (ago) parts.push(ago);
    metaLine = parts.join('\u00A0·\u00A0');
  }
  return {
    key: `yt-${meta.youtubeVideoId}`,
    title: meta.title,
    thumbnailUrl: listThumbnailUrl(meta.youtubeVideoId, meta.thumbnailUrl),
    durationSeconds: effectiveState === 'live' ? null : meta.durationSeconds,
    broadcastState: effectiveState,
    channelLine: meta.channelTitle,
    metaLine,
    channelAvatarUrl,
    youtubeVideoId: meta.youtubeVideoId,
    channelId: meta.channelId,
  };
}

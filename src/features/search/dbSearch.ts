/**
 * DB-catalogue leg of search (SW v127, Phase 2 held piece).
 *
 * When the server catalogue mirror (lib/catalogueDb — migration
 * 0020's catalogue_videos, kept fresh by the sync) covers a
 * search target channel, that channel is searched IN THE
 * DATABASE: a title-match recall over the mirror's rows for the
 * covered channels only, ranked with the search engine's own
 * scorer (rankByTitle / DEFAULT_THRESHOLD — the same contract
 * as the uploads-scan leg), enriched from the rows themselves
 * (duration, live state, view count all ride the row). ZERO
 * YouTube API calls — in particular zero search.list, whose
 * 100/day/project bucket is the scarcest quota the app has.
 *
 * The outcome constraint is unchanged (user, 28 Nov 2026):
 * results only ever come from the app's added channels — the
 * recall query filters channel_id to the covered targets, and
 * the mirror only ever holds registry channels.
 *
 * Returns null when the mirror cannot serve (tables absent,
 * empty, erroring, or it covers none of the targets): the
 * engine then runs today's legs wholesale, unchanged. A
 * non-null outcome with zero results is a REAL answer — the
 * mirror is the search universe for covered channels, and an
 * honest "no match in the catalogue" must not fall through to
 * burning search.list quota.
 */

import {
  fetchCatalogueChannelRecents,
  fetchCatalogueChannels,
  queryCatalogueTitleMatches,
  type CatalogueMetaEntry,
} from '../../lib/catalogueDb';
import { isShortVideo } from '../../lib/youtube';
import { DEFAULT_THRESHOLD, rankByTitle } from './fuzzy';
import { tokenize } from './normalize';
import type { ChannelIdentity } from './youtubeSearch';
import type { VideoResult } from './types';

export interface CatalogueSearchOutcome {
  results: VideoResult[];
  /** Target channels the mirror covers. The engine runs NO
   *  YouTube leg for these; uncovered targets keep today's legs. */
  coveredChannelIds: Set<string>;
}

/** Recall bound for the title-match query (newest first). The
 *  deep sweep keeps ≤500 uploads per channel in the mirror; 60
 *  title-matching candidates is still far past any real query's
 *  ranked page (the engine caps the merged page at 25), and the
 *  tighter bound is SW v129's egress cut — the recall response
 *  was the catalogue's largest single payload. */
const TITLE_MATCH_LIMIT = 60;
const RESULT_PAGE = 25;

function entryToResult(
  entry: CatalogueMetaEntry,
  channelTitle: string | undefined,
): VideoResult | null {
  const meta = entry.meta;
  // The app's own Shorts rule (broadcast-gated, duration/tag) —
  // the same filter every other leg applies.
  if (isShortVideo(meta)) return null;
  return {
    kind: 'video',
    source: 'youtube',
    videoRowId: null,
    youtubeVideoId: meta.youtubeVideoId,
    title: meta.title,
    thumbnailUrl: meta.thumbnailUrl,
    durationSeconds: meta.liveBroadcastContent === 'live' ? null : meta.durationSeconds,
    publishedAt: meta.publishedAt || null,
    liveBroadcastContent: meta.liveBroadcastContent,
    viewCount: meta.viewCount,
    channelId: meta.channelId,
    channelTitle: channelTitle ?? (meta.channelTitle || undefined),
    score: 0,
    matchKind: 'fuzzy',
  };
}

/**
 * Search the mirrored catalogue for the given targets. See the
 * module header for the null contract.
 */
export async function searchCatalogueDb(
  queryText: string,
  targets: readonly ChannelIdentity[],
  signal?: AbortSignal,
): Promise<CatalogueSearchOutcome | null> {
  const channels = await fetchCatalogueChannels().catch(() => null);
  if (!channels) return null;
  const covered = targets.filter((t) => channels.has(t.id));
  if (covered.length === 0) return null;
  const coveredIds = covered.map((t) => t.id);

  const tokens = tokenize(queryText);
  const matchTokens = tokens.filter((t) => t.length >= 2);
  const entries = await queryCatalogueTitleMatches(
    matchTokens.length > 0 ? matchTokens : tokens,
    coveredIds,
    TITLE_MATCH_LIMIT,
    signal,
  ).catch(() => null);
  if (!entries) return null;

  const titleByChannel = new Map(covered.map((t) => [t.id, t.title]));
  const metas = entries.map((e) => e.meta);
  // Rank with the engine's own scorer, exactly like the
  // uploads-scan leg — including its channel-terms second pass:
  // words naming a covered channel ("...Amritvela Trust") are
  // stripped for an alternate ranking and each video keeps its
  // better score, so a title is not punished for lacking the
  // channel's name.
  let ranked = rankByTitle(queryText, metas, (m) => m.title, DEFAULT_THRESHOLD);
  const channelTerms = new Set<string>(
    covered
      .flatMap((t) => [t.title, ...(t.aliases ?? [])])
      .flatMap((text) => tokenize(text))
      .filter((t) => t.length >= 3),
  );
  if (channelTerms.size > 0) {
    const stripped = tokens.filter((t) => !channelTerms.has(t));
    if (stripped.length >= 2 && stripped.length < tokens.length) {
      const strippedRanked = rankByTitle(
        stripped.join(' '),
        metas,
        (m) => m.title,
        DEFAULT_THRESHOLD,
      );
      const byId = new Map(ranked.map((r) => [r.item.youtubeVideoId, r]));
      for (const r of strippedRanked) {
        const existing = byId.get(r.item.youtubeVideoId);
        if (!existing || r.score > existing.score) byId.set(r.item.youtubeVideoId, r);
      }
      ranked = [...byId.values()].sort((a, b) => b.score - a.score);
    }
  }

  const entryById = new Map(entries.map((e) => [e.meta.youtubeVideoId, e]));
  const results: VideoResult[] = [];
  const pushRanked = (r: (typeof ranked)[number]): void => {
    const entry = entryById.get(r.item.youtubeVideoId);
    if (!entry) return;
    const result = entryToResult(entry, titleByChannel.get(r.item.channelId));
    if (result) results.push({ ...result, score: r.score, matchKind: r.kind });
  };
  for (const r of ranked.slice(0, RESULT_PAGE)) pushRanked(r);
  // Live admission past the cut (the v116 uploads-leg rule): a
  // covered channel's current broadcast that matched the query
  // must not sink below a page of same-titled recordings.
  for (const r of ranked.slice(RESULT_PAGE)) {
    if (r.item.liveBroadcastContent === 'none') continue;
    pushRanked(r);
  }
  return { results, coveredChannelIds: new Set(coveredIds) };
}

/**
 * A covered channel's most recent mirrored uploads as plain
 * results — the DB twin of fetchChannelRecentResults (the
 * channel-name garnish that rides under the channel card).
 * Returns null when the mirror cannot answer, so the engine
 * falls back to the API version.
 */
export async function fetchCatalogueRecentResultsDb(
  channelId: string,
  limit = 10,
): Promise<VideoResult[] | null> {
  const entries = await fetchCatalogueChannelRecents(channelId, limit).catch(() => null);
  if (!entries) return null;
  const out: VideoResult[] = [];
  for (const entry of entries) {
    const result = entryToResult(entry, undefined);
    if (result) out.push({ ...result, score: 0.5, matchKind: 'fuzzy' });
  }
  return out;
}

/**
 * Catalogue sync fetcher — YouTube Gurbani (Phase 2, F-29/F-34, V2).
 *
 * Mirrors the 9 registry channels' YouTube catalogue into Supabase
 * (public.catalogue_channels / public.catalogue_videos, migration
 * 0020 V2) so clients read the catalogue from the database and no
 * YouTube API key ships in the app. The database holds DATA ONLY —
 * this script is the only fetcher. It runs on a schedule via GitHub
 * Actions (.github/workflows/catalogue-sync.yml) and can also be run
 * by hand.
 *
 * Modes:
 *   live      every 15 min — page 1 of every channel's uploads
 *             (maxResults=50: the latest FIFTY uploads per channel —
 *             same 1 unit as 10, so live/upcoming coverage is deep)
 *   catalogue every 6 h    — channel metadata refresh + page 1 each
 *   deep      weekly       — up to 10 pages (500 uploads) per channel,
 *             so older rows are refreshed before they can age out
 *   maintain  daily        — channel metadata refresh + the 30-day
 *             retention purge (see purgeStale below)
 *
 * Discovery is uploads-playlist ONLY (playlistItems.list + videos.list
 * + channels.list, 1 unit per call each). The quota-capped discovery
 * endpoint is never used — scripts/verify-sync-v2.mjs greps for it.
 *
 * Environment:
 *   YOUTUBE_API_KEY           the ONE surviving project's key
 *   SUPABASE_URL              project URL (not needed for --dry-run)
 *   SUPABASE_SERVICE_ROLE_KEY service-role key (not needed for
 *                             --dry-run); writes bypass RLS by design
 *
 * Usage:
 *   node scripts/catalogue-sync/sync.mjs live
 *   node scripts/catalogue-sync/sync.mjs catalogue --dry-run
 *
 * Accounting: every run writes exactly one public.sync_log row with
 * the mode, calls made, units used (every dispatched API call costs
 * 1 unit, retries included), rows upserted, and — on failure — the
 * error text. Failures are logged, never swallowed; a run that fails
 * still closes its log row as 'error' (or 'partial' when only some
 * channels failed) and exits non-zero.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHANNELS, uploadsPlaylistId } from './channels.mjs';

const API_BASE = 'https://www.googleapis.com/youtube/v3';
const VIDEO_PARTS = 'snippet,contentDetails,statistics,liveStreamingDetails,status';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 3;
const RETENTION_DAYS = 30;
export const DEEP_MAX_PAGES = 10;
export const MODES = ['live', 'catalogue', 'deep', 'maintain'];

/**
 * Worst-case units for one run of each mode with n channels.
 * Every API call costs exactly 1 unit:
 *   live      n x (1 playlistItems + 1 videos batch)
 *   catalogue 1 channels.list + n x (1 playlistItems + 1 videos)
 *   deep      n x up to DEEP_MAX_PAGES x (1 playlistItems + 1 videos)
 *   maintain  1 channels.list (the purge itself is database-side)
 * scripts/verify-sync-v2.mjs prices the whole day from this + the
 * workflow's cron expressions.
 */
export function sweepUnits(mode, channelCount) {
  switch (mode) {
    case 'live':
      return channelCount * 2;
    case 'catalogue':
      return 1 + channelCount * 2;
    case 'deep':
      return channelCount * DEEP_MAX_PAGES * 2;
    case 'maintain':
      return 1;
    default:
      throw new Error(`unknown mode: ${mode}`);
  }
}

/** ISO-8601 duration ('PT1H2M3S', 'P1DT2H') -> seconds; null for live
 *  streams ('P0D') and anything unparseable. Port of V1's SQL helper. */
export function parseDurationSeconds(text) {
  if (!text || text === 'P0D') return null;
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(text);
  if (!m) return null;
  return (
    Number(m[1] ?? 0) * 86400 +
    Number(m[2] ?? 0) * 3600 +
    Number(m[3] ?? 0) * 60 +
    Number(m[4] ?? 0)
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffMs(attempt) {
  return 500 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
}

async function fetchWithTimeout(url, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function toCount(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** YouTube Data API client with exact unit accounting.
 *  Retry policy: bounded retries with backoff on 5xx and network/
 *  timeout errors ONLY. 4xx — including 403 quotaExceeded — is fatal
 *  and never retried: retrying cannot restore quota and would only
 *  burn more of it. */
class YouTubeClient {
  constructor(apiKey, stats) {
    this.apiKey = apiKey;
    this.stats = stats;
  }

  async get(apiPath) {
    const endpoint = apiPath.split('?')[0];
    let lastError = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      // Every dispatched call costs 1 unit, success or failure.
      this.stats.calls += 1;
      this.stats.units += 1;
      try {
        const res = await fetchWithTimeout(
          `${API_BASE}/${apiPath}&key=${this.apiKey}`,
        );
        const text = await res.text();
        let body = null;
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
        if (res.status >= 500) {
          lastError = new Error(`YouTube API HTTP ${res.status} on ${endpoint}`);
        } else if (res.status >= 400) {
          const reason = body?.error?.errors?.[0]?.reason ?? 'unknown';
          const err = new Error(
            `YouTube API HTTP ${res.status} (${reason}) on ${endpoint}: ${body?.error?.message ?? ''}`.trim(),
          );
          err.fatal = true;
          throw err;
        } else {
          return body ?? {};
        }
      } catch (err) {
        if (err.fatal) throw err;
        lastError = err; // network error / timeout — retryable
      }
      if (attempt < MAX_ATTEMPTS) await sleep(backoffMs(attempt));
    }
    throw lastError ?? new Error(`YouTube API request failed on ${endpoint}`);
  }
}

/** Minimal PostgREST client for the service-role writer. */
class Db {
  constructor(supabaseUrl, serviceRoleKey) {
    this.base = `${supabaseUrl.replace(/\/+$/, '')}/rest/v1`;
    this.serviceRoleKey = serviceRoleKey;
  }

  async request(apiPath, { method = 'GET', body = undefined, prefer = '' } = {}) {
    let lastError = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        const res = await fetchWithTimeout(`${this.base}/${apiPath}`, {
          method,
          headers: {
            apikey: this.serviceRoleKey,
            Authorization: `Bearer ${this.serviceRoleKey}`,
            'Content-Type': 'application/json',
            ...(prefer ? { Prefer: prefer } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        if (res.status >= 500) {
          lastError = new Error(`PostgREST HTTP ${res.status} on ${apiPath}`);
        } else if (res.status >= 400) {
          const err = new Error(
            `PostgREST HTTP ${res.status} on ${apiPath}: ${text.slice(0, 300)}`,
          );
          err.fatal = true;
          throw err;
        } else {
          return text ? JSON.parse(text) : null;
        }
      } catch (err) {
        if (err.fatal) throw err;
        lastError = err;
      }
      if (attempt < MAX_ATTEMPTS) await sleep(backoffMs(attempt));
    }
    throw lastError ?? new Error(`PostgREST request failed on ${apiPath}`);
  }

  /** Idempotent bulk upsert on the table's conflict key. */
  async upsert(table, rows, onConflict) {
    if (rows.length === 0) return 0;
    await this.request(`${table}?on_conflict=${onConflict}`, {
      method: 'POST',
      body: rows,
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
    return rows.length;
  }

  async insertLog(kind) {
    const rows = await this.request('sync_log', {
      method: 'POST',
      body: { kind },
      prefer: 'return=representation',
    });
    return rows[0].id;
  }

  async finishLog(id, patch) {
    await this.request(`sync_log?id=eq.${id}`, {
      method: 'PATCH',
      body: patch,
      prefer: 'return=minimal',
    });
  }

  async existingChannelIds() {
    const rows = await this.request(
      'catalogue_channels?select=youtube_channel_id',
    );
    return new Set((rows ?? []).map((r) => r.youtube_channel_id));
  }

  /** Delete rows of `table` whose fetched_at is before `cutoffIso`;
   *  returns how many rows were deleted. */
  async deleteStale(table, cutoffIso) {
    const rows = await this.request(
      `${table}?fetched_at=lt.${encodeURIComponent(cutoffIso)}`,
      { method: 'DELETE', prefer: 'return=representation' },
    );
    return (rows ?? []).length;
  }
}

// ── Row mapping (ports V1's sync_upsert_videos / maintenance update) ──

function mapVideo(item) {
  const snip = item.snippet ?? {};
  const stats = item.statistics ?? {};
  const live = item.liveStreamingDetails ?? {};
  const thumbs = snip.thumbnails ?? {};
  return {
    youtube_video_id: item.id,
    channel_id: snip.channelId ?? null,
    title: snip.title ?? null,
    description: snip.description ?? null,
    thumbnail_url:
      thumbs.maxres?.url ??
      thumbs.standard?.url ??
      thumbs.high?.url ??
      thumbs.medium?.url ??
      thumbs.default?.url ??
      null,
    published_at: snip.publishedAt ?? null,
    duration_seconds: parseDurationSeconds(item.contentDetails?.duration),
    view_count: toCount(stats.viewCount),
    like_count: toCount(stats.likeCount),
    live_broadcast_content: snip.liveBroadcastContent ?? 'none',
    live_scheduled_start_at: live.scheduledStartTime ?? null,
    live_actual_start_at: live.actualStartTime ?? null,
    live_actual_end_at: live.actualEndTime ?? null,
    concurrent_viewers: toCount(live.concurrentViewers),
    embeddable: item.status?.embeddable ?? null,
    unavailable: false,
    fetched_at: new Date().toISOString(),
  };
}

function mapChannel(item, registryEntry) {
  const snip = item.snippet ?? {};
  const stats = item.statistics ?? {};
  return {
    youtube_channel_id: item.id,
    title: snip.title ?? registryEntry.title,
    handle: snip.customUrl ?? registryEntry.handle,
    avatar_url:
      snip.thumbnails?.high?.url ??
      snip.thumbnails?.default?.url ??
      registryEntry.avatarUrl,
    uploads_playlist_id:
      item.contentDetails?.relatedPlaylists?.uploads ??
      uploadsPlaylistId(item.id),
    subscriber_count: stats.hiddenSubscriberCount
      ? null
      : toCount(stats.subscriberCount),
    video_count: toCount(stats.videoCount),
    is_active: true,
    fetched_at: new Date().toISOString(),
  };
}

function stubChannel(registryEntry) {
  return {
    youtube_channel_id: registryEntry.id,
    title: registryEntry.title,
    handle: registryEntry.handle,
    avatar_url: registryEntry.avatarUrl,
    uploads_playlist_id: uploadsPlaylistId(registryEntry.id),
    subscriber_count: null,
    video_count: null,
    is_active: true,
    fetched_at: new Date().toISOString(),
  };
}

// ── Sweep pieces ─────────────────────────────────────────────────────

/** One channels.list call for all registry channels (1 unit), upsert
 *  the refreshed metadata. Used by `catalogue` and `maintain`. */
async function refreshChannels(ctx) {
  const ids = CHANNELS.map((c) => c.id).join(',');
  const resp = await ctx.yt.get(
    `channels?part=snippet,statistics,contentDetails&id=${ids}`,
  );
  const byId = new Map(CHANNELS.map((c) => [c.id, c]));
  const rows = (resp.items ?? []).map((item) =>
    mapChannel(item, byId.get(item.id) ?? { title: item.id, handle: null, avatarUrl: null }),
  );
  if (ctx.dryRun) {
    ctx.stats.rows += rows.length;
  } else {
    ctx.stats.rows += await ctx.db.upsert(
      'catalogue_channels',
      rows,
      'youtube_channel_id',
    );
  }
}

/** catalogue_videos.channel_id is a foreign key, so channel rows must
 *  exist before any video upsert. Modes that do not refresh channel
 *  metadata (live, deep) insert registry stubs for missing channels;
 *  the next catalogue/maintain run overwrites them with API truth. */
async function ensureChannels(ctx) {
  if (ctx.dryRun) return; // plan-only: assume the registry rows exist
  const existing = await ctx.db.existingChannelIds();
  const missing = CHANNELS.filter((c) => !existing.has(c.id)).map(stubChannel);
  if (missing.length > 0) {
    ctx.stats.rows += await ctx.db.upsert(
      'catalogue_channels',
      missing,
      'youtube_channel_id',
    );
  }
}

/** Page through one channel's uploads playlist, resolving each page's
 *  ids with videos.list batches of 50. Per page: 1 + ceil(ids/50)
 *  units — a full page costs exactly 2. */
async function syncChannelUploads(ctx, channel, maxPages) {
  const playlistId = uploadsPlaylistId(channel.id);
  let pageToken = null;
  let pages = 0;
  do {
    const resp = await ctx.yt.get(
      `playlistItems?part=contentDetails&maxResults=50&playlistId=${playlistId}` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''),
    );
    pageToken = resp.nextPageToken ?? null;
    pages += 1;
    const ids = (resp.items ?? [])
      .map((i) => i.contentDetails?.videoId)
      .filter(Boolean);
    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50);
      const vResp = await ctx.yt.get(
        `videos?part=${VIDEO_PARTS}&id=${batch.join(',')}`,
      );
      const rows = (vResp.items ?? []).map(mapVideo);
      if (ctx.dryRun) {
        ctx.stats.rows += rows.length;
      } else {
        ctx.stats.rows += await ctx.db.upsert(
          'catalogue_videos',
          rows,
          'youtube_video_id',
        );
      }
    }
  } while (pageToken && pages < maxPages);
}

/**
 * Retention purge (YouTube Developer Policies section III.E.4),
 * precisely:
 *   * Every catalogue row carries fetched_at = the last time a sweep
 *     actually refreshed that row from the API; every upsert above
 *     re-stamps it.
 *   * A row a sweep keeps seeing keeps getting re-stamped, so it can
 *     never reach the 30-day horizon while it remains visible to the
 *     sweeps (the weekly deep sweep reaches 500 uploads per channel,
 *     far deeper than this catalogue's active window).
 *   * A row reaches the horizon only when the API has stopped
 *     returning it — a deleted/private video, or a channel dropped
 *     from the registry (its stub is then never refreshed) — AND a
 *     full 30 days have passed since its last refresh.
 *   * maintain therefore deletes, in EVERY catalogue table, exactly
 *     the rows with fetched_at older than 30 days. Videos go first;
 *     catalogue_channels' foreign key cascades, so purging a stale
 *     channel also removes any of its remaining video rows.
 *   * App-owned tables (sessions, videos, playlists, …) hold no
 *     catalogue mirror data and are never touched.
 */
async function purgeStale(ctx) {
  const cutoff = new Date(
    Date.now() - RETENTION_DAYS * 24 * 3600 * 1000,
  ).toISOString();
  if (ctx.dryRun) {
    return `dry-run: would delete catalogue rows with fetched_at < ${cutoff}`;
  }
  const videos = await ctx.db.deleteStale('catalogue_videos', cutoff);
  const channels = await ctx.db.deleteStale('catalogue_channels', cutoff);
  return `purged ${videos} video rows, ${channels} channel rows (fetched_at older than ${RETENTION_DAYS} days)`;
}

async function runMode(mode, ctx) {
  const errors = [];
  let note = null;
  const perChannel = async (fn) => {
    for (const channel of CHANNELS) {
      try {
        await fn(channel);
      } catch (err) {
        errors.push(`${channel.id}: ${err.message}`);
      }
    }
  };

  if (mode === 'live' || mode === 'deep') {
    await ensureChannels(ctx);
    const maxPages = mode === 'deep' ? DEEP_MAX_PAGES : 1;
    await perChannel((ch) => syncChannelUploads(ctx, ch, maxPages));
  } else if (mode === 'catalogue') {
    try {
      await refreshChannels(ctx);
    } catch (err) {
      errors.push(`channels refresh: ${err.message}`);
    }
    await perChannel((ch) => syncChannelUploads(ctx, ch, 1));
  } else if (mode === 'maintain') {
    try {
      await refreshChannels(ctx);
    } catch (err) {
      errors.push(`channels refresh: ${err.message}`);
    }
    // The purge is the compliance-critical half of this mode: run it
    // even when the metadata refresh above failed.
    note = await purgeStale(ctx);
  }
  return { errors, note };
}

// ── Main ─────────────────────────────────────────────────────────────

function parseArgs(argv) {
  let mode = null;
  let dryRun = false;
  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('--mode=')) mode = arg.slice('--mode='.length);
    else if (!arg.startsWith('--')) mode = arg;
  }
  return { mode, dryRun };
}

async function main() {
  const { mode, dryRun } = parseArgs(process.argv.slice(2));
  if (!MODES.includes(mode)) {
    console.error(
      `usage: node scripts/catalogue-sync/sync.mjs <${MODES.join('|')}> [--dry-run]`,
    );
    process.exit(2);
  }
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) {
    console.error('YOUTUBE_API_KEY is not set');
    process.exit(2);
  }

  const stats = { calls: 0, units: 0, rows: 0 };
  const yt = new YouTubeClient(apiKey, stats);
  let db = null;
  let logId = null;

  if (dryRun) {
    console.log(
      `catalogue-sync DRY RUN — mode=${mode}, api key …${apiKey.slice(-4)}, ` +
        `planned worst case ${sweepUnits(mode, CHANNELS.length)} units, no writes`,
    );
  } else {
    const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      console.error(
        'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (or use --dry-run)',
      );
      process.exit(2);
    }
    db = new Db(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    try {
      logId = await db.insertLog(mode);
    } catch (err) {
      // The log lives in the same database; if it is unreachable there
      // is nowhere to record the failure — say so and exit non-zero.
      console.error(`cannot open sync_log row: ${err.message}`);
      process.exit(2);
    }
  }

  const ctx = { yt, db, dryRun, stats };
  let status = 'ok';
  let errorText = null;
  let exitCode = 0;
  try {
    const { errors, note } = await runMode(mode, ctx);
    const parts = [];
    if (note) parts.push(note);
    if (errors.length > 0) {
      status = 'partial';
      parts.push(...errors);
    }
    errorText = parts.length > 0 ? parts.join(' | ') : null;
    if (status !== 'ok') exitCode = 1;
  } catch (err) {
    status = 'error';
    errorText = err.message;
    exitCode = 1;
  }

  if (dryRun) {
    console.log(
      `dry-run result: status=${status}, calls=${stats.calls}, ` +
        `units=${stats.units}, rows that would be written=${stats.rows}` +
        (errorText ? `, notes/errors: ${errorText}` : ''),
    );
  } else {
    await db.finishLog(logId, {
      finished_at: new Date().toISOString(),
      calls: stats.calls,
      units: stats.units,
      rows_upserted: stats.rows,
      status,
      error: errorText,
    });
    console.log(
      `catalogue-sync mode=${mode} status=${status} calls=${stats.calls} ` +
        `units=${stats.units} rows=${stats.rows}` +
        (errorText ? ` — ${errorText}` : ''),
    );
  }
  process.exit(exitCode);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`catalogue-sync fatal: ${err.message}`);
    process.exit(1);
  });
}

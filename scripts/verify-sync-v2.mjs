/**
 * Migration 0020 V2 verification — server-side catalogue sync.
 *
 * No database and no network needed. Checks three things:
 *
 *   * QUOTA BUDGET: the daily unit total is recomputed from the
 *     GitHub Actions workflow's actual cron expressions (runs/day per
 *     mode) times the fetcher's own per-sweep unit formula
 *     (sweepUnits, imported from the fetcher so the two cannot drift
 *     apart), and must stay under the 2,500 units/day ceiling —
 *     itself 25% of the ONE surviving project's 10,000/day.
 *   * SQL SHAPE (migration 0020 V2): the database holds DATA ONLY —
 *     no pg_net HTTP, no pg_cron scheduling, no key material, no
 *     sync_config; catalogue tables carry fetched_at and SELECT-only
 *     RLS for anon/authenticated; sync_log has NO client policy;
 *     server_now() exists with an explicit revoke + grant.
 *   * FETCHER SHAPE: the quota-capped discovery endpoint is never
 *     called (grep), the live sweep reads maxResults=50 per channel,
 *     keys come from the environment, and the workflow serialises
 *     runs (concurrency group, cancel-in-progress: false).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHANNELS } from './catalogue-sync/channels.mjs';
import { sweepUnits } from './catalogue-sync/sync.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sql = fs.readFileSync(
  path.join(repoRoot, 'supabase/migrations/0020_catalogue_sync.sql'),
  'utf8',
);
const fetcher = fs.readFileSync(
  path.join(repoRoot, 'scripts/catalogue-sync/sync.mjs'),
  'utf8',
);
const workflow = fs.readFileSync(
  path.join(repoRoot, '.github/workflows/catalogue-sync.yml'),
  'utf8',
);

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

// ── Quota budget from the workflow's cron expressions ────────────────
// The mode -> schedule mapping the workflow is expected to carry.
// Each expression must appear verbatim in the workflow file.
const MODE_SCHEDULES = {
  live: '2,17,32,47 * * * *',
  catalogue: '7 */6 * * *',
  maintain: '23 3 * * *',
  deep: '41 4 * * 1',
};

function fieldCount(field, rangeSize) {
  if (field === '*') return rangeSize;
  if (field.startsWith('*/')) return Math.floor(rangeSize / Number(field.slice(2)));
  return field.split(',').length;
}

/** Runs per day for the restricted cron shapes this workflow uses
 *  (dom and month must be '*'; a day-of-week list amortises weekly). */
function runsPerDay(expr) {
  const [min, hour, dom, mon, dow] = expr.trim().split(/\s+/);
  if (dom !== '*' || mon !== '*') throw new Error(`unsupported cron shape: ${expr}`);
  const perDay = fieldCount(min, 60) * fieldCount(hour, 24);
  return dow === '*' ? perDay : (perDay * fieldCount(dow, 7)) / 7;
}

const cronLines = [...workflow.matchAll(/cron:\s*'([^']+)'/g)].map((m) => m[1]);
check('workflow carries exactly 4 schedules', cronLines.length === 4, cronLines.join(' ; '));

const nChannels = CHANNELS.length;
check('registry carries 9 channels', nChannels === 9, `${nChannels} channels`);

let dailyTotal = 0;
for (const [mode, expr] of Object.entries(MODE_SCHEDULES)) {
  check(`workflow schedules ${mode}`, cronLines.includes(expr), expr);
  const runs = runsPerDay(expr);
  const units = sweepUnits(mode, nChannels);
  const perDay = runs * units;
  dailyTotal += perDay;
  console.log(
    `      ${mode}: ${runs % 1 === 0 ? runs : runs.toFixed(3)} runs/day x ${units} units = ${perDay % 1 === 0 ? perDay : perDay.toFixed(1)} units/day`,
  );
}
const CEILING = 2500;
check(
  'worst-case daily total under ceiling',
  dailyTotal < CEILING,
  `${dailyTotal.toFixed(1)} units/day < ${CEILING} (25% of one project's 10,000/day)`,
);

// ── SQL shape ────────────────────────────────────────────────────────
// Strip line comments so prose mentions (e.g. the V2 header explaining
// what was removed) cannot trip the code checks below.
const sqlCode = sql
  .split('\n')
  .map((line) => {
    const idx = line.indexOf('--');
    return idx >= 0 ? line.slice(0, idx) : line;
  })
  .join('\n');

check('SQL creates no pg_net extension', !/create extension[^;]*pg_net/.test(sqlCode));
check('SQL makes no pg_net HTTP calls', !/net\.http/.test(sqlCode));
check('SQL schedules no pg_cron jobs', !/cron\.schedule\(/.test(sqlCode));
check('SQL creates no sync_config key store', !/create table if not exists public\.sync_config/.test(sqlCode));
check('SQL contains no API key material', !/AIza[0-9A-Za-z_-]{10,}/.test(sql) && !sql.includes('PASTE_ROTATED_KEY_HERE'));
check(
  'catalogue tables carry fetched_at',
  (sqlCode.match(/fetched_at timestamptz not null default now\(\)/g) || []).length >= 2,
);
check(
  'RLS enabled on all three tables',
  ['catalogue_channels', 'catalogue_videos', 'sync_log'].every((t) =>
    sqlCode.includes(`alter table public.${t} enable row level security`),
  ),
);
check(
  'catalogue SELECT policies for anon/authenticated exist',
  sqlCode.includes('create policy catalogue_channels_select_all') &&
    sqlCode.includes('create policy catalogue_videos_select_all'),
);
check(
  'exactly two client policies exist (sync_log has none)',
  (sqlCode.match(/create policy/g) || []).length === 2,
  `${(sqlCode.match(/create policy/g) || []).length} create policy statements`,
);
check(
  'server_now() granted precisely (revoke PUBLIC, grant the two roles)',
  sqlCode.includes('create or replace function public.server_now()') &&
    sqlCode.includes('revoke execute on function public.server_now() from public') &&
    sqlCode.includes('grant execute on function public.server_now() to anon, authenticated'),
);
check('sync_log records rows_upserted', sqlCode.includes('rows_upserted integer not null default 0'));

// ── Fetcher + workflow shape ─────────────────────────────────────────
check(
  'fetcher never calls the quota-capped discovery endpoint',
  !/search/.test(fetcher),
);
check('live sweep reads maxResults=50 per channel', fetcher.includes('maxResults=50'));
check(
  'fetcher takes both keys from the environment',
  fetcher.includes('process.env.YOUTUBE_API_KEY') &&
    fetcher.includes('const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env'),
);
check('fetcher supports --dry-run', fetcher.includes('--dry-run'));
check(
  'workflow serialises runs (concurrency, no cancel)',
  /group:\s*catalogue-sync/.test(workflow) && /cancel-in-progress:\s*false/.test(workflow),
);
check(
  'workflow references the two secrets by name only',
  workflow.includes('secrets.SUPABASE_SERVICE_ROLE_KEY') &&
    workflow.includes('secrets.YOUTUBE_API_KEY') &&
    !/AIza[0-9A-Za-z_-]{10,}/.test(workflow),
);
check('workflow offers manual dispatch with a mode input', workflow.includes('workflow_dispatch') && workflow.includes('mode:'));

// The user's paste file (outside the repo) must be the same V2 and
// equally free of key material.
const pastePath = path.join(
  repoRoot,
  '..',
  'goals/haftawari-samagam-youtube-clone/files/apply-0020-catalogue-sync.sql',
);
if (fs.existsSync(pastePath)) {
  const paste = fs.readFileSync(pastePath, 'utf8');
  check(
    'paste file is V2 and key-free',
    paste.includes('V2 SUPERSEDES') && !/AIza[0-9A-Za-z_-]{10,}/.test(paste),
  );
  check(
    'paste file body matches the repo migration',
    paste.endsWith(sql.slice(sql.indexOf('-- ── §0'))),
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

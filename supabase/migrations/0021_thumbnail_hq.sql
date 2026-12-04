-- ═════════════════════════════════════════════════════════════════════
-- Migration 0021 — custom thumbnails: temporary high-quality R2 copy
-- (SW v146, user model 2026-12-04)
-- ═════════════════════════════════════════════════════════════════════
-- The permanent custom thumbnail stays exactly where it has always
-- lived: `videos.thumbnail_url`, a 640×360 q0.72 base64 data URI.
-- This migration adds the two nullable columns the TEMPORARY
-- high-quality copy needs:
--
--   thumbnail_hq_url         a presigned Cloudflare R2 GET URL for
--                            the 1280×720 q0.85 JPEG the admin's
--                            thumbnail save uploaded under
--                            hosted/thumbs/<video_id>.jpg. The URL
--                            is minted with a 3-day expiry at upload
--                            time; guests load it directly (no auth
--                            round-trip) while it lives.
--   thumbnail_hq_expires_at  when that URL stops being preferred
--                            (mint time + 3 days). At/after it, every
--                            surface falls back to the base64 copy —
--                            the R2 object is deleted by the bucket
--                            lifecycle rule on the same schedule.
--
-- Both columns are additive and nullable: every existing row reads
-- NULL (no HQ copy) and the app behaves exactly as before. No RLS
-- change — the columns ride the videos table's existing row
-- policies (public read of published rows, admin update), the same
-- policies thumbnail_url already uses. Idempotent: safe to run
-- more than once.

alter table public.videos
  add column if not exists thumbnail_hq_url text;

alter table public.videos
  add column if not exists thumbnail_hq_expires_at timestamptz;

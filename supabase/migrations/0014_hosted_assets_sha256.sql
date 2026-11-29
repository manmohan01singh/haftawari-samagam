-- Haftawari Samagam — 0014_hosted_assets_sha256.sql
-- Phase 5 resumable upload (29 Nov 2026): give hosted_assets a place
-- to keep the whole-file SHA-256 the admin client computes in its
-- pre-upload hashing pass (design §4.2).
--
-- The hash is a permanent integrity record for the asset and the
-- strong fingerprint the resume gate compares a re-picked file
-- against (far stronger than name + size + mtime: a different file
-- renamed to match cannot pass it). Like size_bytes/content_type
-- it is CLIENT-CLAIMED until verified — verify-object's
-- server-measured checks remain the hard gate for marking an asset
-- ready, and nothing server-side re-derives this hash from the
-- stored object (an Edge Function cannot re-read a 3 GiB object;
-- see the design's §4.3 for the composite-ETag path and its
-- live-proof gate).
--
-- Nullable and additive: rows uploaded before this migration keep
-- NULL, and the client writes the column best-effort, so the app
-- behaves identically before and after this migration is applied.

alter table public.hosted_assets
  add column if not exists sha256 text;

comment on column public.hosted_assets.sha256 is
  'Whole-file SHA-256 (hex) of the original, computed by the admin client in its pre-upload pass. Client-claimed until verified; NULL for assets uploaded before migration 0014.';

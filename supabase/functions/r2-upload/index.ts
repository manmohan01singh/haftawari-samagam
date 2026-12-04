// r2-upload — admin-only upload signing for Cloudflare R2.
// The browser uploads file bytes DIRECTLY to R2 with the signed URLs
// minted here; no file ever passes through this function, and no R2
// credential ever leaves the server. Actions:
//   presign-put      {key, content_type, size_bytes?} -> {url, expires_in}
//   create-multipart {key, content_type, size_bytes?} -> {upload_id}
//   sign-part        {key, upload_id, part_number}   -> {url, expires_in}
//   sign-parts       {key, upload_id, part_numbers[]} -> {urls[]}   (Phase 5:
//                     batch-sign the client's look-ahead window in one call)
//   list-parts       {key, upload_id} -> {parts[], upload_id}       (Phase 5:
//                     R2's ListParts — the resume truth source;
//                     404 UPLOAD_NOT_FOUND when the upload is gone)
//   list-uploads     {prefix} -> {uploads[]}                        (Phase 5:
//                     in-progress multipart uploads under a prefix, for
//                     orphan discovery / attach; takes a PREFIX, not a key)
//   complete         {key, upload_id, parts[], sha256?} -> {ok:true}
//                     (Phase 5: an optional client-computed whole-file
//                     SHA-256 is recorded in the audit entry)
//   abort            {key, upload_id}                -> {ok:true}
//   verify-object    {key}  -> HEAD the object in R2 and report its
//                     SERVER-measured size/type (404 when absent),
//                     then check the first 32 bytes' magic signature
//                     against the type ('ftyp' for MP4/MOV, EBML for
//                     WebM; mismatch -> 400 CONTENT_SIGNATURE_MISMATCH,
//                     unfetchable bytes -> 502, never a silent pass).
//                     The admin UI must run this before an asset may
//                     be marked 'ready' — client-claimed size/type
//                     are never trusted.
// Audit: 'complete' and a successful 'verify-object' append
// audit_logs entries (hosted.upload_completed /
// hosted.object_verified, actor = the calling admin). Audit writes
// are best-effort — a failure never changes the response.
// All object keys must live under the 'hosted/' prefix.
// Upload validation, enforced HERE (server-side), never only in UI:
//   * MIME allowlist: video/mp4, video/webm, video/quicktime.
//     Anything else — including a missing content_type — is refused
//     at signing time (400 UNSUPPORTED_MEDIA_TYPE) and again at
//     verify time against the object's stored type.
//   * Size cap: MAX_OBJECT_BYTES (8 GiB). A declared size_bytes over
//     the cap is refused at signing time (413 FILE_TOO_LARGE); the
//     HARD check is verify-object, which measures the real object.
// If R2 secrets are not configured: 503 {error:'R2_NOT_CONFIGURED'}.
//
// v4 (SW v146, 2026-12-04) — custom-thumbnail HQ copies. NOT YET
// DEPLOYED: the deploy waits on the user's parked Supabase access
// token; the v3 behaviour is what is live until then. v4 adds,
// scoped STRICTLY to keys under 'hosted/thumbs/':
//   * presign-put accepts image/jpeg (10 MiB cap) for thumbs keys;
//   * verify-object recognises the JPEG magic signature for them;
//   * presign-get {key, expires_seconds?} -> {url, expires_in,
//     expires_at} — admin-minted presigned GET for a THUMB key only,
//     expiry capped at 3 days (259200 s, the temporary-thumbnail
//     model's window). It refuses every non-thumbs key, so it can
//     never become a backdoor to the private hosted videos.
//   * delete-object {key} — admin delete of a THUMB key only.
// Hosted-video behaviour (prefixes, allowlist, caps, multipart) is
// unchanged from v3.

import { CORS_HEADERS, getCaller, json, writeAudit } from "../_shared/auth.ts";
import {
  abortMultipart,
  completeMultipart,
  createMultipart,
  deleteObject,
  getR2Config,
  headObject,
  listMultipartUploads,
  listParts,
  presignUrl,
  R2NoSuchUploadError,
} from "../_shared/s3.ts";

const PUT_EXPIRES = 3600; // 60 min for a single-shot PUT
const PART_EXPIRES = 3600; // 60 min per part URL

/** Hard cap for one hosted original: 8 GiB. */
export const MAX_OBJECT_BYTES = 8 * 1024 * 1024 * 1024;

/** The only media types a hosted original may be. */
const ALLOWED_CONTENT_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);

/** v4: the custom-thumbnail prefix + its single allowed type/cap. */
const THUMB_PREFIX = "hosted/thumbs/";
const THUMB_CONTENT_TYPE = "image/jpeg";
const THUMB_MAX_BYTES = 10 * 1024 * 1024;
/** v4: presign-get expiry cap — the temporary model's 3 days. */
const GET_EXPIRES_CAP = 259200;

function validKey(key: unknown): key is string {
  return typeof key === "string" && key.startsWith("hosted/") && !key.includes("..") && key.length <= 512;
}

/** v4: a custom-thumbnail key — under the thumbs prefix, .jpg only. */
function validThumbKey(key: unknown): key is string {
  return validKey(key) && key.startsWith(THUMB_PREFIX) && key.endsWith(".jpg");
}

/** Same guard as validKey, for the one action that names a prefix
 *  (list-uploads) instead of an object key. */
function validPrefix(prefix: unknown): prefix is string {
  return (
    typeof prefix === "string" &&
    prefix.startsWith("hosted/") &&
    !prefix.includes("..") &&
    prefix.length <= 512
  );
}

/** A part number as the sign actions accept it: integer 1..10000. */
function validPartNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 10000;
}

/** Normalize a declared content type ('Video/MP4; codecs=…' -> 'video/mp4'); '' when absent. */
function declaredContentType(body: Record<string, unknown>): string {
  const raw = body.content_type;
  if (typeof raw !== "string") return "";
  return raw.split(";")[0].trim().toLowerCase();
}

function contentTypeAllowed(body: Record<string, unknown>): boolean {
  return ALLOWED_CONTENT_TYPES.has(declaredContentType(body));
}

/** v4: presign-put's key-aware check — video types anywhere under
 *  hosted/, image/jpeg ONLY for thumbnail keys. */
function contentTypeAllowedForKey(body: Record<string, unknown>, key: string): boolean {
  if (contentTypeAllowed(body)) return true;
  return declaredContentType(body) === THUMB_CONTENT_TYPE && validThumbKey(key);
}

/** Advisory signing-time size check; the hard check is verify-object's HEAD. */
function declaredSizeTooLarge(body: Record<string, unknown>, cap: number = MAX_OBJECT_BYTES): boolean {
  const size = body.size_bytes;
  return typeof size === "number" && Number.isFinite(size) && size > cap;
}

// ── Content signature (magic bytes) ─────────────────────────────────
// HEAD metadata can claim any type; the first bytes of the file
// cannot lie as easily. MP4/MOV carry an ISO-BMFF 'ftyp' box at
// bytes 4–8; WebM starts with the EBML header 1A 45 DF A3.
function hasFtypBox(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) === "ftyp"
  );
}

function hasEbmlHeader(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
}

/** v4: JPEG SOI + marker prefix (FF D8 FF). */
function hasJpegMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/**
 * Does the object's leading bytes match its (HEAD-reported) type?
 * When R2 reports no type, any known video signature is accepted —
 * an unrecognized header is still a failure, never a silent pass.
 */
function signatureMatches(bytes: Uint8Array, actualType: string | null): boolean {
  if (actualType === "video/webm") return hasEbmlHeader(bytes);
  if (actualType === "video/mp4" || actualType === "video/quicktime") return hasFtypBox(bytes);
  if (actualType === THUMB_CONTENT_TYPE) return hasJpegMagic(bytes);
  return hasFtypBox(bytes) || hasEbmlHeader(bytes);
}

/** Audit is evidence, not a gate: a failed write must never break the response. */
async function auditQuietly(
  actorId: string,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await writeAudit(actorId, action, "r2_object", null, details);
  } catch {
    // deliberately swallowed — see comment above
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json(405, { error: "METHOD_NOT_ALLOWED" });

  const cfg = getR2Config();
  if (!cfg) return json(503, { error: "R2_NOT_CONFIGURED" });

  const caller = await getCaller(req).catch(() => null);
  if (!caller) return json(401, { error: "UNAUTHENTICATED" });
  if (caller.role !== "admin") return json(403, { error: "ADMIN_ONLY" });

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "INVALID_JSON" });
  }
  const action = body.action;
  // list-uploads is the one action that names a PREFIX, not an
  // object key, so it is answered here, before the key guard every
  // other action passes through (unchanged below).
  if (action === "list-uploads") {
    if (!validPrefix(body.prefix)) {
      return json(400, { error: "INVALID_PREFIX", detail: "prefix must start with hosted/" });
    }
    try {
      const uploads = await listMultipartUploads(cfg, body.prefix);
      return json(200, {
        uploads: uploads.map((u) => ({
          key: u.key,
          upload_id: u.uploadId,
          initiated_at: u.initiatedAt,
        })),
      });
    } catch (e) {
      return json(502, { error: "R2_ERROR", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  const key = body.key;
  if (!validKey(key)) return json(400, { error: "INVALID_KEY", detail: "key must start with hosted/" });

  try {
    switch (action) {
      case "presign-put": {
        if (!contentTypeAllowedForKey(body, key)) {
          return json(400, { error: "UNSUPPORTED_MEDIA_TYPE" });
        }
        if (declaredSizeTooLarge(body, validThumbKey(key) ? THUMB_MAX_BYTES : MAX_OBJECT_BYTES)) {
          return json(413, { error: "FILE_TOO_LARGE" });
        }
        const url = await presignUrl(cfg, "PUT", key, PUT_EXPIRES);
        return json(200, { url, expires_in: PUT_EXPIRES });
      }
      case "presign-get": {
        // v4: mint the temporary thumbnail's public read URL. Thumb
        // keys ONLY — a hosted video key is refused here even for an
        // admin, so this action can never sign private video content.
        if (!validThumbKey(key)) {
          return json(400, {
            error: "INVALID_KEY",
            detail: "presign-get is limited to hosted/thumbs/ keys",
          });
        }
        const requested =
          typeof body.expires_seconds === "number" && Number.isFinite(body.expires_seconds)
            ? Math.floor(body.expires_seconds)
            : GET_EXPIRES_CAP;
        const expires = Math.min(GET_EXPIRES_CAP, Math.max(60, requested));
        const url = await presignUrl(cfg, "GET", key, expires);
        return json(200, {
          url,
          expires_in: expires,
          expires_at: new Date(Date.now() + expires * 1000).toISOString(),
        });
      }
      case "delete-object": {
        // v4: thumbnail cleanup/replace. Thumb keys ONLY, same reason.
        if (!validThumbKey(key)) {
          return json(400, {
            error: "INVALID_KEY",
            detail: "delete-object is limited to hosted/thumbs/ keys",
          });
        }
        await deleteObject(cfg, key);
        await auditQuietly(caller.userId, "thumbnail.object_deleted", {
          action: "delete-object",
          key,
        });
        return json(200, { ok: true });
      }
      case "create-multipart": {
        if (!contentTypeAllowed(body)) return json(400, { error: "UNSUPPORTED_MEDIA_TYPE" });
        if (declaredSizeTooLarge(body)) return json(413, { error: "FILE_TOO_LARGE" });
        const uploadId = await createMultipart(cfg, key, declaredContentType(body));
        return json(200, { upload_id: uploadId });
      }
      case "verify-object": {
        // TODO(Phase 5 §4.3 — GATED, deliberately not implemented):
        // verify-object v2 would accept the client's parts manifest
        // here, recompute the S3 multipart composite ETag
        // (md5 of the concatenated binary part MD5s, + "-" + part
        // count) and compare it against the HEAD ETag (headObject
        // already surfaces it). That check may only gate 'ready'
        // AFTER the design's live test T5 proves R2 actually
        // composes ETags by the S3 formula on a real 2-part upload.
        // Until that proof exists, verification stays exactly the
        // size/type/magic checks below — do not add the composite
        // comparison on assumption.
        //
        // Hard, server-measured check: the object must actually exist
        // in R2, be within the size cap, and carry an allowed type.
        // v4: thumbnail keys use the thumb cap and must be JPEG.
        const isThumb = validThumbKey(key);
        const head = await headObject(cfg, key);
        if (!head) return json(404, { error: "OBJECT_NOT_FOUND" });
        if (head.sizeBytes > (isThumb ? THUMB_MAX_BYTES : MAX_OBJECT_BYTES)) {
          return json(413, { error: "FILE_TOO_LARGE" });
        }
        const actualType = head.contentType
          ? head.contentType.split(";")[0].trim().toLowerCase()
          : null;
        if (actualType && isThumb && actualType !== THUMB_CONTENT_TYPE) {
          return json(400, { error: "UNSUPPORTED_MEDIA_TYPE" });
        }
        if (actualType && !isThumb && !ALLOWED_CONTENT_TYPES.has(actualType)) {
          return json(400, { error: "UNSUPPORTED_MEDIA_TYPE" });
        }
        // Content signature: fetch the first 32 bytes (Range GET on a
        // short-lived presigned URL) and check the magic bytes against
        // the type. A failed fetch FAILS verification — never a pass.
        let headBytes: Uint8Array;
        try {
          const getUrl = await presignUrl(cfg, "GET", key, 60);
          const rangeRes = await fetch(getUrl, { headers: { Range: "bytes=0-31" } });
          if (!rangeRes.ok) throw new Error(`range GET returned HTTP ${rangeRes.status}`);
          headBytes = new Uint8Array(await rangeRes.arrayBuffer());
        } catch (e) {
          return json(502, {
            error: "CONTENT_SIGNATURE_CHECK_FAILED",
            detail: e instanceof Error ? e.message : String(e),
          });
        }
        if (!signatureMatches(headBytes, actualType)) {
          return json(400, { error: "CONTENT_SIGNATURE_MISMATCH" });
        }
        await auditQuietly(caller.userId, "hosted.object_verified", {
          action: "verify-object",
          key,
          size_bytes: head.sizeBytes,
          content_type: actualType,
        });
        return json(200, {
          exists: true,
          size_bytes: head.sizeBytes,
          content_type: actualType,
        });
      }
      case "sign-part": {
        const uploadId = String(body.upload_id ?? "");
        const partNumber = Number(body.part_number ?? 0);
        if (!uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
          return json(400, { error: "INVALID_PART" });
        }
        const url = await presignUrl(cfg, "PUT", key, PART_EXPIRES, {
          partNumber: String(partNumber),
          uploadId,
        });
        return json(200, { url, expires_in: PART_EXPIRES });
      }
      case "sign-parts": {
        // Batch-sign the client's look-ahead window (Phase 5 design
        // §2.1): one invocation signs up to 50 part URLs, replacing
        // one signer round trip per part (~192 for a 3 GiB file).
        const uploadId = String(body.upload_id ?? "");
        const partNumbers = body.part_numbers;
        if (
          !uploadId ||
          !Array.isArray(partNumbers) ||
          partNumbers.length === 0 ||
          partNumbers.length > 50 ||
          !partNumbers.every(validPartNumber)
        ) {
          return json(400, { error: "INVALID_PART" });
        }
        const urls = [];
        for (const partNumber of partNumbers) {
          urls.push({
            part_number: partNumber,
            url: await presignUrl(cfg, "PUT", key, PART_EXPIRES, {
              partNumber: String(partNumber),
              uploadId,
            }),
            expires_in: PART_EXPIRES,
          });
        }
        return json(200, { urls });
      }
      case "list-parts": {
        // R2 ListParts — the resume truth source (Phase 5 design
        // §1.2). A gone upload is a DISTINCT answer (404
        // UPLOAD_NOT_FOUND): it is the resume flow's "start fresh"
        // signal and must never collapse into a generic 502.
        const uploadId = String(body.upload_id ?? "");
        if (!uploadId) return json(400, { error: "INVALID_UPLOAD_ID" });
        try {
          const parts = await listParts(cfg, key, uploadId);
          return json(200, {
            parts: parts.map((p) => ({
              part_number: p.partNumber,
              etag: p.etag,
              size: p.size,
            })),
            upload_id: uploadId,
          });
        } catch (e) {
          if (e instanceof R2NoSuchUploadError) {
            return json(404, { error: "UPLOAD_NOT_FOUND" });
          }
          throw e;
        }
      }
      case "complete": {
        const uploadId = String(body.upload_id ?? "");
        const parts = body.parts as { partNumber: number; etag: string }[] | undefined;
        if (!uploadId || !Array.isArray(parts) || parts.length === 0) {
          return json(400, { error: "INVALID_PARTS" });
        }
        // Optional whole-file SHA-256 from the client's pre-pass
        // (Phase 5 design §4.2): client-claimed, recorded in the
        // audit entry as evidence alongside the parts count. A
        // malformed value is ignored, never a failure — the hard
        // checks remain verify-object's, as before.
        const sha256 =
          typeof body.sha256 === "string" && /^[0-9a-f]{64}$/.test(body.sha256)
            ? body.sha256
            : null;
        await completeMultipart(cfg, key, uploadId, parts);
        await auditQuietly(caller.userId, "hosted.upload_completed", {
          action: "complete",
          key,
          upload_id: uploadId,
          parts: parts.length,
          ...(sha256 ? { sha256 } : {}),
        });
        return json(200, { ok: true });
      }
      case "abort": {
        const uploadId = String(body.upload_id ?? "");
        if (!uploadId) return json(400, { error: "INVALID_UPLOAD_ID" });
        await abortMultipart(cfg, key, uploadId);
        return json(200, { ok: true });
      }
      default:
        return json(400, { error: "UNKNOWN_ACTION" });
    }
  } catch (e) {
    return json(502, { error: "R2_ERROR", detail: e instanceof Error ? e.message : String(e) });
  }
});

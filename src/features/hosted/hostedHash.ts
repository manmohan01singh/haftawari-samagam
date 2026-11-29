/**
 * Incremental hashing for the hosted-upload integrity story
 * (Phase 5 design §4): per-part MD5 checked against the ETag R2
 * returns, and a whole-file SHA-256 pre-pass used as the resume
 * fingerprint + the asset's stored integrity record.
 *
 * WebCrypto cannot help here: `crypto.subtle.digest` is one-shot
 * (it would need the whole 3 GiB file in memory) and it has no MD5
 * at all. These are compact, dependency-free, incremental
 * implementations of MD5 (RFC 1321) and SHA-256 (FIPS 180-4) fed
 * one slice at a time, so memory stays at one slice + a 64-byte
 * block buffer regardless of file size. Both were verified against
 * Node's crypto on the standard test vectors and on chunked feeds
 * with awkward boundaries (1 / 63 / 64 / 65-byte updates).
 *
 * Honest cost (design §4.2): pure-JS hashing runs at roughly
 * 30–300 MB/s depending on the device — a 3 GiB file takes ~10 s
 * on a desktop and can approach a minute on a low-end phone. The
 * SHA-256 pass has its own progress + cancel for exactly that
 * reason, and it runs once per file (skipped on resume when the
 * stored fingerprint already carries a hash — the re-picked file
 * is then hashed only to be COMPARED against it).
 */

export interface IncrementalHash {
  update(data: Uint8Array): void;
  digestHex(): string;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

// ── SHA-256 ─────────────────────────────────────────────────────────

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

class Sha256 implements IncrementalHash {
  private readonly state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly block = new Uint8Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private readonly w = new Uint32Array(64);

  update(data: Uint8Array): void {
    this.totalBytes += data.length;
    let offset = 0;
    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, data.length);
      this.block.set(data.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.processBlock(this.block, 0);
        this.blockLen = 0;
      }
    }
    while (offset + 64 <= data.length) {
      this.processBlock(data, offset);
      offset += 64;
    }
    if (offset < data.length) {
      this.block.set(data.subarray(offset), 0);
      this.blockLen = data.length - offset;
    }
  }

  private processBlock(bytes: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = this.state;
    for (let i = 0; i < 64; i++) {
      const s1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    const s = this.state;
    s[0] = (s[0] + a) >>> 0; s[1] = (s[1] + b) >>> 0; s[2] = (s[2] + c) >>> 0; s[3] = (s[3] + d) >>> 0;
    s[4] = (s[4] + e) >>> 0; s[5] = (s[5] + f) >>> 0; s[6] = (s[6] + g) >>> 0; s[7] = (s[7] + h) >>> 0;
  }

  digestHex(): string {
    const bitLen = this.totalBytes * 8;
    const padLen = this.blockLen < 56 ? 56 - this.blockLen : 120 - this.blockLen;
    const tail = new Uint8Array(padLen + 8);
    tail[0] = 0x80;
    const high = Math.floor(bitLen / 0x1_0000_0000);
    const low = bitLen >>> 0;
    const n = tail.length;
    tail[n - 8] = (high >>> 24) & 0xff; tail[n - 7] = (high >>> 16) & 0xff;
    tail[n - 6] = (high >>> 8) & 0xff; tail[n - 5] = high & 0xff;
    tail[n - 4] = (low >>> 24) & 0xff; tail[n - 3] = (low >>> 16) & 0xff;
    tail[n - 2] = (low >>> 8) & 0xff; tail[n - 1] = low & 0xff;
    // Padding is fed through update(), which advances the state —
    // digestHex() is therefore terminal: callers must not update()
    // afterwards (none do; a hasher is used for exactly one digest).
    this.update(tail);
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      out[i * 4] = (this.state[i] >>> 24) & 0xff;
      out[i * 4 + 1] = (this.state[i] >>> 16) & 0xff;
      out[i * 4 + 2] = (this.state[i] >>> 8) & 0xff;
      out[i * 4 + 3] = this.state[i] & 0xff;
    }
    return bytesToHex(out);
  }
}

// ── MD5 ─────────────────────────────────────────────────────────────

const MD5_S = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);

const MD5_K = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

class Md5 implements IncrementalHash {
  private readonly state = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
  private readonly block = new Uint8Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private readonly m = new Uint32Array(16);

  update(data: Uint8Array): void {
    this.totalBytes += data.length;
    let offset = 0;
    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, data.length);
      this.block.set(data.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.processBlock(this.block, 0);
        this.blockLen = 0;
      }
    }
    while (offset + 64 <= data.length) {
      this.processBlock(data, offset);
      offset += 64;
    }
    if (offset < data.length) {
      this.block.set(data.subarray(offset), 0);
      this.blockLen = data.length - offset;
    }
  }

  private processBlock(bytes: Uint8Array, offset: number): void {
    const m = this.m;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      m[i] = (bytes[j] | (bytes[j + 1] << 8) | (bytes[j + 2] << 16) | (bytes[j + 3] << 24)) >>> 0;
    }
    let [a, b, c, d] = this.state;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const tmp = d;
      d = c;
      c = b;
      b = (b + rotl32((a + f + MD5_K[i] + m[g]) >>> 0, MD5_S[i])) >>> 0;
      a = tmp;
    }
    const s = this.state;
    s[0] = (s[0] + a) >>> 0; s[1] = (s[1] + b) >>> 0; s[2] = (s[2] + c) >>> 0; s[3] = (s[3] + d) >>> 0;
  }

  digestBytes(): Uint8Array {
    const bitLen = this.totalBytes * 8;
    const padLen = this.blockLen < 56 ? 56 - this.blockLen : 120 - this.blockLen;
    const tail = new Uint8Array(padLen + 8);
    tail[0] = 0x80;
    const high = Math.floor(bitLen / 0x1_0000_0000);
    const low = bitLen >>> 0;
    const n = tail.length;
    tail[n - 8] = low & 0xff; tail[n - 7] = (low >>> 8) & 0xff;
    tail[n - 6] = (low >>> 16) & 0xff; tail[n - 5] = (low >>> 24) & 0xff;
    tail[n - 4] = high & 0xff; tail[n - 3] = (high >>> 8) & 0xff;
    tail[n - 2] = (high >>> 16) & 0xff; tail[n - 1] = (high >>> 24) & 0xff;
    this.update(tail);
    const out = new Uint8Array(16);
    for (let i = 0; i < 4; i++) {
      out[i * 4] = this.state[i] & 0xff;
      out[i * 4 + 1] = (this.state[i] >>> 8) & 0xff;
      out[i * 4 + 2] = (this.state[i] >>> 16) & 0xff;
      out[i * 4 + 3] = (this.state[i] >>> 24) & 0xff;
    }
    return out;
  }

  digestHex(): string {
    return bytesToHex(this.digestBytes());
  }
}

export function createSha256(): IncrementalHash {
  return new Sha256();
}

export function createMd5(): Md5 {
  return new Md5();
}

/** One-shot MD5 hex of an in-memory buffer (a single part slice). */
export function md5HexOfBytes(data: Uint8Array): string {
  const h = new Md5();
  h.update(data);
  return h.digestHex();
}

/**
 * Normalise an ETag header value for comparison with an MD5 hex:
 * S3/R2 ETags arrive quoted (`"abc…"`) and occasionally upper-case.
 */
export function normaliseEtag(etag: string): string {
  return etag.replace(/"/g, '').trim().toLowerCase();
}

/** Thrown by sha256HexOfFile when the caller's cancel flag trips. */
export class HashCancelledError extends Error {
  constructor() {
    super('Hashing was cancelled.');
    this.name = 'HashCancelledError';
  }
}

const HASH_CHUNK_BYTES = 16 * 1024 * 1024;

/**
 * Whole-file SHA-256 pre-pass (design §4.2): stream the file one
 * slice at a time — never `file.arrayBuffer()` on the whole file —
 * reporting progress and honouring cancellation between slices.
 */
export async function sha256HexOfFile(
  file: File,
  opts?: {
    onProgress?: (hashedBytes: number, totalBytes: number) => void;
    isCancelled?: () => boolean;
  },
): Promise<string> {
  const hash = new Sha256();
  let offset = 0;
  while (offset < file.size) {
    if (opts?.isCancelled?.()) throw new HashCancelledError();
    const slice = file.slice(offset, Math.min(file.size, offset + HASH_CHUNK_BYTES));
    const buf = new Uint8Array(await slice.arrayBuffer());
    hash.update(buf);
    offset += slice.size;
    opts?.onProgress?.(offset, file.size);
    // Yield so progress paints and a cancel tap registers between
    // slices on a slow phone (hashing is CPU-bound JS).
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (file.size === 0) opts?.onProgress?.(0, 0);
  return hash.digestHex();
}

/**
 * Streaming (constant-memory) FIPS 180-4 SHA-256 + Chunked Multipart S3 Uploader.
 * Never loads large audio files fully into browser RAM (uses File.prototype.slice).
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

class IncrementalSha256 {
  private h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private block = new Uint8Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private w = new Uint32Array(64);

  update(data: Uint8Array): void {
    this.totalBytes += data.length;
    let offset = 0;
    while (offset < data.length) {
      const take = Math.min(64 - this.blockLen, data.length - offset);
      this.block.set(data.subarray(offset, offset + take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.compress(this.block);
        this.blockLen = 0;
      }
    }
  }

  digestHex(): string {
    const bitLenHi = Math.floor((this.totalBytes * 8) / 0x100000000);
    const bitLenLo = (this.totalBytes * 8) >>> 0;

    this.block[this.blockLen++] = 0x80;
    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.compress(this.block);
      this.blockLen = 0;
    }
    this.block.fill(0, this.blockLen, 56);
    const dv = new DataView(this.block.buffer);
    dv.setUint32(56, bitLenHi, false);
    dv.setUint32(60, bitLenLo, false);
    this.compress(this.block);

    return Array.from(this.h)
      .map((n) => n.toString(16).padStart(8, '0'))
      .join('');
  }

  private compress(block: Uint8Array): void {
    const dv = new DataView(block.buffer, block.byteOffset, 64);
    const w = this.w;
    for (let i = 0; i < 16; i += 1) {
      w[i] = dv.getUint32(i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = this.h as unknown as [
      number, number, number, number, number, number, number, number,
    ];

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h[0] = (this.h[0]! + a) >>> 0;
    this.h[1] = (this.h[1]! + b) >>> 0;
    this.h[2] = (this.h[2]! + c) >>> 0;
    this.h[3] = (this.h[3]! + d) >>> 0;
    this.h[4] = (this.h[4]! + e) >>> 0;
    this.h[5] = (this.h[5]! + f) >>> 0;
    this.h[6] = (this.h[6]! + g) >>> 0;
    this.h[7] = (this.h[7]! + h) >>> 0;
  }
}

/**
 * Computes SHA-256 of any File in 2 MiB chunks without loading the full file into RAM.
 */
export async function computeStreamingFileSha256Hex(
  file: File,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  const CHUNK_SIZE = 2 * 1024 * 1024;
  const hasher = new IncrementalSha256();
  let offset = 0;

  while (offset < file.size) {
    if (signal?.aborted) {
      throw new Error('Upload cancelled by user.');
    }
    const slice = file.slice(offset, Math.min(offset + CHUNK_SIZE, file.size));
    const buf = new Uint8Array(await slice.arrayBuffer());
    hasher.update(buf);
    offset += buf.byteLength;
    onProgress?.(Math.min(100, Math.round((offset / Math.max(1, file.size)) * 100)));
  }

  return hasher.digestHex();
}

export interface MultipartPartUrl {
  partNumber: number;
  url: string;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface MultipartUploadOptions {
  file: File;
  partSizeBytes: number;
  partUrls: MultipartPartUrl[];
  completedParts: Map<number, string>;
  concurrency?: number;
  maxRetriesPerPart?: number;
  signal: AbortSignal;
  onProgress: (pct: number) => void;
}

function uploadBlobWithXhr(
  url: string,
  blob: Blob,
  signal: AbortSignal,
  onLoaded: (loaded: number) => void,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Upload cancelled by user.'));
      return;
    }

    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    signal.addEventListener('abort', onAbort, { once: true });

    xhr.open('PUT', url, true);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) onLoaded(ev.loaded);
    };
    xhr.onload = () => {
      signal.removeEventListener('abort', onAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader('ETag') ?? xhr.getResponseHeader('etag') ?? '';
        resolve(etag.replace(/^"|"$/g, '') || `"part-${Date.now()}"`);
      } else {
        reject(new Error(`Part upload failed with HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('Network error during part upload.'));
    };
    xhr.onabort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('Upload cancelled by user.'));
    };
    xhr.send(blob);
  });
}

/**
 * Uploads large audio files in bounded slices with:
 * - Strict concurrency cap (default 3 in-flight parts)
 * - Per-part exponential backoff retries
 * - Resumability via `completedParts` map (skips already-uploaded parts on retry)
 * - Real-time aggregate byte progress & AbortSignal cancellation
 */
export async function uploadMultipartFile(
  opts: MultipartUploadOptions,
): Promise<CompletedPart[]> {
  const concurrency = Math.max(1, opts.concurrency ?? 3);
  const maxRetries = Math.max(1, opts.maxRetriesPerPart ?? 3);
  const inFlightBytes = new Map<number, number>();

  const emitProgress = () => {
    let totalUploaded = 0;
    for (const part of opts.partUrls) {
      if (opts.completedParts.has(part.partNumber)) {
        const start = (part.partNumber - 1) * opts.partSizeBytes;
        const end = Math.min(start + opts.partSizeBytes, opts.file.size);
        totalUploaded += end - start;
      } else {
        totalUploaded += inFlightBytes.get(part.partNumber) ?? 0;
      }
    }
    opts.onProgress(Math.min(100, Math.round((totalUploaded / Math.max(1, opts.file.size)) * 100)));
  };

  const pending = opts.partUrls.filter((p) => !opts.completedParts.has(p.partNumber));
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < pending.length) {
      if (opts.signal.aborted) {
        throw new Error('Upload cancelled by user.');
      }
      const part = pending[nextIdx++]!;
      const start = (part.partNumber - 1) * opts.partSizeBytes;
      const end = Math.min(start + opts.partSizeBytes, opts.file.size);
      const slice = opts.file.slice(start, end);

      let attempt = 0;
      while (attempt < maxRetries) {
        attempt += 1;
        try {
          const etag = await uploadBlobWithXhr(part.url, slice, opts.signal, (loaded) => {
            inFlightBytes.set(part.partNumber, loaded);
            emitProgress();
          });
          inFlightBytes.delete(part.partNumber);
          opts.completedParts.set(part.partNumber, etag);
          emitProgress();
          break;
        } catch (err) {
          inFlightBytes.delete(part.partNumber);
          if (opts.signal.aborted || attempt >= maxRetries) {
            throw err;
          }
          const backoffMs = 500 * Math.pow(2, attempt - 1);
          await new Promise((r) => setTimeout(r, backoffMs));
        }
      }
    }
  }

  emitProgress();
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));

  return Array.from(opts.completedParts.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([partNumber, etag]) => ({ partNumber, etag }));
}

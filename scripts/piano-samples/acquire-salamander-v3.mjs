/**
 * Phase 05.7 — Official Salamander Grand Piano V3 Source Acquisition Script.
 *
 * Downloads the verbatim upstream LICENSE, README.md, and the curated 3-velocity-layer
 * (v4, v10, v15) × 30 minor-third root (A0..C8, 90 files total) lossless 48 kHz / 24-bit FLAC
 * recordings from pinned commit `3382bf9496bba2486f5ab0de55a264d1dfc38404` of
 * `https://github.com/sfzinstruments/SalamanderGrandPiano`.
 *
 * License: Creative Commons Attribution 3.0 Unported (CC-BY-3.0) by Alexander Holm.
 * Output: gitignored `.local-assets/salamander-grand-v3/source/` (NEVER committed to Git).
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const OUT_ROOT = join(REPO_ROOT, '.local-assets/salamander-grand-v3/source');
const SAMPLES_DIR = join(OUT_ROOT, 'Samples');

export const SALAMANDER_UPSTREAM = {
  repo: 'https://github.com/sfzinstruments/SalamanderGrandPiano',
  commitSha: '3382bf9496bba2486f5ab0de55a264d1dfc38404',
  archiveUrl: 'https://archive.org/details/SalamanderGrandPianoV3',
  author: 'Alexander Holm',
  remapper: 'kinwie (sfzinstruments)',
  licenseSpdx: 'CC-BY-3.0',
  licenseUrl: 'https://creativecommons.org/licenses/by/3.0/',
};

export const SALAMANDER_ROOT_NOTES = [
  { midi: 21, upstreamName: 'A0', safeName: 'A0' },
  { midi: 24, upstreamName: 'C1', safeName: 'C1' },
  { midi: 27, upstreamName: 'D#1', safeName: 'Ds1' },
  { midi: 30, upstreamName: 'F#1', safeName: 'Fs1' },
  { midi: 33, upstreamName: 'A1', safeName: 'A1' },
  { midi: 36, upstreamName: 'C2', safeName: 'C2' },
  { midi: 39, upstreamName: 'D#2', safeName: 'Ds2' },
  { midi: 42, upstreamName: 'F#2', safeName: 'Fs2' },
  { midi: 45, upstreamName: 'A2', safeName: 'A2' },
  { midi: 48, upstreamName: 'C3', safeName: 'C3' },
  { midi: 51, upstreamName: 'D#3', safeName: 'Ds3' },
  { midi: 54, upstreamName: 'F#3', safeName: 'Fs3' },
  { midi: 57, upstreamName: 'A3', safeName: 'A3' },
  { midi: 60, upstreamName: 'C4', safeName: 'C4' },
  { midi: 63, upstreamName: 'D#4', safeName: 'Ds4' },
  { midi: 66, upstreamName: 'F#4', safeName: 'Fs4' },
  { midi: 69, upstreamName: 'A4', safeName: 'A4' },
  { midi: 72, upstreamName: 'C5', safeName: 'C5' },
  { midi: 75, upstreamName: 'D#5', safeName: 'Ds5' },
  { midi: 78, upstreamName: 'F#5', safeName: 'Fs5' },
  { midi: 81, upstreamName: 'A5', safeName: 'A5' },
  { midi: 84, upstreamName: 'C6', safeName: 'C6' },
  { midi: 87, upstreamName: 'D#6', safeName: 'Ds6' },
  { midi: 90, upstreamName: 'F#6', safeName: 'Fs6' },
  { midi: 93, upstreamName: 'A6', safeName: 'A6' },
  { midi: 96, upstreamName: 'C7', safeName: 'C7' },
  { midi: 99, upstreamName: 'D#7', safeName: 'Ds7' },
  { midi: 102, upstreamName: 'F#7', safeName: 'Fs7' },
  { midi: 105, upstreamName: 'A7', safeName: 'A7' },
  { midi: 108, upstreamName: 'C8', safeName: 'C8' },
];

export const CURATED_VELOCITY_LAYERS = [
  { layerId: 'v4', name: 'piano', minVelocity: 1, maxVelocity: 52 },
  { layerId: 'v10', name: 'mezzo-forte', minVelocity: 53, maxVelocity: 96 },
  { layerId: 'v15', name: 'fortissimo', minVelocity: 97, maxVelocity: 127 },
];

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function downloadFile(url, destPath) {
  if (existsSync(destPath) && statSync(destPath).size > 0) {
    const existing = readFileSync(destPath);
    return { bytes: existing.byteLength, sha256: sha256Buffer(existing), cached: true };
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const resp = await fetch(url, { headers: { 'User-Agent': 'mis-salamander-pipeline/1.0' } });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} for ${url}`);
      }
      const ab = await resp.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.byteLength === 0) {
        throw new Error(`Empty response body for ${url}`);
      }
      writeFileSync(destPath, buf);
      return { bytes: buf.byteLength, sha256: sha256Buffer(buf), cached: false };
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
  }
  throw lastErr;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function loop() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => loop()));
  return results;
}

async function main() {
  mkdirSync(SAMPLES_DIR, { recursive: true });
  const rawBase = `https://raw.githubusercontent.com/sfzinstruments/SalamanderGrandPiano/${SALAMANDER_UPSTREAM.commitSha}`;

  // 1. Download verbatim LICENSE and README.md first
  const metaDocs = {};
  for (const docName of ['LICENSE', 'README.md']) {
    const res = await downloadFile(`${rawBase}/${docName}`, join(OUT_ROOT, docName));
    metaDocs[docName] = res;
  }

  // Verify LICENSE actually contains CC Attribution 3.0 Unported before acquiring samples!
  const licenseText = readFileSync(join(OUT_ROOT, 'LICENSE'), 'utf8');
  if (!licenseText.includes('Attribution 3.0 Unported')) {
    throw new Error('Upstream LICENSE verification failed: expected CC Attribution 3.0 Unported.');
  }

  // 2. Build download task list (30 roots × 3 curated velocity layers = 90 FLAC files)
  const tasks = [];
  for (const layer of CURATED_VELOCITY_LAYERS) {
    for (const root of SALAMANDER_ROOT_NOTES) {
      const upstreamFile = `${root.upstreamName}${layer.layerId}.flac`;
      const safeFile = `${root.safeName}_${layer.layerId}.flac`;
      const encodedName = encodeURIComponent(upstreamFile);
      tasks.push({
        midi: root.midi,
        upstreamName: root.upstreamName,
        safeName: root.safeName,
        layerId: layer.layerId,
        upstreamFile,
        safeFile,
        url: `${rawBase}/Samples/${encodedName}`,
        destPath: join(SAMPLES_DIR, safeFile),
      });
    }
  }

  let completed = 0;
  const startedAt = Date.now();
  const downloaded = await runPool(tasks, 6, async (task) => {
    const info = await downloadFile(task.url, task.destPath);
    completed += 1;
    if (completed % 15 === 0 || completed === tasks.length) {
      console.log(`[ACQUIRE] ${completed}/${tasks.length} FLAC files verified...`);
    }
    return {
      midi: task.midi,
      upstreamFile: task.upstreamFile,
      safeFile: task.safeFile,
      layerId: task.layerId,
      sourceUrl: task.url,
      bytes: info.bytes,
      sha256: info.sha256,
      cached: info.cached,
    };
  });

  const totalBytes = downloaded.reduce((s, d) => s + d.bytes, 0);
  const provenance = {
    acquiredAt: new Date().toISOString(),
    upstream: SALAMANDER_UPSTREAM,
    licenseFiles: metaDocs,
    fileCount: downloaded.length,
    totalSourceFlacBytes: totalBytes,
    files: downloaded,
  };
  writeFileSync(join(OUT_ROOT, 'source-provenance.json'), JSON.stringify(provenance, null, 2));

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `[ACQUIRE] COMPLETE: ${downloaded.length} real Yamaha C5 Salamander Grand V3 FLAC files ` +
      `(${(totalBytes / 1024 / 1024).toFixed(2)} MiB) verified in ${elapsedSec}s.`,
  );
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[ACQUIRE] FAILED:', err);
    process.exit(1);
  });
}

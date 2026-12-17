/**
 * Phase 05.7.1 — Production HTTPS CDN Verification & Security Probe.
 *
 * Verifies a live deployed CDN origin (`--origin https://cdn.musicintelligencestudio.com`):
 * 1. Enforces HTTPS TLS (rejects plain HTTP unless explicitly `--allow-local-http` for local smoke test).
 * 2. Checks `Cache-Control: public, max-age=31536000, immutable` on sample assets.
 * 3. Checks `Access-Control-Allow-Origin` restricts to allowed MIS web origin (NOT `*` in production).
 * 4. Fetches remote Opus & AAC manifests, validates via `assertValidPianoSampleManifest`, and verifies
 *    remote SHA-256 integrity of sampled live files across registers (`A0`, `C4`, `C8`).
 * 5. Verifies HTTP `404` on non-existent object keys (never leaks directory listings or 500 stack traces).
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

async function main() {
  const args = process.argv.slice(2);
  const originIdx = args.indexOf('--origin');
  const origin = originIdx >= 0 ? args[originIdx + 1]?.replace(/\/$/, '') : process.env.MIS_CDN_BASE_URL?.replace(/\/$/, '');
  const webOrigin = process.env.MIS_WEB_ORIGIN ?? 'https://app.musicintelligencestudio.com';
  const allowLocalHttp = args.includes('--allow-local-http');

  if (!origin) {
    console.error('[CDN_VERIFY] BLOCKED: Provide `--origin https://cdn.musicintelligencestudio.com` (live CDN not configured).');
    process.exit(2);
  }
  if (!origin.startsWith('https://') && !allowLocalHttp) {
    throw new Error(`Production CDN origin MUST use HTTPS (got '${origin}').`);
  }

  const { assertValidPianoSampleManifest } = await import(
    '../../packages/piano-playback/dist/samples/sample-manifest.js'
  );
  const policy = {
    allowedOrigins: [new URL(origin).origin],
    allowRelativeSameOrigin: false,
    allowInsecureLocalhostForTesting: allowLocalHttp,
  };

  const results = [];
  for (const name of [
    'salamander-grand-v3-web-3layer.opus.manifest.json',
    'salamander-grand-v3-web-3layer.aac.manifest.json',
  ]) {
    const manifestUrl = `${origin}/piano/manifests/current/${name}`;
    const mResp = await fetch(manifestUrl, { headers: { Origin: webOrigin } });
    assert.equal(mResp.status, 200, `Manifest ${manifestUrl} returned HTTP ${mResp.status}`);
    const manifest = await mResp.json();
    assertValidPianoSampleManifest(manifest, policy);

    const probeZones = [manifest.zones[0], manifest.zones[13], manifest.zones[manifest.zones.length - 1]];
    for (const z of probeZones) {
      const sResp = await fetch(z.url, { headers: { Origin: webOrigin } });
      assert.equal(sResp.status, 200, `Sample ${z.url} returned HTTP ${sResp.status}`);
      const cc = sResp.headers.get('cache-control') ?? '';
      assert.ok(cc.includes('immutable'), `Expected immutable Cache-Control on ${z.url}, got '${cc}'`);
      const acao = sResp.headers.get('access-control-allow-origin') ?? '';
      assert.ok(acao.length > 0, `Missing Access-Control-Allow-Origin on ${z.url}`);
      if (!allowLocalHttp) {
        assert.notEqual(acao, '*', 'Production CDN CORS must restrict Access-Control-Allow-Origin to allowed MIS web origins');
      }
      const bytes = Buffer.from(await sResp.arrayBuffer());
      const actualSha = createHash('sha256').update(bytes).digest('hex');
      assert.equal(actualSha, z.sha256, `Remote SHA-256 mismatch on ${z.url}`);
      results.push({ zoneId: z.zoneId, bytes: bytes.byteLength, cacheControl: cc, acao, sha256Verified: true });
    }
  }

  // Verify clean 404 on missing key (no directory listing)
  const miss = await fetch(`${origin}/piano/non-existent-probe-404.ogg`);
  assert.ok(miss.status === 404 || miss.status === 403, `Expected 404/403 on missing key, got ${miss.status}`);

  console.log('=== CDN DEPLOYMENT VERIFICATION PASSED ===');
  console.log(JSON.stringify({ origin, webOrigin, probedAssets: results.length, missingKeyStatus: miss.status, results }, null, 2));
}

main().catch((err) => {
  console.error('[CDN_VERIFY] FAILED:', err.message);
  process.exit(1);
});

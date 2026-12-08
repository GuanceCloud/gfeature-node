import { makeProvider } from './metrics-fixture.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GFeatureProvider, Mode, SnapshotSource, type GFeatureConfig } from '../src/index.js';
import type { JsonObject } from '../src/types.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

test('Backend checksum is required for network and disk cache delivery', async (t) => {
  const payload = await readFile(new URL('testdata/snapshot-integrity/backend-checksum.json', new URL('../../', import.meta.url)), 'utf8');
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-backend-checksum-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  let reply = payload;
  let status = 200;
  const documentTag = '"snapshot-5-server_snapshot"';
  let responseTag = 'W/' + documentTag;
  const config: GFeatureConfig = {
    endpoint: 'https://flags.example.test', project: 'ws1', environment: 'prod', cacheDir,
    disableSse: true, refreshIntervalMs: 3_600_000, retryInitialMs: 3_600_000, retryMaxMs: 3_600_000,
    maxStaleMs: 3650 * 24 * 60 * 60 * 1_000, telemetry: {}, logger,
    transport: { fetch: async (_url: string, init: RequestInit) => {
      if (status === 304) assert.equal(new Headers(init.headers).get('if-none-match'), documentTag);
      return new Response(status === 304 ? null : reply, { status, headers: { ETag: responseTag } });
    } },
  };

  const live = makeProvider(config);
  try {
    await live.initialize({});
    assert.equal((await live.resolveStringEvaluation('layout', 'fallback', {}, logger)).value, '紧凑');

    status = 304;
    await live.refresh();
    responseTag = 'W/"snapshot-5-client_eval"';
    await assert.rejects(live.refresh(), /ETag|matching conditional request/);
    status = 200;
    await assert.rejects(live.refresh(), /ETag/);
    responseTag = 'W/' + documentTag;

    const { integrity, ...bare } = JSON.parse(payload) as JsonObject;
    const metadata = integrity as JsonObject;
    const invalid = [
      bare,
      { ...bare, integrity: null },
      { ...bare, integrity: { ...metadata, algorithm: 'sha512' } },
      { ...bare, integrity: { ...metadata, canonicalization: 'jcs' } },
      { ...bare, integrity: { ...metadata, checksum: 'A'.repeat(64) } },
      { ...bare, integrity: { ...metadata, signature: '' } },
      { ...bare, revision: 6, integrity },
    ];
    for (const [index, candidate] of invalid.entries()) {
      reply = JSON.stringify(candidate);
      await assert.rejects(live.refresh());
      assert.equal(live.diagnostics().revision, 5);

      const emptyCache = await mkdtemp(join(cacheDir, `invalid-${index}-`));
      const network = makeProvider({ ...config, cacheDir: emptyCache });
      try { await assert.rejects(network.initialize({})); }
      finally { await network.onClose(); }

      await writeFile(join(emptyCache, 'ws1-prod.json'), reply);
      const cached = makeProvider({ project: 'ws1', environment: 'prod', cacheDir: emptyCache, logger });
      try { await assert.rejects(cached.initialize({})); }
      finally { await cached.onClose(); }
    }
  } finally {
    await live.onClose();
  }

  status = 503;
  const cached = makeProvider(config);
  try {
    await cached.initialize({});
    assert.equal(cached.diagnostics().snapshotSource, SnapshotSource.Cache);
    assert.equal(cached.diagnostics().revision, 5);
    assert.equal((await cached.resolveStringEvaluation('layout', 'fallback', {}, logger)).value, '紧凑');
  } finally {
    await cached.onClose();
  }

  reply = payload;
  status = 200;
  assert.throws(() => makeProvider({ ...config, requireSignedSnapshots: true }), /signing is disabled/);
});

for (const project of ['', 'checkout']) {
  test(`DataWay snapshot and offline cache with project ${JSON.stringify(project)}`, async (t) => {
    const raw = await readFile(new URL('testdata/snapshot-integrity/backend-checksum.json', new URL('../../', import.meta.url)), 'utf8');
    const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-optional-project-'));
    t.after(() => rm(cacheDir, { recursive: true, force: true }));
    let status = 200;
    let requested: URL | undefined;
    const config = {
      endpoint: 'https://site.invalid', clientToken: 'tok', project, environment: 'prod', cacheDir,
      refreshIntervalMs: 3_600_000, disableSse: true, logger,
      transport: { async fetch(url: string) {
        requested = new URL(url);
        return new Response(raw, { status });
      } },
    };
    const provider = makeProvider(config);
    await provider.initialize({});
    assert.equal(requested?.searchParams.get('project'), project || null);
    assert.equal(requested?.searchParams.get('environment'), 'prod');
    assert.equal((await provider.resolveStringEvaluation('layout', '?', {}, logger)).value, '紧凑');
    await provider.onClose();
    for (const override of [{ clientToken: '', project: 'other' }, { environment: 'wrong' }]) {
      const other = makeProvider({ ...config, ...override });
      try { await assert.rejects(other.initialize({}), /scope/); }
      finally { await other.onClose(); }
    }
    status = 503;
    const restored = makeProvider(config);
    t.after(() => restored.onClose());
    await restored.initialize({});
    assert.equal(restored.diagnostics().snapshotSource, SnapshotSource.Cache);
    assert.equal(restored.diagnostics().revision, 5);
    for (const override of [{ endpoint: 'https://elsewhere.invalid' }, { clientToken: 'other' }]) {
      const other = makeProvider({ ...config, ...override });
      try { await assert.rejects(other.initialize({}), /503/); }
      finally { await other.onClose(); }
    }
    status = 403;
    await assert.rejects(restored.refresh(), /403/);
    status = 503;
    const denied = makeProvider(config);
    try { await assert.rejects(denied.initialize({}), /503/); }
    finally { await denied.onClose(); }
  });
}

test('DataWay OFREP sends project only when provided and evaluates ordinary responses', async () => {
  for (const project of [undefined, 'shopping']) {
    const paths: string[] = [];
    const config = {
      endpoint: 'https://site.invalid', clientToken: 'tok', environment: 'prod',
      ...(project ? { project } : {}), mode: Mode.RemoteOfrep, disableSse: true,
      refreshIntervalMs: 3_600_000, logger,
      transport: { async fetch(url: string) {
        const request = new URL(url);
        assert.equal(request.searchParams.get('project'), project ?? null);
        assert.equal(request.searchParams.get('environment'), 'prod');
        paths.push(request.pathname);
        if (request.pathname.endsWith('/healthz')) return new Response();
        const flag = { key: 'checkout', value: true, variant: 'on', reason: 'TARGETING_MATCH' };
        return Response.json(flag);
      } },
    };
    const provider = makeProvider(config);
    try {
      const ctx = { targetingKey: 'pro' };
      await provider.initialize(ctx);
      const result = await provider.resolveBooleanEvaluation('checkout', false, ctx, logger);
      assert.equal(result.value, true);
      assert.equal(result.variant, 'on');
      assert.deepEqual(paths, ['/v1/gfeature/healthz', '/v1/gfeature/ofrep/v1/evaluate/flags/checkout']);
    } finally { await provider.onClose(); }
  }
});

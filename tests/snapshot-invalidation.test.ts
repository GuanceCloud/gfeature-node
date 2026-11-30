import assert from 'node:assert/strict';
import { promises as filesystem } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { GFeatureProvider, sealSnapshot } from '../src/index.js';
import { loadCache, persistInvalidation, readCacheState } from '../src/cache.js';
import { resolveProviderConfig, type GFeatureConfig } from '../src/config.js';
import { SnapshotRuntime } from '../src/runtime.js';
import { consumeSse } from '../src/sse.js';
import { Telemetry } from '../src/telemetry.js';
import type { JsonObject } from '../src/types.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function endpoint(testContext: TestContext) {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', new URL('../../', import.meta.url)), 'utf8')) as JsonObject;
  const seed = vectors.snapshot as JsonObject;
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-invalidation-'));
  testContext.after(() => rm(cacheDir, { recursive: true, force: true }));
  let reply = { status: 200, body: {} as JsonObject };
  let conditional: string | null = null;
  const config: GFeatureConfig = {
    endpoint: 'https://center.example',
    apiKey: 'test-token',
    project: seed.project as string,
    environment: seed.environment as string,
    cacheDir,
    disableSse: true,
    refreshIntervalMs: 3_600_000,
    telemetry: { disabled: true },
    logger,
    transport: {
      async fetch(url, init) {
        assert.ok(url.endsWith('/snapshot'));
        conditional = new Headers(init.headers).get('if-none-match');
        return Response.json(reply.body, { status: reply.status });
      },
    },
  };
  const fixture = {
    config,
    get conditional() { return conditional; },
    snapshot(revision: number) {
      const signed = sealSnapshot({ ...seed, revision, etag: `"snapshot-${revision}"` });
      reply = { status: 200, body: signed };
    },
    reply(status: number, body: JsonObject) { reply = { status, body }; },
  };
  fixture.snapshot(1);
  return fixture;
}

for (const [status, code] of [[401, 'UNAUTHENTICATED'], [403, 'FORBIDDEN']] as const) {
  test(`auth failure ${status} invalidates the running and restarted provider cache`, async (t) => {
    const fixture = await endpoint(t);
    const live = new GFeatureProvider(fixture.config);
    await live.initialize({});
    try {
      assert.equal((await live.resolveNumberEvaluation('disabled', 99, {}, logger)).value, 0);
      fixture.reply(429, {});
      await assert.rejects(live.refresh(), /429/);
      assert.equal((await live.resolveNumberEvaluation('disabled', 99, {}, logger)).value, 0);

      fixture.reply(status, { errorCode: code });
      await assert.rejects(live.refresh(), new RegExp(String(status)));
      assert.equal((await live.resolveNumberEvaluation('disabled', 99, {}, logger)).errorCode, 'PROVIDER_NOT_READY');
      const scoped = resolveProviderConfig(fixture.config);
      assert.equal(await loadCache(scoped, scoped.trustedSigningKeys), undefined);

      fixture.reply(503, {});
      const offline = new GFeatureProvider(fixture.config);
      try { await assert.rejects(offline.initialize({}), /503/); }
      finally { await offline.onClose(); }

      fixture.snapshot(1);
      await live.refresh();
      assert.equal(fixture.conditional, null);
      assert.equal((await live.resolveNumberEvaluation('disabled', 99, {}, logger)).value, 0);
    } finally { await live.onClose(); }
  });
}

test('published empty revision prevents old snapshots from restarting the provider', async (t) => {
  const fixture = await endpoint(t);
  const live = new GFeatureProvider(fixture.config);
  await live.initialize({});
  try {
    fixture.reply(404, { errorCode: 'VIEW_EMPTY', metadata: { revision: 2 } });
    await live.refresh();
    assert.equal(live.diagnostics().revision, 2);
    assert.equal((await live.resolveNumberEvaluation('disabled', 99, {}, logger)).errorCode, 'FLAG_NOT_FOUND');
    const scoped = resolveProviderConfig(fixture.config);
    assert.equal(await loadCache(scoped, scoped.trustedSigningKeys), undefined);
  } finally { await live.onClose(); }

  const restarted = new GFeatureProvider(fixture.config);
  try {
    fixture.snapshot(2);
    await assert.rejects(restarted.initialize({}), /empty-view revision 2/);
    fixture.reply(404, { errorCode: 'VIEW_EMPTY', metadata: { revision: 2 } });
    await restarted.initialize({});
    fixture.snapshot(3);
    await restarted.refresh();
    assert.equal(fixture.conditional, null);
    assert.equal((await restarted.resolveNumberEvaluation('disabled', 99, {}, logger)).value, 0);
  } finally { await restarted.onClose(); }
});

test('SSE authorization failure invalidates the current snapshot', async (t) => {
  const fixture = await endpoint(t);
  const snapshotTransport = fixture.config.transport!;
  const scoped = resolveProviderConfig({
    ...fixture.config,
    transport: {
      fetch: (url, init) => url.endsWith('/events')
        ? Promise.resolve(Response.json({ errorCode: 'FORBIDDEN' }, { status: 403 }))
        : snapshotTransport.fetch(url, init),
    },
  });
  const runtime = new SnapshotRuntime(scoped, new Telemetry(scoped), {
    stale() {}, ready() {}, changed() {}, error() {},
  });
  await runtime.initialize();
  try {
    await assert.rejects(consumeSse(runtime, new AbortController().signal), /403/);
    assert.equal((await runtime.evaluate('disabled', 99, {})).errorCode, 'PROVIDER_NOT_READY');
    assert.equal(await loadCache(scoped, scoped.trustedSigningKeys), undefined);
  } finally { await runtime.shutdown(); }
});

test('in-flight snapshot cannot enter a cache generation invalidated by another provider', async (t) => {
  const fixture = await endpoint(t);
  const scoped = resolveProviderConfig(fixture.config);
  const transport = fixture.config.transport!;
  const fetch = transport.fetch;
  const provider = new GFeatureProvider(fixture.config);
  await provider.initialize({});
  try {
    fixture.snapshot(2);
    transport.fetch = async (url, init) => {
      const response = await fetch(url, init);
      await persistInvalidation(scoped, await readCacheState(scoped), 0);
      return response;
    };
    await assert.rejects(provider.refresh(), /superseded/);
    assert.equal((await provider.resolveNumberEvaluation('disabled', 99, {}, logger)).errorCode, 'PROVIDER_NOT_READY');
    assert.equal(await loadCache(scoped, scoped.trustedSigningKeys), undefined);
  } finally { await provider.onClose(); }
});

test('evaluation sees shared cache invalidation before another refresh', async (t) => {
  const fixture = await endpoint(t);
  const scoped = resolveProviderConfig(fixture.config);
  const provider = new GFeatureProvider(fixture.config);
  await provider.initialize({});
  try {
    await persistInvalidation(scoped, await readCacheState(scoped), 0);
    assert.equal((await provider.resolveNumberEvaluation('disabled', 99, {}, logger)).errorCode, 'PROVIDER_NOT_READY');
  } finally { await provider.onClose(); }
});

test('late SSE denial cannot clear a more recent authoritative response', async (t) => {
  const fixture = await endpoint(t);
  const config = resolveProviderConfig(fixture.config);
  const runtime = new SnapshotRuntime(config, new Telemetry(config), {
    stale() {}, ready() {}, changed() {}, error() {},
  });
  await runtime.initialize();
  try {
    const handshake = runtime.cacheStateForStream();
    fixture.config.transport!.fetch = async () => new Response(null, { status: 304 });
    await runtime.refresh();
    await runtime.rejectStreamAuthorization(handshake, 403);
    assert.equal((await runtime.evaluate('disabled', 99, {})).value, 0);
  } finally { await runtime.shutdown(); }
});

for (const status of [403, 404]) {
  test(`unusable HTTP ${status} body is still an invalidation`, async (t) => {
    const fixture = await endpoint(t);
    const provider = new GFeatureProvider(fixture.config);
    await provider.initialize({});
    try {
      fixture.config.transport!.fetch = async () => new Response(
        new ReadableStream({ start(controller) { controller.error(new Error('broken body')); } }),
        { status },
      );
      await assert.rejects(provider.refresh(), new RegExp(String(status)));
      assert.equal((await provider.resolveNumberEvaluation('disabled', 99, {}, logger)).errorCode, 'PROVIDER_NOT_READY');
    } finally { await provider.onClose(); }
  });
}

test('failed empty marker write still prevents rollback in memory', async (t) => {
  const fixture = await endpoint(t);
  const provider = new GFeatureProvider(fixture.config);
  await provider.initialize({});
  try {
    fixture.reply(404, { errorCode: 'VIEW_EMPTY', metadata: { revision: 2 } });
    const failWrite = t.mock.method(filesystem, 'rename', async () => { throw new Error('cache cannot be written'); });
    syncBuiltinESMExports();
    try { await assert.rejects(provider.refresh(), /cannot be written/); }
    finally { failWrite.mock.restore(); syncBuiltinESMExports(); }
    fixture.snapshot(2);
    await assert.rejects(provider.refresh(), /empty-view revision 2/);
    assert.equal((await provider.resolveNumberEvaluation('disabled', 99, {}, logger)).errorCode, 'PROVIDER_NOT_READY');
  } finally { await provider.onClose(); }
});

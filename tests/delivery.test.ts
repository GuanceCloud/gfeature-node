import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProviderEvents, type EventDetails } from '@openfeature/server-sdk';
import { GFeatureProvider, ProviderState, SnapshotSource } from '../src/index.js';
import type { SnapshotRuntime } from '../src/runtime.js';
import { consumeSse } from '../src/sse.js';
import type { JsonObject } from '../src/types.js';

const ROOT = new URL('../../', import.meta.url);

test('rejected SSE handshakes cancel response bodies', async () => {
  for (const candidate of [
    { status: 503, contentType: 'text/event-stream', error: /HTTP 503/ },
    { status: 200, contentType: 'application/json', error: /invalid content type/ },
  ]) {
    let canceled = false;
    let released = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { canceled = true; } });
    const runtime = {
      config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'test', maxSseEventBytes: 1_024 },
      transport: { stream: async () => ({
        response: new Response(body, { status: candidate.status, headers: { 'content-type': candidate.contentType } }),
        release() { released = true; },
      }) },
      currentSnapshot: () => undefined,
      setSseConnected() {},
      recordSseEvent() {},
      logger: { warn() {} },
    } as unknown as SnapshotRuntime;
    await assert.rejects(consumeSse(runtime, new AbortController().signal), candidate.error);
    assert.equal(canceled, true);
    assert.equal(released, true);
  }
});

test('SSE abort cancels a pending reader without awaiting source cleanup', async () => {
  let canceled = false;
  let connected!: () => void;
  const ready = new Promise<void>((resolve) => { connected = resolve; });
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true;
      return new Promise<void>(() => undefined);
    },
  });
  const runtime = {
    config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'test', maxSseEventBytes: 1_024 },
    transport: { stream: async () => ({ response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }), release() {} }) },
    currentSnapshot: () => undefined,
    setSseConnected(value: boolean) { if (value) connected(); },
    recordSseEvent() {},
    logger: { warn() {} },
  } as unknown as SnapshotRuntime;
  const controller = new AbortController();
  const consuming = consumeSse(runtime, controller.signal);
  await ready;
  controller.abort(new Error('stop SSE'));
  await assert.rejects(within(consuming), /SSE stream closed/);
  assert.equal(canceled, true);
});

test('SSE error cleanup is interrupted by a later shutdown abort', async () => {
  let canceled = false;
  let released = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true;
      return new Promise<void>(() => undefined);
    },
  });
  const runtime = {
    config: {
      endpoint: 'https://flags.example.test', project: 'demo', environment: 'test',
      maxSseEventBytes: 1_024, timeoutMs: 60_000,
    },
    transport: { stream: async () => ({
      response: new Response(body, { status: 503, headers: { 'content-type': 'text/event-stream' } }),
      release() { released = true; },
    }) },
    currentSnapshot: () => undefined,
    setSseConnected() {},
    recordSseEvent() {},
    logger: { warn() {} },
  } as unknown as SnapshotRuntime;
  const controller = new AbortController();
  const consuming = consumeSse(runtime, controller.signal);
  await until(() => canceled);
  controller.abort(new Error('shutdown'));
  await assert.rejects(within(consuming), /HTTP 503/);
  assert.equal(released, true);
});

test('SSE event limit counts empty data lines', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data:\n'.repeat(1_025)));
      controller.close();
    },
  });
  const runtime = {
    config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'test', maxSseEventBytes: 1_024 },
    transport: { stream: async () => ({ response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), release() {} }) },
    currentSnapshot: () => undefined,
    setSseConnected() {},
    recordSseEvent() {},
    logger: { warn() {} },
  } as unknown as SnapshotRuntime;
  await assert.rejects(consumeSse(runtime, new AbortController().signal), /SSE event exceeds/);
});

test('SSE line limit applies to one-byte network chunks', async () => {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ <= 1_024) controller.enqueue(Uint8Array.of(0x61));
      else controller.close();
    },
  });
  const runtime = {
    config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'test', maxSseEventBytes: 1_024 },
    transport: { stream: async () => ({ response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), release() {} }) },
    currentSnapshot: () => undefined,
    setSseConnected() {},
    recordSseEvent() {},
    logger: { warn() {} },
  } as unknown as SnapshotRuntime;
  await assert.rejects(consumeSse(runtime, new AbortController().signal), /SSE line exceeds/);
});

test('one network chunk may contain many bounded SSE events', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: ok\n\n'.repeat(300)));
      controller.close();
    },
  });
  const runtime = {
    config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'test', maxSseEventBytes: 1_024 },
    transport: { stream: async () => ({ response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), release() {} }) },
    currentSnapshot: () => undefined,
    setSseConnected() {},
    recordSseEvent() {},
    logger: { warn() {} },
  } as unknown as SnapshotRuntime;
  await assert.rejects(consumeSse(runtime, new AbortController().signal), /^Error: SSE stream closed$/);
});

test('malformed SSE revision types never trigger refresh', async () => {
  let refreshes = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: {"revision":"2"}\n\n'));
      controller.close();
    },
  });
  const runtime = {
    config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'test', maxSseEventBytes: 1_024 },
    transport: { stream: async () => ({ response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), release() {} }) },
    currentSnapshot: () => undefined,
    setSseConnected() {},
    recordSseEvent() {},
    refresh: async () => { refreshes++; },
    logger: { warn() {} },
  } as unknown as SnapshotRuntime;
  await assert.rejects(consumeSse(runtime, new AbortController().signal), /SSE stream closed/);
  assert.equal(refreshes, 0);
});

test('SSE refreshes snapshots and cache preserves stale fallback', async () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const base = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  let current = revision(base.snapshot as JsonObject, 1, 'snapshot-1', 1);
  let requests = 0;
  let lastEventId = '';
  const server = createServer((request, response) => {
    if (request.url?.endsWith('/snapshot')) {
      requests++;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(current));
      return;
    }
    if (request.url?.endsWith('/events')) {
      lastEventId ||= String(request.headers['last-event-id'] ?? '');
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (String(request.headers['last-event-id'] ?? '') !== '2') {
        current = revision(base.snapshot as JsonObject, 2, 'snapshot-2', 2);
        delete (current.flags as JsonObject).rollout;
        response.write('id: 2\nevent: snapshot\ndata: {"revision":2,"etag":"snapshot-2"}\n\n');
      }
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-'));
  const provider = new GFeatureProvider({
    endpoint: `http://127.0.0.1:${address.port}`,
    project: 'conformance',
    environment: 'test',
    cacheDir,
    refreshIntervalMs: 3_600_000,
    timeoutMs: 1_000,
    retryInitialMs: 20,
    retryMaxMs: 100,
    jitterRatio: 0,
    logger,
    telemetry: { disabled: true },
  });
  const changed: EventDetails[] = [];
  const stale: EventDetails[] = [];
  provider.events.addHandler(ProviderEvents.ConfigurationChanged, (details) => { if (details) changed.push(details); });
  provider.events.addHandler(ProviderEvents.Stale, (details) => { if (details) stale.push(details); });
  try {
    await provider.initialize({});
    await until(() => provider.diagnostics().revision === 2);
    assert.equal(lastEventId, '1');
    assert(requests >= 2);
    assert.deepEqual(changed[0]?.flagsChanged, ['disabled', 'rollout']);
    assert.equal((await provider.resolveNumberEvaluation('disabled', 99, {}, logger)).value, 2);
    current = revision(base.snapshot as JsonObject, 2, 'changed-etag', 3);
    await assert.rejects(provider.refresh(), /immutable content/);
    assert.equal(provider.diagnostics().state, ProviderState.Stale);
    assert.match(stale[0]?.message ?? '', /immutable content/);
  } finally {
    await provider.onClose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const config = {
    endpoint: `http://127.0.0.1:${address.port}`, disableSse: true,
    project: 'conformance', environment: 'test', cacheDir, telemetry: { disabled: true },
    transport: { async fetch() { throw new Error('offline'); } },
  };
  const cached = new GFeatureProvider(config);
  const other = new GFeatureProvider({ ...config, endpoint: 'https://other.example.test' });
  const otherKey = new GFeatureProvider({ ...config, apiKey: 'different' });
  try {
    await cached.initialize({});
    assert.equal(cached.diagnostics().state, ProviderState.Stale);
    assert.equal(cached.diagnostics().snapshotSource, SnapshotSource.Cache);
    const removed = await cached.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3' }, logger);
    assert.deepEqual([removed.value, removed.variant, removed.reason, removed.errorCode], [false, undefined, 'ERROR', 'FLAG_NOT_FOUND']);
    await assert.rejects(other.initialize({}), /offline/);
    await assert.rejects(otherKey.initialize({}), /offline/);
  } finally {
    await Promise.all([cached.onClose(), other.onClose(), otherKey.onClose()]);
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('future cache timestamps fail closed instead of extending stale use', async () => {
  const base = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-future-'));
  const cachePath = join(cacheDir, 'conformance-test.json');
  await writeFile(cachePath, JSON.stringify(base.snapshot));
  const future = new Date(Date.now() + 60_000);
  await utimes(cachePath, future, future);
  const provider = new GFeatureProvider({ project: 'conformance', environment: 'test', cacheDir, telemetry: { disabled: true } });
  try {
    await provider.initialize({});
    const result = await provider.resolveNumberEvaluation('disabled', 99, {}, { debug() {}, info() {}, warn() {}, error() {} });
    assert.equal(result.value, 99);
    assert.equal(result.errorCode, 'GENERAL');
  } finally {
    await provider.onClose();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('snapshot generated time prevents a fresh cache mtime from extending stale use', async () => {
  const base = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const cached = structuredClone(base.snapshot as JsonObject);
  cached.generatedAt = new Date(Date.now() - 60_000).toISOString();
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-generated-'));
  await writeFile(join(cacheDir, 'conformance-test.json'), JSON.stringify(cached));
  const provider = new GFeatureProvider({
    project: 'conformance', environment: 'test', cacheDir, maxStaleMs: 1_000, telemetry: { disabled: true },
  });
  try {
    await provider.initialize({});
    const result = await provider.resolveNumberEvaluation('disabled', 99, {}, { debug() {}, info() {}, warn() {}, error() {} });
    assert.equal(result.value, 99);
    assert.equal(result.errorCode, 'GENERAL');
  } finally {
    await provider.onClose();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('cache loaded during a trust update is verified against the new keys before install', async () => {
  const vector = JSON.parse(await readFile(new URL('testdata/integrity-v1/vector.json', ROOT), 'utf8')) as JsonObject;
  const signed = structuredClone(vector.snapshot as JsonObject);
  signed.integrity = {
    algorithm: 'sha256', canonicalization: 'JCS', checksum: String(vector.expectedChecksum),
    keyId: String(vector.keyId), signatureAlgorithm: 'ed25519', signature: String(vector.expectedSignature),
  };
  const seed = Buffer.from(String(vector.seedBase64), 'base64');
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8',
  });
  const oldKey = createPublicKey(privateKey);
  const nextKey = generateKeyPairSync('ed25519').publicKey;
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-trust-'));
  await writeFile(join(cacheDir, 'integrity-test.json'), JSON.stringify(signed));
  const provider = new GFeatureProvider({
    project: 'integrity', environment: 'test', cacheDir, requireSignedSnapshots: true,
    trustedSigningKeys: { [String(vector.keyId)]: oldKey },
    logger: { debug() {}, info() {}, warn() {}, error() {} }, telemetry: { disabled: true },
  });
  try {
    const initializing = provider.initialize({});
    provider.updateTrustedSigningKeys({ next: nextKey });
    await assert.rejects(initializing, /no valid snapshot/);
    assert.equal(provider.diagnostics().revision, 0);
  } finally {
    await provider.onClose();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

function revision(source: JsonObject, value: number, etag: string, flagValue: number): JsonObject {
  const result = structuredClone(source);
  result.revision = value;
  result.etag = etag;
  const disabled = ((result.flags as JsonObject).disabled as JsonObject);
  disabled.offVariant = 'one';
  (disabled.variants as JsonObject).one = flagValue;
  return result;
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert(condition());
}

async function within<T>(promise: Promise<T>, duration = 1_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('operation timed out')), duration); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

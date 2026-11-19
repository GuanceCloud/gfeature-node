import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { OpenFeature, ProviderStatus as OpenFeatureProviderStatus } from '@openfeature/server-sdk';
import { metrics, trace, type MeterProvider, type TracerProvider } from '@opentelemetry/api';
import { GFeatureProvider, Mode, ProviderState, resolveConfig } from '../src/index.js';
import { contextObject } from '../src/ofrep.js';
import type { JsonObject, TrackingEvent } from '../src/types.js';

const ROOT = new URL('../../', import.meta.url);
const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function snapshot(): Promise<JsonObject> {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  return structuredClone(vectors.snapshot as JsonObject);
}

test('provider resolves every Node.js OpenFeature type', async () => {
  const source = await snapshot();
  const flags = source.flags as JsonObject;
  flags.text = { key: 'text', type: 'string', enabled: true, offVariant: 'value', variants: { value: 'hello' } };
  flags.object = { key: 'object', type: 'object', enabled: true, offVariant: 'value', variants: { value: { answer: 42 } } };
  const provider = new GFeatureProvider({ project: 'conformance', environment: 'test', initialSnapshot: source, telemetry: { disabled: true } });
  assert.equal((await provider.resolveBooleanEvaluation('rollout', false, {}, logger)).errorCode, 'PROVIDER_NOT_READY');
  await provider.initialize({});
  assert.equal((await provider.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3' }, logger)).value, true);
  assert.equal((await provider.resolveStringEvaluation('text', 'fallback', {}, logger)).value, 'hello');
  assert.equal((await provider.resolveNumberEvaluation('disabled', 99, {}, logger)).value, 0);
  assert.equal((await provider.resolveNumberEvaluation('disabled', Number.MAX_SAFE_INTEGER + 1, {}, logger)).value, 0);
  assert.deepEqual((await provider.resolveObjectEvaluation('object', {}, {}, logger)).value, { answer: 42 });
  assert.equal(provider.diagnostics().state, ProviderState.Ready);
  await provider.onClose();
  assert.equal(provider.diagnostics().state, ProviderState.NotReady);
  assert.equal((await provider.resolveBooleanEvaluation('rollout', false, {}, logger)).errorCode, 'PROVIDER_NOT_READY');
  await assert.rejects(provider.refresh(), /shut down/);
  await assert.rejects(provider.checkHealth(), /shut down/);
  assert.throws(() => provider.updateTrustedSigningKeys({}), /shut down/);
  provider.track('closed', {}, {});
  assert.equal(provider.diagnostics().lastErrorOperation, 'track');
});

test('provider works through the OpenFeature API', async () => {
  const provider = new GFeatureProvider({ project: 'conformance', environment: 'test', initialSnapshot: await snapshot(), telemetry: { disabled: true } });
  await OpenFeature.setProviderAndWait('gfeature-node-test', provider);
  try {
    const client = OpenFeature.getClient('gfeature-node-test');
    assert.equal(await client.getBooleanValue('rollout', false, { targetingKey: 'user-3' }), true);
  } finally {
    await OpenFeature.close();
  }
});

test('non-interoperable context numbers return INVALID_CONTEXT', async () => {
  const provider = new GFeatureProvider({ project: 'conformance', environment: 'test', initialSnapshot: await snapshot(), telemetry: { disabled: true } });
  await provider.initialize({});
  try {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const details = await provider.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3', value }, logger);
      assert.equal(details.value, false);
      assert.equal(details.errorCode, 'INVALID_CONTEXT');
    }
    const circular: Record<string, unknown> = { targetingKey: 'user-3' };
    circular.self = circular;
    const circularDetails = await provider.resolveBooleanEvaluation('rollout', false, circular as never, logger);
    assert.equal(circularDetails.errorCode, 'INVALID_CONTEXT');
    const unicodeDetails = await provider.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3', value: '\uD800' }, logger);
    assert.equal(unicodeDetails.errorCode, 'INVALID_CONTEXT');
  } finally {
    await provider.onClose();
  }
});

test('evaluation context normalizes OpenFeature datetime values', () => {
  const createdAt = new Date('2026-07-01T02:03:04.005Z');
  assert.deepEqual(contextObject({ createdAt, nested: [createdAt] }), {
    createdAt: createdAt.toISOString(), nested: [createdAt.toISOString()],
  });
  assert.throws(() => contextObject({ createdAt: new Date(Number.NaN) }), /invalid date/);
});

test('evaluation context rejects shared graphs before normalization expands them', () => {
  assert.throws(() => contextObject({
    targetingKey: 'user-3', attributes: sharedJsonGraph(),
  }), /evaluation context exceeds JSON graph work budget 100000/);
});

test('shutdown before initialization is terminal', async () => {
  const provider = new GFeatureProvider({
    project: 'conformance',
    environment: 'test',
    initialSnapshot: await snapshot(),
    telemetry: { disabled: true },
  });
  await provider.onClose();
  await assert.rejects(provider.initialize({}), /shut down/);
  assert.equal(provider.diagnostics().state, ProviderState.NotReady);
});

test('concurrent initialization owns one worker and shutdown stops polling', async () => {
  const source = await snapshot();
  let requests = 0;
  const provider = new GFeatureProvider({
    endpoint: 'https://flags.example.test',
    project: 'conformance',
    environment: 'test',
    initialSnapshot: source,
    transport: { fetch: async () => {
      requests++;
      return new Response(JSON.stringify(source), { status: 200, headers: { 'content-type': 'application/json' } });
    } },
    disableSse: true,
    refreshIntervalMs: 5,
    jitterRatio: 0,
    telemetry: { disabled: true },
  });
  await Promise.all([provider.initialize({}), provider.initialize({})]);
  assert.equal(requests, 1);
  await sleep(15);
  await provider.onClose();
  const stoppedAt = requests;
  await sleep(20);
  assert.equal(requests, stoppedAt);
});

test('shutdown waits for an in-flight startup health check', async () => {
  let startHealth!: () => void;
  let releaseHealth!: () => void;
  const healthStarted = new Promise<void>((resolve) => { startHealth = resolve; });
  const healthRelease = new Promise<void>((resolve) => { releaseHealth = resolve; });
  const provider = new GFeatureProvider({
    endpoint: 'https://flags.example.test',
    project: 'remote',
    environment: 'test',
    mode: Mode.RemoteOfrep,
    transport: { fetch: async (input) => {
      assert(String(input).endsWith('/healthz'));
      startHealth();
      await healthRelease;
      return new Response(null, { status: 204 });
    } },
    telemetry: { disabled: true },
  });
  const initialization = provider.initialize({});
  await healthStarted;
  let closed = false;
  const closing = provider.onClose().then(() => { closed = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  const failed = assert.rejects(initialization, /shut down/);
  releaseHealth();
  await Promise.all([failed, closing]);
  assert.equal(closed, true);
});

test('official server SDK is READY while diagnostics expose initial degradation', async () => {
  const provider = new GFeatureProvider({
    endpoint: 'https://flags.example.test',
    project: 'conformance',
    environment: 'test',
    initialSnapshot: await snapshot(),
    transport: { fetch: async () => new Response('', { status: 503 }) },
    disableSse: true,
    retryInitialMs: 10_000,
    telemetry: { disabled: true },
  });
  try {
    await OpenFeature.setProviderAndWait('gfeature-node-stale', provider);
    assert.equal(OpenFeature.getClient('gfeature-node-stale').providerStatus, OpenFeatureProviderStatus.READY);
    assert.equal(provider.diagnostics().state, ProviderState.Stale);
  } finally {
    await OpenFeature.close();
  }
});

test('remote OFREP performs health check and resolves dynamic tokens', async () => {
  const tokens: string[] = [];
  const server = createServer((request, response) => {
    tokens.push(String(request.headers['x-token'] ?? ''));
    if (request.url === '/healthz') { response.writeHead(204).end(); return; }
    if (request.method === 'POST' && request.url?.startsWith('/ofrep/v1/evaluate/flags/')) {
      response.setHeader('content-type', 'application/json');
      if (request.url.endsWith('/code-default')) {
        response.end(JSON.stringify({ key: 'code-default', reason: 'DEFAULT' }));
        return;
      }
      if (request.url.endsWith('/malformed-error')) {
        response.end(JSON.stringify({ key: 'malformed-error', value: true, errorCode: 0 }));
        return;
      }
      response.end(JSON.stringify({ key: 'remote', value: true, variant: 'on', reason: 'TARGETING_MATCH', metadata: { revision: 7 } }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let calls = 0;
  const address = server.address();
  assert(address && typeof address === 'object');
  const provider = new GFeatureProvider({
    endpoint: `http://127.0.0.1:${address.port}`,
    project: 'remote',
    environment: 'test',
    mode: Mode.RemoteOfrep,
    tokenSource: () => `token-${++calls}`,
    telemetry: { disabled: true },
  });
  try {
    await provider.initialize({});
    const result = await provider.resolveBooleanEvaluation('remote', false, { targetingKey: 'user-1' }, logger);
    assert.equal(result.value, true);
    assert.equal(result.variant, 'on');
    const fallback = Number.MAX_SAFE_INTEGER + 1;
    const codeDefault = await provider.resolveNumberEvaluation('code-default', fallback, { targetingKey: 'user-1' }, logger);
    assert.equal(codeDefault.value, fallback);
    assert.equal(codeDefault.errorCode, undefined);
    const malformed = await provider.resolveBooleanEvaluation('malformed-error', false, { targetingKey: 'user-1' }, logger);
    assert.equal(malformed.value, false);
    assert.equal(malformed.errorCode, 'PARSE_ERROR');
    assert.deepEqual(tokens, ['token-1', 'token-2', 'token-3', 'token-4']);
  } finally {
    await provider.onClose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('injected OpenTelemetry providers remain application owned', async () => {
  let tracerCalls = 0;
  let meterCalls = 0;
  let shutdownCalls = 0;
  const tracerProvider = {
    getTracer(name: string, version?: string) {
      tracerCalls++;
      return trace.getTracerProvider().getTracer(name, version);
    },
    shutdown() { shutdownCalls++; },
  } as unknown as TracerProvider;
  const meterProvider = {
    getMeter(name: string, version?: string) {
      meterCalls++;
      return metrics.getMeterProvider().getMeter(name, version);
    },
    shutdown() { shutdownCalls++; },
  } as unknown as MeterProvider;
  const provider = new GFeatureProvider({
    project: 'conformance',
    environment: 'test',
    initialSnapshot: await snapshot(),
    telemetry: { tracerProvider, meterProvider },
  });
  await provider.initialize({});
  await provider.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3' }, logger);
  await provider.onClose();
  assert.equal(tracerCalls, 1);
  assert.equal(meterCalls, 1);
  assert.equal(shutdownCalls, 0);
});

test('tracking forwards normalized application-owned events', async () => {
  const events: TrackingEvent[] = [];
  const provider = new GFeatureProvider({
    project: 'conformance',
    environment: 'test',
    initialSnapshot: await snapshot(),
    trackingHandler: (event) => { events.push(event); },
    telemetry: { disabled: true },
  });
  await provider.initialize({});
  const createdAt = new Date('2026-07-01T02:03:04.005Z');
  provider.track('checkout', { targetingKey: 'user-7', plan: 'pro' }, { value: 12.5, currency: 'SGD', createdAt });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(events.length, 1);
  const [event] = events;
  assert(event);
  assert.equal(event.name, 'checkout');
  assert.equal(event.targetingKey, 'user-7');
  assert.equal(event.context.plan, 'pro');
  assert.equal(event.value, 12.5);
  assert.equal(event.attributes.currency, 'SGD');
  assert.equal(event.attributes.createdAt, createdAt.toISOString());
  provider.track('invalid', {}, { value: Number.NaN });
  assert.equal(events.length, 1);
  assert.equal(provider.diagnostics().lastErrorOperation, 'track');
  await provider.onClose();
});

test('tracking contains synchronous handler failures', async () => {
  const provider = new GFeatureProvider({
    project: 'conformance',
    environment: 'test',
    initialSnapshot: await snapshot(),
    trackingHandler: () => { throw new Error('tracking boom'); },
    telemetry: { disabled: true },
  });
  await provider.initialize({});
  assert.doesNotThrow(() => provider.track('checkout', {}, { value: 1 }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(provider.diagnostics().lastErrorOperation, 'track');
  assert.match(provider.diagnostics().lastError, /tracking boom/);
  await provider.onClose();
});

function sleep(duration: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, duration));
}

function sharedJsonGraph(): JsonObject {
  let value: JsonObject = { leaf: true };
  for (let level = 0; level < 16; level++) value = { left: value, right: value };
  return value;
}

test('DataWay fetches the configured project and environment after public config resolution', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8'));
  const paths: string[] = [];
  const resolved = resolveConfig({
    endpoint: 'https://dataway.test', project: 'conformance', environment: 'test', clientToken: 'example', disableSse: true,
    transport: { async fetch(input, init) {
      const url = new URL(input);
      paths.push(url.pathname);
      assert.equal(url.searchParams.has('app_id'), false);
      assert.equal(url.searchParams.get('project'), 'conformance');
      assert.equal(url.searchParams.get('environment'), 'test');
      assert.equal(new Headers(init.headers).get('X-Application-Id'), null);
      assert.equal(url.searchParams.get('to_headless'), 'true');
      assert.equal(url.searchParams.has('token'), false);
      assert.equal(new Headers(init.headers).get('X-Token'), 'example');
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      return Response.json(vectors.snapshot);
    } },
  });
  const provider = new GFeatureProvider(resolved);
  try {
    await provider.initialize({ targetingKey: 'user-3' });
    assert.deepEqual(paths, ['/v1/gfeature/snapshot']);
    assert.equal((await provider.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3' }, logger)).value, true);
  } finally {
    await provider.onClose();
  }
});

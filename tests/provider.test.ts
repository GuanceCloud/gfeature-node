import { makeProvider, withMetrics } from './metrics-fixture.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { FirstSuccessfulStrategy, InMemoryProvider, MultiProvider, OpenFeature, ProviderStatus as OpenFeatureProviderStatus, type EvaluationContext } from '@openfeature/server-sdk';
import { metrics, trace, type MeterProvider, type TracerProvider } from '@opentelemetry/api';
import { GFeatureProvider, Mode, ProviderState, resolveConfig, sealSnapshot } from '../src/index.js';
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
  const provider = makeProvider({ project: 'conformance', environment: 'test', initialSnapshot: source, telemetry: {} });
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
  const provider = makeProvider({ project: 'conformance', environment: 'test', initialSnapshot: await snapshot(), telemetry: {} });
  await OpenFeature.setProviderAndWait('gfeature-node-test', provider);
  try {
    const client = OpenFeature.getClient('gfeature-node-test');
    assert.equal(await client.getBooleanValue('rollout', false, { targetingKey: 'user-3' }), true);
  } finally {
    await OpenFeature.close();
  }
});

test('non-interoperable context numbers return INVALID_CONTEXT', async () => {
  const provider = makeProvider({ project: 'conformance', environment: 'test', initialSnapshot: await snapshot(), telemetry: {} });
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
  const literal = '2026-01-01T08:00:00.120+08:00';
  assert.deepEqual(contextObject({ whole: new Date('2026-01-01T00:00:00Z'), fraction: new Date(literal), literal }), {
    whole: '2026-01-01T00:00:00Z', fraction: '2026-01-01T00:00:00.12Z', literal,
  });
  assert.throws(() => contextObject({ createdAt: new Date(Number.NaN) }), /invalid date/);
});

test('evaluation context rejects shared graphs before normalization expands them', () => {
  assert.throws(() => contextObject({
    targetingKey: 'user-3', attributes: sharedJsonGraph(),
  }), /evaluation context exceeds JSON graph work budget 100000/);
});

test('shutdown before initialization is terminal', async () => {
  const provider = makeProvider({
    project: 'conformance',
    environment: 'test',
    initialSnapshot: await snapshot(),
    telemetry: {},
  });
  await provider.onClose();
  await assert.rejects(provider.initialize({}), /shut down/);
  assert.equal(provider.diagnostics().state, ProviderState.NotReady);
});

test('concurrent initialization owns one worker and shutdown stops polling', async () => {
  const source = await snapshot();
  let requests = 0;
  const provider = makeProvider({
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
    telemetry: {},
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
  const provider = makeProvider({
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
    telemetry: {},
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
  const provider = makeProvider({
    endpoint: 'https://flags.example.test',
    project: 'conformance',
    environment: 'test',
    initialSnapshot: await snapshot(),
    transport: { fetch: async () => new Response('', { status: 503 }) },
    disableSse: true,
    retryInitialMs: 10_000,
    telemetry: {},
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
      if (request.url.endsWith('/missing-value')) {
        response.end(JSON.stringify({ key: 'missing-value', reason: 'SPLIT', variant: 'B', metadata: { 'gfeature.flag_version': 'R5' } }));
        return;
      }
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
  const provider = makeProvider({
    endpoint: `http://127.0.0.1:${address.port}`,
    project: 'remote',
    environment: 'test',
    mode: Mode.RemoteOfrep,
    tokenSource: () => `token-${++calls}`,
    telemetry: {},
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
    const missing = await provider.resolveBooleanEvaluation('missing-value', false, { targetingKey: 'user-1' }, logger);
    assert.equal(missing.flagMetadata?.['gfeature.flag_version'], 'R5');
    assert.deepEqual([missing.value, missing.variant, missing.errorCode], [false, undefined, 'PARSE_ERROR']);
    assert.deepEqual(tokens, ['token-1', 'token-2', 'token-3', 'token-4', 'token-5']);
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
  const provider = makeProvider({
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
  const provider = makeProvider({
    project: 'conformance',
    environment: 'test',
    initialSnapshot: await snapshot(),
    trackingHandler: (event) => { events.push(event); },
    telemetry: {},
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
  const provider = makeProvider({
    project: 'conformance',
    environment: 'test',
    initialSnapshot: await snapshot(),
    trackingHandler: () => { throw new Error('tracking boom'); },
    telemetry: {},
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
      assert.equal(new Headers(init.headers).get('X-GFeature-SDK'), 'node');
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      return Response.json(sealSnapshot(vectors.snapshot));
    } },
  });
  const provider = makeProvider(resolved);
  try {
    await provider.initialize({ targetingKey: 'user-3' });
    assert.deepEqual(paths, ['/v1/gfeature/snapshot']);
    assert.equal((await provider.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3' }, logger)).value, true);
  } finally {
    await provider.onClose();
  }
});

test('close drains accepted tracking events including an asynchronous handler', async () => {
  const initialSnapshot = await snapshot();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const completed: string[] = [];
  const provider = makeProvider({
    project: 'conformance', environment: 'test', initialSnapshot,
    trackingHandler: async ({ name }) => { await wait; completed.push(name); },
    telemetry: {},
  });
  await OpenFeature.setProviderAndWait(provider);
  let closed = false;
  OpenFeature.getClient().track('order_paid');
  const closing = OpenFeature.close().then(() => { closed = true; });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(closed, false);
  } finally { release(); await closing; }
  assert.deepEqual(completed, ['order_paid']);
});

test('concurrent status failures count once per OpenFeature read before and inside the provider', async () => {
  const counts: Record<string, unknown>[] = [];
  const meterProvider = { getMeter: () => ({
    createCounter: (name: string) => ({ add(_n: number, attrs: Record<string, unknown>) {
      if (name === 'gfeature.evaluations') counts.push(attrs);
    } }),
    createHistogram: () => ({ record() {} }),
  }) } as unknown as MeterProvider;
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  const provider = makeProvider({ project: 'conformance', environment: 'test', initialSnapshot: await snapshot(), telemetry: { meterProvider } });
  const initialize = provider.initialize.bind(provider);
  provider.initialize = async context => { await gate; return initialize(context); };
  const binding = OpenFeature.setProviderAndWait('fallback-counts', provider);
  try {
    const client = OpenFeature.getClient('fallback-counts');
    const values = async () => Promise.all([false, true].map(v => client.getBooleanValue('rollout', v)));
    assert.deepEqual(await values(), [false, true]);
    ready();
    await binding;
    // Closing the resolver directly leaves the OpenFeature binding ready.
    await provider.onClose();
    assert.deepEqual(await values(), [false, true]);
    assert.deepEqual(counts.map(m => m['gfeature.fallback_boolean']).sort(), [false, false, true, true]);
    assert.ok(counts.every(m => m['gfeature.error_code'] === 'PROVIDER_NOT_READY'));
  } finally {
    ready();
    await binding;
    await OpenFeature.close();
  }
});

test('a remote result with the wrong type records a failed evaluation', async () => {
  const measurements: Record<string, unknown>[] = [];
  const meterProvider = { getMeter: () => ({
    createCounter: (name: string) => ({ add(_count: number, attributes: Record<string, unknown>) {
      if (name === 'gfeature.evaluations') measurements.push(attributes);
    } }),
    createHistogram: () => ({ record() {} }),
  }) } as unknown as MeterProvider;
  const result = { key: 'checkout', value: 'blue', variant: 'B', reason: 'SPLIT', metadata: { 'gfeature.flag_version': 'R5' } };
  const provider = makeProvider({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test', mode: Mode.RemoteOfrep,
    disableRemoteHealthCheck: true, disableSse: true, telemetry: { meterProvider },
    transport: { async fetch() { return Response.json(result); } },
  });
  const context = { targetingKey: 'user-7' };
  try {
    await provider.initialize(context);
    const evaluation = await provider.resolveBooleanEvaluation('checkout', false, context, logger);
    assert.equal(evaluation.errorCode, 'TYPE_MISMATCH');
    assert.equal(measurements[0]?.['gfeature.fallback_boolean'], false);
    assert.equal(measurements[0]?.gfeature_flag_version, 'R5');
    assert.equal(measurements[0]?.['gfeature.fallback_variant'], undefined);
    assert.deepEqual(measurements.map((m) => [m['gfeature.outcome'], m['gfeature.error_code'], m['feature_flag.result.variant']]), [
      ['error', 'TYPE_MISMATCH', ''],
    ]);
  } finally { await provider.onClose(); }
});

test('fallback strategies record one handler and one SDK metric per payment', async () => {
  const payments: TrackingEvent[] = [];
  let counted = 0;
  const meterProvider = { getMeter: () => ({
    createCounter: (name: string) => ({ add(n: number) { if (name === 'gfeature.tracking.events') counted += n; } }),
    createHistogram: () => ({ record() {} }),
  }) } as unknown as MeterProvider;
  const initialSnapshot = await snapshot();
  const config = { project: 'conformance', environment: 'test', initialSnapshot,
    telemetry: { meterProvider }, trackingHandler: (event: TrackingEvent) => { payments.push(event); } };
  const client = OpenFeature.getClient('checkout');
  const buyer = { targetingKey: 'user-3' };
  const other = { targetingKey: 'user-42' };
  try {
    for (const strategy of [undefined, new FirstSuccessfulStrategy()]) {
      await OpenFeature.setProviderAndWait('checkout', new MultiProvider([
        { provider: makeProvider(config) }, { provider: makeProvider(config) },
      ], strategy));
      const on = await client.getBooleanDetails('rollout', false, buyer);
      const off = await client.getBooleanDetails('rollout', true, other);
      assert.equal(on.variant, 'on');
      assert.equal(off.variant, 'off');
      client.track('paid', other, { value: 5, variant: off.variant });
      client.track('paid', buyer, { value: 19, variant: on.variant });
      client.track('paid', buyer, { value: 19, variant: on.variant });
    }
  } finally { await OpenFeature.close(); }
  const expected = [['user-42', 'off', 5], ['user-3', 'on', 19], ['user-3', 'on', 19]];
  assert.deepEqual(payments.map(e => [e.targetingKey, e.attributes.variant, e.value]), [...expected, ...expected]);
  assert.equal(counted, 6);
});

test('retiring a domain keeps the shared GFeature provider alive until its last binding closes', async () => {
  const source = await snapshot();
  const buyer = { targetingKey: 'buyer' };
  let payments: string[];
  const member = (variant: string) => {
    const flags = { checkout: { key: 'checkout', type: 'string', enabled: false,
      offVariant: variant, variants: { [variant]: variant } } };
    return makeProvider({ project: 'conformance', environment: 'test',
      initialSnapshot: { ...source, flags }, trackingHandler: () => { payments.push(variant); } });
  };
  const fallback = (primary: GFeatureProvider) => new MultiProvider(
    [{ provider: primary }, { provider: member('B') }], new FirstSuccessfulStrategy());
  for (const secondIsComposite of [false, true]) {
    for (const compositeFirst of [false, true]) {
      for (const retiring of ['one', 'two']) {
        payments = [];
        const shared = member('A');
        const first = fallback(shared);
        const second = secondIsComposite ? fallback(shared) : shared;
        const client = OpenFeature.getClient(retiring === 'one' ? 'two' : 'one');
        try {
          if (compositeFirst) await OpenFeature.setProviderAndWait('one', first);
          await OpenFeature.setProviderAndWait('two', second);
          if (!compositeFirst) await OpenFeature.setProviderAndWait('one', first);
          assert.equal(await client.getStringValue('checkout', 'fallback', buyer), 'A');
          client.track('paid', buyer);
          await OpenFeature.setProviderAndWait(retiring, member('B'));
          assert.equal(await client.getStringValue('checkout', 'fallback', buyer), 'A');
          client.track('paid', buyer);
        } finally { await OpenFeature.close(); }
        assert.deepEqual(payments, ['A', 'A']);
        assert.equal(shared.diagnostics().state, ProviderState.NotReady);
      }
    }
  }
});

test('direct and composite domains keep a third-party fallback open until its last replacement', async () => {
  const initialSnapshot = await snapshot();
  const primary = () => makeProvider({ project: 'conformance', environment: 'test', initialSnapshot });
  class Backup extends InMemoryProvider {
    closes = 0;
    async onClose() { this.closes++; this.putConfiguration({}); }
  }
  for (const [oneIsDirect, twoIsDirect] of [[false, false], [true, false], [false, true]]) {
    for (const retiring of ['one', 'two']) {
      const backup = new Backup({ checkout: { variants: { B: 'treatment' }, defaultVariant: 'B', disabled: false } });
      const composite = () => new MultiProvider([{ provider: primary() }, { provider: backup }], new FirstSuccessfulStrategy());
      const remaining = retiring === 'one' ? 'two' : 'one';
      try {
        await OpenFeature.setProviderAndWait('one', oneIsDirect ? backup : composite());
        await OpenFeature.setProviderAndWait('two', twoIsDirect ? backup : composite());
        const client = OpenFeature.getClient(remaining);
        assert.equal((await client.getStringDetails('checkout', 'default')).variant, 'B');
        await OpenFeature.setProviderAndWait(retiring, primary());
        assert.equal(backup.closes, 0);
        assert.equal((await client.getStringDetails('checkout', 'default')).variant, 'B');
        await OpenFeature.setProviderAndWait(remaining, primary());
        assert.equal(backup.closes, 1);
      } finally { await OpenFeature.clearProviders(); }
    }
  }
});

test('FirstSuccessfulStrategy registers with either healthy child and rejects when both fail', async () => {
  const source = await snapshot();
  for (const health of [[false, true], [true, false], [false, false]]) {
    const payments: number[] = [];
    const children = health.map((healthy, index) => {
      const base = { project: 'conformance', environment: 'test',
        trackingHandler: () => { payments.push(index); } };
      return makeProvider(healthy ? { ...base, initialSnapshot: source } : { ...base,
        mode: Mode.RemoteOfrep, endpoint: 'https://flags.example.test',
        transport: { fetch: async () => new Response(null, { status: 503 }) } });
    });
    const entries = children.map(provider => ({ provider }));
    const binding = OpenFeature.setProviderAndWait('shop', new MultiProvider(entries, new FirstSuccessfulStrategy()));
    try {
      if (health.includes(true)) {
        await binding;
        const client = OpenFeature.getClient('shop');
        const buyer = { targetingKey: 'user-3' };
        assert.equal(await client.getBooleanValue('rollout', false, buyer), true);
        client.track('paid', buyer);
      } else {
        await assert.rejects(binding);
      }
    } finally { await OpenFeature.close(); }
    assert.deepEqual(payments, health.includes(true) ? [health.indexOf(true)] : []);
    assert.ok(children.every(child => child.diagnostics().state === ProviderState.NotReady));
  }
});

test('composite bindings preserve a shared subclass lifecycle through asynchronous initialization', async () => {
  class CustomProvider extends GFeatureProvider {
    starts = 0;
    stops = 0;
    override async initialize(context?: EvaluationContext) {
      await Promise.resolve();
      this.starts++;
      await super.initialize(context);
    }
    override async onClose() {
      this.stops++;
      await super.onClose();
    }
  }
  const config = { project: 'conformance', environment: 'test', initialSnapshot: await snapshot() };
  for (const nested of [false, true]) {
    const shared = new CustomProvider(withMetrics(config));
    const child = nested ? new MultiProvider([{ provider: shared }], new FirstSuccessfulStrategy()) : shared;
    const root = () => new MultiProvider([{ provider: child }], new FirstSuccessfulStrategy());
    try {
      await Promise.all([OpenFeature.setProviderAndWait('left', root()), OpenFeature.setProviderAndWait('right', root())]);
      assert.equal(shared.starts, 2);
      await OpenFeature.setProviderAndWait('left', makeProvider(config));
      assert.equal(shared.stops, 0);
      const client = OpenFeature.getClient('right');
      assert.equal(await client.getBooleanValue('rollout', false, { targetingKey: 'user-3' }), true);
      await OpenFeature.setProviderAndWait('right', shared);
      assert.equal(shared.stops, 0);
      assert.equal(await client.getBooleanValue('rollout', false, { targetingKey: 'user-3' }), true);
    } finally { await OpenFeature.close(); }
    assert.equal(shared.stops, 1);
    assert.equal(shared.diagnostics().state, ProviderState.NotReady);
  }
});

for (const [name, primaryUp, backupUp] of [
  ['both healthy', true, true], ['primary offline', false, true],
  ['backup offline', true, false], ['both offline', false, false],
] as const) {
  test(`nested first-success branches register and record one payment (${name})`, async () => {
    const source = await snapshot();
    const payments: string[] = [];
    let count = 0;
    const meterProvider = { getMeter: () => ({
      createCounter: (key: string) => ({ add(n: number) { if (key === 'gfeature.tracking.events') count += n; } }),
      createHistogram: () => ({ record() {} }),
    }) } as unknown as MeterProvider;
    const branch = (variant: string, healthy: boolean) => {
      const config = { project: 'conformance', environment: 'test', telemetry: { meterProvider },
        trackingHandler: () => { payments.push(variant); } };
      const flags = { checkout: { key: 'checkout', type: 'string', enabled: false,
        offVariant: variant, variants: { [variant]: variant } } };
      const child = () => makeProvider(healthy ? { ...config, initialSnapshot: { ...source, flags } }
        : { ...config, mode: Mode.RemoteOfrep, endpoint: 'https://flags.example.test',
          transport: { fetch: async () => new Response(null, { status: 503 }) } });
      return new MultiProvider([{ provider: child() }, { provider: child() }], new FirstSuccessfulStrategy());
    };
    const root = new MultiProvider([{ provider: branch('A', primaryUp) }, { provider: branch('B', backupUp) }], new FirstSuccessfulStrategy());
    const binding = OpenFeature.setProviderAndWait('shop', root);
    try {
      if (primaryUp || backupUp) {
        await binding;
        const client = OpenFeature.getClient('shop');
        const buyer = { targetingKey: 'buyer' };
        assert.equal((await client.getStringDetails('checkout', 'fallback', buyer)).variant, primaryUp ? 'A' : 'B');
        client.track('paid', buyer);
      } else {
        await assert.rejects(binding, /503/);
      }
    } finally { await OpenFeature.close(); }
    assert.deepEqual(payments, primaryUp || backupUp ? [primaryUp ? 'A' : 'B'] : []);
    assert.equal(count, payments.length);
  });
}

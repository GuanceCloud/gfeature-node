import assert from 'node:assert/strict';
import test from 'node:test';
import { Buffer } from 'node:buffer';
import { loadConfigFromEnv, resolveConfig } from '../src/index.js';
import { parseObject, Transport } from '../src/transport.js';

test('environment durations use common units', () => {
  const config = resolveConfig(loadConfigFromEnv({
    GFEATURE_ENDPOINT: 'https://flags.example.test',
    GFEATURE_PROJECT: 'demo',
    GFEATURE_ENVIRONMENT: 'test',
    GFEATURE_REFRESH_INTERVAL: '1.5m',
    GFEATURE_TIMEOUT: '500ms',
    GFEATURE_MAX_STALE: '6h',
    GFEATURE_RETRY_INITIAL: '250ms',
    GFEATURE_RETRY_MAX: '30s',
  }));
  assert.equal(config.refreshIntervalMs, 90_000);
  assert.equal(config.timeoutMs, 500);
  assert.equal(config.maxStaleMs, 21_600_000);
  assert.equal(config.retryInitialMs, 250);
  assert.equal(config.retryMaxMs, 30_000);
});

test('invalid environment duration is rejected', () => {
  assert.throws(() => loadConfigFromEnv({
    GFEATURE_ENDPOINT: 'https://flags.example.test',
    GFEATURE_PROJECT: 'demo',
    GFEATURE_ENVIRONMENT: 'test',
    GFEATURE_TIMEOUT: 'tomorrow',
  }), /invalid duration/);
});

test('config rejects embedded endpoint credentials', () => {
  assert.throws(() => resolveConfig({
    endpoint: 'https://user:secret@flags.example.test', project: 'demo', environment: 'test',
  }), /without credentials/);
});

test('signing keys and required signatures are rejected at configuration', () => {
  const config = { project: 'demo', environment: 'test', endpoint: 'https://example.invalid' };
  assert.throws(() => resolveConfig({ ...config, trustedSigningKeys: { primary: new Uint8Array(32) } }), /signing is disabled/);
  assert.throws(() => resolveConfig({ ...config, requireSignedSnapshots: true }), /signing is disabled/);
});

test('transport disables redirects for requests and streams', async () => {
  const redirects: unknown[] = [];
  const config = resolveConfig({
    endpoint: 'https://flags.example.test', project: 'demo', environment: 'test',
    transport: { fetch: async (_input, init) => { redirects.push(init.redirect); return new Response('{}'); } },
  });
  const transport = new Transport(config);
  await transport.request('GET', config.endpoint);
  const stream = await transport.stream(config.endpoint, {}, new AbortController().signal);
  stream.release();
  assert.deepEqual(redirects, ['error', 'error']);
});

test('token source cannot outlive request timeout or stream cancellation', async () => {
  const config = resolveConfig({
    endpoint: 'https://flags.example.test', project: 'demo', environment: 'test', timeoutMs: 20,
    tokenSource: () => new Promise<string>(() => undefined),
  });
  const transport = new Transport(config);
  await assert.rejects(transport.request('GET', config.endpoint), /timed out/);
  const controller = new AbortController();
  const stream = transport.stream(config.endpoint, {}, controller.signal);
  controller.abort(new Error('stream stopped'));
  await assert.rejects(stream, /stream stopped/);
});

test('SSE handshake cannot outlive request timeout', async () => {
  const config = resolveConfig({
    endpoint: 'https://flags.example.test', project: 'demo', environment: 'test', timeoutMs: 20,
    transport: { fetch: () => new Promise<Response>(() => undefined) },
  });
  const transport = new Transport(config);
  await assert.rejects(transport.request('GET', config.endpoint), /timed out/);
  await assert.rejects(transport.stream(config.endpoint, {}, new AbortController().signal), /timed out/);
});

test('config rejects non-finite delivery limits', () => {
  for (const override of [
    { retryMaxMs: Number.NaN },
    { jitterRatio: Number.NaN },
    { maxPayloadBytes: Number.NaN },
    { maxSseEventBytes: Number.POSITIVE_INFINITY },
  ]) {
    assert.throws(() => resolveConfig({
      endpoint: 'https://flags.example.test', project: 'demo', environment: 'test', ...override,
    }));
  }
});

test('transport response parsing rejects ambiguous JSON', () => {
  const response = (body: string) => ({ status: 200, headers: new Headers(), body: Buffer.from(body) });
  assert.throws(() => parseObject(response('{"key":"first","key":"last"}')), /duplicate JSON object key/);
  assert.throws(() => parseObject(response('[]')), /must be an object/);
  assert.throws(() => parseObject(response(`{"value":${'['.repeat(129)}0${']'.repeat(129)}}`)), /nesting exceeds depth 128/);
});

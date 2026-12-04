import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { GFeatureProvider, Mode, type GFeatureConfig } from '../src/index.js';
import { withMetrics } from './metrics-fixture.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const snapshot = JSON.parse(readFileSync(new URL('testdata/evaluator-v1/vectors.json', new URL('../../', import.meta.url)), 'utf8')).snapshot;
for (const mode of [Mode.LocalSnapshot, Mode.RemoteOfrep]) {
  test(`local configuration admits ${mode} and recovery`, async t => {
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      requests++;
      return Response.json({ key: 'rollout', value: true, reason: 'STATIC', variant: 'on' });
    });
    const config: GFeatureConfig = { project: 'conformance', environment: 'test', mode,
      ...(mode === Mode.LocalSnapshot ? { initialSnapshot: snapshot } : { endpoint: 'https://flags.invalid' }),
      disableRemoteHealthCheck: true };
    const read = (p: GFeatureProvider) => p.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3' }, logger);
    for (const telemetry of [{}, { disabled: true }]) {
      const missing = new GFeatureProvider({ ...config, telemetry });
      await assert.rejects(missing.initialize({}), /OpenTelemetry Metrics/);
      assert.equal((await read(missing)).errorCode, 'PROVIDER_NOT_READY');
      await missing.onClose();
    }
    const configured = withMetrics(config);
    const receipts = configured.telemetry!.exportedPipelines!;
    let healthy = true;
    const provider = new GFeatureProvider({ ...configured, telemetry: { ...configured.telemetry,
      exportedPipelines: () => healthy ? receipts() : ['another-provider'] } });
    await provider.initialize({});
    try {
      assert.equal((await read(provider)).value, true);
      healthy = false;
      assert.equal((await read(provider)).value, true);
      healthy = true;
      assert.equal((await read(provider)).value, true);
      assert.equal(requests, mode === Mode.RemoteOfrep ? 3 : 0);
    } finally { await provider.onClose(); }
  });
}

test('DataWay registration recognizes OTLP in a metric exporter list', async () => {
  const original = process.env;
  process.env = { ...original, OTEL_SDK_DISABLED: 'false', GFEATURE_METRICS_EXPORTER: 'otel',
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://localhost/otel/v1/metrics',
    OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'X-Token=test,To-Headless=true',
    OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/protobuf' };
  try {
    for (const [exporters, expected] of [
      ['', true], ['console, otlp', true], ['otlp,console', true], ['console', false],
      ['none,otlp', false], ['my-otlp', false],
    ] as const) {
      process.env.OTEL_METRICS_EXPORTER = exporters;
      const provider = new GFeatureProvider({ project: 'conformance', environment: 'test', initialSnapshot: snapshot });
      try {
        if (expected) await provider.initialize({});
        else await assert.rejects(provider.initialize({}), /OpenTelemetry Metrics/);
      } finally { await provider.onClose(); }
    }
  } finally { process.env = original; }
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { OpenFeature, FirstSuccessfulStrategy, MultiProvider, NOOP_PROVIDER } from '@openfeature/server-sdk';
import type { MeterProvider } from '@opentelemetry/api';
import { Mode, getBooleanDecision, getStringDecision, type TrackingEvent } from '../src/index.js';
import { makeProvider } from './metrics-fixture.js';

const ROOT = new URL('../../', import.meta.url);

for (const mode of [Mode.LocalSnapshot, Mode.RemoteOfrep]) {
  const endpoint = process.env.GFEATURE_TEST_OFREP_ENDPOINT;
  test(`business decisions via the public client in ${mode}`, { skip: mode === Mode.RemoteOfrep && !endpoint }, async () => {
    const snapshot = JSON.parse(await readFile(new URL('testdata/evaluator-rollout/snapshot.json', ROOT), 'utf8'));
    snapshot.flags.zero.variants.alias = 'old';
    const config = { project: 'rollout', environment: 'test', disableSse: true, mode,
      ...(mode === Mode.LocalSnapshot ? { initialSnapshot: snapshot } : { endpoint: endpoint! }) };
    const provider = makeProvider(config);
    const user = { targetingKey: 'user-3' };
    await OpenFeature.setProviderAndWait(provider);
    const client = OpenFeature.getClient();
    try {
      const ok = await getStringDecision(client, 'version-targeting', { value: 'fallback', branch: 'safe' }, user);
      assert.deepEqual([ok.value, ok.variant, ok.branchKey, ok.branchSource], ['old', 'control', 'control', 'evaluation']);
      for (const branch of ['safe', undefined]) {
        const failed = await getBooleanDecision(client, 'version-targeting', { value: false, ...(branch && { branch }) }, user);
        assert.deepEqual([failed.value, failed.reason, failed.errorCode, failed.variant, failed.branchKey, failed.branchSource],
          [false, 'ERROR', 'TYPE_MISMATCH', undefined, branch, branch ? 'caller' : 'none']);
      }
      if (mode === Mode.LocalSnapshot) {
        const bad = { ...user, invalid: Number.NaN };
        const inferred = await getStringDecision(client, 'version-targeting', { value: 'old' }, bad);
        assert.deepEqual([inferred.errorCode, inferred.variant, inferred.branchKey, inferred.branchSource],
          ['INVALID_CONTEXT', undefined, 'control', 'snapshot']);
        const ambiguous = await getStringDecision(client, 'zero', { value: 'old' }, bad);
        const override = await getStringDecision(client, 'version-targeting', { value: 'old', branch: 'safe' }, bad);
        assert.deepEqual([ambiguous.variant, ambiguous.branchKey, ambiguous.branchSource], [undefined, undefined, 'none']);
        assert.deepEqual([override.variant, override.branchKey, override.branchSource], [undefined, 'safe', 'caller']);
      }
    } finally { await OpenFeature.close(); }
  });
}

test('a decision reports only the final client outcome, including composite reads and hook errors', async () => {
  const counts: string[][] = [];
  const meter = (provider: string) => ({ getMeter: () => ({
    createCounter: (name: string) => ({ add(n: number, a: Record<string, string>) {
      if (name === 'gfeature.evaluations' && n > 0) counts.push([provider, a['gfeature.outcome']!, a['feature_flag.result.variant']!]);
    } }),
    createHistogram: () => ({ record() {} }),
  }) } as unknown as MeterProvider);
  const events: TrackingEvent[] = [];
  const base = { project: 'rollout', environment: 'test', trackingHandler: (event: TrackingEvent) => { events.push(event); } };
  const snapshot = JSON.parse(await readFile(new URL('testdata/evaluator-rollout/snapshot.json', ROOT), 'utf8'));
  const first = makeProvider({ ...base, telemetry: { meterProvider: meter('primary') }, initialSnapshot: { ...snapshot, flags: { zero: snapshot.flags.zero } } });
  const second = makeProvider({ ...base, telemetry: { meterProvider: meter('backup') }, initialSnapshot: snapshot });
  await OpenFeature.setProviderAndWait(new MultiProvider([{ provider: first }, { provider: second }], new FirstSuccessfulStrategy()));
  const client = OpenFeature.getClient();
  try {
    const user = { targetingKey: 'buyer' };
    const ordinary = await client.getStringDetails('version-targeting', 'default', user);
    assert.equal(ordinary.variant, 'control');
    assert.deepEqual(counts.splice(0), [['primary', 'error', ''], ['backup', 'success', 'control']]);
    const ok = await getStringDecision(client, 'version-targeting', { value: 'default' }, user);
    assert.equal(ok.branchKey, 'control');
    if (ok.variant) client.track('exposure', user, { variant: ok.variant });
    const early = await getStringDecision(client, 'version-targeting', { value: 'default', branch: 'safe' }, user, {
      hooks: [{ before() { throw new Error('invalid business context'); } }],
    });
    assert.deepEqual([early.value, early.errorCode, early.variant, early.branchKey, early.branchSource],
      ['default', 'GENERAL', undefined, 'safe', 'caller']);
    if (early.variant) client.track('exposure', user, { variant: early.variant });
    client.track('paid', user, { value: 19 });
    assert.deepEqual(counts, [['backup', 'success', 'control'], ['primary', 'error', '']]);
    const rejected = await getStringDecision(client, 'version-targeting', { value: 'default', branch: 'safe' }, {}, {
      hooks: [{ after() { throw new Error('application rejected result'); } }],
    });
    assert.deepEqual([rejected.reason, rejected.variant, rejected.branchKey, rejected.branchSource], ['ERROR', undefined, 'safe', 'caller']);
    const missing = await getStringDecision(client, 'missing', { value: 'default' });
    assert.equal(missing.branchSource, 'none');
    assert.deepEqual(counts.map(([_, ...outcome]) => outcome), [['success', 'control'], ['error', ''], ['error', ''], ['error', '']]);
  } finally { await OpenFeature.close(); }
  assert.deepEqual(events.map(e => [e.name, e.attributes.variant]), [['exposure', 'control'], ['paid', undefined]]);
});

test('a successful result without a variant has no application branch', async () => {
  await OpenFeature.setProviderAndWait(NOOP_PROVIDER);
  try {
    const d = await getBooleanDecision(OpenFeature.getClient(), 'unassigned', { value: false, branch: 'safe' });
    assert.deepEqual([d.value, d.errorCode, d.variant, d.branchKey, d.branchSource], [false, undefined, undefined, undefined, 'none']);
  } finally { await OpenFeature.close(); }
});

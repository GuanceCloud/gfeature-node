import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DataKitMeter } from '../src/datakit-metrics.js';

test('ships interval deltas once, with the same histogram buckets as the other SDKs', async (t) => {
  const root = new URL('../../', import.meta.url);
  const fixture = JSON.parse(readFileSync(new URL('testdata/datakit-metrics/delta.json', root), 'utf8'));
  type Point = {measurement: string; tags: Record<string,string>; fields: Record<string,number>};
  const batches: Point[][] = [];
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    batches.push(JSON.parse(String(init.body)));
    return new Response(null, {status: 503});
  });
  const meter = new DataKitMeter(new URL('http://localhost/v1/write/metric'));
  const counter = meter.createCounter('gfeature.evaluations');
  const histogram = meter.createHistogram('gfeature.evaluation.duration', {unit: 'ms'});
  const tags = {'feature_flag.result.variant': 'blue'};
  for (const [i, count] of fixture.windows.entries()) {
    for (let j = 0; j < count; j++) counter.add(1, tags);
    if (i === 0) for (const value of fixture.durations) histogram.record(value, tags);
    await meter.flush();
  }
  await meter.flush();
  assert.deepEqual(batches.map(b => b[0]!.fields['gfeature.evaluations']), fixture.windows);
  assert.ok(batches.flat().every(p => p.measurement === 'gfeature' && p.tags.feature_flag_result_variant === 'blue' && p.tags.__temporality === 'delta'));
  const summary = batches[0]![1]!.fields;
  for (const [k,v] of Object.entries(fixture.summary)) assert.equal(summary['gfeature.evaluation.duration_' + k], v);
  assert.deepEqual(Object.fromEntries(batches[0]!.slice(2).map(p => [p.tags.le, p.fields['gfeature.evaluation.duration_bucket']])), fixture.buckets);
});

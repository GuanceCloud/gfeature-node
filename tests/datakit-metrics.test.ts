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
  assert.ok(batches.flat().every(p => p.measurement === 'otel_service' && p.tags.feature_flag_result_variant === 'blue' && p.tags.__temporality === 'delta'));
  const summary = batches[0]![1]!.fields;
  for (const [k,v] of Object.entries(fixture.summary)) assert.equal(summary['gfeature.evaluation.duration_' + k], v);
  assert.deepEqual(Object.fromEntries(batches[0]!.slice(2).map(p => [p.tags.le, p.fields['gfeature.evaluation.duration_bucket']])), fixture.buckets);
});

test('a slow write coalesces pending deltas and flush waits for their delivery', async (t) => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const batches: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    batches.push(JSON.parse(String(init.body))[0].fields.reads);
    if (batches.length === 1) await held;
    return new Response(null, { status: 200 });
  });

  const meter = new DataKitMeter(new URL('http://localhost/v1/write/metric'));
  const counter = meter.createCounter('reads');
  counter.add(1, {});
  const first = meter.flush();
  const waiting = [];
  for (let i = 0; i < 5; i++) {
    counter.add(1, {});
    waiting.push(meter.flush());
  }
  release();
  await Promise.all([first, ...waiting]);
  await meter.flush();
  assert.deepEqual(batches, [1, 5]);
});

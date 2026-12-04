import { makeProvider } from './metrics-fixture.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { GFeatureProvider, Mode, Snapshot } from '../src/index.js';
import type { JsonObject } from '../src/types.js';

const ROOT = new URL('../../', import.meta.url);

test('invalid v1 rollout fields are rejected', async () => {
  const source = JSON.parse(await readFile(new URL('testdata/evaluator-rollout/snapshot.json', ROOT), 'utf8')) as JsonObject;
  const { cases } = JSON.parse(await readFile(new URL('testdata/evaluator-rollout/invalid-rules.json', ROOT), 'utf8')) as { cases: {
    name: string; fields: JsonObject;
  }[] };
  const flag = (source.flags as JsonObject)['omitted-exposure'] as JsonObject;
  const [rule] = flag.rules as JsonObject[];
  for (const { name, fields } of cases) {
    assert.throws(() => new Snapshot({
      ...source, flags: { 'omitted-exposure': { ...flag, rules: [{ ...rule, ...fields }] } },
    }), Error, name);
  }
});

test('v1 local snapshot and OFREP single evaluation share rollout vectors', async () => {
  const source = JSON.parse(await readFile(new URL('testdata/evaluator-rollout/snapshot.json', ROOT), 'utf8')) as JsonObject;
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-rollout/vectors.json', ROOT), 'utf8')) as { cases: {
    name: string; flagKey: string; context: JsonObject; expected: JsonObject;
  }[] };
  const config = { project: String(source.project), environment: String(source.environment), telemetry: {} };
  const local = makeProvider({ ...config, initialSnapshot: source });
  const endpoint = process.env.GFEATURE_TEST_OFREP_ENDPOINT;
  const remote = endpoint ? makeProvider({ ...config, endpoint, mode: Mode.RemoteOfrep }) : undefined;
  const logger = { debug() {}, info() {}, warn() {}, error() {} };

  await local.initialize({});
  try {
    await remote?.initialize({});
    for (const { name, flagKey, context, expected } of vectors.cases) {
      const result = await local.resolveStringEvaluation(flagKey, 'fallback', context, logger);
      assert.equal(result.errorCode, undefined, name);
      assert.equal(result.value, expected.value, name);
      assert.equal(result.variant, expected.variant, name);
      assert.equal(result.reason, expected.reason, name);
      assert.equal(result.flagMetadata?.['gfeature.rule_id'], expected.ruleId, name);
      assert.equal(result.flagMetadata?.['gfeature.override'], expected.override, name);
      assert.equal(result.flagMetadata?.['gfeature.prerequisite_flag'], expected.prerequisiteFlag, name);
      assert.equal(result.flagMetadata?.['gfeature.snapshot_revision'], source.revision, name);
      if (remote && context.targetingKey) {
        const actual = await remote.resolveStringEvaluation(flagKey, 'fallback', context, logger);
        const { 'gfeature.snapshot_age_ms': _localAge, ...metadata } = result.flagMetadata ?? {};
        assert.deepEqual(actual, { ...result, reason: expected.ofrepReason ?? result.reason, flagMetadata: metadata }, name);
      }
    }
    assert.throws(() => new Snapshot({ ...source, evaluatorVersion: 2 }), /unsupported evaluator version/);
    assert.throws(() => new Snapshot({ ...source, schemaVersion: 2 }), /unsupported snapshot schema version/);
  } finally {
    await remote?.onClose();
    await local.onClose();
  }
});

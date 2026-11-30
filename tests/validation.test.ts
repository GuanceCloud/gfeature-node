import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadCache } from '../src/cache.js';
import { resolveConfig } from '../src/config.js';
import { evaluate } from '../src/evaluator.js';
import { sealSnapshot, verifyIntegrity } from '../src/integrity.js';
import { canonicalize } from '../src/jcs.js';
import { validateJsonValue } from '../src/schema.js';
import type { JsonObject } from '../src/types.js';
import { validateSnapshot } from '../src/validation.js';

test('segment overlap validation does not scan excluded targets for every include', () => {
  const excluded = ['blocked'];
  Object.defineProperty(excluded, 'includes', { value: () => { throw new Error('quadratic overlap scan'); } });
  assert.doesNotThrow(() => validateSnapshot(snapshot(['allowed'], excluded)));
});

test('security hardening: prototype lookup, sparse arrays, dot segments, and cache symlinks are rejected', async () => {
  const base = snapshot(['allowed'], []);
  const sealed = sealSnapshot(base);
  const integrity = sealed.integrity as JsonObject;
  integrity.keyId = 'toString';
  integrity.signatureAlgorithm = 'ed25519';
  integrity.signature = 'A'.repeat(86) + '==';
  assert.throws(() => verifyIntegrity(sealed, {}, true), /signing is disabled/);

  const protoRuleSnapshot: JsonObject = {
    schemaVersion: 1, evaluatorVersion: 1, project: 'demo', environment: 'test', revision: 1,
    segments: {},
    flags: {
      feature: {
        key: 'feature', type: 'boolean', enabled: true, offVariant: 'off', variants: { on: true, off: false },
        rules: [{ id: 'r1', segment: 'toString', serve: { variant: 'on' } }],
      },
    },
  };
  assert.equal(evaluate(protoRuleSnapshot, 'feature', false, { targetingKey: 'u1' }).variant, 'off');

  const sparse: unknown[] = [];
  sparse[10] = 1;
  assert.throws(() => validateJsonValue(sparse, 'sparse'), /sparse array/);
  assert.throws(() => canonicalize(sparse as never), /sparse array/);

  assert.throws(() => resolveConfig({ project: '..', environment: 'test', initialSnapshot: base }), /dot segments/);

  const dir = await mkdtemp(join(tmpdir(), 'gfeature-node-symlink-'));
  try {
    const target = join(dir, 'outside.json');
    await writeFile(target, JSON.stringify(base));
    const config = resolveConfig({ project: 'demo', environment: 'test', cacheDir: dir, telemetry: { disabled: true } });
    await symlink(target, join(dir, 'demo-test.json'));
    await assert.rejects(loadCache(config, {}), /symbolic link/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function snapshot(included: string[], excluded: string[]): JsonObject {
  return {
    schemaVersion: 1, evaluatorVersion: 1, project: 'demo', environment: 'test', revision: 1,
    segments: { audience: { key: 'audience', included, excluded } },
    flags: { feature: { key: 'feature', type: 'boolean', enabled: true, offVariant: 'off', variants: { on: true, off: false } } },
  };
}

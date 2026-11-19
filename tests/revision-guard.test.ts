import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { saveCache } from '../src/cache.js';
import { resolveConfig } from '../src/config.js';
import { GFeatureProvider, Mode, sealSnapshot, type SnapshotCheckpoint, type SnapshotRevisionGuard } from '../src/index.js';
import { checkpointForSnapshot } from '../src/revision-guard.js';
import { Snapshot } from '../src/snapshot.js';
import type { JsonObject } from '../src/types.js';

const ROOT = new URL('../../', import.meta.url);

class MemoryGuard implements SnapshotRevisionGuard {
  checkpoint: SnapshotCheckpoint | undefined;
  failure: Error | undefined;

  constructor(checkpoint?: SnapshotCheckpoint) { this.checkpoint = checkpoint; }

  checkAndAdvance(next: SnapshotCheckpoint): void {
    if (this.failure) throw this.failure;
    const current = this.checkpoint;
    if (current && current.revision > next.revision) throw new Error('snapshot revision regressed');
    if (current && current.revision === next.revision && current.fingerprint !== next.fingerprint) {
      throw new Error('snapshot revision changed immutable content');
    }
    if (!current || next.revision > current.revision) this.checkpoint = next;
  }
}

test('checkpoint uses the shared JCS fingerprint', async () => {
  const vector = JSON.parse(await readFile(new URL('testdata/integrity-v1/vector.json', ROOT), 'utf8')) as JsonObject;
  const checkpoint = checkpointForSnapshot(new Snapshot(vector.snapshot as JsonObject));
  assert.equal(checkpoint.fingerprint, vector.expectedChecksum);
});

test('revision guard blocks replay and durable-store failure', async () => {
  const current = new Snapshot(await snapshot(8, 8));
  const guard = new MemoryGuard(checkpointForSnapshot(current));
  const replay = new GFeatureProvider({
    project: 'conformance', environment: 'test', initialSnapshot: await snapshot(7, 7),
    snapshotRevisionGuard: guard, telemetry: { disabled: true },
  });
  await assert.rejects(replay.initialize({}), /revision guard/);

  const conflict = new GFeatureProvider({
    project: 'conformance', environment: 'test', initialSnapshot: await snapshot(8, 80),
    snapshotRevisionGuard: guard, telemetry: { disabled: true },
  });
  await assert.rejects(conflict.initialize({}), /immutable content/);

  guard.failure = new Error('checkpoint store unavailable');
  const unavailable = new GFeatureProvider({
    project: 'conformance', environment: 'test', initialSnapshot: current.data,
    snapshotRevisionGuard: guard, telemetry: { disabled: true },
  });
  await assert.rejects(unavailable.initialize({}), /checkpoint store unavailable/);
});

test('revision guard advances before a cached snapshot is installed', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-guard-'));
  try {
    const data = await snapshot(4, 4);
    const cacheConfig = resolveConfig({ project: 'conformance', environment: 'test', cacheDir, telemetry: { disabled: true } });
    await saveCache(cacheConfig, new Snapshot(data));
    const guard = new MemoryGuard();
    const provider = new GFeatureProvider({
      project: 'conformance', environment: 'test', cacheDir,
      snapshotRevisionGuard: guard, telemetry: { disabled: true },
    });
    await provider.initialize({});
    assert.equal(guard.checkpoint?.revision, 4);
    await provider.onClose();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('revision guard is rejected in remote mode', () => {
  assert.throws(() => resolveConfig({
    project: 'remote', environment: 'test', endpoint: 'https://flags.example.test',
    mode: Mode.RemoteOfrep, snapshotRevisionGuard: new MemoryGuard(),
  }), /only supported in local snapshot mode/);
});

async function snapshot(revision: number, value: number): Promise<JsonObject> {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const data = structuredClone(vectors.snapshot as JsonObject);
  data.revision = revision;
  data.etag = `snapshot-${revision}`;
  const disabled = (data.flags as JsonObject).disabled as JsonObject;
  disabled.offVariant = 'one';
  (disabled.variants as JsonObject).one = value;
  return data;
}

test('revoking a key during the revision guard prevents installing its candidate', async () => {
  const active = generateKeyPairSync('ed25519');
  const retiring = generateKeyPairSync('ed25519');
  let response = sealSnapshot(await snapshot(1, 1), 'active', active.privateKey);
  let entered!: () => void;
  let resume!: () => void;
  const checking = new Promise<void>((done) => { entered = done; });
  const paused = new Promise<void>((done) => { resume = done; });
  const provider = new GFeatureProvider({
    project: 'conformance', environment: 'test', endpoint: 'https://flags.example.test', disableSse: true,
    requireSignedSnapshots: true, trustedSigningKeys: { active: active.publicKey, retiring: retiring.publicKey },
    transport: { fetch: async () => Response.json(response) },
    snapshotRevisionGuard: { async checkAndAdvance(checkpoint) {
      if (checkpoint.revision === 2) { entered(); await paused; }
    } },
  });
  try {
    await provider.initialize();
    response = sealSnapshot(await snapshot(2, 2), 'retiring', retiring.privateKey);
    const refresh = provider.refresh();
    await checking;
    provider.updateTrustedSigningKeys({ active: active.publicKey });
    resume();
    await assert.rejects(refresh, /not trusted/);
    assert.equal(provider.diagnostics().revision, 1);
  } finally {
    resume();
    await provider.onClose();
  }
});

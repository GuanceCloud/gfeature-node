import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cacheName, loadCache, readBoundedCache, saveCache } from '../src/cache.js';
import { resolveConfig } from '../src/config.js';
import { sealSnapshot } from '../src/integrity.js';
import { Snapshot } from '../src/snapshot.js';
import type { JsonObject } from '../src/types.js';

test('cache reads remain bounded when a file grows after stat', async () => {
  let reads = 0;
  const growing = {
    async read(buffer: Buffer, offset: number, length: number): Promise<{ bytesRead: number }> {
      reads++;
      buffer.fill(0x61, offset, offset + length);
      return { bytesRead: length };
    },
  };

  await assert.rejects(readBoundedCache(growing, 1_024), /cache exceeds 1024 bytes/);
  assert.equal(reads, 1);
});

test('a verified snapshot repairs rejected cache entries', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-repair-'));
  const config = resolveConfig({ project: 'demo', environment: 'test', cacheDir, telemetry: { disabled: true } });
  const corruptName = `${cacheName(config)}.revision-99-${'0'.repeat(64)}.json`;
  const corrupt = join(cacheDir, corruptName);
  try {
    await writeFile(corrupt, '{not-json');
    await assert.rejects(loadCache(config, {}));
    await assert.rejects(saveCache(config, new Snapshot({ ...snapshot(4), project: 'other' })), /scope mismatch/);
    assert((await readdir(cacheDir)).includes(corruptName));

    await saveCache(config, new Snapshot(snapshot(4)));
    assert.equal((await loadCache(config, {}))?.snapshot.revision, 4);
    assert(!(await readdir(cacheDir)).includes(corruptName));
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('cache repair fails closed on operational read errors', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-io-failure-'));
  const config = resolveConfig({ project: 'demo', environment: 'test', cacheDir, telemetry: { disabled: true } });
  try {
    await mkdir(join(cacheDir, 'demo-test.json'));
    await assert.rejects(saveCache(config, new Snapshot(snapshot(4))));
    assert(!(await readdir(cacheDir)).some((name) => name.startsWith(`${cacheName(config)}.revision-`)));
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('a newly trusted signed snapshot repairs an untrusted cache', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-trust-repair-'));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const trusted = { primary: publicKey };
  const config = resolveConfig({
    project: 'demo', environment: 'test', cacheDir, trustedSigningKeys: trusted,
    requireSignedSnapshots: true, telemetry: { disabled: true },
  });
  try {
    await writeFile(join(cacheDir, cacheName(config)), JSON.stringify(snapshot(3)));
    await assert.rejects(loadCache(config, trusted), /signature is required/);
    const signed = new Snapshot(sealSnapshot(snapshot(4), 'primary', privateKey));

    await saveCache(config, signed, trusted);
    assert.equal((await loadCache(config, trusted))?.snapshot.revision, 4);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('shared cache never lets an older revision replace a newer revision', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-monotonic-'));
  const config = resolveConfig({ project: 'demo', environment: 'test', cacheDir, telemetry: { disabled: true } });
  try {
    await writeFile(join(cacheDir, 'demo-test.json'), JSON.stringify(snapshot(3)));
    const newest = await loadCache(config, {});
    await saveCache(config, new Snapshot(snapshot(2)));
    const retained = await loadCache(config, {});
    assert.equal(newest?.snapshot.revision, 3);
    assert.equal(retained?.snapshot.revision, 3);
    assert.equal(retained?.modifiedAt.getTime(), newest?.modifiedAt.getTime());

    await Promise.all([saveCache(config, new Snapshot(snapshot(4))), saveCache(config, new Snapshot(snapshot(5)))]);
    assert.equal((await loadCache(config, {}))?.snapshot.revision, 5);

    await writeFile(join(cacheDir, 'demo-test.json'), JSON.stringify(snapshot(6)));
    assert.equal((await loadCache(config, {}))?.snapshot.revision, 6);
    await saveCache(config, new Snapshot(snapshot(5)));
    assert.equal((await loadCache(config, {}))?.snapshot.revision, 6);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('scopes with identical legacy names retain independent revisions', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-scopes-'));
  const configs = [
    resolveConfig({ project: 'sales-eu', environment: 'prod', cacheDir }),
    resolveConfig({ project: 'sales', environment: 'eu-prod', cacheDir }),
  ];
  try {
    for (const [i, config] of configs.entries()) {
      await saveCache(config, new Snapshot({ ...snapshot(i + 1), project: config.project, environment: config.environment }));
    }
    for (const [i, config] of configs.entries()) assert.equal((await loadCache(config, {}))?.snapshot.revision, i + 1);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('same-revision legacy cache is anchored before an old writer can roll it back', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-legacy-anchor-'));
  const config = resolveConfig({ project: 'demo', environment: 'test', cacheDir, telemetry: { disabled: true } });
  const legacyPath = join(cacheDir, 'demo-test.json');
  try {
    await writeFile(legacyPath, JSON.stringify(snapshot(3)));
    const legacyTime = (await stat(legacyPath)).mtime;
    await saveCache(config, new Snapshot(snapshot(3)));
    assert((await readdir(cacheDir)).some((name) => name.startsWith(`${cacheName(config)}.revision-3-`)));

    await writeFile(legacyPath, JSON.stringify(snapshot(2)));
    const retained = await loadCache(config, {});
    assert.equal(retained?.snapshot.revision, 3);
    assert.equal(retained?.modifiedAt.getTime(), legacyTime.getTime());
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('an existing anchor keeps the oldest same-revision cache age', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-anchor-age-'));
  const config = resolveConfig({ project: 'demo', environment: 'test', cacheDir, telemetry: { disabled: true } });
  const legacyPath = join(cacheDir, 'demo-test.json');
  const payload = JSON.stringify(snapshot(3));
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1_000);
  const newTime = new Date(Date.now() - 10 * 60 * 1_000);
  try {
    await writeFile(legacyPath, payload);
    await utimes(legacyPath, newTime, newTime);
    await saveCache(config, new Snapshot(snapshot(3)));

    await writeFile(legacyPath, payload);
    await utimes(legacyPath, oldTime, oldTime);
    await loadCache(config, {});
    await utimes(legacyPath, newTime, newTime);

    const retained = await loadCache(config, {});
    assert.equal(retained?.modifiedAt.getTime(), Math.floor(oldTime.getTime()));
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('shared cache fails closed on equal-revision conflicts and a higher revision recovers', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gfeature-node-conflict-'));
  const config = resolveConfig({ project: 'demo', environment: 'test', cacheDir, telemetry: { disabled: true } });
  try {
    await saveCache(config, new Snapshot(snapshot(7)));
    const conflict = snapshot(7);
    conflict.etag = 'conflicting-revision-7';
    await writeFile(join(cacheDir, 'demo-test.json'), JSON.stringify(conflict));
    await assert.rejects(loadCache(config, {}), /conflicting immutable content/);
    await saveCache(config, new Snapshot(snapshot(8)));
    assert.equal((await loadCache(config, {}))?.snapshot.revision, 8);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

function snapshot(revision: number): JsonObject {
  return {
    schemaVersion: 1, evaluatorVersion: 1, project: 'demo', environment: 'test', revision,
    etag: `snapshot-${revision}`,
    flags: { feature: { key: 'feature', type: 'boolean', enabled: true, offVariant: 'off', variants: { on: true, off: false } } },
  };
}

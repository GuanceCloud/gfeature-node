import { createHash } from 'node:crypto';
import { chmod, link, mkdir, open, readdir, unlink, utimes } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ResolvedConfig } from './config.js';
import { checkpointForSnapshot } from './revision-guard.js';
import { matchesLegacyFingerprint } from './cache-legacy.js';
import { Snapshot } from './snapshot.js';
import type { TrustedKey } from './types.js';

class CacheConflictError extends Error {
  constructor(readonly revision: number) {
    super(`cache revision ${revision} has conflicting immutable content`);
  }
}

class CacheRejectedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'cache was rejected', { cause });
  }
}

type LoadedCache = { snapshot: Snapshot; modifiedAt: Date };
const CACHE_CHANGED = Symbol('cache changed');

export async function loadCache(config: ResolvedConfig, keys: Record<string, TrustedKey>): Promise<LoadedCache | undefined> {
  if (!config.cacheDir) return undefined;
  for (let attempt = 0; attempt < 32; attempt++) {
    const loaded = await loadCacheOnce(config, keys);
    if (loaded === CACHE_CHANGED) continue;
    if (loaded) {
      const payload = loaded.snapshot.toJson();
      if (payload.byteLength > config.maxPayloadBytes) throw new Error(`snapshot exceeds ${config.maxPayloadBytes} bytes`);
      await publishVersion(config, payload, loaded.snapshot.revision, snapshotFingerprint(loaded.snapshot), loaded.modifiedAt);
    }
    return loaded;
  }
  throw new Error('cache kept changing while it was read');
}

async function loadCacheOnce(config: ResolvedConfig, keys: Record<string, TrustedKey>): Promise<LoadedCache | undefined | typeof CACHE_CHANGED> {
  const versions = await cacheVersions(config);
  let versioned: LoadedCache | undefined;
  let conflict: CacheConflictError | undefined;
  if (versions.length) {
    const revision = Math.max(...versions.map((entry) => entry.revision));
    const newest = versions.filter((entry) => entry.revision === revision);
    if (newest.length !== 1) conflict = new CacheConflictError(revision);
    else {
      versioned = await loadCachePath(config, keys, join(config.cacheDir, newest[0]!.name), newest[0]!.fingerprint, revision);
      if (!versioned) return CACHE_CHANGED;
      if (!(await cacheSelectionCurrent(config, newest[0]!))) return CACHE_CHANGED;
    }
  }
  let legacy: LoadedCache | undefined;
  try { legacy = await loadCachePath(config, keys, cachePath(config)); }
  catch (error) { if (!versioned && !conflict) throw error; }
  let best = versioned;
  try { best = newestCache(best, legacy); }
  catch (error) { if (!(error instanceof CacheConflictError)) throw error; conflict = error; }
  return includeLegacyCache(config, keys, best, conflict?.revision ?? 0);
}

async function loadCachePath(
  config: ResolvedConfig,
  keys: Record<string, TrustedKey>,
  path: string,
  expectedFingerprint?: string,
  expectedRevision?: number,
): Promise<LoadedCache | undefined> {
  let handle;
  try {
    handle = await open(path, 'r');
    const info = await handle.stat();
    if (info.size > config.maxPayloadBytes) throw new CacheRejectedError(new Error(`cache exceeds ${config.maxPayloadBytes} bytes`));
    const payload = await readBoundedCache(handle, config.maxPayloadBytes);
    let snapshot: Snapshot;
    try {
      snapshot = Snapshot.fromJson(payload);
      snapshot.verify(keys, config.requireSignedSnapshots);
      if (snapshot.project !== config.project || snapshot.environment !== config.environment) throw new Error('cache snapshot scope mismatch');
      if (expectedRevision !== undefined && snapshot.revision !== expectedRevision) throw new Error('cache revision filename mismatch');
      if (expectedFingerprint && snapshotFingerprint(snapshot) !== expectedFingerprint) throw new Error('cache fingerprint mismatch');
    } catch (error) {
      if (error instanceof CacheRejectedError) throw error;
      throw new CacheRejectedError(error);
    }
    const generatedAt = snapshot.generatedAt;
    let modifiedAt = generatedAt && generatedAt < info.mtime ? generatedAt : info.mtime;
    if (expectedRevision !== undefined) modifiedAt = await oldestVersionTime(config, path, modifiedAt);
    return { snapshot, modifiedAt };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  } finally {
    await handle?.close();
  }
}

function newestCache(versioned: LoadedCache | undefined, legacy: LoadedCache | undefined): LoadedCache | undefined {
  if (!versioned) return legacy;
  if (!legacy) return versioned;
  if (legacy.snapshot.revision > versioned.snapshot.revision) return legacy;
  if (legacy.snapshot.revision < versioned.snapshot.revision) return versioned;
  if (snapshotFingerprint(legacy.snapshot) !== snapshotFingerprint(versioned.snapshot)) {
    throw new CacheConflictError(legacy.snapshot.revision);
  }
  return legacy.modifiedAt < versioned.modifiedAt ? { snapshot: versioned.snapshot, modifiedAt: legacy.modifiedAt } : versioned;
}

interface CacheReadHandle {
  read(buffer: Buffer, offset: number, length: number, position: null): Promise<{ bytesRead: number }>;
}

export async function readBoundedCache(handle: CacheReadHandle, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const chunk = Buffer.allocUnsafe(Math.min(64 << 10, maxBytes + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) return Buffer.concat(chunks, total);
    total += bytesRead;
    if (total > maxBytes) throw new CacheRejectedError(new Error(`cache exceeds ${maxBytes} bytes`));
    chunks.push(chunk.subarray(0, bytesRead));
  }
}

export async function saveCache(
  config: ResolvedConfig,
  snapshot: Snapshot,
  keys: Record<string, TrustedKey> = config.trustedSigningKeys,
): Promise<void> {
  if (!config.cacheDir) return;
  snapshot.verify(keys, config.requireSignedSnapshots);
  if (snapshot.project !== config.project || snapshot.environment !== config.environment) throw new Error('snapshot cache scope mismatch');
  await mkdir(config.cacheDir, { recursive: true, mode: 0o750 });
  const payload = snapshot.toJson();
  if (payload.byteLength > config.maxPayloadBytes) throw new Error(`snapshot exceeds ${config.maxPayloadBytes} bytes`);
  const fingerprint = snapshotFingerprint(snapshot);
  await pruneRejectedCacheEntries(config, keys);
  let existing: Awaited<ReturnType<typeof loadCache>> = undefined;
  try { existing = await loadCache(config, keys); }
  catch (error) {
    if (!(error instanceof CacheConflictError) || snapshot.revision <= error.revision) throw error;
  }
  if (existing) {
    if (existing.snapshot.revision > snapshot.revision) return;
    if (existing.snapshot.revision === snapshot.revision) {
      if (snapshotFingerprint(existing.snapshot) !== fingerprint) {
        throw new Error(`cache revision ${snapshot.revision} has conflicting immutable content`);
      }
      await publishVersion(config, payload, snapshot.revision, fingerprint, existing.modifiedAt);
      return;
    }
  }
  await publishVersion(config, payload, snapshot.revision, fingerprint);
}

async function publishVersion(
  config: ResolvedConfig,
  payload: Buffer,
  revision: number,
  fingerprint: string,
  modifiedAt?: Date,
): Promise<void> {
  const destination = join(config.cacheDir, versionName(config, revision, fingerprint));
  const anchorTime = modifiedAt ?? new Date();
  const ageMarker = `${destination}.age-${Math.floor(anchorTime.getTime())}`;
  const temporary = join(config.cacheDir, `.gfeature-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const handle = await open(temporary, 'wx', 0o640);
  try {
    await handle.writeFile(payload);
    await chmod(temporary, 0o640);
    if (modifiedAt) await utimes(temporary, modifiedAt, modifiedAt);
    await handle.sync();
    await handle.close();
    try { await link(temporary, ageMarker); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    try { await link(temporary, destination); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await cleanupOldVersions(config);
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
}

interface CacheVersion { name: string; revision: number; fingerprint: string }

async function pruneRejectedCacheEntries(config: ResolvedConfig, keys: Record<string, TrustedKey>): Promise<void> {
  for (const version of await cacheVersions(config)) {
    const path = join(config.cacheDir, version.name);
    try {
      await loadCachePath(config, keys, path, version.fingerprint, version.revision);
    } catch (error) {
      if (!(error instanceof CacheRejectedError)) throw error;
      await removeRejectedCachePath(config, path, true);
    }
  }
  try {
    await loadCachePath(config, keys, cachePath(config));
  } catch (error) {
    if (!(error instanceof CacheRejectedError)) throw error;
    await removeRejectedCachePath(config, cachePath(config), false);
  }
}

async function removeRejectedCachePath(config: ResolvedConfig, path: string, versioned: boolean): Promise<void> {
  await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  if (!versioned) return;
  const prefix = `${basename(path)}.age-`;
  for (const name of await readdir(config.cacheDir)) {
    if (!name.startsWith(prefix)) continue;
    await unlink(join(config.cacheDir, name)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function cacheVersions(config: ResolvedConfig, name = cacheName(config)): Promise<CacheVersion[]> {
  let names: string[];
  try { names = await readdir(config.cacheDir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const prefix = `${name}.revision-`;
  const result: CacheVersion[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    const match = /^(\d+)-([0-9a-f]{64})$/.exec(name.slice(prefix.length, -5));
    const revision = Number(match?.[1]);
    if (match && Number.isSafeInteger(revision) && revision > 0) result.push({ name, revision, fingerprint: match[2]! });
  }
  return result;
}

async function cleanupOldVersions(config: ResolvedConfig): Promise<void> {
  const versions = await cacheVersions(config);
  if (!versions.length) return;
  const newest = Math.max(...versions.map((entry) => entry.revision));
  const obsolete = new Set(versions.filter((entry) => entry.revision < newest).map((entry) => entry.name));
  await Promise.all([...obsolete].map((name) => unlink(join(config.cacheDir, name)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  })));
  const names = await readdir(config.cacheDir);
  await Promise.all(names.filter((name) => {
    const marker = name.lastIndexOf('.age-');
    return marker >= 0 && /^-?\d+$/.test(name.slice(marker + 5)) && obsolete.has(name.slice(0, marker));
  }).map((name) => unlink(join(config.cacheDir, name)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  })));
}

async function cacheSelectionCurrent(config: ResolvedConfig, selected: CacheVersion): Promise<boolean> {
  const versions = await cacheVersions(config);
  if (!versions.length) return false;
  const revision = Math.max(...versions.map((entry) => entry.revision));
  const newest = versions.filter((entry) => entry.revision === revision);
  return newest.length === 1 && newest[0]!.name === selected.name && newest[0]!.fingerprint === selected.fingerprint;
}

async function oldestVersionTime(config: ResolvedConfig, path: string, fallback: Date): Promise<Date> {
  const prefix = `${basename(path)}.age-`;
  let oldest = fallback.getTime();
  for (const name of await readdir(config.cacheDir)) {
    if (!name.startsWith(prefix)) continue;
    const value = name.slice(prefix.length);
    if (!/^-?\d+$/.test(value)) continue;
    const millis = Number(value);
    if (Number.isSafeInteger(millis) && millis < oldest) oldest = millis;
  }
  return new Date(oldest);
}

function snapshotFingerprint(snapshot: Snapshot): string {
  return checkpointForSnapshot(snapshot).fingerprint;
}

function versionName(config: ResolvedConfig, revision: number, fingerprint: string): string {
  return `${cacheName(config)}.revision-${revision}-${fingerprint}.json`;
}

function cachePath(config: ResolvedConfig): string {
  return join(config.cacheDir, cacheName(config));
}

export function cacheName(config: ResolvedConfig): string {
  const scope = `${Buffer.byteLength(config.project)}:${config.project}${config.environment}`;
  return `${createHash('sha256').update(scope).digest('hex')}.json`;
}

function legacyCacheName(config: ResolvedConfig): string { return `${safe(config.project)}-${safe(config.environment)}.json`; }

function safe(value: string): string { return value.replaceAll('..', '_').replaceAll('/', '_').replaceAll('\\', '_'); }

async function includeLegacyCache(config: ResolvedConfig, keys: Record<string, TrustedKey>, best: LoadedCache | undefined, conflict: number): Promise<LoadedCache | undefined> {
  const name = legacyCacheName(config);
  const versions = await cacheVersions(config, name);
  if (Buffer.byteLength(name) <= 255) versions.push({ name, revision: 0, fingerprint: '' });
  for (const entry of versions) {
    const path = join(config.cacheDir, entry.name);
    let candidate;
    try { candidate = await loadCachePath(config, keys, path); }
    catch (error) { if (error instanceof CacheRejectedError) continue; throw error; }
    if (!candidate) continue;
    if (entry.revision) {
      if (candidate.snapshot.revision !== entry.revision || !matchesLegacyFingerprint(candidate.snapshot, entry.fingerprint)) continue;
      candidate.modifiedAt = await oldestVersionTime(config, path, candidate.modifiedAt);
    }
    try { best = newestCache(best, candidate); }
    catch (error) {
      if (!(error instanceof CacheConflictError)) throw error;
      conflict = Math.max(conflict, error.revision);
    }
  }
  if (conflict && conflict >= (best?.snapshot.revision ?? 0)) throw new CacheConflictError(conflict);
  return best;
}

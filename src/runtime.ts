import { loadCache, persistInvalidation, readCacheState, sameCacheState, saveCache, type CacheState } from './cache.js';
import { matchesSnapshotScope, type ResolvedConfig } from './config.js';
import { DeliveryWorkers } from './delivery.js';
import { changedFlagKeys, sameRevision } from './revision.js';
import { errorResolution } from './resolution.js';
import { checkpointForSnapshot } from './revision-guard.js';
import { Snapshot } from './snapshot.js';
import { parseJsonObject } from './strict-json.js';
import { Telemetry } from './telemetry.js';
import { Transport } from './transport.js';
import {
  Mode,
  ProviderState,
  SnapshotSource,
  type Diagnostics,
  type JsonObject,
  type JsonValue,
  type Resolution,
  type TrustedKey,
} from './types.js';

export interface RuntimeEvents {
  stale(message: string): void;
  ready(revision: number): void;
  changed(flags: string[], revision: number): void;
  error(message: string): void;
}

interface StreamCheckpoint { cache: CacheState; authority: number }

// RFC 9110 entity-tag syntax. Preserve legacy unquoted snapshot tags verbatim.
function tagForWeakComparison(tag: string): string {
  return /^W\/"[!\x23-\x7e\x80-\xff]*"$/.test(tag) ? tag.slice(2) : tag;
}

export class SnapshotRuntime {
  readonly transport: Transport;
  readonly logger;
  private snapshot: Snapshot | undefined;
  private cacheState: CacheState = { epoch: '', emptyRevision: 0 };
  private emptyFloor = 0;
  private authoritySequence = 0;
  private empty = false;
  private loadedAt: Date | undefined;
  private lastRefreshAt: Date | undefined;
  private lastRefreshMono: number | undefined;
  private source = SnapshotSource.None;
  private stale = false;
  private initialized = false;
  private stopping = false;
  private closed = false;
  private lastError = '';
  private lastErrorAt: Date | undefined;
  private lastErrorOperation = '';
  private sseConnected = false;
  private lastSseEventAt?: Date;
  private workers: DeliveryWorkers | undefined;
  private initializing: Promise<boolean> | undefined;
  private refreshQueue: Promise<void> = Promise.resolve();

  constructor(readonly config: ResolvedConfig, readonly telemetry: Telemetry, private readonly events: RuntimeEvents) {
    this.transport = new Transport(config);
    this.logger = config.logger;
    if (config.initialSnapshot) {
      const snapshot = new Snapshot(config.initialSnapshot);
      this.verifyScope(snapshot);
      snapshot.verify({}, config.requireSignedSnapshots);
      this.snapshot = snapshot;
      this.loadedAt = new Date();
      this.source = SnapshotSource.Initial;
    }
  }

  async initialize(): Promise<boolean> {
    if (this.closed) throw new Error('provider is shut down');
    if (this.initialized) return this.stale;
    if (this.initializing) return this.initializing;
    const operation = this.initializeOnce();
    this.initializing = operation;
    try { return await operation; }
    finally { if (this.initializing === operation) this.initializing = undefined; }
  }

  private async initializeOnce(): Promise<boolean> {
    this.stopping = false;
    if (this.config.mode === Mode.RemoteOfrep) {
      this.initialized = true;
      this.lastRefreshAt = new Date();
      this.lastRefreshMono = performance.now();
      return false;
    }
    await this.syncCacheState();
    if (this.snapshot) await this.guardSnapshot(this.snapshot);
    await this.enqueue(() => this.loadCache());
    if (this.closed) throw new Error('provider is shut down');
    if (this.config.endpoint) {
      try { await this.refresh(false); }
      catch (error) { if (!this.snapshot) throw new Error(`initial snapshot refresh failed: ${message(error)}`, { cause: error }); }
    }
    if (this.closed) throw new Error('provider is shut down');
    if (!this.snapshot && !this.empty) throw new Error('no valid snapshot is available');
    if (!this.lastRefreshAt) {
      this.lastRefreshAt = this.loadedAt ?? new Date();
      if (!this.loadedAt) this.lastRefreshMono = performance.now();
    }
    if (!this.config.endpoint && this.source === SnapshotSource.Cache) {
      this.failure('refresh', 'using cached snapshot without an endpoint');
      this.stale = true;
    }
    this.initialized = true;
    if (this.config.endpoint) {
      this.workers = new DeliveryWorkers(this);
      this.workers.start();
    }
    return this.stale;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    const wasActive = this.initialized || this.workers !== undefined;
    if (wasActive) { this.stopping = true; this.initialized = false; }
    await this.initializing?.catch(() => undefined);
    await this.workers?.stop();
    this.workers = undefined;
    await this.refreshQueue;
    if (wasActive) { this.stopping = false; this.setSseConnected(false); }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.refreshQueue.then(work);
    this.refreshQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async refresh(emitEvents = true): Promise<void> {
    if (this.closed) throw new Error('provider is shut down');
    if (!this.config.endpoint) throw new Error('refresh requires an endpoint');
    await this.enqueue(() => this.telemetry.operation('gfeature.snapshot.refresh', async () => {
      if (this.closed) throw new Error('provider is shut down');
      try { await this.fetchSnapshot(emitEvents); }
      catch (error) { this.markRefreshFailure(error, emitEvents); throw error; }
    }));
  }

  readyForEvaluation(): boolean { return this.initialized && !this.closed; }
  isClosed(): boolean { return this.closed; }

  async evaluate<T extends JsonValue>(flagKey: string, defaultValue: T, context: JsonObject, failure?: Resolution<T>): Promise<Resolution<T>> {
    if (!this.readyForEvaluation()) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider is not initialized');
    try { await this.syncCacheState(); }
    catch { return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'snapshot cache state is unavailable'); }
    if (!this.readyForEvaluation()) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider is not initialized');
    if (this.empty) return errorResolution(defaultValue, 'FLAG_NOT_FOUND', 'published snapshot view is empty');
    const snapshot = this.snapshot;
    if (!snapshot) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider has no usable snapshot');
    if (this.stale && this.lastRefreshAt) {
      const wallAge = Date.now() - this.lastRefreshAt.getTime();
      const monoAge = this.lastRefreshMono !== undefined ? performance.now() - this.lastRefreshMono : wallAge;
      const age = wallAge < 0 ? monoAge : Math.max(wallAge, monoAge);
      if (age < 0 || age > this.config.maxStaleMs) return errorResolution(defaultValue, 'GENERAL', 'snapshot exceeded max stale duration');
    }
    const result = failure ?? snapshot.evaluate(flagKey, defaultValue, context);
    if (result.errorCode) snapshot.annotateFallback(flagKey, result);
    if (this.stale && !result.errorCode) result.reason = 'STALE';
    if (this.loadedAt) result.metadata['gfeature.snapshot_age_ms'] = Math.max(0, Date.now() - this.loadedAt.getTime());
    return result;
  }

  currentSnapshot(): Snapshot | undefined { return this.snapshot; }

  cacheStateForStream(): StreamCheckpoint { return { cache: this.cacheState, authority: this.authoritySequence }; }

  async rejectStreamAuthorization(state: StreamCheckpoint, status: number): Promise<void> {
    const operation = this.refreshQueue.then(async () => {
      if (this.closed) return;
      await this.syncCacheState();
      if (state.authority !== this.authoritySequence || !sameCacheState(state.cache, this.cacheState)) return;
      await this.invalidateSnapshot();
      this.markRefreshFailure(new Error(`SSE endpoint returned HTTP ${status}`), true);
    });
    this.refreshQueue = operation.catch(() => undefined);
    await operation;
  }

  diagnostics(): Diagnostics {
    let state = ProviderState.NotReady;
    if (this.stopping) state = ProviderState.Stopping;
    else if (this.initialized && this.stale) state = ProviderState.Stale;
    else if (this.initialized && (this.config.mode === Mode.RemoteOfrep || this.snapshot || this.empty)) state = ProviderState.Ready;
    return {
      state,
      mode: this.config.mode,
      project: this.config.project,
      environment: this.config.environment,
      revision: this.snapshot?.revision ?? (this.empty ? this.cacheState.emptyRevision : 0),
      etag: this.snapshot?.etag ?? '',
      snapshotSource: this.source,
      ...(this.loadedAt ? { loadedAt: new Date(this.loadedAt) } : {}),
      ...(this.lastRefreshAt ? { lastRefreshAt: new Date(this.lastRefreshAt) } : {}),
      lastError: this.lastError,
      ...(this.lastErrorAt ? { lastErrorAt: new Date(this.lastErrorAt) } : {}),
      lastErrorOperation: this.lastErrorOperation,
      sseConnected: this.sseConnected,
      ...(this.lastSseEventAt ? { lastSseEventAt: new Date(this.lastSseEventAt) } : {}),
    };
  }

  updateTrustedSigningKeys(_keys: Record<string, TrustedKey>): void {
    if (this.closed) throw new Error('provider is shut down');
    throw new Error('snapshot signing is disabled');
  }

  setSseConnected(connected: boolean): void {
    this.sseConnected = connected;
    if (connected) this.clearError('sse');
  }

  recordSseEvent(type: string): void {
    this.lastSseEventAt = new Date();
    this.telemetry.recordSseEvent(type);
  }

  recordError(operation: string, error: unknown): void {
    this.failure(operation, message(error));
    this.logger.warn('gfeature operation failed', error);
  }

  clearError(operation: string): void {
    if (this.lastErrorOperation === operation) {
      this.lastError = '';
      this.lastErrorAt = undefined;
      this.lastErrorOperation = '';
    }
  }

  private async loadCache(): Promise<void> {
    let cached;
    const state = this.cacheState;
    try {
      cached = await loadCache(this.config, {}, state);
      await this.syncCacheState();
      if (!sameCacheState(state, this.cacheState)) return;
    }
    catch (error) { this.logger.warn('gfeature cache load failed', error); return; }
    if (!cached || cached.snapshot.revision <= this.emptyFloor ||
        (this.snapshot && this.snapshot.revision >= cached.snapshot.revision)) return;
    try {
      cached.snapshot.verifyDeliveredIntegrity({}, this.config.requireSignedSnapshots);
      this.verifyScope(cached.snapshot);
      if (this.snapshot && this.snapshot.revision >= cached.snapshot.revision) return;
      await this.guardSnapshot(cached.snapshot);
      await this.syncCacheState();
      if (!sameCacheState(state, this.cacheState)) return;
      if (this.snapshot && this.snapshot.revision >= cached.snapshot.revision) return;
    } catch (error) {
      this.logger.warn('gfeature cached snapshot trust changed while loading', error);
      return;
    }
    this.snapshot = cached.snapshot;
    this.loadedAt = cached.modifiedAt;
    this.lastRefreshMono = undefined;
    this.source = SnapshotSource.Cache;
  }

  private async fetchSnapshot(emitEvents: boolean): Promise<void> {
    await this.syncCacheState();
    const state = this.cacheState;
    const current = this.snapshot;
    const headers: Record<string, string> = {};
    if (current?.etag) headers['if-none-match'] = current.etag;
    const response = await this.transport.request(
      'GET',
      this.config.clientToken ? `${this.config.endpoint}/snapshot` : `${this.config.endpoint}/api/v1/runtime/projects/${encodeURIComponent(this.config.project)}/environments/${encodeURIComponent(this.config.environment)}/snapshot`,
      undefined,
      headers,
      'snapshot',
    );
    await this.syncCacheState();
    if (!sameCacheState(state, this.cacheState)) throw new Error('snapshot request superseded by cache invalidation');
    const responseEtag = response.headers.get('etag');
    if (response.status === 304) {
      if (!current?.etag || (responseEtag && tagForWeakComparison(responseEtag) !== tagForWeakComparison(current.etag))) {
        throw new Error('snapshot endpoint returned 304 without a matching conditional request');
      }
      this.markRefreshSuccess(current.revision, SnapshotSource.Endpoint, emitEvents);
      await saveCache(this.config, current, {}, state).catch((error) => this.logger.warn('gfeature cache write failed', error));
      return;
    }
    if (response.status !== 200) {
      const revision = response.status === 404 ? emptyViewRevision(response.body) : 0;
      if (revision) {
        await this.applyEmptyView(revision, current, emitEvents);
        return;
      }
      if (response.status < 500 && response.status !== 408 && response.status !== 429) await this.invalidateSnapshot();
      throw new Error(`snapshot endpoint returned HTTP ${response.status}`);
    }
    const candidate = Snapshot.fromJson(response.body);
    candidate.verifyDeliveredIntegrity({}, this.config.requireSignedSnapshots);
    this.verifyScope(candidate);
    if (responseEtag && tagForWeakComparison(responseEtag) !== tagForWeakComparison(candidate.etag)) throw new Error('snapshot response ETag does not match the snapshot document');
    if (candidate.revision <= this.emptyFloor) {
      throw new Error(`snapshot revision ${candidate.revision} is at or below empty-view revision ${this.emptyFloor}`);
    }
    if (current && candidate.revision < current.revision) throw new Error(`snapshot revision regressed from ${current.revision} to ${candidate.revision}`);
    if (current && candidate.revision === current.revision && !sameRevision(current, candidate)) throw new Error(`snapshot revision ${candidate.revision} changed immutable content`);
    await this.guardSnapshot(candidate);
    await this.syncCacheState();
    if (!sameCacheState(state, this.cacheState)) throw new Error('snapshot request superseded by cache invalidation');
    const wasEmpty = this.empty;
    const recovering = this.stale || wasEmpty || (this.initialized && !current);
    this.snapshot = candidate;
    this.empty = false;
    this.loadedAt = new Date();
    this.lastRefreshAt = new Date();
    this.lastRefreshMono = performance.now();
    this.stale = false;
    this.source = SnapshotSource.Endpoint;
    this.authoritySequence++;
    this.clearError('refresh');
    if (emitEvents && recovering) this.events.ready(candidate.revision);
    if (emitEvents && wasEmpty) this.events.changed(Object.keys(candidate.data.flags as JsonObject).sort(), candidate.revision);
    else if (emitEvents && current && current.revision !== candidate.revision) this.events.changed(changedFlagKeys(current, candidate), candidate.revision);
    await saveCache(this.config, candidate, {}, state).catch((error) => this.logger.warn('gfeature cache write failed', error));
  }

  private async syncCacheState(): Promise<void> {
    if (!this.config.cacheDir) return;
    while (true) {
      const previous = this.cacheState;
      try {
        const state = await readCacheState(this.config);
        if (previous !== this.cacheState) continue;
        if (sameCacheState(state, previous)) return;
        if (state.emptyRevision < previous.emptyRevision || (previous.epoch && !state.epoch)) {
          throw new Error('snapshot cache invalidation disappeared');
        }
        if (state.epoch !== previous.epoch || this.empty || (this.snapshot && this.snapshot.revision <= state.emptyRevision)) {
          this.clearSnapshot();
        }
        this.cacheState = state;
        this.emptyFloor = Math.max(this.emptyFloor, state.emptyRevision);
        return;
      } catch (error) {
        if (previous !== this.cacheState) continue;
        this.clearSnapshot();
        throw error;
      }
    }
  }

  private clearSnapshot(): void {
    this.snapshot = undefined;
    this.empty = false;
    this.loadedAt = undefined;
    this.lastRefreshAt = undefined;
    this.stale = false;
    this.source = SnapshotSource.None;
  }

  private async invalidateSnapshot(revision = 0): Promise<void> {
    this.clearSnapshot();
    this.emptyFloor = Math.max(this.emptyFloor, revision);
    this.cacheState = await persistInvalidation(this.config, this.cacheState, revision);
  }

  private async applyEmptyView(revision: number, current: Snapshot | undefined, emitEvents: boolean): Promise<void> {
    if (revision < this.emptyFloor || (current && revision <= current.revision)) {
      throw new Error('VIEW_EMPTY revision is older than or conflicts with an applied revision');
    }
    const recovering = this.stale || (this.initialized && !this.empty && !current);
    await this.invalidateSnapshot(revision);
    this.empty = true;
    this.markRefreshSuccess(revision, SnapshotSource.Endpoint, false);
    if (emitEvents && recovering) this.events.ready(revision);
    if (emitEvents && current) this.events.changed(Object.keys(current.data.flags as JsonObject).sort(), revision);
  }

  private markRefreshSuccess(revision: number, source: SnapshotSource, emitEvents: boolean): void {
    const wasStale = this.stale;
    this.lastRefreshAt = new Date();
    this.lastRefreshMono = performance.now();
    this.stale = false;
    this.source = source;
    this.authoritySequence++;
    this.clearError('refresh');
    if (emitEvents && wasStale) this.events.ready(revision);
  }

  private markRefreshFailure(error: unknown, emitEvents: boolean): void {
    const hadSnapshot = !!this.snapshot;
    const wasStale = this.stale;
    this.stale = hadSnapshot;
    this.failure('refresh', message(error));
    this.logger.warn('gfeature snapshot refresh failed', error);
    if (emitEvents && hadSnapshot && !wasStale) this.events.stale(message(error));
    else if (emitEvents && !hadSnapshot) this.events.error(message(error));
  }

  private failure(operation: string, error: string): void {
    this.lastError = error;
    this.lastErrorAt = new Date();
    this.lastErrorOperation = operation;
  }

  private verifyScope(snapshot: Snapshot): void {
    if (!matchesSnapshotScope(this.config, snapshot)) {
      throw new Error(`snapshot scope mismatch (project ${snapshot.project}, environment ${snapshot.environment})`);
    }
  }

  private async guardSnapshot(snapshot: Snapshot): Promise<void> {
    const guard = this.config.snapshotRevisionGuard;
    if (!guard) return;
    try { await guard.checkAndAdvance(checkpointForSnapshot(snapshot)); }
    catch (error) { throw new Error(`snapshot revision guard rejected checkpoint: ${message(error)}`, { cause: error }); }
  }
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function emptyViewRevision(body: Uint8Array): number {
  if (body.byteLength > 4096) return 0;
  try {
    const parsed = parseJsonObject(new TextDecoder('utf-8', { fatal: true }).decode(body));
    const metadata = parsed.metadata;
    if (parsed.errorCode === 'VIEW_EMPTY' && metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
      const revision = metadata.revision;
      if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0) return revision;
    }
  } catch { /* malformed responses are ordinary 404s */ }
  return 0;
}

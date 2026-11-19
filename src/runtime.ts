import { loadCache, saveCache } from './cache.js';
import type { ResolvedConfig } from './config.js';
import { DeliveryWorkers } from './delivery.js';
import { changedFlagKeys, sameRevision } from './revision.js';
import { errorResolution } from './resolution.js';
import { checkpointForSnapshot } from './revision-guard.js';
import { Snapshot } from './snapshot.js';
import { Telemetry } from './telemetry.js';
import { Transport } from './transport.js';
import { copyTrustedKeys } from './trusted-keys.js';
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

export class SnapshotRuntime {
  readonly transport: Transport;
  readonly logger;
  private snapshot?: Snapshot;
  private loadedAt?: Date;
  private lastRefreshAt?: Date;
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
  private trustedKeys: Record<string, TrustedKey>;

  constructor(readonly config: ResolvedConfig, readonly telemetry: Telemetry, private readonly events: RuntimeEvents) {
    this.transport = new Transport(config);
    this.logger = config.logger;
    this.trustedKeys = copyTrustedKeys(config.trustedSigningKeys);
    if (config.initialSnapshot) {
      const snapshot = new Snapshot(config.initialSnapshot);
      this.verifyScope(snapshot);
      snapshot.verify(this.trustedKeys, config.requireSignedSnapshots);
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
      return false;
    }
    if (this.snapshot) await this.guardSnapshot(this.snapshot);
    await this.loadCache();
    if (this.closed) throw new Error('provider is shut down');
    if (this.config.endpoint) {
      try { await this.refresh(false); }
      catch (error) { if (!this.snapshot) throw new Error(`initial snapshot refresh failed: ${message(error)}`, { cause: error }); }
    }
    if (this.closed) throw new Error('provider is shut down');
    if (!this.snapshot) throw new Error('no valid snapshot is available');
    if (!this.lastRefreshAt) this.lastRefreshAt = this.loadedAt ?? new Date();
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

  async refresh(emitEvents = true): Promise<void> {
    if (this.closed) throw new Error('provider is shut down');
    if (!this.config.endpoint) throw new Error('refresh requires an endpoint');
    const operation = this.refreshQueue.then(() => this.telemetry.operation('gfeature.snapshot.refresh', async () => {
      if (this.closed) throw new Error('provider is shut down');
      try { await this.fetchSnapshot(emitEvents); }
      catch (error) { this.markRefreshFailure(error, emitEvents); throw error; }
    }));
    this.refreshQueue = operation.catch(() => undefined);
    await operation;
  }

  readyForEvaluation(): boolean { return this.initialized && !this.closed; }
  isClosed(): boolean { return this.closed; }

  evaluate<T extends JsonValue>(flagKey: string, defaultValue: T, context: JsonObject): Resolution<T> {
    if (!this.readyForEvaluation()) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider is not initialized');
    const snapshot = this.snapshot;
    if (!snapshot) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider has no usable snapshot');
    if (this.stale && this.lastRefreshAt) {
      const age = Date.now() - this.lastRefreshAt.getTime();
      if (age < 0 || age > this.config.maxStaleMs) return errorResolution(defaultValue, 'GENERAL', 'snapshot exceeded max stale duration');
    }
    const result = snapshot.evaluate(flagKey, defaultValue, context);
    if (this.stale && !result.errorCode) result.reason = 'STALE';
    if (this.loadedAt) result.metadata['gfeature.snapshot_age_ms'] = Math.max(0, Date.now() - this.loadedAt.getTime());
    return result;
  }

  currentSnapshot(): Snapshot | undefined { return this.snapshot; }

  diagnostics(): Diagnostics {
    let state = ProviderState.NotReady;
    if (this.stopping) state = ProviderState.Stopping;
    else if (this.initialized && this.stale) state = ProviderState.Stale;
    else if (this.initialized) state = ProviderState.Ready;
    return {
      state,
      mode: this.config.mode,
      project: this.config.project,
      environment: this.config.environment,
      revision: this.snapshot?.revision ?? 0,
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

  updateTrustedSigningKeys(keys: Record<string, TrustedKey>): void {
    if (this.closed) throw new Error('provider is shut down');
    for (const [key, value] of Object.entries(keys)) if (!key || !value) throw new Error(`trusted signing key ${JSON.stringify(key)} is invalid`);
    const copy = copyTrustedKeys(keys);
    this.snapshot?.verify(copy, this.config.requireSignedSnapshots);
    this.trustedKeys = copy;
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
    try { cached = await loadCache(this.config, this.trustedKeys); }
    catch (error) { this.logger.warn('gfeature cache load failed', error); return; }
    if (!cached || (this.snapshot && this.snapshot.revision >= cached.snapshot.revision)) return;
    try {
      const verifiedKeys = this.trustedKeys;
      cached.snapshot.verify(verifiedKeys, this.config.requireSignedSnapshots);
      this.verifyScope(cached.snapshot);
      await this.guardSnapshot(cached.snapshot);
      if (verifiedKeys !== this.trustedKeys) cached.snapshot.verify(this.trustedKeys, this.config.requireSignedSnapshots);
    } catch (error) {
      this.logger.warn('gfeature cached snapshot trust changed while loading', error);
      return;
    }
    this.snapshot = cached.snapshot;
    this.loadedAt = cached.modifiedAt;
    this.source = SnapshotSource.Cache;
  }

  private async fetchSnapshot(emitEvents: boolean): Promise<void> {
    const current = this.snapshot;
    const headers: Record<string, string> = {};
    if (current?.etag) headers['if-none-match'] = current.etag;
    const response = await this.transport.request(
      'GET',
      this.config.clientToken ? `${this.config.endpoint}/snapshot` : `${this.config.endpoint}/api/v1/runtime/projects/${encodeURIComponent(this.config.project)}/environments/${encodeURIComponent(this.config.environment)}/snapshot`,
      undefined,
      headers,
    );
    if (response.status === 304) {
      if (!current) throw new Error('snapshot endpoint returned 304 without a current snapshot');
      this.markRefreshSuccess(current.revision, SnapshotSource.Endpoint, emitEvents);
      await saveCache(this.config, current, this.trustedKeys).catch((error) => this.logger.warn('gfeature cache write failed', error));
      return;
    }
    if (response.status !== 200) throw new Error(`snapshot endpoint returned HTTP ${response.status}`);
    const candidate = Snapshot.fromJson(response.body);
    const verifiedKeys = this.trustedKeys;
    candidate.verify(verifiedKeys, this.config.requireSignedSnapshots);
    this.verifyScope(candidate);
    if (current && candidate.revision < current.revision) throw new Error(`snapshot revision regressed from ${current.revision} to ${candidate.revision}`);
    if (current && candidate.revision === current.revision && !sameRevision(current, candidate)) throw new Error(`snapshot revision ${candidate.revision} changed immutable content`);
    await this.guardSnapshot(candidate);
    if (verifiedKeys !== this.trustedKeys) candidate.verify(this.trustedKeys, this.config.requireSignedSnapshots);
    const wasStale = this.stale;
    this.snapshot = candidate;
    this.loadedAt = new Date();
    this.lastRefreshAt = new Date();
    this.stale = false;
    this.source = SnapshotSource.Endpoint;
    this.clearError('refresh');
    if (emitEvents && wasStale) this.events.ready(candidate.revision);
    if (emitEvents && current && current.revision !== candidate.revision) this.events.changed(changedFlagKeys(current, candidate), candidate.revision);
    await saveCache(this.config, candidate, this.trustedKeys).catch((error) => this.logger.warn('gfeature cache write failed', error));
  }

  private markRefreshSuccess(revision: number, source: SnapshotSource, emitEvents: boolean): void {
    const wasStale = this.stale;
    this.lastRefreshAt = new Date();
    this.stale = false;
    this.source = source;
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
    if (snapshot.project !== this.config.project || snapshot.environment !== this.config.environment) {
      throw new Error(`snapshot scope is ${snapshot.project}/${snapshot.environment}, want ${this.config.project}/${this.config.environment}`);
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

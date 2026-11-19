import {
  ErrorCode,
  OpenFeatureEventEmitter,
  ProviderEvents,
  type EvaluationContext,
  type Hook,
  type JsonValue as OpenFeatureJsonValue,
  type Logger,
  type Provider,
  type ResolutionDetails,
  type TrackingEventDetails,
} from '@openfeature/server-sdk';
import type { GFeatureConfig } from './config.js';
import { resolveProviderConfig } from './config.js';
import { contextObject, OfrepClient } from './ofrep.js';
import { errorResolution } from './resolution.js';
import { SnapshotRuntime } from './runtime.js';
import { Telemetry, TelemetryHook } from './telemetry.js';
import {
  Mode,
  type Diagnostics,
  type JsonObject,
  type JsonValue,
  type Resolution,
  type TrackingEvent,
  type TrustedKey,
} from './types.js';

export class GFeatureProvider implements Provider {
  readonly runsOn = 'server' as const;
  readonly metadata = { name: 'gfeature' } as const;
  readonly events = new OpenFeatureEventEmitter();
  readonly hooks: Hook[];
  private readonly config;
  private readonly telemetry: Telemetry;
  private readonly runtime: SnapshotRuntime;
  private readonly ofrep: OfrepClient;
  private initializing: Promise<void> | undefined;
  private readonly healthChecks = new Set<Promise<void>>();

  constructor(config: GFeatureConfig) {
    this.config = resolveProviderConfig(config);
    this.telemetry = new Telemetry(this.config);
    this.hooks = this.telemetry.enabled ? [new TelemetryHook(this.telemetry)] : [];
    this.runtime = new SnapshotRuntime(this.config, this.telemetry, {
      stale: (message) => this.events.emit(ProviderEvents.Stale, { message }),
      ready: (revision) => this.events.emit(ProviderEvents.Ready, { message: 'gfeature snapshot refresh recovered', metadata: { revision } }),
      changed: (flagsChanged, revision) => this.events.emit(ProviderEvents.ConfigurationChanged, { flagsChanged, message: 'gfeature snapshot changed', metadata: { revision } }),
      error: (message) => this.events.emit(ProviderEvents.Error, { message }),
    });
    this.ofrep = new OfrepClient(this.config, this.runtime.transport, this.telemetry);
  }

  async initialize(_context?: EvaluationContext): Promise<void> {
    if (this.runtime.isClosed()) throw new Error('provider is shut down');
    if (this.runtime.readyForEvaluation()) return;
    if (this.initializing) return this.initializing;
    const operation = this.initializeOnce();
    this.initializing = operation;
    try { await operation; }
    finally { if (this.initializing === operation) this.initializing = undefined; }
  }

  private async initializeOnce(): Promise<void> {
    try {
      if (this.config.mode === Mode.RemoteOfrep && !this.config.disableRemoteHealthCheck) await this.checkHealth();
      await this.runtime.initialize();
      this.runtime.clearError('init');
    } catch (error) {
      this.runtime.recordError('init', error);
      throw error;
    }
  }

  async onClose(): Promise<void> {
    const closing = this.runtime.shutdown();
    await Promise.allSettled([
      ...(this.initializing ? [this.initializing] : []),
      ...this.healthChecks,
    ]);
    await closing;
  }

  resolveBooleanEvaluation(flagKey: string, defaultValue: boolean, context: EvaluationContext, _logger: Logger): Promise<ResolutionDetails<boolean>> {
    return this.resolveTyped(flagKey, defaultValue, context, (value): value is boolean => typeof value === 'boolean', 'boolean');
  }

  resolveStringEvaluation(flagKey: string, defaultValue: string, context: EvaluationContext, _logger: Logger): Promise<ResolutionDetails<string>> {
    return this.resolveTyped(flagKey, defaultValue, context, (value): value is string => typeof value === 'string', 'string');
  }

  resolveNumberEvaluation(flagKey: string, defaultValue: number, context: EvaluationContext, _logger: Logger): Promise<ResolutionDetails<number>> {
    return this.resolveTyped(flagKey, defaultValue, context, (value): value is number => typeof value === 'number' && Number.isFinite(value), 'number');
  }

  async resolveObjectEvaluation<T extends OpenFeatureJsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext, _logger: Logger): Promise<ResolutionDetails<T>> {
    const result = await this.resolve(flagKey, defaultValue as JsonValue, context);
    if ((typeof result.value !== 'object' || result.value === null) && !result.errorCode) {
      return details(errorResolution(defaultValue as JsonValue, 'TYPE_MISMATCH', 'resolved value is not an object')) as ResolutionDetails<T>;
    }
    return details(result) as ResolutionDetails<T>;
  }

  track(trackingEventName: string, context: EvaluationContext, trackingEventDetails: TrackingEventDetails): void {
    if (!this.runtime.readyForEvaluation()) {
      const error = new Error('provider is not initialized');
      this.runtime.recordError('track', error);
      this.telemetry.recordTracking(trackingEventName, error);
      return;
    }
    let event: TrackingEvent;
    try {
      const normalizedContext = contextObject(context);
      const { value = 0, ...attributes } = trackingEventDetails;
      if (!Number.isFinite(value)) throw new Error('tracking value must be finite');
      event = {
        name: trackingEventName,
        targetingKey: typeof normalizedContext.targetingKey === 'string' ? normalizedContext.targetingKey : '',
        context: normalizedContext,
        value,
        attributes: contextObject(attributes),
      };
    } catch (error) {
      this.runtime.recordError('track', error);
      this.telemetry.recordTracking(trackingEventName, error);
      return;
    }
    void Promise.resolve().then(() => {
      if (!this.runtime.readyForEvaluation()) throw new Error('provider is not initialized');
      return this.config.trackingHandler?.(event);
    }).then(
      () => { this.runtime.clearError('track'); this.telemetry.recordTracking(trackingEventName); },
      (error) => { this.runtime.recordError('track', error); this.telemetry.recordTracking(trackingEventName, error); },
    );
  }

  async refresh(): Promise<void> {
    if (this.config.mode !== Mode.LocalSnapshot) throw new Error('refresh is only available in local snapshot mode');
    await this.runtime.refresh();
  }

  async checkHealth(): Promise<void> {
    if (this.runtime.isClosed()) throw new Error('provider is shut down');
    if (!this.config.endpoint) throw new Error('health check requires an endpoint');
    const operation = this.checkHealthOnce();
    this.healthChecks.add(operation);
    try { await operation; }
    finally { this.healthChecks.delete(operation); }
  }

  private async checkHealthOnce(): Promise<void> {
    try { await this.ofrep.checkHealth(); this.runtime.clearError('health'); }
    catch (error) { this.runtime.recordError('health', error); throw error; }
  }

  diagnostics(): Diagnostics { return this.runtime.diagnostics(); }
  updateTrustedSigningKeys(keys: Record<string, TrustedKey>): void { this.runtime.updateTrustedSigningKeys(keys); }

  private async resolveTyped<T extends boolean | number | string>(flagKey: string, defaultValue: T, context: EvaluationContext, predicate: (value: JsonValue) => value is T, label: string): Promise<ResolutionDetails<T>> {
    const result = await this.resolve(flagKey, defaultValue, context);
    if (!predicate(result.value) && !result.errorCode) return details(errorResolution(defaultValue, 'TYPE_MISMATCH', `resolved value is not ${label}`));
    return details(result as Resolution<T>);
  }

  private async resolve<T extends JsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext): Promise<Resolution<T>> {
    let normalized: JsonObject;
    try { normalized = contextObject(context); }
    catch (error) { return errorResolution(defaultValue, 'INVALID_CONTEXT', message(error)); }
    return this.telemetry.evaluation(flagKey, async () => !this.runtime.readyForEvaluation()
      ? errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider is not initialized')
      : this.config.mode === Mode.RemoteOfrep
      ? this.ofrep.evaluate(flagKey, defaultValue, normalized)
      : this.runtime.evaluate(flagKey, defaultValue, normalized));
  }
}

function details<T extends JsonValue>(result: Resolution<T>): ResolutionDetails<T> {
  return {
    value: result.value,
    reason: result.reason,
    flagMetadata: result.metadata,
    ...(result.variant !== undefined ? { variant: result.variant } : {}),
    ...(result.errorCode ? { errorCode: errorCode(result.errorCode) } : {}),
    ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
  };
}

function errorCode(value: string): ErrorCode {
  return (Object.values(ErrorCode) as string[]).includes(value) ? value as ErrorCode : ErrorCode.GENERAL;
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

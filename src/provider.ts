import {
  ErrorCode,
  MultiProvider,
  FirstMatchStrategy,
  FirstSuccessfulStrategy,
  OpenFeature,
  OpenFeatureEventEmitter,
  ProviderEvents,
  throwAggregateErrorFromPromiseResults,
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
import { matchesRuntimeType } from './validation.js';
import { errorResolution } from './resolution.js';
import { SnapshotRuntime } from './runtime.js';
import { Telemetry, TelemetryHook } from './telemetry.js';
import { decisionReporters } from './decision-observation.js';
import {
  Mode,
  type Diagnostics,
  type JsonObject,
  type JsonValue,
  type Resolution,
  type TrackingEvent,
  type TrustedKey,
} from './types.js';

// OpenFeature sends a single tracking call to every eligible child. Keep the
// dispatch synchronous so separate payments can reuse the same caller context.
let paymentDispatch: { context: EvaluationContext; children: GFeatureProvider[] } | undefined;
interface SharedLifecycle {
  acquire(owner: Provider, context?: EvaluationContext): Promise<void>;
  release(owner: Provider): Promise<void>;
}
const sharedLifecycles = new WeakMap<Provider, SharedLifecycle>();
const externalOwners = new WeakMap<Provider, Set<MultiProvider>>();

function hasGFeature(provider: Provider): provider is GFeatureProvider | MultiProvider {
  return provider instanceof GFeatureProvider ||
    (provider instanceof MultiProvider && provider.providerEntries.some(entry => hasGFeature(entry.provider)));
}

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
  private readonly pendingTracks = new Set<Promise<void>>();
  private readonly healthChecks = new Set<Promise<void>>();

  static {
    // Core checks allProviders immediately after replacing a direct binding.
    // Count the outgoing provider if a GFeature composite still owns it.
    const setProvider = OpenFeature['setAwaitableProvider'].bind(OpenFeature);
    let outgoing: Provider | undefined;
    Object.defineProperty(OpenFeature, 'allProviders', {
      configurable: true,
      get(): Provider[] {
        const bound: Provider[] = Reflect.get(Object.getPrototypeOf(OpenFeature), 'allProviders', OpenFeature);
        return outgoing && externalOwners.get(outgoing)?.size ? [...bound, outgoing] : bound;
      },
    });
    OpenFeature['setAwaitableProvider'] = (domainOrProvider, provider) => {
      const previous = outgoing;
      outgoing = OpenFeature.getProvider(typeof domainOrProvider === 'string' ? domainOrProvider : undefined);
      try { return setProvider(domainOrProvider, provider); }
      finally { outgoing = previous; }
    };

    const initialize = MultiProvider.prototype.initialize;
    MultiProvider.prototype.initialize = async function (context) {
      if (!hasGFeature(this)) {
        return initialize.call(this, context);
      }
      const results = await Promise.allSettled(this.providerEntries.map(async ({ provider }) => {
        if (hasGFeature(provider)) return GFeatureProvider.share(provider).acquire(this, context);
        if (provider.onClose) {
          const owners = externalOwners.get(provider) ?? new Set<MultiProvider>();
          owners.add(this);
          externalOwners.set(provider, owners);
        }
        return provider.initialize?.(context);
      }));
      if (this['evaluationStrategy'] instanceof FirstSuccessfulStrategy && results.some(r => r.status === 'fulfilled')) return;
      throwAggregateErrorFromPromiseResults(results, this.providerEntries);
    };
    const onClose = MultiProvider.prototype.onClose;
    MultiProvider.prototype.onClose = async function () {
      if (!hasGFeature(this)) {
        return onClose.call(this);
      }
      const results = await Promise.allSettled(this.providerEntries.map(async ({ provider }) => {
        const shared = sharedLifecycles.get(provider);
        if (shared) return shared.release(this);
        const owners = externalOwners.get(provider);
        if (owners && (!owners.delete(this) || owners.size > 0 || OpenFeature['allProviders'].includes(provider))) return;
        return provider.onClose?.();
      }));
      throwAggregateErrorFromPromiseResults(results, this.providerEntries);
    };
    const track = MultiProvider.prototype.track;
    MultiProvider.prototype.track = function (name, context, details) {
      const strategy = this['evaluationStrategy'];
      if (paymentDispatch?.context === context ||
          !(strategy instanceof FirstSuccessfulStrategy || strategy instanceof FirstMatchStrategy) || !hasGFeature(this)) {
        return track.call(this, name, context, details);
      }
      const parent = paymentDispatch;
      const children: GFeatureProvider[] = [];
      paymentDispatch = { context, children };
      try { track.call(this, name, context, details); }
      finally { paymentDispatch = parent; }
      const ready = children.filter(child => child.runtime.readyForEvaluation());
      const reporter = ready.find(child => child.config.trackingHandler) ?? ready[0] ?? children[0];
      reporter?.track(name, context, details);
    };
  }

  constructor(config: GFeatureConfig) {
    this.config = resolveProviderConfig(config);
    this.telemetry = new Telemetry(this.config);
    if (this.telemetry.enabled) decisionReporters.set(this, this.telemetry);
    this.hooks = this.telemetry.enabled ? [new TelemetryHook(this.telemetry)] : [];
    this.runtime = new SnapshotRuntime(this.config, this.telemetry, {
      stale: (message) => this.events.emit(ProviderEvents.Stale, { message }),
      ready: (revision) => this.events.emit(ProviderEvents.Ready, { message: 'gfeature snapshot refresh recovered', metadata: { revision } }),
      changed: (flagsChanged, revision) => this.events.emit(ProviderEvents.ConfigurationChanged, { flagsChanged, message: 'gfeature snapshot changed', metadata: { revision } }),
      error: (message) => this.events.emit(ProviderEvents.Error, { message }),
    });
    this.ofrep = new OfrepClient(this.config, this.runtime.transport, this.telemetry);
  }

  // OpenFeature tracks top-level bindings. When a child is first shared, keep
  // its direct binding and each composite alive until their own close calls.
  private static share(provider: GFeatureProvider | MultiProvider): SharedLifecycle {
    const shared = sharedLifecycles.get(provider);
    if (shared) return shared;
    const owners = new Set<Provider>();
    if (OpenFeature['allProviders'].includes(provider) ||
        (provider instanceof GFeatureProvider && (provider.initializing || provider.runtime.readyForEvaluation()))) {
      owners.add(provider);
    }
    const initialize = provider.initialize.bind(provider);
    const onClose = provider.onClose.bind(provider);
    let closing: Promise<void> | undefined;
    const acquire = async (owner: Provider, context?: EvaluationContext) => {
      if (closing) throw new Error('provider is shut down');
      owners.add(owner);
      try { await initialize(context); }
      catch (error) { owners.delete(owner); throw error; }
    };
    const release = async (owner: Provider) => {
      owners.delete(owner);
      if (!owners.size) await (closing ??= onClose());
    };
    provider.initialize = context => acquire(provider, context);
    provider.onClose = () => release(provider);
    const lifecycle = { acquire, release };
    sharedLifecycles.set(provider, lifecycle);
    return lifecycle;
  }

  async initialize(_context?: EvaluationContext): Promise<void> {
    if (this.runtime.isClosed()) throw new Error('provider is shut down');
    if (this.initializing) return this.initializing;
    const operation = this.initializeOnce();
    this.initializing = operation;
    try { await operation; }
    finally { if (this.initializing === operation) this.initializing = undefined; }
  }

  private async initializeOnce(): Promise<void> {
    try {
      if (!this.telemetry.metricsConfigured) throw new Error(METRICS_UNAVAILABLE);
      if (this.runtime.isClosed()) throw new Error('provider is shut down');
      if (this.runtime.readyForEvaluation()) return;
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
      ...this.pendingTracks,
    ]);
    await closing;
    await this.telemetry.direct?.flush();
  }

  resolveBooleanEvaluation(flagKey: string, defaultValue: boolean, context: EvaluationContext, _logger: Logger): Promise<ResolutionDetails<boolean>> {
    return this.resolveTyped(flagKey, defaultValue, context, 'boolean');
  }

  resolveStringEvaluation(flagKey: string, defaultValue: string, context: EvaluationContext, _logger: Logger): Promise<ResolutionDetails<string>> {
    return this.resolveTyped(flagKey, defaultValue, context, 'string');
  }

  resolveNumberEvaluation(flagKey: string, defaultValue: number, context: EvaluationContext, _logger: Logger): Promise<ResolutionDetails<number>> {
    return this.resolveTyped(flagKey, defaultValue, context, 'number');
  }

  resolveObjectEvaluation<T extends OpenFeatureJsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext, _logger: Logger): Promise<ResolutionDetails<T>> {
    return this.resolveTyped(flagKey, defaultValue as JsonValue, context, 'object') as Promise<ResolutionDetails<T>>;
  }

  track(trackingEventName: string, context: EvaluationContext, trackingEventDetails: TrackingEventDetails = {}): void {
    if (paymentDispatch?.context === context) { paymentDispatch.children.push(this); return; }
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
    const operation = Promise.resolve().then(() => this.config.trackingHandler?.(event)).then(
      () => { this.runtime.clearError('track'); this.telemetry.recordTracking(trackingEventName); },
      (error) => { this.runtime.recordError('track', error); this.telemetry.recordTracking(trackingEventName, error); },
    ).finally(() => this.pendingTracks.delete(operation));
    this.pendingTracks.add(operation);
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
  /** @deprecated Always fails. Signing keys are unsupported for checksum-only delivery. */
  updateTrustedSigningKeys(keys: Record<string, TrustedKey>): void { this.runtime.updateTrustedSigningKeys(keys); }

  private async resolveTyped<T extends JsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext, type: string): Promise<ResolutionDetails<T>> {
    return details(await this.telemetry.evaluation(flagKey, defaultValue, async () => {
      let normalized: JsonObject;
      try { normalized = contextObject(context); }
      catch (error) {
        const failure = errorResolution(defaultValue, 'INVALID_CONTEXT', message(error));
        if (this.config.mode !== Mode.RemoteOfrep) await this.runtime.evaluate(flagKey, defaultValue, {}, failure);
        return failure;
      }
      if (!this.runtime.readyForEvaluation()) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider is not initialized');
      const result = this.config.mode === Mode.RemoteOfrep
        ? await this.ofrep.evaluate(flagKey, defaultValue, normalized)
        : await this.runtime.evaluate(flagKey, defaultValue, normalized);
      if (!result.errorCode && !matchesRuntimeType(result.value, type)) {
        const failure = errorResolution(defaultValue, 'TYPE_MISMATCH', `resolved value is not ${type}`);
        const version = result.metadata['gfeature.flag_version'];
        if (typeof version === 'string') failure.metadata['gfeature.flag_version'] = version;
        return failure;
      }
      return result;
    }, context));
  }
}

const METRICS_UNAVAILABLE = 'configure OpenTelemetry Metrics by passing telemetry.meterProvider, configure the DataWay OTLP endpoint and headers, or select the DataKit metrics writer';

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

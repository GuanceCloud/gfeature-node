import { logs as stableLogs } from 'gfeature-stable-logs-api';
import { logs as legacyLogs, SeverityNumber } from '@opentelemetry/api-logs';
import {
  context,
  metrics,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type MeterProvider,
  type TracerProvider,
} from '@opentelemetry/api';
import type { EvaluationDetails, FlagValue, Hook, HookContext } from '@openfeature/server-sdk';
import type { ResolvedConfig } from './config.js';
import type { Resolution } from './types.js';
import { DataKitMeter } from './datakit-metrics.js';
import { metadataAttributes, metricMetadataKeys } from './evaluation-metadata.js';
import { VERSION } from './version.js';

const NAME = 'gfeature-node';

function datawayMetricsConfigured(): boolean {
  const env = process.env;
  const protocol = env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL || env.OTEL_EXPORTER_OTLP_PROTOCOL;
  if (env.OTEL_SDK_DISABLED?.toLowerCase() === 'true' || (protocol && protocol !== 'http/protobuf')) return false;
  const endpoint = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || (env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').replace(/\/+$/, '') + '/v1/metrics';
  const headers = env.OTEL_EXPORTER_OTLP_METRICS_HEADERS || env.OTEL_EXPORTER_OTLP_HEADERS || '';
  const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined;
  const exporters = (env.OTEL_METRICS_EXPORTER || 'otlp').split(',').map(name => name.trim());
  return exporters.includes('otlp') && !exporters.includes('none') && !!url && ['http:', 'https:'].includes(url.protocol)
    && url.pathname === '/otel/v1/metrics' && /(?:^|,)\s*x-token=[^,\s]+/i.test(headers)
    && /(?:^|,)\s*to-headless=true\s*(?:,|$)/i.test(headers);
}

export class Telemetry {
  readonly enabled: boolean;
  readonly metricsConfigured: boolean;
  readonly direct: DataKitMeter | undefined;
  private readonly base: Attributes;
  private readonly metricKeys: ReadonlySet<string>;
  private readonly tracer;
  private readonly evaluations;
  private readonly evaluationDuration;
  private readonly refreshes;
  private readonly refreshDuration;
  private readonly healthChecks;
  private readonly healthDuration;
  private readonly sseConnections;
  private readonly sseEvents;
  private readonly hooks;
  private readonly tracking;

  constructor(config: ResolvedConfig) {
    this.enabled = !config.telemetry.disabled;
    this.metricKeys = metricMetadataKeys(config.telemetry.metricMetadataKeys);
    this.base = {
      'gfeature.project': config.project,
      'gfeature.environment': config.environment,
      'gfeature.mode': config.mode,
      'feature_flag.provider.name': 'gfeature',
    };
    const tracerProvider = config.telemetry.tracerProvider as TracerProvider | undefined;
    const meterProvider = config.telemetry.meterProvider as MeterProvider | undefined;
    this.tracer = tracerProvider?.getTracer(NAME, VERSION) ?? trace.getTracer(NAME, VERSION);
    this.direct = this.enabled ? DataKitMeter.configured() : undefined;
    this.metricsConfigured = this.enabled && !!(this.direct || meterProvider || datawayMetricsConfigured());
    const meter = this.direct ?? meterProvider?.getMeter(NAME, VERSION) ?? metrics.getMeter(NAME, VERSION);
    this.evaluations = meter.createCounter('gfeature.evaluations');
    this.evaluationDuration = meter.createHistogram('gfeature.evaluation.duration', { unit: 'ms' });
    this.refreshes = meter.createCounter('gfeature.snapshot.refreshes');
    this.refreshDuration = meter.createHistogram('gfeature.snapshot.refresh.duration', { unit: 'ms' });
    this.healthChecks = meter.createCounter('gfeature.center.health_checks');
    this.healthDuration = meter.createHistogram('gfeature.center.health_check.duration', { unit: 'ms' });
    this.sseConnections = meter.createCounter('gfeature.sse.connections');
    this.sseEvents = meter.createCounter('gfeature.sse.events');
    this.hooks = meter.createCounter('gfeature.hook.invocations');
    this.tracking = meter.createCounter('gfeature.tracking.events');
  }

  async evaluation<T>(flagKey: string, evaluate: () => Promise<Resolution<T>>): Promise<Resolution<T>> {
    if (!this.enabled) return evaluate();
    const started = performance.now();
    const attributes = { ...this.base, 'gfeature.flag_key': flagKey, 'feature_flag.key': flagKey };
    const span = this.tracer.startSpan('gfeature.evaluate', { attributes });
    return context.with(trace.setSpan(context.active(), span), async () => {
      let result: Resolution<T> | undefined;
      try { result = await evaluate(); return result; }
      finally {
        const errorCode = result ? result.errorCode : 'GENERAL';
        const outcome = errorCode ? 'error' : 'success';
        const final = {
          ...attributes,
          'gfeature.outcome': outcome,
          'gfeature.reason': result?.reason ?? 'ERROR',
          'gfeature.error_code': errorCode ?? '',
          'feature_flag.result.reason': result?.reason ?? 'ERROR',
          'feature_flag.result.variant': result?.variant ?? '',
          'error.type': errorCode ?? '',
        };
        const metricAttrs = { ...final, ...metadataAttributes(result?.metadata, this.metricKeys) };
        const eventAttrs = { ...final, ...metadataAttributes(result?.metadata) };
        this.evaluations.add(1, metricAttrs);
        this.evaluationDuration.record(performance.now() - started, metricAttrs);
        const log = { body: 'gfeature.evaluate', severityNumber: SeverityNumber.INFO, attributes: eventAttrs, context: trace.setSpan(context.active(), span) };
        const stableLogger = stableLogs.getLogger(NAME, VERSION);
        if (stableLogger.enabled(log)) {
          stableLogger.emit(log);
        } else {
          // Older agents register through api-logs and may implement only emit().
          const logger = legacyLogs.getLogger(NAME, VERSION);
          if (logger.enabled?.(log) !== false) logger.emit(log);
        }
        span.setAttributes(eventAttrs);
        if (errorCode) span.setStatus({ code: SpanStatusCode.ERROR, ...(result?.errorMessage ? { message: result?.errorMessage } : {}) });
        span.end();
      }
    });
  }

  async operation<T>(name: string, operation: () => Promise<T>): Promise<T> {
    if (!this.enabled) return operation();
    const started = performance.now();
    const span = this.tracer.startSpan(name, { kind: SpanKind.CLIENT, attributes: this.base });
    return context.with(trace.setSpan(context.active(), span), async () => {
      let error: unknown;
      try { return await operation(); }
      catch (caught) { error = caught; throw caught; }
      finally {
        const attributes = { ...this.base, 'gfeature.outcome': error ? 'error' : 'success' };
        const duration = performance.now() - started;
        if (name === 'gfeature.snapshot.refresh') { this.refreshes.add(1, attributes); this.refreshDuration.record(duration, attributes); }
        else if (name === 'gfeature.center.health_check') { this.healthChecks.add(1, attributes); this.healthDuration.record(duration, attributes); }
        else if (name === 'gfeature.sse.connect') this.sseConnections.add(1, attributes);
        if (error) { span.recordException(error as Error); span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) }); }
        span.end();
      }
    });
  }

  recordSseEvent(type: string): void {
    if (!this.enabled) return;
    const label = type === 'snapshot' ? 'snapshot' : 'other';
    const attributes = { ...this.base, 'gfeature.sse.event_type': label };
    this.sseEvents.add(1, attributes);
    trace.getActiveSpan()?.addEvent('gfeature.sse.event', attributes);
  }

  recordHook(stage: string, flagKey: string, error?: unknown): void {
    if (!this.enabled) return;
    const attributes = { ...this.base, 'gfeature.hook.stage': stage, 'gfeature.flag_key': flagKey };
    this.hooks.add(1, attributes);
    const span = trace.getActiveSpan();
    span?.addEvent(`gfeature.hook.${stage}`, attributes);
    if (error) span?.recordException(error as Error);
  }

  recordTracking(name: string, error?: unknown): void {
    if (!this.enabled) return;
    const attributes = { ...this.base, 'gfeature.tracking.name': name, 'gfeature.outcome': error ? 'error' : 'success' };
    this.tracking.add(1, attributes);
    trace.getActiveSpan()?.addEvent('gfeature.track', attributes);
  }
}

export class TelemetryHook implements Hook {
  constructor(private readonly telemetry: Telemetry) {}
  before(context: HookContext): void { this.telemetry.recordHook('before', context.flagKey); }
  after(context: HookContext, _details: EvaluationDetails<FlagValue>): void { this.telemetry.recordHook('after', context.flagKey); }
  error(context: HookContext, error: unknown): void { this.telemetry.recordHook('error', context.flagKey, error); }
  finally(context: HookContext): void { this.telemetry.recordHook('finally', context.flagKey); }
}

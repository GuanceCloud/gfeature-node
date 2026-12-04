import type { KeyObject } from 'node:crypto';
import type { MeterProvider, TracerProvider } from '@opentelemetry/api';

export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };
export type SnapshotData = Record<string, unknown>;
export type TrustedKey = KeyObject | string | Buffer | Uint8Array;

export interface Resolution<T = JsonValue> {
  value: T;
  variant?: string;
  reason: string;
  errorCode?: string;
  errorMessage?: string;
  metadata: Record<string, boolean | number | string>;
}

export interface TrackingEvent {
  name: string;
  targetingKey: string;
  context: JsonObject;
  value: number;
  attributes: Record<string, JsonValue>;
}

export interface TelemetryConfig {
  /** Additional original flag metadata keys to use as metric dimensions. */
  metricMetadataKeys?: readonly string[];
  disabled?: boolean;
  tracerProvider?: TracerProvider;
  meterProvider?: MeterProvider;
  /** @deprecated Kept for source compatibility. The provider no longer reads export acknowledgements. */
  exportedPipelines?: () => Iterable<string> | Promise<Iterable<string>>;
}

export interface GFeatureLogger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export enum Mode {
  LocalSnapshot = 'local_snapshot',
  RemoteOfrep = 'remote_ofrep',
}

export enum ProviderState {
  NotReady = 'NOT_READY',
  Ready = 'READY',
  Stale = 'STALE',
  Stopping = 'STOPPING',
}

export enum SnapshotSource {
  None = '',
  Initial = 'initial',
  Cache = 'cache',
  Endpoint = 'endpoint',
}

export interface Diagnostics {
  state: ProviderState;
  mode: Mode;
  project: string;
  environment: string;
  revision: number;
  etag: string;
  snapshotSource: SnapshotSource;
  loadedAt?: Date;
  lastRefreshAt?: Date;
  lastError: string;
  lastErrorAt?: Date;
  lastErrorOperation: string;
  sseConnected: boolean;
  lastSseEventAt?: Date;
}

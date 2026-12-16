import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { HttpTransport } from './transport.js';
import type { SnapshotRevisionGuard } from './revision-guard.js';
import { validateJsonValue } from './schema.js';
import {
  Mode,
  type GFeatureLogger,
  type JsonObject,
  type TelemetryConfig,
  type TrackingEvent,
  type TrustedKey,
} from './types.js';
import { copyTrustedKeys } from './trusted-keys.js';

export interface GFeatureConfig {
  /** Optional business name with DataWay. Direct connections use the snapshot project. */
  project?: string;
  environment: string;
  endpoint?: string;
  clientToken?: string;
  apiKey?: string;
  tokenSource?: () => string | Promise<string>;
  mode?: Mode;
  transport?: HttpTransport;
  refreshIntervalMs?: number;
  timeoutMs?: number;
  maxStaleMs?: number;
  maxPayloadBytes?: number;
  maxSseEventBytes?: number;
  retryInitialMs?: number;
  retryMaxMs?: number;
  jitterRatio?: number;
  cacheDir?: string;
  initialSnapshot?: JsonObject;
  disableSse?: boolean;
  disableRemoteHealthCheck?: boolean;
  /** @deprecated Leave empty. SDK 1.x rejects signing keys. */
  trustedSigningKeys?: Record<string, TrustedKey>;
  /** @deprecated Leave false. SDK 1.x accepts checksum-only delivery. */
  requireSignedSnapshots?: boolean;
  snapshotRevisionGuard?: SnapshotRevisionGuard;
  trackingHandler?: (event: TrackingEvent) => void | Promise<void>;
  telemetry?: TelemetryConfig;
  logger?: GFeatureLogger;
}

export interface ResolvedConfig extends Required<Pick<GFeatureConfig,
  'project' | 'environment' | 'endpoint' | 'apiKey' | 'mode' |
  'refreshIntervalMs' | 'timeoutMs' | 'maxStaleMs' | 'maxPayloadBytes' |
  'maxSseEventBytes' | 'retryInitialMs' | 'retryMaxMs' | 'jitterRatio' |
  'cacheDir' | 'disableSse' | 'disableRemoteHealthCheck' |
  'requireSignedSnapshots'>> {
  tokenSource?: () => string | Promise<string>;
  clientToken?: string;
  transport?: HttpTransport;
  initialSnapshot?: JsonObject;
  trustedSigningKeys: Record<string, TrustedKey>;
  snapshotRevisionGuard?: SnapshotRevisionGuard;
  trackingHandler?: (event: TrackingEvent) => void | Promise<void>;
  telemetry: TelemetryConfig;
  logger: GFeatureLogger;
}

const consoleLogger: GFeatureLogger = console;

export function resolveConfig(input: GFeatureConfig): ResolvedConfig {
  if (input.requireSignedSnapshots || Object.keys(input.trustedSigningKeys ?? {}).length) {
    throw new Error('snapshot signing is disabled');
  }
  if (input.initialSnapshot) validateJsonValue(input.initialSnapshot, 'initial snapshot');
  const config: ResolvedConfig = {
    ...(input.clientToken ? { clientToken: input.clientToken } : {}),
    project: input.project ?? '',
    environment: input.environment,
    endpoint: (input.endpoint ?? '').replace(/\/+$/, ''),
    apiKey: input.apiKey ?? '',
    mode: input.mode ?? Mode.LocalSnapshot,
    refreshIntervalMs: input.refreshIntervalMs ?? 30_000,
    timeoutMs: input.timeoutMs ?? 2_000,
    maxStaleMs: input.maxStaleMs ?? 6 * 60 * 60 * 1_000,
    maxPayloadBytes: input.maxPayloadBytes ?? 8 << 20,
    maxSseEventBytes: input.maxSseEventBytes ?? 1 << 20,
    retryInitialMs: input.retryInitialMs ?? 500,
    retryMaxMs: input.retryMaxMs ?? 30_000,
    jitterRatio: input.jitterRatio ?? 0.2,
    cacheDir: input.cacheDir ?? '',
    disableSse: input.disableSse ?? false,
    disableRemoteHealthCheck: input.disableRemoteHealthCheck ?? false,
    requireSignedSnapshots: input.requireSignedSnapshots ?? false,
    trustedSigningKeys: copyTrustedKeys(input.trustedSigningKeys ?? {}),
    telemetry: input.telemetry ?? {},
    logger: input.logger ?? consoleLogger,
    ...(input.tokenSource ? { tokenSource: input.tokenSource } : {}),
    ...(input.transport ? { transport: input.transport } : {}),
    ...(input.initialSnapshot ? { initialSnapshot: structuredClone(input.initialSnapshot) } : {}),
    ...(input.trackingHandler ? { trackingHandler: input.trackingHandler } : {}),
    ...(input.snapshotRevisionGuard ? { snapshotRevisionGuard: input.snapshotRevisionGuard } : {}),
  };
  if (input.clientToken) {
    if (!config.endpoint) throw new Error('DataWay requires endpoint');
    if (input.tokenSource || input.apiKey) throw new Error('clientToken cannot be combined with other credentials');
    if (/[\r\n]/.test(input.clientToken)) throw new Error('clientToken contains a newline');
  }
  validateConfig(config);
  return config;
}

export function resolveProviderConfig(input: GFeatureConfig): ResolvedConfig {
  const config = resolveConfig(input);
  if (config.endpoint && config.cacheDir) {
    const token = config.clientToken ?? config.apiKey;
    const digest = createHash('sha256').update(config.endpoint + '\0' + token).digest('hex');
    config.cacheDir = join(config.cacheDir, (config.clientToken ? 'dataway-' : 'direct-') + digest);
  }
  if (config.clientToken) config.endpoint += '/v1/gfeature';
  return config;
}

export function matchesSnapshotScope(config: ResolvedConfig, snapshot: { project: string; environment: string }): boolean {
  return snapshot.environment === config.environment && (Boolean(config.clientToken) || snapshot.project === config.project);
}

function validateConfig(config: ResolvedConfig): void {
  if (!config.environment) throw new Error('environment is required');
  if (!config.clientToken && !config.project) throw new Error('project is required for direct access');
  if (config.project === '.' || config.project === '..' || /[\r\n\0]/.test(config.project) ||
      config.environment === '.' || config.environment === '..' || /[\r\n\0]/.test(config.environment)) {
    throw new Error('project and environment must not be dot segments or contain control characters');
  }
  if (/[\r\n]/.test(config.apiKey)) throw new Error('apiKey contains a newline');
  if (!Object.values(Mode).includes(config.mode)) throw new Error(`unsupported provider mode ${config.mode}`);
  for (const [name, value] of Object.entries({
    timeoutMs: config.timeoutMs,
    refreshIntervalMs: config.refreshIntervalMs,
    maxStaleMs: config.maxStaleMs,
    retryInitialMs: config.retryInitialMs,
    retryMaxMs: config.retryMaxMs,
  })) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be positive`);
  }
  if (config.retryMaxMs < config.retryInitialMs) throw new Error('retry max must be at least retry initial');
  if (!Number.isFinite(config.jitterRatio) || config.jitterRatio < 0 || config.jitterRatio > 1) throw new Error('jitter ratio must be between 0 and 1');
  if (!Number.isSafeInteger(config.maxPayloadBytes) || config.maxPayloadBytes < 1024 || config.maxPayloadBytes > 1 << 30) throw new Error('max payload bytes must be between 1 KiB and 1 GiB');
  if (!Number.isSafeInteger(config.maxSseEventBytes) || config.maxSseEventBytes < 1024 || config.maxSseEventBytes > 16 << 20) throw new Error('max SSE event bytes must be between 1 KiB and 16 MiB');
  if (config.mode === Mode.RemoteOfrep && !config.endpoint) throw new Error('remote OFREP mode requires endpoint');
  if (config.mode === Mode.RemoteOfrep && config.snapshotRevisionGuard) throw new Error('snapshot revision guard is only supported in local snapshot mode');
  if (config.mode === Mode.LocalSnapshot && !config.endpoint && !config.initialSnapshot && !config.cacheDir) {
    throw new Error('local snapshot mode requires endpoint, initial snapshot, or cache directory');
  }
  if (config.endpoint) {
    const url = new URL(config.endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('endpoint must be an absolute HTTP URL without credentials, query, or fragment');
    }
  }
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GFeatureConfig {
  return {
    endpoint: env.GFEATURE_ENDPOINT ?? '',
    project: env.GFEATURE_PROJECT ?? '',
    environment: env.GFEATURE_ENVIRONMENT ?? '',
    apiKey: env.GFEATURE_API_KEY ?? '',
    ...(env.GFEATURE_CLIENT_TOKEN ? { clientToken: env.GFEATURE_CLIENT_TOKEN } : {}),
    mode: (env.GFEATURE_MODE || Mode.LocalSnapshot) as Mode,
    cacheDir: env.GFEATURE_CACHE_DIR ?? '',
    refreshIntervalMs: duration(env.GFEATURE_REFRESH_INTERVAL, 30_000),
    timeoutMs: duration(env.GFEATURE_TIMEOUT, 2_000),
    maxStaleMs: duration(env.GFEATURE_MAX_STALE, 6 * 60 * 60 * 1_000),
    retryInitialMs: duration(env.GFEATURE_RETRY_INITIAL, 500),
    retryMaxMs: duration(env.GFEATURE_RETRY_MAX, 30_000),
    jitterRatio: Number((env.GFEATURE_JITTER_RATIO || '0.2')),
    maxPayloadBytes: Number((env.GFEATURE_MAX_PAYLOAD_BYTES || String(8 << 20))),
    maxSseEventBytes: Number((env.GFEATURE_MAX_SSE_EVENT_BYTES || String(1 << 20))),
    disableSse: boolean(env.GFEATURE_DISABLE_SSE),
    disableRemoteHealthCheck: boolean(env.GFEATURE_DISABLE_REMOTE_HEALTH_CHECK),
    requireSignedSnapshots: boolean(env.GFEATURE_REQUIRE_SIGNED_SNAPSHOTS),
    telemetry: { disabled: boolean(env.GFEATURE_DISABLE_TELEMETRY) },
  };
}

function duration(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const match = /^([0-9]+(?:\.[0-9]+)?)(ms|s|m|h)?$/.exec(value);
  if (!match) throw new Error(`invalid duration ${JSON.stringify(value)}`);
  const amount = Number(match[1]);
  const unit = match[2] ?? 'ms';
  return amount * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[unit as 'ms' | 's' | 'm' | 'h'];
}

function boolean(value: string | undefined): boolean {
  if (value === undefined || value === '') return false;
  if (['1', 'true', 'yes', 'on'].includes(value.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(value.toLowerCase())) return false;
  throw new Error(`invalid boolean ${JSON.stringify(value)}`);
}

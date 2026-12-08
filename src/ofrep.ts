import type { ResolvedConfig } from './config.js';
import { errorResolution } from './resolution.js';
import { isJsonNumber, isObject, MAX_JSON_GRAPH_NODES, validateContextValue, validateJsonValue } from './schema.js';
import type { JsonObject, JsonValue, Resolution } from './types.js';
import { Telemetry } from './telemetry.js';
import { parseObject, Transport } from './transport.js';

export class OfrepClient {
  constructor(private readonly config: ResolvedConfig, private readonly transport: Transport, private readonly telemetry: Telemetry) {}

  async checkHealth(): Promise<void> {
    await this.telemetry.operation('gfeature.center.health_check', async () => {
      const response = await this.transport.request('GET', `${this.config.endpoint}/healthz`);
      if (response.status < 200 || response.status >= 300) throw new Error(`health endpoint returned HTTP ${response.status}`);
    });
  }

  async evaluate<T extends JsonValue>(flagKey: string, defaultValue: T, context: JsonObject): Promise<Resolution<T>> {
    if (!flagKey || flagKey === '.' || flagKey === '..' || /[\r\n\0]/.test(flagKey)) {
      return errorResolution(defaultValue, 'FLAG_NOT_FOUND', 'invalid flag key');
    }
    let response;
    try {
      response = await this.transport.request('POST', `${this.config.endpoint}/ofrep/v1/evaluate/flags/${encodeURIComponent(flagKey)}`, { context });
    } catch (error) {
      return errorResolution(defaultValue, 'GENERAL', message(error));
    }
    let result: Record<string, unknown>;
    try { result = parseObject(response); }
    catch (error) {
      if (response.status === 404) return errorResolution(defaultValue, 'FLAG_NOT_FOUND', 'flag was not found');
      return errorResolution(defaultValue, 'PARSE_ERROR', message(error));
    }
    const failure = (code: string, message: string): Resolution<T> => {
      const resolution = errorResolution(defaultValue, code, message);
      const version = isObject(result.metadata) ? result.metadata['gfeature.flag_version'] : undefined;
      if (result.key === flagKey && typeof version === 'string') resolution.metadata['gfeature.flag_version'] = version;
      return resolution;
    };
    const errorCode = remoteErrorCode(result);
    if (errorCode instanceof Error) return failure('PARSE_ERROR', errorCode.message);
    if (response.status < 200 || response.status >= 300 || errorCode) {
      return failure(errorCode ?? 'GENERAL', String(result.errorDetails ?? `remote evaluation returned HTTP ${response.status}`));
    }
    if (result.key !== flagKey) return failure('PARSE_ERROR', 'remote evaluation returned an invalid flag key');
    const hasValue = result.value !== undefined;
    if (!hasValue && (result.variant != null || !['', 'DEFAULT', 'UNKNOWN'].includes(String(result.reason ?? '')))) {
      return failure('PARSE_ERROR', 'remote evaluation selected a result without a value');
    }
    if (hasValue) {
      try { validateJsonValue(result.value, 'remote value'); }
      catch (error) { return failure('PARSE_ERROR', message(error)); }
    }
    const value = hasValue ? result.value : defaultValue;
    return {
      value: value as T,
      ...(typeof result.variant === 'string' ? { variant: result.variant } : {}),
      reason: typeof result.reason === 'string' ? result.reason : 'UNKNOWN',
      metadata: metadata(result.metadata),
    };
  }
}

export function contextObject(context: unknown): JsonObject {
  if (!isObject(context)) return {};
  validateContextValue(context, 'evaluation context');
  const normalized = normalizeContextValue(context, 0, new WeakSet<object>(), { remaining: MAX_JSON_GRAPH_NODES });
  validateJsonValue(normalized, 'evaluation context');
  return normalized as JsonObject;
}

function normalizeContextValue(value: unknown, depth: number, active: WeakSet<object>, work: { remaining: number }): unknown {
  if (depth > 128) throw new Error('evaluation context nesting exceeds depth 128');
  if (work.remaining-- <= 0) throw new Error(`evaluation context exceeds JSON graph work budget ${MAX_JSON_GRAPH_NODES}`);
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error('evaluation context contains an invalid date');
    return value.toISOString().replace(/\.000Z$/, 'Z').replace(/(\.\d*?[1-9])0+Z$/, '$1Z');
  }
  if (!Array.isArray(value) && !isObject(value)) return value;
  if (!Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('evaluation context contains an unsupported value');
    }
  }
  if (active.has(value)) throw new Error('evaluation context contains a circular value');
  active.add(value);
  try {
    if (Array.isArray(value)) {
      const normalized = new Array<unknown>(value.length);
      for (let index = 0; index < value.length; index++) {
        if (!(index in value)) throw new Error('evaluation context contains a sparse array');
        normalized[index] = normalizeContextValue(value[index], depth + 1, active, work);
      }
      return normalized;
    }
    return Object.fromEntries(Object.entries(value)
      .map(([key, entry]) => [key, normalizeContextValue(entry, depth + 1, active, work)]));
  } finally {
    active.delete(value);
  }
}

function metadata(value: unknown): Record<string, boolean | number | string> {
  if (!isObject(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, entry]) =>
    typeof entry === 'boolean' || typeof entry === 'string' || isJsonNumber(entry))) as Record<string, boolean | number | string>;
}

function remoteErrorCode(result: Record<string, unknown>): string | undefined | Error {
  if (result.errorCode === undefined) return undefined;
  if (typeof result.errorCode !== 'string' || !result.errorCode) return new Error('remote evaluation returned an invalid errorCode');
  return result.errorCode;
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

import { hostname } from 'node:os';
import type { Attributes } from '@opentelemetry/api';

const bounds = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000];
type Tags = Record<string, string>;
type Point = { measurement: 'otel_service'; fields: Record<string, number>; tags: Tags; time: number };
type Series = { name: string; tags: Tags; sum: number; min: number; max: number; count: number; buckets?: number[] };

export class DataKitMeter {
  private series = new Map<string, Series>();
  private timer: NodeJS.Timeout | undefined;
  private sending: Promise<void> | undefined;
  private queued: Promise<void> | undefined;
  private readonly resource: Tags;

  static configured(): DataKitMeter | undefined {
    const mode = process.env.GFEATURE_METRICS_EXPORTER || 'otel';
    if (mode === 'otel') return;
    if (mode !== 'datakit') throw new Error('GFEATURE_METRICS_EXPORTER must be otel or datakit');
    const url = URL.canParse(process.env.GFEATURE_DATAKIT_METRICS_ENDPOINT ?? '')
      ? new URL(process.env.GFEATURE_DATAKIT_METRICS_ENDPOINT!) : undefined;
    if (!url || !['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password ||
        url.hash || url.pathname !== '/v1/write/metric') {
      throw new Error('GFEATURE_DATAKIT_METRICS_ENDPOINT must be an HTTP(S) /v1/write/metric URL');
    }
    return new DataKitMeter(url);
  }

  constructor(private readonly url: URL) {
    this.resource = { scope_name: 'gfeature-node', service_instance_id: hostname() + ':' + process.pid, __temporality: 'delta' };
    if (process.env.OTEL_SERVICE_NAME) this.resource.service = process.env.OTEL_SERVICE_NAME;
  }

  createCounter(name: string) {
    return { add: (value: number, attrs: Attributes) => this.observe(name, value, attrs, false) };
  }

  createHistogram(name: string, _options: { unit: string }) {
    return { record: (value: number, attrs: Attributes) => this.observe(name, value, attrs, true) };
  }

  private observe(name: string, value: number, attrs: Attributes, histogram: boolean): void {
    const tags: Tags = { ...this.resource };
    for (const k of Object.keys(attrs).sort()) {
      const label = String(attrs[k]);
      if (Buffer.byteLength(label) > 512) return;
      tags[k.replaceAll('.', '_')] = label;
    }
    const key = name + JSON.stringify(tags);
    let series = this.series.get(key);
    if (!series) {
      if (this.series.size >= 128) return;
      series = { name, tags, sum: 0, min: value, max: value, count: 0 };
      if (histogram) {
        tags.unit = 'ms';
        series.buckets = Array<number>(bounds.length + 1).fill(0);
      }
      this.series.set(key, series);
      this.timer ??= setTimeout(() => { void this.flush(); }, 1_000).unref();
    }
    series.sum += value;
    if (series.buckets) {
      series.count++;
      series.min = Math.min(series.min, value);
      series.max = Math.max(series.max, value);
      for (let i = 0; i < series.buckets.length; i++) {
        if (value <= (bounds[i] ?? Infinity)) series.buckets[i] = series.buckets[i]! + 1;
      }
    }
  }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.queued) return this.queued;
    if (!this.series.size) return this.sending ?? Promise.resolve();
    if (this.sending) {
      // Keep collecting in the bounded series map until the active write finishes.
      this.queued = this.sending.then(() => {
        this.queued = undefined;
        return this.flush();
      });
      return this.queued;
    }
    const batch = this.series;
    this.series = new Map();
    this.sending = this.send(batch).finally(() => { this.sending = undefined; });
    return this.sending;
  }

  private async send(batch: Map<string, Series>): Promise<void> {
    const time = Math.round((performance.timeOrigin + performance.now()) * 1000) * 1000;
    const points: Point[] = [];
    for (const { name, tags, sum, min, max, count, buckets } of batch.values()) {
      const fields = buckets ? { [name + '_sum']: sum, [name + '_count']: count, [name + '_min']: min, [name + '_max']: max } : { [name]: sum };
      points.push({ measurement: 'otel_service', tags, fields, time });
      buckets?.forEach((bucket, i) => points.push({
        measurement: 'otel_service', tags: { ...tags, le: String(bounds[i] ?? '+Inf') },
        fields: { [name + '_bucket']: bucket }, time,
      }));
    }
    try {
      const response = await fetch(this.url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(points), signal: AbortSignal.timeout(2000), redirect: 'error' });
      await response.body?.cancel();
      if (!response.ok) process.emitWarning('DataKit metric batch dropped (HTTP ' + response.status + ')');
    } catch {
      process.emitWarning('DataKit metric batch could not be delivered');
    }
  }
}

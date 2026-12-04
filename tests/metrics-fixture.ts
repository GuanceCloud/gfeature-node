import { MeterProvider, PeriodicExportingMetricReader, InMemoryMetricExporter, AggregationTemporality } from '@opentelemetry/sdk-metrics';
import { type Meter } from '@opentelemetry/api';
import { GFeatureProvider, type GFeatureConfig } from '../src/index.js';

export function withMetrics(config: GFeatureConfig): GFeatureConfig {
  const sink = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter: sink });
  const sdk = new MeterProvider({ readers: [reader] });
  const observed = config.telemetry?.meterProvider;
  const meterProvider = observed ? {
    getMeter(name: string, version?: string): Meter {
      const meter = observed.getMeter(name, version);
      const collecting = sdk.getMeter(name, version);
      return new Proxy(meter, {
        get(target, key) {
          if (key === 'createCounter') return (n: string) => {
            const counter = target.createCounter(n);
            if (n !== 'gfeature.evaluations') return counter;
            const sinkCounter = collecting.createCounter(n);
            return { add(value: number, attributes?: import('@opentelemetry/api').Attributes) {
              sinkCounter.add(value, attributes);
              if (value > 0) counter.add(value, attributes);
            } };
          };
          return Reflect.get(target, key);
        },
      });
    },
  } : sdk;
  return { ...config, telemetry: {
    ...config.telemetry, meterProvider,
    exportedPipelines: async () => {
      await reader.forceFlush();
      const batch = sink.getMetrics().at(-1);
      return batch?.scopeMetrics.flatMap(scope => scope.metrics.filter(m => m.descriptor.name === 'gfeature.evaluations')
        .flatMap(m => m.dataPoints.map(point => String(point.attributes['gfeature.pipeline.id'])))) ?? [];
    },
  } };
}

export function makeProvider(config: GFeatureConfig): GFeatureProvider {
  return new GFeatureProvider(withMetrics(config));
}

# GFeature Node.js Provider

`@cloudcare/gfeature-node` is the Node.js OpenFeature Provider for the
GFeature snapshot and OFREP contracts. It targets Node.js
20+, `@openfeature/server-sdk` 1.22.x, OpenFeature specification 0.8.0,
snapshot schema 1, evaluator 1, and integrity 1.

Build the installable package from the Node.js SDK's GitHub repository:

```bash
git clone --depth 1 git@github.com:GuanceCloud/gfeature-node.git
cd gfeature-node
npm ci
npm run build
pack_dir="$(mktemp -d)"
npm pack --pack-destination "$pack_dir"
```

In the same shell, change to your application directory and install the tarball:

```sh
npm install "$pack_dir"/cloudcare-gfeature-node-*.tgz @openfeature/server-sdk
```

**Guance platform integration requires OpenTelemetry export to DataKit.**
Initialize Beacon or an OpenTelemetry SDK before creating the GFeature
Provider. Enable Metrics export for evaluation counts and latency, and Trace
export for evaluation spans.

- [Install and configure Beacon or OpenTelemetry](#beacon-and-opentelemetry)
- [Register the Provider and read a flag](#read-your-first-flag)
- [Verify in Guance](#verify-the-evaluation)

## Beacon and OpenTelemetry

### 1. Install GFeature and OpenTelemetry

Use Node.js 20.6 or later. In the application where you installed the tarball
above, add the OpenTelemetry Node SDK. It includes the OTLP/HTTP Protobuf
exporters selected in the next step.

```bash
npm install @opentelemetry/sdk-node
```

[Beacon startup](#use-beacon-to-initialize-opentelemetry) is another way to
initialize OpenTelemetry for your application. If your app already
initializes OpenTelemetry, reuse its global tracer and meter providers.
Check that its meter provider has an exporting reader and sends metrics to
DataKit.

### 2. Configure DataKit and the service

Keep the [mock center](docs/sdk-setup.md#start-the-local-mock) running. On a Linux
host with DataKit reporting to your Guance workspace, enable its OpenTelemetry
input. If `opentelemetry.conf` is absent under `conf.d`, copy the sample:

```bash
sudo cp /usr/local/datakit/conf.d/samples/opentelemetry.conf.sample \
  /usr/local/datakit/conf.d/opentelemetry.conf
```

Configure both HTTP signal paths in that input, then restart DataKit with
`sudo datakit service restart`. If you need DataKit first, find its install
command under **Integrations → DataKit** in your workspace.
[DataKit OpenTelemetry input](https://docs.guance.com/integrations/opentelemetry/)
· [DataKit receiver configuration](https://docs.guance.com/beacon/configuration/)

```toml
[[inputs.opentelemetry]]
  [inputs.opentelemetry.http]
    http_status_ok = 200
    trace_api = "/otel/v1/traces"
    metric_api = "/otel/v1/metrics"
```

In the application shell, configure the flag source and both OTLP exporters.
The example uses the mock as its flag source. For your application, use
the published project and environment in [Guance DataWay](#guance-dataway).

```bash
export GFEATURE_ENDPOINT=http://127.0.0.1:8080
export GFEATURE_CLIENT_TOKEN=local-example
export GFEATURE_PROJECT=demo
export GFEATURE_ENVIRONMENT=development

export OTEL_SERVICE_NAME=gfeature-node-demo
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:9529/otel
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_TRACES_EXPORTER=otlp
export OTEL_METRICS_EXPORTER=otlp
export OTEL_LOGS_EXPORTER=none
export OTEL_METRIC_EXPORT_INTERVAL=5000
```

`GFEATURE_ENDPOINT` is the flag configuration service.
`OTEL_EXPORTER_OTLP_ENDPOINT` is the DataKit receiver URL. With
`http/protobuf`, the exporters append `/v1/traces` and
`/v1/metrics` to the `/otel` base path. For remote DataKit, use its address as
seen by the Node.js process and keep that base path. Check reachability from
the app host or container:

```bash
curl -fsS http://127.0.0.1:9529/v1/ping
```

### Read your first flag

Save this as `demo.mjs` in your application directory. The same entry point starts OpenTelemetry,
registers GFeature, evaluates a flag, and flushes both exporters before exit.
The SDK reads the DataKit endpoint and both exporter settings above.

```js
import { OpenFeature } from '@openfeature/server-sdk';
import { GFeatureProvider, loadConfigFromEnv } from '@cloudcare/gfeature-node';
import { NodeSDK } from '@opentelemetry/sdk-node';

const sdk = new NodeSDK();
sdk.start();

try {
  await OpenFeature.setProviderAndWait(new GFeatureProvider(loadConfigFromEnv()));
  const { value, variant, reason } = await OpenFeature.getClient().getBooleanDetails(
    'demo.enabled',
    false,
    { targetingKey: 'user-42', plan: 'pro' },
  );
  console.log(`${value} / ${variant} / ${reason}`);
} finally {
  try {
    await OpenFeature.close();
  } finally {
    await sdk.shutdown();
  }
}
```

Run `node demo.mjs` from that directory. For an existing service, initialize
OpenTelemetry at process startup, register the GFeature Provider once, and
call the OpenFeature client in your request handler. Await `sdk.shutdown()`
in the service's graceful shutdown hook. See
[OpenTelemetry NodeSDK options](https://github.com/open-telemetry/opentelemetry-js/tree/main/experimental/packages/opentelemetry-sdk-node).

### Verify the evaluation

1. Run one of the demos above. It prints `true / on / TARGETING_MATCH`.
2. In Guance **APM → Traces**, filter for service `gfeature-node-demo` and
   find the `gfeature.evaluate` span for `demo.enabled`.
3. After the next metric export interval, select `otel_service` in a
   **Metrics** chart and find `gfeature.evaluations`. Group by flag key and
   variant to find `demo.enabled` and `on`. DataKit expands the duration
   histogram into fields such as `gfeature.evaluation.duration_bucket`,
   `gfeature.evaluation.duration_count`, and `gfeature.evaluation.duration_sum`.
   [DataKit metric conversion](https://docs.guance.com/integrations/opentelemetry/)

If a span appears but the counter does not, check the independent
`/otel/v1/metrics` export. For Beacon, check `OTEL_METRICS_EXPORTER=otlp`.
For an application-owned SDK, check the meter provider, exporting reader,
and metric exporter. Check both signal-specific endpoint overrides if the
service is sending data to a different receiver.

### Use Beacon to initialize OpenTelemetry

Beacon configures the SDK and exporters from the same `OTEL_*` variables
above, including `OTEL_METRICS_EXPORTER=otlp`. Use Beacon's preload with an
entry point that leaves OpenTelemetry initialization to Beacon. Save this as
`beacon-demo.mjs` in your application directory.

```js
import { OpenFeature } from '@openfeature/server-sdk';
import { GFeatureProvider, loadConfigFromEnv } from '@cloudcare/gfeature-node';

// The Beacon preload starts OpenTelemetry before this file runs.
try {
  await OpenFeature.setProviderAndWait(new GFeatureProvider(loadConfigFromEnv()));
  const { value, variant, reason } = await OpenFeature.getClient().getBooleanDetails(
    'demo.enabled',
    false,
    { targetingKey: 'user-42', plan: 'pro' },
  );
  console.log(`${value} / ${variant} / ${reason}`);
} finally {
  await OpenFeature.close();
}
```

Run both commands from that directory.

```bash
npm install @beacon-observability/nodejs
node --require @beacon-observability/nodejs/register beacon-demo.mjs
```

For an existing service, use the same preload with your service entry point
or append it to `NODE_OPTIONS`. Let the demo exit naturally so Beacon can
flush telemetry. See [Beacon Node.js supported versions and startup options](https://docs.guance.com/beacon/nodejs/).

### OpenTelemetry fields

The instrumentation scope is `gfeature-node`. GFeature attaches
`gfeature.project`, `gfeature.environment`, `gfeature.mode`, and
`feature_flag.provider.name` to its metrics and spans. Your application
sets the resource attribute `service.name`, for example via `OTEL_SERVICE_NAME`.

| Signal | OTLP metrics and type | OTLP span or span event | Additional metric attributes |
| --- | --- | --- | --- |
| Flag evaluation | `gfeature.evaluations` counter, `gfeature.evaluation.duration` histogram (ms) | `gfeature.evaluate` span | All flag evaluation attributes listed below |
| Snapshot refresh | `gfeature.snapshot.refreshes` counter, `gfeature.snapshot.refresh.duration` histogram (ms) | `gfeature.snapshot.refresh` span | `gfeature.outcome` |
| Center health check | `gfeature.center.health_checks` counter, `gfeature.center.health_check.duration` histogram (ms) | `gfeature.center.health_check` span | `gfeature.outcome` |
| SSE connection | `gfeature.sse.connections` counter | `gfeature.sse.connect` span | `gfeature.outcome` |
| SSE event | `gfeature.sse.events` counter | `gfeature.sse.event` event | `gfeature.sse.event_type` |
| OpenFeature hook | `gfeature.hook.invocations` counter | `gfeature.hook.<stage>` event | `gfeature.hook.stage`, `gfeature.flag_key` |
| `track()` | `gfeature.tracking.events` counter | `gfeature.track` event | `gfeature.tracking.name`, `gfeature.outcome` |

When GFeature providers are combined with OpenFeature's default first-match strategy
or `FirstSuccessfulStrategy`, each `client.track()` call invokes one business
tracking handler and increments the SDK tracking counter once.
With `FirstSuccessfulStrategy`, registration succeeds when at least one child
initializes. These registration and tracking rules also apply to nested
primary and backup groups. A GFeature provider shared by multiple bindings
stays open until the last binding closes.

For A/B reporting, repeated evaluations by the same user each increment
`gfeature.evaluations`. Each `track` call that reaches the provider increments
`gfeature.tracking.events` by one with its tracking name and outcome. To count
payments by group or sum revenue, pass the evaluated variant and payment
value to your business analytics through the tracking handler.

**Flag evaluation attributes** are present on both evaluation metrics and
the `gfeature.evaluate` span when a resolution is recorded.

| OTLP attributes | Example value |
| --- | --- |
| `feature_flag.key`, `gfeature.flag_key` | `demo.enabled` |
| `feature_flag.result.variant` | `on`, or an empty string if no variant was returned |
| `feature_flag.result.reason`, `gfeature.reason` | `TARGETING_MATCH` |
| `gfeature.outcome` | `success` or `error` |
| `gfeature.error_code`, `error.type` | `FLAG_NOT_FOUND` on an applicable error, or an empty string on success |

The snapshot refresh, health check, and SSE connection spans carry the
common attributes. Their outcome is on the metrics. Failed operations set
the span error status and record an exception.
The three span events attach to the active span when available and carry the
same attributes as their corresponding counters.

In Guance Metrics, select `otel_service` and the `gfeature.evaluations` field.
For evaluation counts per flag and variant, group by the extracted tags
`feature_flag_key` and `feature_flag_result_variant` when they are available.
DataKit replaces dots with underscores in extracted attribute names. Histogram fields carry suffixes such as
`gfeature.evaluation.duration_count` and `gfeature.evaluation.duration_sum`.
See [DataKit tag and metric conversion](https://docs.guance.com/integrations/opentelemetry/).

## Evaluation modes and advanced configuration

`Mode.LocalSnapshot` validates and evaluates snapshots in-process. It supports
segments, prerequisites, time windows, percentage allocation, polling, SSE,
ETag, atomic disk cache, stale/max-stale handling, monotonic revisions,
SHA-256/JCS checksums, and Ed25519 signatures.

Set `snapshotRevisionGuard` to an application-owned durable implementation when
replacement of the whole cache must not permit rollback. Its
`checkAndAdvance(checkpoint)` operation must atomically compare and persist the
per-scope revision/fingerprint high-water mark. Guard errors fail closed, and
the option is local-snapshot only.

`Mode.RemoteOfrep` performs the startup center health check and resolves flags
through OFREP. Set `disableRemoteHealthCheck` only when another startup gate
already proves center availability.

The Provider supplies an OpenFeature hook, Provider events, tracking, and
shutdown. `diagnostics()`, `refresh()`, `checkHealth()`, and
`updateTrustedSigningKeys()` are GFeature extensions.

Run `npm run verify` before publishing.

## Guance DataWay

Set `GFEATURE_ENDPOINT` to the site URL and `GFEATURE_CLIENT_TOKEN` to the workspace
Client Token. Set `GFEATURE_PROJECT` and `GFEATURE_ENVIRONMENT` to the published scope.
See [SDK setup and the local mock](docs/sdk-setup.md#connect-through-guance-dataway).

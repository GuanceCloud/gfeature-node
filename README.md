# GFeature Node.js Provider

`@cloudcare/gfeature-node` is the Node.js OpenFeature Provider for the
GFeature snapshot and OFREP contracts. It requires Node.js 20 or later.

From the Node.js SDK directory containing `package.json`, build the package used in the examples. [Node.js SDK source](https://github.com/GuanceCloud/gfeature-node)

```bash
npm ci
npm run build
pack_dir="$(mktemp -d)"
npm pack --pack-destination "$pack_dir"
```

In the same shell, change to your application directory and install the tarball:

```sh
npm install "$pack_dir"/cloudcare-gfeature-node-*.tgz @openfeature/server-sdk
```

**For the default OTel metrics path and for tracing, configure OpenTelemetry.**
Initialize Beacon or an OpenTelemetry SDK before creating the GFeature
Provider. Enable Metrics export for evaluation counts and latency, and Trace
export for evaluation spans.

- [Install and configure Beacon or OpenTelemetry](#beacon-and-opentelemetry)
- [Register the Provider and read a flag](#read-your-first-flag)
- [Verify in Guance](#verify-the-evaluation)

## Send metrics to the gfeature measurement

For local snapshot or remote OFREP evaluation, select the DataKit exporter and
set the URL of your DataKit HTTP metric writer before starting the application.

```sh
export GFEATURE_METRICS_EXPORTER=datakit
export GFEATURE_DATAKIT_METRICS_ENDPOINT='<YOUR_DATAKIT_BASE_URL>/v1/write/metric'
# export OTEL_SERVICE_NAME=checkout-api  # Optional service label for filtering metrics.
```

`OTEL_SERVICE_NAME` is optional. When it is unset or empty, metrics still go to
`gfeature` and the writer omits the `service` tag. Set it to your application's
service name to filter by service.

Set the [flag connection variables](#local-and-remote-evaluation) for your flag service or the local mock. The example reads the Boolean flag `demo.enabled` and flushes metrics on shutdown.

From the Node.js SDK directory containing `package.json`, build the provider for the [Node.js example](examples/read-flag.mjs).

```sh
npm ci
npm run build
```

```sh
GFEATURE_MODE=local_snapshot node examples/read-flag.mjs
GFEATURE_MODE=remote_ofrep node examples/read-flag.mjs
```

Group the evaluation count by `gfeature_mode` to see `local_snapshot` and `remote_ofrep` separately.

In Guance Metrics, select **gfeature** and sum **gfeature.evaluations** over the
time window. Filter on `gfeature_outcome=success`, then group by
`feature_flag_result_variant`. Each point contains the increment for that
interval. Duration fields use milliseconds and include cumulative buckets.

The SDK flushes about ten seconds after the first sample in a window and at
provider shutdown. Close the provider before exiting a short-lived process.

Tracing uses the application's OpenTelemetry tracer. To return metric export to the
application's meter, set `GFEATURE_METRICS_EXPORTER=otel`.

## Local and remote evaluation

[Start the local mock](docs/sdk-setup.md#start-the-local-mock) and export its
`GFEATURE_*` connection settings. For a published flag, set the following in your application
shell and substitute its Boolean flag key in the example.

```sh
export GFEATURE_ENDPOINT='<YOUR_DATAWAY_BASE_URL>'
export GFEATURE_CLIENT_TOKEN='<YOUR_WORKSPACE_CLIENT_TOKEN>'
export GFEATURE_ENVIRONMENT='<YOUR_ENVIRONMENT_KEY>'
# export GFEATURE_PROJECT=checkout  # Optional business name.
```

Choose a name such as `checkout` or
`growth-experiment` if you want to label SDK telemetry. The SDK sends
`project` only when configured. Kodo uses the Client Token to select the
workspace, so both settings read the same flags for the same environment and context.

For a direct-center connection, use the project in that center’s snapshot.
The bundled mock uses `demo`.

Save this as `read-flag.mjs` in the application where you installed the provider.

```js
import { OpenFeature } from '@openfeature/server-sdk';
import { GFeatureProvider, loadConfigFromEnv } from '@cloudcare/gfeature-node';

try {
  await OpenFeature.setProviderAndWait(new GFeatureProvider(loadConfigFromEnv()));
  const context = { targetingKey: 'user-42', plan: 'pro' };
  const result = await OpenFeature.getClient().getBooleanDetails('demo.enabled', false, context);
  console.log(`${result.value} / ${result.variant} / ${result.reason}`);
} finally {
  await OpenFeature.close();
}
```

**Local snapshot.** The provider downloads the snapshot and evaluates the rule in your process.

```sh
GFEATURE_MODE=local_snapshot node read-flag.mjs
```

**Remote OFREP.** The provider sends the flag key and evaluation context to the endpoint for each read.

```sh
GFEATURE_MODE=remote_ofrep node read-flag.mjs
```

With the bundled mock, both runs print `true / on / TARGETING_MATCH`.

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
For the checks below, GFeature writes its own metric deltas directly to DataKit.
The application's OTLP exporters handle traces and other application metrics.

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
the published environment in [Guance DataWay](#guance-dataway).

```bash
export GFEATURE_ENDPOINT='<YOUR_LOCAL_MOCK_ORIGIN>'
export GFEATURE_CLIENT_TOKEN=local-example
export GFEATURE_PROJECT=demo
export GFEATURE_ENVIRONMENT=development

export OTEL_SERVICE_NAME=gfeature-node-demo  # Optional. The APM example below filters by this name.
export GFEATURE_METRICS_EXPORTER=datakit
export GFEATURE_DATAKIT_METRICS_ENDPOINT=http://127.0.0.1:9529/v1/write/metric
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
3. In Guance **Metrics**, select the `gfeature` measurement and filter by
   `gfeature_outcome=success`. Sum `gfeature.evaluations`
   over the run and group by `feature_flag_result_variant`. One successful read
   of the demo flag adds one to `on`. For latency, inspect
   the number of timed reads in `gfeature.evaluation.duration_count` and their
   total milliseconds in `gfeature.evaluation.duration_sum`.

If traces arrive but counts are missing, confirm the running service has
`GFEATURE_METRICS_EXPORTER=datakit` and that its DataKit HTTP writer accepts
`POST /v1/write/metric`. Close the GFeature provider before the process exits.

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

The direct writer stores `gfeature.evaluations` in the `gfeature` measurement.
Group by `feature_flag_key` and `feature_flag_result_variant` for evaluation counts.
Dotted attribute names become underscore-separated tags. Instrument names retain
their dots, as in `gfeature.evaluation.duration_count`.

## Evaluation modes and advanced configuration

`Mode.LocalSnapshot` validates and evaluates snapshots in-process. It supports
segments, prerequisites, time windows, percentage allocation, polling, SSE,
ETag, atomic disk cache, stale/max-stale handling, and monotonic revisions.
Network and cache reads require an RFC 8785 JCS/SHA-256 checksum. The SDK accepts checksum-only delivery. Signed snapshots, nonempty trust bundles and attempts to enable Ed25519 verification are rejected.

Snapshot or SSE authorization failures (HTTP 401/403) discard the active
snapshot and retire its disk-cache generation. A confirmed `404 VIEW_EMPTY`
records the published empty revision, so a snapshot at or below that revision
cannot be restored. Temporary snapshot failures such as HTTP 429/503 can still
use a previously verified snapshot within the stale limit. The disk markers
are compatible with current Go providers that use the same cache scope.

Set `snapshotRevisionGuard` to an application-owned durable implementation when
replacement of the whole cache must not permit rollback. Its
`checkAndAdvance(checkpoint)` operation must atomically compare and persist the
per-scope revision/fingerprint high-water mark. Guard errors fail closed, and
the option is local-snapshot only.

`Mode.RemoteOfrep` performs the startup center health check and resolves flags
through OFREP. Set `disableRemoteHealthCheck` only when another startup gate
already proves center availability.

The Provider supplies an OpenFeature hook, Provider events, tracking, and
shutdown. `diagnostics()`, `refresh()` and `checkHealth()` are GFeature extensions.

Run `npm run verify` before publishing.

## Guance DataWay

Set `GFEATURE_ENDPOINT` to the site URL and `GFEATURE_CLIENT_TOKEN` to the workspace
Client Token. Set `GFEATURE_ENVIRONMENT` to the published environment key.
`GFEATURE_PROJECT` is optional on DataWay. A direct-center connection
uses the project configured on that center.
See [SDK setup and the local mock](docs/sdk-setup.md#connect-through-guance-dataway).

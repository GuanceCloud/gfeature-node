# GFeature Node.js Provider

`@cloudcare/gfeature-node` is the Node.js OpenFeature Provider for the
GFeature snapshot and OFREP contracts. It requires Node.js 20 or later.

Download the v1.0.0 source, then run the commands below from its root.

```sh
git clone --branch v1.0.0 --depth 1 https://github.com/GuanceCloud/gfeature-node.git
cd gfeature-node
```

```bash
npm ci
npm run build
pack_dir="$(mktemp -d)"
npm pack --pack-destination "$pack_dir"
```

In the same shell, change to your application directory and install the tarball:

```sh
npm install "$pack_dir"/cloudcare-gfeature-node-1.0.0.tgz @openfeature/server-sdk@1.22.0
```

For OTel export, initialize Beacon or an OpenTelemetry SDK before creating the GFeature
Provider. Enable Metrics export for evaluation counts and latency, and Trace
export for evaluation spans.

- [Install and configure Beacon or OpenTelemetry](#beacon-and-opentelemetry)
- [Register the Provider and read a flag](#read-your-first-flag)
- [Verify in Guance](#verify-the-evaluation)

## Connect to DataWay

Replace each placeholder, including the angle brackets, with your own value. In the application shell, set the DataWay base URL, the workspace Client Token and the key of the environment where the flag is published.

```sh
export GFEATURE_ENDPOINT='<DATAWAY_URL>'
export GFEATURE_CLIENT_TOKEN='<CLIENT_TOKEN>'
export GFEATURE_ENVIRONMENT='<ENVIRONMENT_KEY>'
```

For your first read, copy the key of a published **Boolean** flag from Feature Flags and use the stable identifier of the user or subject you want to evaluate.

```sh
export FLAG_KEY='<FLAG_KEY>'
export TARGETING_KEY='<YOUR_TARGETING_KEY>'
```

The read program uses these last two values for the call. In your application, pass the current subject's ID at evaluation time. If a targeting rule uses other attributes, add the corresponding values from your application to the evaluation context.

For rules targeting an application version, pass the version as a string under the attribute key configured in Studio. [Application version targeting](docs/sdk-setup.md#target-users-by-application-version)

Choose the setup that matches your service:

- **New OTel exporter or Beacon agent.** Copy the [DataWay exporter settings](docs/sdk-setup.md#send-telemetry-to-guance) before startup. The commands reuse the URL and token above.
- **Existing metrics pipeline.** Keep a working DataWay OTLP configuration. If your application configures its own exporter or uses a Collector, pass its configured meter provider via `telemetry.meterProvider`.
- **Local DataKit.** Follow the [direct metrics setup](docs/sdk-setup.md#datakit-direct-writes).

## Beacon and OpenTelemetry

### Install the OpenTelemetry SDK

In the application where you installed the tarball, choose one tested combination. The Node SDK includes the OTLP/HTTP Protobuf exporters.

| Node runtime for the example | Install in the application |
| --- | --- |
| Node 20.6+ on the 20.x line | `npm install @opentelemetry/sdk-node@0.219.0 @opentelemetry/api@1.9.0` |
| Node 22.15+ | `npm install @opentelemetry/sdk-node@0.302.0 @opentelemetry/api@1.10.0` |

[Beacon startup](#use-beacon-to-initialize-opentelemetry) is another way to
initialize OpenTelemetry for your application. If your app already
initializes OpenTelemetry, reuse its providers as described in [Connect to DataWay](#connect-to-dataway).
The log pipeline exports one structured record per evaluation.

### Configure the service

For an agent sending to DataWay, apply the [DataWay exporter settings](docs/sdk-setup.md#send-telemetry-to-guance) before startup. Optionally set `OTEL_SERVICE_NAME` to identify the application.

### Read your first flag

Save this as `read-flag.mjs` in your application directory. The same entry point starts OpenTelemetry,
registers GFeature, evaluates a flag, and flushes the exporters before exit.

```js
import { OpenFeature } from '@openfeature/server-sdk';
import { GFeatureProvider, loadConfigFromEnv } from '@cloudcare/gfeature-node';
import { NodeSDK } from '@opentelemetry/sdk-node';

const sdk = new NodeSDK();
sdk.start();

try {
  const { FLAG_KEY: flagKey, TARGETING_KEY: targetingKey } = process.env;
  if (!flagKey?.trim()) throw new Error('Set FLAG_KEY to your published Boolean flag key');
  if (!targetingKey?.trim()) throw new Error('Set TARGETING_KEY to the current subject ID');
  await OpenFeature.setProviderAndWait(new GFeatureProvider(loadConfigFromEnv()));
  const result = await OpenFeature.getClient().getBooleanDetails(
    flagKey, false, { targetingKey },
  );
  if (result.errorCode) throw new Error(result.errorMessage ?? result.errorCode);
  console.log(`${result.value} / ${result.variant} / ${result.reason}`);
} finally {
  try {
    await OpenFeature.close();
  } finally {
    await sdk.shutdown();
  }
}
```

Run `node read-flag.mjs` from that directory. For an existing service, initialize
OpenTelemetry at process startup, register the GFeature Provider once, and
call the OpenFeature client in your request handler. Await `sdk.shutdown()`
in the service's graceful shutdown hook. See
[OpenTelemetry NodeSDK options](https://github.com/open-telemetry/opentelemetry-js/tree/main/experimental/packages/opentelemetry-sdk-node).

### Verify the evaluation

1. Check that the read completed without an evaluation error. Compare the returned value, variant and reason with the published rules for your subject. A successful Boolean result can be `false`.
2. In Metrics, select `otel_service` and inspect `gfeature.evaluations` and `gfeature.evaluation.duration_count`. For delta data, sum points by outcome across the selected interval. Use per-series increases for cumulative data.
3. In Logs, find `gfeature.evaluate` for the same service and flag. Match its trace and span IDs to the evaluation span in APM. Select an always-on sampler for this verification.


### Use Beacon to initialize OpenTelemetry

Beacon configures the SDK and exporters from the same `OTEL_*` variables
above, including `OTEL_METRICS_EXPORTER=otlp`. Install a single compatible `@opentelemetry/api` for both Beacon and gFeature.
For Beacon 4.1.x use `npm install @opentelemetry/api@1.9.1` and check
`npm ls @opentelemetry/api`. A second API with a newer minor version can
resolve to an empty global meter. Use Beacon's preload with an
entry point that leaves OpenTelemetry initialization to Beacon. Save this as
`read-flag-beacon.mjs` in your application directory.

```js
import { OpenFeature } from '@openfeature/server-sdk';
import { GFeatureProvider, loadConfigFromEnv } from '@cloudcare/gfeature-node';

// The Beacon preload starts OpenTelemetry before this file runs.
try {
  const { FLAG_KEY: flagKey, TARGETING_KEY: targetingKey } = process.env;
  if (!flagKey?.trim()) throw new Error('Set FLAG_KEY to your published Boolean flag key');
  if (!targetingKey?.trim()) throw new Error('Set TARGETING_KEY to the current subject ID');
  await OpenFeature.setProviderAndWait(new GFeatureProvider(loadConfigFromEnv()));
  const result = await OpenFeature.getClient().getBooleanDetails(
    flagKey, false, { targetingKey },
  );
  if (result.errorCode) throw new Error(result.errorMessage ?? result.errorCode);
  console.log(`${result.value} / ${result.variant} / ${result.reason}`);
} finally {
  await OpenFeature.close();
}
```

Run both commands from that directory.

```bash
npm install @beacon-observability/nodejs@4.1.0 @opentelemetry/api@1.9.1
node --require @beacon-observability/nodejs/register read-flag-beacon.mjs
```

For an existing service, use the same preload with your service entry point
or append it to `NODE_OPTIONS`. Let the demo exit naturally so Beacon can
flush telemetry. See [Beacon Node.js supported versions and startup options](https://docs.guance.com/beacon/nodejs/).

### OpenTelemetry fields

The instrumentation scope is `gfeature-node`. GFeature attaches
`gfeature.project`, `gfeature.environment`, `gfeature.mode`, and
`feature_flag.provider.name` to its metrics and spans. Your application
sets the resource attribute `service.name`, for example via `OTEL_SERVICE_NAME`.

| Signal | OTLP metrics and type | Span, span event or log | Additional metric attributes |
| --- | --- | --- | --- |
| Flag evaluation | `gfeature.evaluations` counter, `gfeature.evaluation.duration` histogram (ms) | `gfeature.evaluate` span and correlated log | All flag evaluation attributes listed below |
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

With a MultiProvider, ordinary OpenFeature getters count each GFeature provider
attempt. If the primary misses a flag and the backup succeeds, the two providers
report one error and one success. To count the final outcome once, use a decision
helper such as `getStringDecision(client, flagKey, { value: 'default' }, context)`.
In that example only the backup reports a success.

For A/B reporting, repeated evaluations by the same user each increment
`gfeature.evaluations`. Each `track` call that reaches the provider increments
`gfeature.tracking.events` by one with its tracking name and outcome. To count
payments by group or sum revenue, pass the evaluated variant and payment
value to your business analytics through the tracking handler.

SDK 0.6.0 adds result metadata to evaluation logs and spans. Metrics can be grouped by flag version and snapshot revision. [Metadata fields and additional metric dimensions](docs/sdk-setup.md#evaluation-metadata)

**Flag evaluation attributes** are present on both evaluation metrics and
the `gfeature.evaluate` span when a resolution is recorded.

| OTLP attributes | Meaning |
| --- | --- |
| `feature_flag.key`, `gfeature.flag_key` | The requested `<FLAG_KEY>` |
| `feature_flag.result.variant` | The returned variant key, or an empty string when unavailable |
| `feature_flag.result.reason`, `gfeature.reason` | The reason reported for this evaluation |
| `gfeature.outcome` | `success` or `error` |
| `gfeature.error_code`, `error.type` | `FLAG_NOT_FOUND` on an applicable error, or an empty string on success |

The snapshot refresh, health check, and SSE connection spans carry the
common attributes. Their outcome is on the metrics. Failed operations set
the span error status and record an exception.
The three span events attach to the active span when available and carry the
same attributes as their corresponding counters.

The OTLP receiver stores `gfeature.evaluations` with its metric temporality.
Group by `feature_flag_key` and `feature_flag_result_variant` for evaluation counts.
Dotted attribute names become underscore-separated tags. Instrument names retain
their dots, as in `gfeature.evaluation.duration_count`.

## Local and remote evaluation

Use the [connection settings](#connect-to-dataway) and the same Flag Key and targeting key for both modes.

Install the matching OTel dependencies in your application using the [installation table](#install-the-opentelemetry-sdk), then run the packaged examples from your application directory.

```sh
examples=./node_modules/@cloudcare/gfeature-node/examples
GFEATURE_MODE=local_snapshot node --import "$examples/metrics.mjs" "$examples/read-flag.mjs"
GFEATURE_MODE=remote_ofrep node --import "$examples/metrics.mjs" "$examples/read-flag.mjs"
```

A successful read prints the value, variant and reason for this subject. Both `true` and `false` are valid Boolean results.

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

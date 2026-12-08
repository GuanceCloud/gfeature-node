export { GFeatureProvider } from './provider.js';
export { loadConfigFromEnv, resolveConfig, type GFeatureConfig, type ResolvedConfig } from './config.js';
export { Snapshot } from './snapshot.js';
export { evaluate } from './evaluator.js';
export { canonicalPayload, sealSnapshot, verifyIntegrity } from './integrity.js';
export type { SnapshotCheckpoint, SnapshotRevisionGuard } from './revision-guard.js';
export { FetchHttpTransport, type HttpTransport, type HttpResponseData } from './transport.js';
export {
  Mode,
  ProviderState,
  SnapshotSource,
  type Diagnostics,
  type JsonObject,
  type JsonValue,
  type Resolution,
  type TelemetryConfig,
  type TrackingEvent,
  type TrustedKey,
} from './types.js';
export { EVALUATOR_VERSION, SNAPSHOT_SCHEMA_VERSION, VERSION } from './version.js';
export { getBooleanDecision, getStringDecision, getNumberDecision, getObjectDecision, type Decision, type DecisionDefault } from './decision.js';

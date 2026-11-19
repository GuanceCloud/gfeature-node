import { createHash } from 'node:crypto';
import { canonicalPayload } from './integrity.js';
import { Snapshot } from './snapshot.js';
import { parseJsonObject } from './strict-json.js';

export interface SnapshotCheckpoint {
  project: string;
  environment: string;
  revision: number;
  fingerprint: string;
}

/**
 * Application-owned durable high-water mark. The operation must atomically
 * accept higher or identical checkpoints and reject replay or content conflict.
 * The callback must settle within an application-defined bounded deadline.
 */
export interface SnapshotRevisionGuard {
  checkAndAdvance(checkpoint: SnapshotCheckpoint): void | Promise<void>;
}

export function checkpointForSnapshot(snapshot: Snapshot): SnapshotCheckpoint {
  const document = parseJsonObject(snapshot.toJson().toString('utf8'));
  return {
    project: snapshot.project,
    environment: snapshot.environment,
    revision: snapshot.revision,
    fingerprint: createHash('sha256').update(canonicalPayload(document)).digest('hex'),
  };
}

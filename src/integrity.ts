import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from 'node:crypto';
import { canonicalize } from './jcs.js';
import { normalizeSnapshot, validateJsonValue } from './schema.js';
import type { JsonObject, SnapshotData, TrustedKey } from './types.js';
import { validateIntegrityShape, validateSnapshot } from './validation.js';
import { validateSnapshotShape } from './snapshot-shape.js';

const ED25519_PUBLIC_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PRIVATE_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function canonicalPayload(snapshot: JsonObject): Buffer {
  validateJsonValue(snapshot, 'snapshot');
  const payload = structuredClone(snapshot);
  delete payload.integrity;
  return Buffer.from(canonicalize(payload));
}

export function verifyIntegrity(snapshot: JsonObject, trustedKeys: Record<string, TrustedKey>, requireSignature: boolean): void {
  verifySnapshotIntegrity(snapshot, trustedKeys, requireSignature, false);
}

export function verifyDeliveredIntegrity(snapshot: JsonObject, trustedKeys: Record<string, TrustedKey>, requireSignature: boolean): void {
  verifySnapshotIntegrity(snapshot, trustedKeys, requireSignature, true);
}

function verifySnapshotIntegrity(snapshot: JsonObject, trustedKeys: Record<string, TrustedKey>, requireSignature: boolean, requireIntegrity: boolean): void {
  const integrity = snapshot.integrity;
  if (requireSignature || Object.keys(trustedKeys).length || (integrity && typeof integrity === 'object' &&
      ['signature', 'keyId', 'signatureAlgorithm'].some(key => Object.hasOwn(integrity, key)))) {
    throw new Error('snapshot signing is disabled');
  }
  return verifyChecksumAndSignature(snapshot, {}, false, requireIntegrity);
}

function verifyChecksumAndSignature(snapshot: JsonObject, trustedKeys: Record<string, TrustedKey>, requireSignature: boolean, requireIntegrity: boolean): void {
  const integrity = snapshot.integrity;
  if (integrity === undefined) {
    if (requireSignature) throw new Error('snapshot signature is required');
    if (requireIntegrity) throw new Error('snapshot integrity is required');
    return;
  }
  validateIntegrityShape(integrity);
  const metadata = integrity as JsonObject;
  const digest = createHash('sha256').update(canonicalPayload(snapshot)).digest();
  const expected = Buffer.from(String(metadata.checksum), 'hex');
  if (expected.length !== digest.length || !timingSafeEqual(digest, expected)) throw new Error('snapshot checksum mismatch');
  if (!metadata.signature) {
    if (requireIntegrity && (Object.hasOwn(metadata, 'signature') || Object.hasOwn(metadata, 'keyId') || Object.hasOwn(metadata, 'signatureAlgorithm'))) {
      throw new Error('snapshot signature metadata requires a signature');
    }
    if (requireSignature) throw new Error('snapshot signature is required');
    return;
  }
  const keyId = String(metadata.keyId);
  const trusted = Object.hasOwn(trustedKeys, keyId) ? trustedKeys[keyId] : undefined;
  if (!trusted) throw new Error(`snapshot signing key ${JSON.stringify(keyId)} is not trusted`);
  if (!verify(null, digest, publicKey(trusted), Buffer.from(String(metadata.signature), 'base64'))) {
    throw new Error('snapshot signature verification failed');
  }
}

export function sealSnapshot(snapshot: SnapshotData, keyId = '', privateKey?: KeyObject | Buffer | Uint8Array | string): JsonObject {
  validateJsonValue(snapshot, 'snapshot');
  validateSnapshotShape(snapshot as JsonObject);
  const result = normalizeSnapshot(structuredClone(snapshot));
  delete result.integrity;
  if (privateKey !== undefined && result.generatedAt === undefined) result.generatedAt = new Date().toISOString();
  validateSnapshot(result);
  const digest = createHash('sha256').update(canonicalPayload(result)).digest();
  const integrity: JsonObject = {
    algorithm: 'sha256',
    canonicalization: 'JCS',
    checksum: digest.toString('hex'),
  };
  if (privateKey !== undefined) {
    if (!keyId) throw new Error('private key requires key id');
    integrity.keyId = keyId;
    integrity.signatureAlgorithm = 'ed25519';
    integrity.signature = sign(null, digest, signingKey(privateKey)).toString('base64');
  } else if (keyId) {
    throw new Error('key id requires a private key');
  }
  result.integrity = integrity;
  return result;
}

function publicKey(value: TrustedKey): KeyObject {
  if (typeof value === 'string') {
    const key = createPublicKey(value);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('trusted signing key must be Ed25519');
    return key;
  }
  if ('type' in value && typeof value.type === 'string') {
    const key = value as KeyObject;
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('trusted signing key must be Ed25519');
    return key;
  }
  const bytes = Buffer.from(value as Uint8Array);
  if (bytes.length !== 32) throw new Error('trusted Ed25519 public key must contain 32 bytes');
  return createPublicKey({ key: Buffer.concat([ED25519_PUBLIC_PREFIX, bytes]), format: 'der', type: 'spki' });
}

function signingKey(value: KeyObject | Buffer | Uint8Array | string): KeyObject {
  if (typeof value === 'string') {
    const key = createPrivateKey(value);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be Ed25519');
    return key;
  }
  if ('type' in value && typeof value.type === 'string') {
    const key = value as KeyObject;
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be Ed25519');
    return key;
  }
  const bytes = Buffer.from(value as Uint8Array);
  if (bytes.length !== 32) throw new Error('Ed25519 private seed must contain 32 bytes');
  return createPrivateKey({ key: Buffer.concat([ED25519_PRIVATE_PREFIX, bytes]), format: 'der', type: 'pkcs8' });
}

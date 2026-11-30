import { Buffer } from 'node:buffer';
import type { TrustedKey } from './types.js';

export function copyTrustedKeys(keys: Record<string, TrustedKey>): Record<string, TrustedKey> {
  const copy: Record<string, TrustedKey> = Object.create(null) as Record<string, TrustedKey>;
  for (const [keyId, value] of Object.entries(keys)) {
    if (Buffer.isBuffer(value)) copy[keyId] = Buffer.from(value);
    else copy[keyId] = value instanceof Uint8Array ? Uint8Array.from(value) : value;
  }
  return copy;
}

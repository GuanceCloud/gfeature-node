import { createHash } from 'node:crypto';
import { canonicalize } from './jcs.js';
import { Snapshot } from './snapshot.js';
import type { JsonValue } from './types.js';

// Go v1 encoded normalized structs in declaration order and maps in UTF-8
// byte order. Node v1 used JCS for the same normalized snapshot.
export function matchesLegacyFingerprint(snapshot: Snapshot, fingerprint: string): boolean {
  const data = snapshot.cloneData();
  delete data.integrity;
  const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
  return digest(canonicalize(data)) === fingerprint || digest(goJSON(data, 'struct')) === fingerprint;
}

type Kind = 'struct' | 'structMap' | 'json';

function goJSON(value: JsonValue, kind: Kind): string {
  if (Array.isArray(value)) return `[${value.map((item) => goJSON(item, kind)).join(',')}]`;
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  }
  const keys = Object.keys(value);
  if (kind !== 'struct') keys.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return `{${keys.map((key) => {
    let child: Kind = kind === 'json' ? 'json' : 'struct';
    if (kind === 'struct') {
      if (['flags', 'segments'].includes(key)) child = 'structMap';
      if (['variants', 'metadata', 'value', 'values'].includes(key)) child = 'json';
    }
    return `${goJSON(key, 'json')}:${goJSON(value[key]!, child)}`;
  }).join(',')}}`;
}

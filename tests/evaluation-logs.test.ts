import assert from 'node:assert/strict';
import test from 'node:test';
import { logs as stable } from 'gfeature-stable-logs-api';
import { logs as legacy } from '@opentelemetry/api-logs';
import { resolveConfig } from '../src/config.js';
import { Telemetry } from '../src/telemetry.js';

test('a read emits one log through an enabled application logger', async () => {
  let stableEnabled = true;
  let legacyEnabled = true;
  const records: string[] = [];
  const telemetry = new Telemetry(resolveConfig({ endpoint: 'http://localhost', project: 'demo', environment: 'test' }));
  const read = () => telemetry.evaluation('checkout', false, async () => ({
    value: false, reason: 'STATIC', metadata: {},
  }));
  try {
    stable.setGlobalLoggerProvider({ getLogger: () => ({
      enabled: () => stableEnabled, emit: () => { records.push('stable'); },
    }) });
    legacy.setGlobalLoggerProvider({ getLogger: () => ({
      enabled: () => legacyEnabled, emit: () => { records.push('legacy'); },
    }) });
    await read();
    stableEnabled = false;
    await read();
    legacyEnabled = false;
    await read();
    assert.deepEqual(records, ['stable', 'legacy']);
  } finally {
    stable.disable();
    legacy.disable();
  }
});

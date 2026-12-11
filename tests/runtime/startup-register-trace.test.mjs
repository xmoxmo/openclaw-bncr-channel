import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRegisterTraceEntry } from '../../src/core/register-trace.ts';

test('startup register trace keeps source classification without a synthetic stack', () => {
  const trace = buildRegisterTraceEntry({
    ts: 1,
    bridgeId: 'bridge-1',
    gatewayPid: 1,
    registerCount: 1,
    apiGeneration: 1,
    apiRebound: false,
    apiInstanceId: 'api-1',
    registryFingerprint: 'registry-1',
    source: 'startup',
    pluginVersion: '1.0.2',
    stack: '',
  });

  assert.equal(trace.source, 'startup');
  assert.equal(trace.stackBucket, 'other');
  assert.equal(trace.stack, '');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildInboundQueueLaneKeyForInbound,
  isPipelineCommandInbound,
} from '../../src/plugin/inbound-queue-lane.ts';

test('pipeline commands share one account lane, including stop', () => {
  const base = { accountId: 'Primary', sessionKey: 'agent:orion:bncr:group:a' };
  const stop = buildInboundQueueLaneKeyForInbound({
    ...base,
    text: '/stop',
  });
  const status = buildInboundQueueLaneKeyForInbound({
    ...base,
    sessionKey: 'agent:orion:bncr:group:b',
    text: '/status',
  });
  const bncrCommand = buildInboundQueueLaneKeyForInbound({
    ...base,
    text: '/bncr history-limit 5',
  });
  const normal = buildInboundQueueLaneKeyForInbound({
    ...base,
    text: 'hi',
  });

  assert.equal(stop.pipelineCommand, true);
  assert.equal(status.pipelineCommand, true);
  assert.equal(bncrCommand.pipelineCommand, true);
  assert.equal(normal.pipelineCommand, false);
  assert.equal(stop.laneKey, status.laneKey);
  assert.equal(stop.laneKey, bncrCommand.laneKey);
  assert.notEqual(stop.laneKey, normal.laneKey);
  assert.match(stop.laneKey, /pipeline-command$/);
});

test('only slash-prefixed text enters the command lane', () => {
  const args = {
    accountId: 'Primary',
    sessionKey: 'agent:orion:bncr:group:a',
  };
  assert.equal(isPipelineCommandInbound({ ...args, text: '/stop please' }), true);
  assert.equal(isPipelineCommandInbound({ ...args, text: 'please /stop' }), false);
  assert.equal(isPipelineCommandInbound({ ...args, text: 'hello' }), false);
  assert.equal(isPipelineCommandInbound({ ...args, text: '/stop' }), true);
  assert.equal(isPipelineCommandInbound({ ...args, text: '/bncr totally-unknown' }), true);
  assert.equal(isPipelineCommandInbound({ ...args, text: '/status' }), true);
  assert.equal(isPipelineCommandInbound({ ...args, text: '/whoami' }), true);
  assert.equal(isPipelineCommandInbound({ ...args, text: '/new' }), true);
  assert.equal(isPipelineCommandInbound({ ...args, text: '/reset' }), true);
  assert.equal(isPipelineCommandInbound({ ...args, text: '/model gpt-5' }), true);
  assert.equal(isPipelineCommandInbound({ ...args, text: '  /status' }), true);
  assert.equal(isPipelineCommandInbound({ ...args, text: '/not-known-command' }), true);
});

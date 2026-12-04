import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveBncrChannelInboundRuntime } from '../../src/openclaw/inbound-runtime.ts';

test('resolveBncrChannelInboundRuntime prefers runtime.channel.inbound when available', () => {
  const buildContext = () => ({ ok: true });
  const run = () => 'ran';
  const runPreparedReply = () => 'prepared';
  const dispatchReply = () => 'dispatch';

  const resolved = resolveBncrChannelInboundRuntime({
    runtime: {
      channel: {
        inbound: {
          buildContext,
          run,
          runPreparedReply,
          dispatchReply,
        },
      },
    },
  });

  assert.equal(resolved.buildContext, buildContext);
  assert.equal(resolved.run, run);
  assert.equal(resolved.runPreparedReply, runPreparedReply);
  assert.equal(resolved.dispatchReply, dispatchReply);
});

test('resolveBncrChannelInboundRuntime ignores legacy turn runtime', () => {
  const buildContext = () => ({ ok: true });
  const run = () => 'ran';
  const runPrepared = () => 'prepared';
  const dispatchAssembled = () => 'dispatch';
  assert.throws(
    () =>
      resolveBncrChannelInboundRuntime({
        runtime: {
          channel: {
            inbound: {},
            turn: {
              buildContext,
              run,
              runPrepared,
              dispatchAssembled,
            },
          },
        },
      }),
    /OpenClaw channel inbound runtime is unavailable/,
  );
});

test('resolveBncrChannelInboundRuntime throws when neither inbound nor turn runtime exists', () => {
  assert.throws(
    () => resolveBncrChannelInboundRuntime({ runtime: { channel: {} } }),
    /expected runtime\.channel\.inbound\.buildContext and run/,
  );
});

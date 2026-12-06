import assert from 'node:assert/strict';
import test from 'node:test';
import { createRegisterApiStub, resetBncrRegisterGlobals } from '../helpers/register-api.mjs';

async function createTestBridge() {
  resetBncrRegisterGlobals();
  const mod = await import('../../index.ts');
  const api = createRegisterApiStub();
  mod.default.register(api);
  const channel = api.channels[0]?.plugin;
  assert.ok(channel);
  return { api, channel, bridge: globalThis.__bncrBridge };
}

function waitFor(predicate, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = predicate();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(tick, 0);
    };
    tick();
  });
}

test('channel detaches post-ack outbound history flush from the request root', async () => {
  const { bridge } = await createTestBridge();
  const observed = [];
  let resolveFlush;
  const flushGate = new Promise((resolve) => {
    resolveFlush = resolve;
  });

  try {
    bridge.setPostAckAdmissionTestHooks({
      dispatchOutboundHistoryFlush: async () => {
        observed.push('flush');
        await flushGate;
      },
    });
    bridge.runBackgroundDetached = async (run) => {
      observed.push('detached');
      return await run();
    };
    bridge.flushConversationHistoryFromOutbound({
      messageId: 'post-ack-1',
      accountId: 'Primary',
      sessionKey: 'session-1',
      route: { platform: 'tgBot', groupId: '0', userId: '10001' },
      payload: { type: 'message.outbound', message: { type: 'text', msg: 'post-ack-1' } },
      retryCount: 0,
      nextAttemptAt: 1,
      createdAt: 1,
    });
    await waitFor(() => observed.includes('flush'));
    assert.deepEqual(observed, ['detached', 'flush']);
    resolveFlush();
  } finally {
    bridge.stopService?.();
    resetBncrRegisterGlobals();
  }
});

test('channel detaches history shard worker dispatch from the request root', async () => {
  const { bridge } = await createTestBridge();
  const observed = [];

  try {
    bridge.setPostAckAdmissionTestHooks({
      processHistoryShardSlot: async () => {
        observed.push('shard');
      },
    });
    bridge.runBackgroundDetached = async (run) => {
      observed.push('detached');
      return await run();
    };
    await bridge.processHistoryShard({
      id: 77,
      historyKey: 'Primary:tgBot:10001',
      status: 'claimed',
      attempts: 1,
      payloadJson: '{}',
      messageIds: [],
      bufferKeys: [],
      lastError: null,
      nextAttemptAt: null,
    });
    assert.deepEqual(observed, ['detached', 'shard']);
  } finally {
    bridge.stopService?.();
    resetBncrRegisterGlobals();
  }
});

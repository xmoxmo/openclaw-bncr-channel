import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRegisterApiStub, resetBncrRegisterGlobals } from '../helpers/register-api.mjs';

async function createTestBridge() {
  resetBncrRegisterGlobals();
  const previousSqliteStore = process.env.BNCR_SQLITE_STORE;
  process.env.BNCR_SQLITE_STORE = '1';
  const stateDir = await mkdtemp(join(tmpdir(), 'bncr-inbound-queue-worker-'));
  const mod = await import('../../index.ts');
  const api = createRegisterApiStub();
  mod.default.register(api);
  const bridge = globalThis.__bncrBridge;
  assert.ok(bridge);
  await bridge.startService({ stateDir }, false);
  return { bridge, stateDir, previousSqliteStore };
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

test('inbound queue worker claims work, dispatches it detached, and marks it complete', async () => {
  const { bridge, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];

  try {
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'worker-1',
      accountId: 'Primary',
      payloadJson: '{}',
    });
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async () => {
        observed.push('dispatch');
      },
    });
    bridge.runBackgroundDetached = async (run) => {
      observed.push('detached');
      return await run();
    };

    await bridge.tickInboundQueueWorker();

    assert.deepEqual(observed, ['detached', 'dispatch']);
    const row = bridge.stateStore.inboundQueue.list().find((item) => item.queueKey === 'worker-1');
    assert.equal(row?.status, 'completed');
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('inbound queue worker serializes the same account within one tick', async () => {
  const { bridge, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];
  let firstResolve;
  const firstGate = new Promise((resolve) => {
    firstResolve = resolve;
  });

  try {
    for (const queueKey of ['worker-a', 'worker-b']) {
      bridge.stateStore.inboundQueue.enqueue({
        queueKey,
        accountId: 'Primary',
        payloadJson: '{}',
      });
    }
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async () => {
        observed.push('dispatch');
        if (observed.length === 1) await firstGate;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();

    const tick = bridge.tickInboundQueueWorker();
    await waitFor(() => observed.length === 1);
    const rows = bridge.stateStore.inboundQueue.list();
    assert.equal(rows.find((row) => row.queueKey === 'worker-a')?.status, 'processing');
    assert.equal(rows.find((row) => row.queueKey === 'worker-b')?.status, 'queued');

    firstResolve();
    await tick;
    const settled = bridge.stateStore.inboundQueue.list();
    assert.equal(settled.find((row) => row.queueKey === 'worker-a')?.status, 'completed');
    assert.equal(settled.find((row) => row.queueKey === 'worker-b')?.status, 'completed');
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('inbound queue payload never persists executable now', async () => {
  resetBncrRegisterGlobals();
  const previousSqliteStore = process.env.BNCR_SQLITE_STORE;
  process.env.BNCR_SQLITE_STORE = '1';
  const stateDir = await mkdtemp(join(tmpdir(), 'bncr-inbound-queue-now-'));
  const mod = await import('../../index.ts');
  const api = createRegisterApiStub();
  mod.default.register(api);
  const bridge = globalThis.__bncrBridge;
  assert.ok(bridge);
  await bridge.startService({ stateDir }, false);
  let receivedNow;

  try {
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'worker-now',
      accountId: 'Primary',
      payloadJson: JSON.stringify({ now: 123 }),
    });
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async (args) => {
        receivedNow = args.now;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();

    await bridge.tickInboundQueueWorker();

    assert.equal(receivedNow, 123);
    const row = bridge.stateStore.inboundQueue
      .list()
      .find((item) => item.queueKey === 'worker-now');
    assert.equal(row?.status, 'completed');
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('inbound enqueue sees SQLite after service starts', async () => {
  const { bridge, stateDir, previousSqliteStore } = await createTestBridge();

  try {
    assert.equal(bridge.stateStore.isInboundQueueReady(), true);
    const result = bridge.buildInboundSurfaceRuntime().enqueuePersistentInbound({
      queueKey: 'late-ready-1',
      accountId: 'Primary',
      payloadJson: '{}',
    });
    assert.deepEqual(result, { ok: true, duplicate: false });
    assert.equal(
      bridge.stateStore.inboundQueue.list().find((row) => row.queueKey === 'late-ready-1')?.status,
      'queued',
    );
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

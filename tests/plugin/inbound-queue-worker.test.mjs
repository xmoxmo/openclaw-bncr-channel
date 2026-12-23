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
  const queueTest = bridge.setPostAckAdmissionTestHooks({});
  return { bridge, queueTest, stateDir, previousSqliteStore };
}

function parseClaimDebugLogs(logs) {
  return logs
    .map((line) => String(line))
    .filter((line) => line.includes('[inbound-queue] claim '))
    .map((line) => JSON.parse(line.slice(line.indexOf('{"id"'))));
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
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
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

    await queueTest.tick();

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

test('inbound queue worker serializes the same account across ticks', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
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

    const tick = queueTest.tick();
    await waitFor(() => observed.length === 1);
    const rows = bridge.stateStore.inboundQueue.list();
    assert.equal(rows.find((row) => row.queueKey === 'worker-a')?.status, 'processing');
    assert.equal(rows.find((row) => row.queueKey === 'worker-b')?.status, 'queued');

    firstResolve();
    await tick;
    await queueTest.tick();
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

test('inbound queue marks the dispatch lane busy while dispatching', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];
  let firstResolve;
  const firstGate = new Promise((resolve) => {
    firstResolve = resolve;
  });

  try {
    for (const queueKey of ['baseline-a', 'baseline-b']) {
      bridge.stateStore.inboundQueue.enqueue({
        queueKey,
        accountId: 'Primary',
        payloadJson: JSON.stringify({
          parsed: { platform: 'tgBot', groupId: queueKey },
        }),
      });
    }
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async () => {
        observed.push('dispatch');
        if (observed.length === 1) await firstGate;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();

    const _tickA = queueTest.tick();
    await waitFor(() => observed.length === 1);
    assert.equal(queueTest.workerLanes().has('Primary'), true);

    const tickB = queueTest.tick();
    await tickB;
    assert.equal(observed.length, 1);

    firstResolve();
    await queueTest.waitForCompletion();
    assert.equal(queueTest.workerLanes().has('Primary'), false);
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('inbound queue worker allows different lanes in one tick', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];

  try {
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'lane-a',
      accountId: 'Primary',
      dispatchLaneKey: 'Primary\u0000session-a',
      payloadJson: '{}',
    });
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'lane-b',
      accountId: 'Primary',
      dispatchLaneKey: 'Primary\u0000session-b',
      payloadJson: '{}',
    });
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'lane-a-2',
      accountId: 'Primary',
      dispatchLaneKey: 'Primary\u0000session-a',
      payloadJson: '{}',
    });
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async () => {
        observed.push('dispatch');
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();

    await queueTest.tick();
    await queueTest.tick();

    assert.equal(observed.length, 3);
    const rows = bridge.stateStore.inboundQueue.list();
    assert.equal(rows.find((row) => row.queueKey === 'lane-a')?.status, 'completed');
    assert.equal(rows.find((row) => row.queueKey === 'lane-b')?.status, 'completed');
    assert.equal(rows.find((row) => row.queueKey === 'lane-a-2')?.status, 'completed');
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('inbound queue worker dispatches a different lane while another lane is blocked', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const started = [];
  const logs = [];
  let unblockFirst;
  const firstGate = new Promise((resolve) => {
    unblockFirst = resolve;
  });

  try {
    bridge.logInfo = (scope, message) => {
      if (scope === 'inbound-queue') logs.push(`[${scope}] ${message}`);
    };
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async (payload) => {
        const lane = payload.dispatchLaneKey;
        started.push(lane);
        if (lane === 'Primary\u0000session-a' && started.length === 1) await firstGate;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();

    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'blocked-lane-a',
      accountId: 'Primary',
      dispatchLaneKey: 'Primary\u0000session-a',
      payloadJson: JSON.stringify({ dispatchLaneKey: 'Primary\u0000session-a' }),
    });
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'ready-lane-b',
      accountId: 'Primary',
      dispatchLaneKey: 'Primary\u0000session-b',
      payloadJson: JSON.stringify({ dispatchLaneKey: 'Primary\u0000session-b' }),
    });
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'blocked-lane-a-2',
      accountId: 'Primary',
      dispatchLaneKey: 'Primary\u0000session-a',
      payloadJson: JSON.stringify({ dispatchLaneKey: 'Primary\u0000session-a' }),
    });
    const tick = queueTest.tick();
    await waitFor(() => started.includes('Primary\u0000session-b'));

    const rows = bridge.stateStore.inboundQueue.list();
    assert.equal(rows.find((row) => row.queueKey === 'blocked-lane-a')?.status, 'processing');
    assert.equal(
      ['processing', 'completed'].includes(
        rows.find((row) => row.queueKey === 'ready-lane-b')?.status,
      ),
      true,
    );
    assert.equal(rows.find((row) => row.queueKey === 'blocked-lane-a-2')?.status, 'queued');
    assert.deepEqual(started, ['Primary\u0000session-a', 'Primary\u0000session-b']);
    const claims = parseClaimDebugLogs(logs);
    assert.deepEqual(
      claims.map((claim) => claim.laneKey),
      ['Primary\u0000session-a', 'Primary\u0000session-b'],
    );
    assert.deepEqual(
      claims.map((claim) => claim.activeLanes),
      [2, 2],
    );
    assert.equal(
      claims.every((claim) => claim.legacyLane === false),
      true,
    );

    unblockFirst();
    await tick;
    await queueTest.tick();
    await queueTest.waitForCompletion();
    const settled = bridge.stateStore.inboundQueue.list();
    assert.equal(settled.find((row) => row.queueKey === 'blocked-lane-a')?.status, 'completed');
    assert.equal(settled.find((row) => row.queueKey === 'blocked-lane-a-2')?.status, 'completed');
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('inbound queue worker drains every free lane without a batch cap', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];

  try {
    const laneCount = 12;
    for (let index = 0; index < laneCount; index += 1) {
      const laneKey = `Primary\u0000session-${index}`;
      bridge.stateStore.inboundQueue.enqueue({
        queueKey: `uncapped-lane-${index}`,
        accountId: 'Primary',
        dispatchLaneKey: laneKey,
        payloadJson: JSON.stringify({ dispatchLaneKey: laneKey }),
      });
    }
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async () => {
        observed.push('dispatch');
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();

    for (let round = 0; round < 8; round += 1) {
      await queueTest.tick();
    }

    assert.equal(observed.length, laneCount);
    const pending = bridge.stateStore.inboundQueue
      .list()
      .filter((row) => row.status !== 'completed');
    assert.deepEqual(pending, []);
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('inbound queue worker claims a ready lane beyond the old three-task batch', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const blockedLanes = [
    'Primary\u0000session-a',
    'Primary\u0000session-b',
    'Primary\u0000session-c',
  ];
  const readyLane = 'Primary\u0000session-d';
  const gates = blockedLanes.map(() => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    return { gate, release };
  });
  const started = [];
  let tick;

  try {
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async (payload) => {
        const lane = payload.dispatchLaneKey;
        started.push(lane);
        const blockedIndex = blockedLanes.indexOf(lane);
        if (blockedIndex >= 0) await gates[blockedIndex].gate;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();
    for (const [index, lane] of blockedLanes.entries()) {
      bridge.stateStore.inboundQueue.enqueue({
        queueKey: `blocked-batch-${index}`,
        accountId: 'Primary',
        dispatchLaneKey: lane,
        payloadJson: JSON.stringify({ dispatchLaneKey: lane }),
      });
    }
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'ready-batch-d',
      accountId: 'Primary',
      dispatchLaneKey: readyLane,
      payloadJson: JSON.stringify({ dispatchLaneKey: readyLane }),
    });

    tick = queueTest.tick();
    await waitFor(() => started.includes(readyLane), 2000);
    assert.deepEqual(started, [...blockedLanes, readyLane]);
  } finally {
    for (const gate of gates) gate.release();
    if (tick) await tick.catch(() => {});
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('inbound queue worker has no active lane cap', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const laneCount = 12;
  const started = [];
  let releaseAll;
  const gate = new Promise((resolve) => {
    releaseAll = resolve;
  });
  let tick;

  try {
    for (let index = 0; index < laneCount; index += 1) {
      const laneKey = `Primary\u0000session-${index}`;
      bridge.stateStore.inboundQueue.enqueue({
        queueKey: `active-lane-${index}`,
        accountId: 'Primary',
        dispatchLaneKey: laneKey,
        payloadJson: JSON.stringify({ dispatchLaneKey: laneKey }),
      });
    }
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async (payload) => {
        started.push(payload.dispatchLaneKey);
        await gate;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();

    tick = queueTest.tick();
    await waitFor(() => started.length === laneCount, 2000);
    releaseAll();
    await tick;
    await queueTest.waitForCompletion();

    assert.equal(started.length, laneCount);
    const pending = bridge.stateStore.inboundQueue
      .list()
      .filter((row) => row.status !== 'completed');
    assert.deepEqual(pending, []);
  } finally {
    releaseAll();
    if (tick) await tick.catch(() => {});
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('inbound queue worker runs the command lane while an ordinary lane is blocked', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const ordinaryLane = 'Primary\u0000agent:orion:bncr:group:command-test';
  const commandLane = 'Primary\u0000pipeline-command';
  const started = [];
  let releaseOrdinary;
  const gate = new Promise((resolve) => {
    releaseOrdinary = resolve;
  });
  let tick;

  try {
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async (payload) => {
        const lane = payload.dispatchLaneKey;
        started.push(lane);
        if (lane === ordinaryLane) await gate;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'command-blocked-ordinary',
      accountId: 'Primary',
      dispatchLaneKey: ordinaryLane,
      payloadJson: JSON.stringify({ dispatchLaneKey: ordinaryLane }),
    });
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'command-ready-lane',
      accountId: 'Primary',
      dispatchLaneKey: commandLane,
      payloadJson: JSON.stringify({ dispatchLaneKey: commandLane }),
    });

    tick = queueTest.tick();
    await waitFor(() => started.includes(commandLane), 1000);
    assert.deepEqual(started, [ordinaryLane, commandLane]);
  } finally {
    releaseOrdinary();
    if (tick) await tick.catch(() => {});
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('inbound queue worker uses the SQL fallback lane for legacy rows', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];
  let firstResolve;
  const firstGate = new Promise((resolve) => {
    firstResolve = resolve;
  });

  try {
    for (const queueKey of ['legacy-worker-a', 'legacy-worker-b']) {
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

    const tick = queueTest.tick();
    await waitFor(() => observed.length === 1);
    assert.equal(queueTest.workerLanes().has('Primary'), true);
    assert.equal(
      bridge.stateStore.inboundQueue.list().find((row) => row.queueKey === 'legacy-worker-b')
        ?.status,
      'queued',
    );

    firstResolve();
    await tick;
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
  const queueTest = bridge.setPostAckAdmissionTestHooks({});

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

    await queueTest.tick();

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

test('inbound enqueue wakes SQLite worker immediately after service starts', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();

  try {
    assert.equal(bridge.stateStore.isInboundQueueReady(), true);
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async () => {},
    });
    bridge.runBackgroundDetached = async (run) => await run();
    const result = queueTest.enqueue({
      queueKey: 'late-ready-1',
      accountId: 'Primary',
      payloadJson: '{}',
    });
    assert.deepEqual(result, { ok: true, duplicate: false });
    await waitFor(
      () =>
        bridge.stateStore.inboundQueue.list().find((row) => row.queueKey === 'late-ready-1')
          ?.status === 'completed',
    );
    assert.equal(
      bridge.stateStore.inboundQueue.list().find((row) => row.queueKey === 'late-ready-1')?.status,
      'completed',
    );
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('each enqueue registers one main scan while lane scanners drain the queue', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  try {
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async () => {
        observed.push('dispatch');
        if (observed.length === 1) await firstGate;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();
    const enqueuePersistentInbound = queueTest.enqueue;
    for (let index = 0; index < 4; index += 1) {
      const result = enqueuePersistentInbound({
        queueKey: `coalesced-${index}`,
        accountId: 'Primary',
        dispatchLaneKey: `Primary\u0000session-${index}`,
        payloadJson: '{}',
      });
      assert.deepEqual(result, { ok: true, duplicate: false });
    }
    assert.equal(queueTest.wakeCount(), 5);
    releaseFirst();
    await waitFor(() => queueTest.laneScanners().size === 0);
    assert.deepEqual(
      bridge.stateStore.inboundQueue.list().filter((row) => row.status !== 'completed'),
      [],
    );
    assert.equal(queueTest.wakeCount(), 5);
  } finally {
    releaseFirst();
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('claimNext does not write when no runnable inbound row exists', async () => {
  const { bridge, stateDir, previousSqliteStore } = await createTestBridge();

  try {
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'defer-no-write',
      accountId: 'Primary',
      payloadJson: '{}',
    });
    assert.equal(bridge.stateStore.inboundQueue.hasRunnable([], Date.now(), 'scan-owner'), true);
    assert.equal(bridge.stateStore.inboundQueue.hasRunnable([], Date.now(), 'other-owner'), true);
    assert.equal(bridge.stateStore.inboundQueue.claimNext('scan-owner', ['Primary']), null);
    const before = bridge.stateStore.inboundQueue.list()[0];
    assert.equal(before.status, 'queued');

    assert.equal(bridge.stateStore.inboundQueue.claimNext('scan-owner', ['Primary']), null);
    assert.deepEqual(bridge.stateStore.inboundQueue.list()[0], before);
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('one main scan starts lane scanners for all queued lanes', async () => {
  const { bridge, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];

  try {
    const laneCount = 20;
    for (let index = 0; index < laneCount; index += 1) {
      const laneKey = `Primary\u0000session-${index}`;
      bridge.stateStore.inboundQueue.enqueue({
        queueKey: `sliced-${index}`,
        accountId: 'Primary',
        dispatchLaneKey: laneKey,
        payloadJson: JSON.stringify({ dispatchLaneKey: laneKey }),
      });
    }
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async () => {
        observed.push('dispatch');
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();

    const queueTest = bridge.setPostAckAdmissionTestHooks({});
    await queueTest.tick();
    await waitFor(() => observed.length === laneCount);
    assert.equal(queueTest.wakeCount(), 2);
    assert.deepEqual(
      bridge.stateStore.inboundQueue.list().filter((row) => row.status !== 'completed'),
      [],
    );
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('a wake during an active lane scan is not lost', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  try {
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async (payload) => {
        observed.push(payload.queueKey);
        if (payload.queueKey === 'wake-first') await firstGate;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'wake-first',
      accountId: 'Primary',
      dispatchLaneKey: 'Primary\u0000session-a',
      payloadJson: JSON.stringify({ queueKey: 'wake-first' }),
    });

    const firstTick = queueTest.tick();
    await waitFor(() => observed.includes('wake-first'));
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'wake-pending',
      accountId: 'Primary',
      dispatchLaneKey: 'Primary\u0000session-b',
      payloadJson: JSON.stringify({ queueKey: 'wake-pending' }),
    });
    queueTest.wake('inbound-enqueue');

    releaseFirst();
    await firstTick;
    await waitFor(() => observed.includes('wake-pending'));
    assert.deepEqual(observed, ['wake-first', 'wake-pending']);
  } finally {
    releaseFirst();
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('a same-lane message arriving while blocked is dispatched without waiting for heartbeat', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  try {
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async (payload) => {
        observed.push(payload.queueKey);
        if (payload.queueKey === 'same-lane-first') await firstGate;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();
    const laneKey = 'Primary\u0000session-a';
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'same-lane-first',
      accountId: 'Primary',
      dispatchLaneKey: laneKey,
      payloadJson: JSON.stringify({ queueKey: 'same-lane-first', dispatchLaneKey: laneKey }),
    });
    const firstTick = queueTest.tick();
    await waitFor(() => observed.includes('same-lane-first'));
    const result = queueTest.enqueue({
      queueKey: 'same-lane-second',
      accountId: 'Primary',
      dispatchLaneKey: laneKey,
      payloadJson: JSON.stringify({ queueKey: 'same-lane-second', dispatchLaneKey: laneKey }),
    });
    assert.deepEqual(result, { ok: true, duplicate: false });
    queueTest.wakeFromHeartbeat();
    releaseFirst();
    await firstTick;
    await waitFor(() => observed.includes('same-lane-second'), 500);
    assert.deepEqual(observed, ['same-lane-first', 'same-lane-second']);
  } finally {
    releaseFirst();
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('command fallback requeues as ordinary text in the session lane', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];

  try {
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async (args) => {
        observed.push(args);
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();
    await bridge.enqueueFallbackAgentTurn({
      queueKey: 'Primary|tgBot|-1001|10001|msg:cmd-1',
      accountId: 'Primary',
      sessionKey: 'agent:orion:bncr:group:7467426f743a2d31303031',
      rawPayload: {
        parsed: {
          accountId: 'Primary',
          msg: '/whoami',
          extracted: { text: '/whoami' },
        },
      },
    });
    await queueTest.tick();

    assert.equal(observed.length, 1);
    assert.equal(observed[0].parsed.msg, '/whoami');
    assert.equal(observed[0].pipelineCommandFallback, true);
    assert.equal(observed[0].parsed.extracted.text, '/whoami');
    assert.equal(observed[0].parsed.isAdmin, undefined);
    assert.equal(
      observed[0].dispatchLaneKey,
      'Primary\u0000agent:orion:bncr:group:7467426f743a2d31303031',
    );
    const row = bridge.stateStore.inboundQueue
      .list()
      .find((item) => item.queueKey === 'Primary|tgBot|-1001|10001|msg:cmd-1:fallback-agent');
    assert.equal(row?.status, 'completed');
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('lane scanner performs a release-window recheck after its marker is removed', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  try {
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async (args) => {
        observed.push(args.queueKey);
        if (args.queueKey === 'release-first') await firstGate;
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();
    const laneKey = 'Primary\u0000session-release';
    bridge.stateStore.inboundQueue.enqueue({
      queueKey: 'release-first',
      accountId: 'Primary',
      dispatchLaneKey: laneKey,
      payloadJson: JSON.stringify({ queueKey: 'release-first', dispatchLaneKey: laneKey }),
    });
    await queueTest.tick();
    await waitFor(() => observed.includes('release-first'));
    const originalHasRunnableLane = bridge.stateStore.inboundQueue.hasRunnableLane;
    bridge.stateStore.inboundQueue.hasRunnableLane = (...args) => {
      const result = originalHasRunnableLane(...args);
      if (
        !result &&
        !bridge.stateStore.inboundQueue.list().some((row) => row.queueKey === 'release-second')
      ) {
        bridge.stateStore.inboundQueue.enqueue({
          queueKey: 'release-second',
          accountId: 'Primary',
          dispatchLaneKey: laneKey,
          payloadJson: JSON.stringify({ queueKey: 'release-second', dispatchLaneKey: laneKey }),
        });
        return true;
      }
      return result;
    };
    releaseFirst();
    await queueTest.waitForCompletion();
    assert.deepEqual(
      bridge.stateStore.inboundQueue.list().filter((row) => row.status !== 'completed'),
      [],
    );
    assert.deepEqual(observed, ['release-first', 'release-second']);
    assert.equal(queueTest.wakeCount(), 2);
    assert.deepEqual(
      bridge.stateStore.inboundQueue.list().filter((row) => row.status !== 'completed'),
      [],
    );
  } finally {
    releaseFirst();
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('heartbeat fallback triggers one main scan without starting a timer', async () => {
  const { bridge, queueTest, stateDir, previousSqliteStore } = await createTestBridge();
  const observed = [];

  try {
    bridge.setPostAckAdmissionTestHooks({
      dispatchInbound: async () => {
        observed.push('dispatch');
      },
    });
    bridge.runBackgroundDetached = async (run) => await run();
    const laneCount = 6;
    for (let index = 0; index < laneCount; index += 1) {
      const laneKey = `Primary\u0000session-${index}`;
      bridge.stateStore.inboundQueue.enqueue({
        queueKey: `heartbeat-${index}`,
        accountId: 'Primary',
        dispatchLaneKey: laneKey,
        payloadJson: JSON.stringify({ dispatchLaneKey: laneKey }),
      });
    }
    const before = queueTest.wakeCount();
    queueTest.wakeFromHeartbeat();
    assert.equal(queueTest.wakeCount(), before);
    queueTest.wake('heartbeat-test-ready');
    await waitFor(() => observed.length === laneCount);
    assert.equal(queueTest.wakeCount(), before + 1);
    assert.deepEqual(
      bridge.stateStore.inboundQueue.list().filter((row) => row.status !== 'completed'),
      [],
    );
  } finally {
    await bridge.stopService?.();
    resetBncrRegisterGlobals();
    if (previousSqliteStore === undefined) delete process.env.BNCR_SQLITE_STORE;
    else process.env.BNCR_SQLITE_STORE = previousSqliteStore;
    await rm(stateDir, { recursive: true, force: true });
  }
});

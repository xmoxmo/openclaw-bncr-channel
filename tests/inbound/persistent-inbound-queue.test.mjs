import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBncrSqliteStateDatabase } from '../../src/plugin/sqlite-state.ts';

async function withDatabase(run) {
  const dir = await mkdtemp(join(tmpdir(), 'bncr-inbound-queue-'));
  let now = 1_000;
  const db = createBncrSqliteStateDatabase(join(dir, 'bncr.sqlite3'), {
    now: () => now,
  });
  try {
    db.setStoreMode('sqlite');
    return await run(db, {
      advance(ms) {
        now += ms;
      },
    });
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function enqueue(db, queueKey, overrides = {}) {
  return db.inboundQueue.enqueue({
    queueKey,
    accountId: overrides.accountId ?? 'Primary',
    dispatchLaneKey: overrides.dispatchLaneKey,
    payloadJson: overrides.payloadJson ?? JSON.stringify({ msgId: queueKey }),
  });
}

test('inbound queue dedupes a queue key and stores accepted work', async () => {
  await withDatabase((db) => {
    const first = enqueue(db, 'queue-1');
    const second = enqueue(db, 'queue-1', { payloadJson: '{}' });
    assert.deepEqual(first, { id: 1, created: true, duplicate: false });
    assert.deepEqual(second, { id: 1, created: false, duplicate: true });
    assert.equal(db.inboundQueue.list().length, 1);
    assert.equal(db.inboundQueue.list()[0].payloadJson, JSON.stringify({ msgId: 'queue-1' }));
  });
});

test('inbound queue preserves account order and completes claimed work', async () => {
  await withDatabase((db) => {
    enqueue(db, 'queue-1', { accountId: 'Primary' });
    enqueue(db, 'queue-2', { accountId: 'Other' });

    const first = db.inboundQueue.claimNext('owner-1');
    assert.equal(first?.queueKey, 'queue-1');
    assert.equal(db.inboundQueue.markProcessing(first.id, 'owner-1'), true);
    assert.equal(db.inboundQueue.markCompleted(first.id, 'owner-1'), true);

    const second = db.inboundQueue.claimNext('owner-1');
    assert.equal(second?.queueKey, 'queue-2');
    assert.equal(db.inboundQueue.markProcessing(second.id, 'owner-1'), true);
    assert.equal(db.inboundQueue.markCompleted(second.id, 'owner-1'), true);
    assert.equal(db.inboundQueue.claimNext('owner-1'), null);
  });
});

test('inbound queue retries failures with backoff and goes dead at the limit', async () => {
  await withDatabase((db, time) => {
    enqueue(db, 'queue-1');
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const row = db.inboundQueue.claimNext('owner-1');
      assert.equal(row?.queueKey, 'queue-1');
      assert.equal(row?.attempts, attempt - 1);
      assert.equal(db.inboundQueue.markProcessing(row.id, 'owner-1'), true);
      const failed = db.inboundQueue.markFailed(row.id, new Error('draining'), 'owner-1');
      assert.equal(failed.attempts, attempt);
      assert.equal(failed.terminal, attempt === 8);
      if (attempt < 8) {
        assert.equal(db.inboundQueue.claimNext('owner-1'), null);
        time.advance(5 * 60 * 1000);
      }
    }
    assert.equal(db.inboundQueue.claimNext('owner-1'), null);
    assert.equal(db.inboundQueue.list()[0].status, 'dead');
  });
});

test('inbound queue recovers stale in-flight rows at startup', async () => {
  await withDatabase((db) => {
    enqueue(db, 'queue-1');
    const row = db.inboundQueue.claimNext('old-owner');
    assert.equal(db.inboundQueue.markProcessing(row.id, 'old-owner'), true);
    assert.equal(db.inboundQueue.recoverInFlight('new-owner'), 1);

    const recovered = db.inboundQueue.claimNext('new-owner');
    assert.equal(recovered?.queueKey, 'queue-1');
    assert.equal(recovered?.attempts, 0);
  });
});

test('inbound queue skips dispatch lanes with active claims', async () => {
  await withDatabase((db) => {
    enqueue(db, 'queue-1', { accountId: 'Primary', dispatchLaneKey: 'Primary\u0000session-a' });
    enqueue(db, 'queue-2', { accountId: 'Primary', dispatchLaneKey: 'Primary\u0000session-a' });
    enqueue(db, 'queue-3', { accountId: 'Primary', dispatchLaneKey: 'Primary\u0000session-b' });

    const first = db.inboundQueue.claimNext('owner-1', []);
    assert.equal(first?.queueKey, 'queue-1');
    assert.equal(db.inboundQueue.markProcessing(first.id, 'owner-1'), true);

    const skipped = db.inboundQueue.claimNext('owner-1', [first.dispatchLaneKey]);
    assert.equal(skipped?.queueKey, 'queue-3');
    assert.equal(db.inboundQueue.markProcessing(skipped.id, 'owner-1'), true);

    assert.equal(db.inboundQueue.markCompleted(first.id, 'owner-1'), true);
    const next = db.inboundQueue.claimNext('owner-1', []);
    assert.equal(next?.queueKey, 'queue-2');
  });
});

test('legacy inbound queue rows expose an empty dispatch lane', async () => {
  await withDatabase((db) => {
    enqueue(db, 'legacy-1');
    const row = db.inboundQueue.list()[0];
    assert.ok(row);
    assert.equal(row.dispatchLaneKey, null);
    const claimed = db.inboundQueue.claimNext('owner-1', ['Primary\u0000busy']);
    assert.equal(claimed?.queueKey, 'legacy-1');
  });
});

test('claimNext skips legacy rows by account fallback lane', async () => {
  await withDatabase((db) => {
    enqueue(db, 'legacy-lane-a');
    const claimed = db.inboundQueue.claimNext('owner-1', ['Primary']);
    assert.equal(claimed, null);
  });
});

test('inbound queue defer delays retry without consuming an attempt', async () => {
  await withDatabase((db, time) => {
    enqueue(db, 'queue-1');
    const row = db.inboundQueue.claimNext('owner-1');
    assert.equal(db.inboundQueue.markProcessing(row.id, 'owner-1'), true);
    assert.equal(db.inboundQueue.defer(row.id, 2000, new Error('busy'), 'owner-1'), true);

    assert.equal(db.inboundQueue.claimNext('owner-1'), null);
    time.advance(1999);
    assert.equal(db.inboundQueue.claimNext('owner-1'), null);

    time.advance(1);
    const retried = db.inboundQueue.claimNext('owner-1');
    assert.equal(retried?.id, row.id);
    assert.equal(retried?.attempts, 0);
    assert.equal(retried?.lastError, 'busy');
  });
});

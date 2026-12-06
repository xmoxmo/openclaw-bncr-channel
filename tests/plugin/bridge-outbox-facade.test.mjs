import assert from 'node:assert/strict';
import test from 'node:test';

import { createBncrBridgeOutboxFacade } from '../../src/plugin/bridge-outbox-facade.ts';

function makeEntry(messageId, accountId = 'Primary') {
  return {
    messageId,
    accountId,
    sessionKey: 'session-1',
    route: { platform: 'tgBot', groupId: '0', userId: '10001' },
    payload: {
      type: 'message.outbound',
      messageId,
      message: {
        type: 'text',
        msg: messageId,
        path: '',
        base64: '',
        fileName: '',
      },
    },
    retryCount: 0,
    nextAttemptAt: 1,
    createdAt: 1,
  };
}

test('bridge outbox facade preserves enqueue, dead-letter, and due collection transitions', () => {
  const outbox = new Map();
  let deadLetter = [];
  const resolved = [];
  const logs = [];
  const flushes = [];
  const enqueueCount = new Map();
  const lastEnqueue = new Map();
  const deadLetterSinceStart = new Map();
  const lastOutboundByAccount = new Map();
  const outboundReplayCache = new Map();
  const conversationHistories = new Map();
  let saveCount = 0;

  const facade = createBncrBridgeOutboxFacade({
    bridgeId: 'bridge-1',
    normalizeAccountId: (accountId) => String(accountId || '').trim() || 'Primary',
    asString: (value, fallback = '') =>
      typeof value === 'string' ? value : value == null ? fallback : String(value),
    now: () => 10,
    backoffMs: () => 100,
    maxRetry: 1,
    maxDeadLetterEntries: 5,
    outbox,
    getDeadLetter: () => deadLetter,
    setDeadLetter: (entries) => {
      deadLetter = entries;
    },
    incrementCounter: (map, accountId) => map.set(accountId, (map.get(accountId) || 0) + 1),
    outboundEnqueueCountByAccount: enqueueCount,
    lastOutboundEnqueueAtByAccount: lastEnqueue,
    prePushGuardSkipCountByAccount: new Map(),
    lastPrePushGuardSkipAtByAccount: new Map(),
    lastPrePushGuardSkipReasonByAccount: new Map(),
    deadLetterSinceStartByAccount: deadLetterSinceStart,
    lastOutboundByAccount,
    outboundReplayCache,
    conversationHistories,
    isOutboundAckRequired: () => true,
    scheduleSave: () => {
      saveCount += 1;
    },
    flushPushQueueBestEffort: (args) => flushes.push(args),
    logInfo: (scope, message) => logs.push([scope, message]),
    logOutboundSummary() {},
    logDeadLetterSummary() {},
    resolveMessageAck: (messageId, result = 'acked') => {
      resolved.push([messageId, result]);
      return true;
    },
    markActivity: (accountId, at) => lastOutboundByAccount.set(`${accountId}:activity`, at),
  });

  const first = makeEntry('m1');
  facade.enqueueOutbound(first);
  assert.equal(outbox.get('m1'), first);
  assert.equal(enqueueCount.get('Primary'), 1);
  assert.equal(lastEnqueue.get('Primary'), 10);
  assert.deepEqual(flushes, [{ accountId: 'Primary' }]);

  const missingAccount = makeEntry('m1-missing-account', '');
  facade.enqueueOutbound(missingAccount);
  assert.equal(missingAccount.accountId, 'Primary');
  assert.deepEqual(flushes.at(-1), { accountId: 'Primary' });
  outbox.delete(missingAccount.messageId);

  facade.recordOutboxPushSuccess({ entry: first, connIds: ['c1'], ownerConnId: 'c1' });
  assert.equal(lastOutboundByAccount.get('Primary'), 10);
  assert.equal(outboundReplayCache.size, 0);

  facade.markRecentOutboundAcked(first);
  assert.equal(outboundReplayCache.get('Primary:tgBot:10001')?.[0]?.messageId, 'm1');
  assert.equal(outboundReplayCache.get('Primary:tgBot:10001')?.[0]?.body, 'm1');
  assert.equal(conversationHistories.get('Primary:tgBot:10001')?.[0]?.messageId, 'm1');
  assert.equal(conversationHistories.get('Primary:tgBot:10001')?.[0]?.body, 'm1');
  assert.equal(conversationHistories.get('Primary:tgBot:10001')?.[0]?.role, 'assistant');
  facade.markRecentOutboundAcked(makeEntry('m2-secondary', 'Secondary'));
  assert.deepEqual(
    facade.listRecentOutbound('session-1', 'Primary').map((entry) => entry.messageId),
    ['m1'],
  );
  assert.deepEqual(
    facade.listRecentOutbound('session-1', 'Secondary').map((entry) => entry.messageId),
    ['m2-secondary'],
  );
  assert.deepEqual(facade.listRecentOutbound('session-1', 'Missing'), []);
  assert.equal(facade.listRecentOutboundByAccount('Primary')[0]?.messageId, 'm1');

  outboundReplayCache.delete('Primary:tgBot:10001');
  assert.deepEqual(facade.listRecentOutbound('session-1', 'Primary'), []);
  assert.deepEqual(facade.listRecentOutboundByAccount('Primary'), []);

  outbox.delete('m1');

  const retryLimit = makeEntry('m2');
  retryLimit.retryCount = 2;
  retryLimit.lastError = 'fatal';
  outbox.set(retryLimit.messageId, retryLimit);
  const due = facade.collectDue({ accountId: 'Primary', maxBatch: 10 });
  assert.deepEqual(due, []);
  assert.equal(deadLetter.length, 1);
  assert.equal(deadLetter[0].messageId, 'm2');
  assert.deepEqual(resolved, [['m2', 'timeout']]);
  assert.ok(saveCount >= 2);
  assert.equal(
    logs.some(([scope]) => scope === 'outbound'),
    true,
  );
});

test('bridge outbox facade triggers history flush when an outbound reaches the limit', () => {
  const outbox = new Map();
  let deadLetter = [];
  const resolved = [];
  const flushes = [];
  const enqueueCount = new Map();
  const lastEnqueue = new Map();
  const deadLetterSinceStart = new Map();
  const lastOutboundByAccount = new Map();
  const outboundReplayCache = new Map();
  const conversationHistories = new Map();
  const conversationHistoryVersions = new Map();
  const overflows = [];

  const facade = createBncrBridgeOutboxFacade({
    bridgeId: 'bridge-1',
    normalizeAccountId: (accountId) => String(accountId || '').trim(),
    asString: (value, fallback = '') =>
      typeof value === 'string' ? value : value == null ? fallback : String(value),
    now: () => 10,
    backoffMs: () => 100,
    maxRetry: 1,
    maxDeadLetterEntries: 5,
    outbox,
    getDeadLetter: () => deadLetter,
    setDeadLetter: (entries) => {
      deadLetter = entries;
    },
    incrementCounter: (map, accountId) => map.set(accountId, (map.get(accountId) || 0) + 1),
    outboundEnqueueCountByAccount: enqueueCount,
    lastOutboundEnqueueAtByAccount: lastEnqueue,
    prePushGuardSkipCountByAccount: new Map(),
    lastPrePushGuardSkipAtByAccount: new Map(),
    lastPrePushGuardSkipReasonByAccount: new Map(),
    deadLetterSinceStartByAccount: deadLetterSinceStart,
    lastOutboundByAccount,
    outboundReplayCache,
    conversationHistories,
    conversationHistoryVersions,
    resolveOutboundHistoryLimit: () => 3,
    resolveOutboundHistoryForce: () => true,
    onConversationHistoryOverflow: (entry, historyVersion) =>
      overflows.push({ entry, historyVersion }),
    isOutboundAckRequired: () => true,
    scheduleSave() {},
    flushPushQueueBestEffort: (args) => flushes.push(args),
    logInfo() {},
    logOutboundSummary() {},
    logDeadLetterSummary() {},
    resolveMessageAck: (messageId, result = 'acked') => {
      resolved.push([messageId, result]);
      return true;
    },
    markActivity: (accountId, at) => lastOutboundByAccount.set(`${accountId}:activity`, at),
  });

  for (let index = 1; index <= 3; index += 1) {
    facade.markRecentOutboundAcked(makeEntry(`out-overflow-${index}`));
  }
  facade.markRecentOutboundAcked(makeEntry('out-overflow-3'));

  assert.deepEqual(
    overflows.map(({ entry }) => entry.messageId),
    ['out-overflow-3', 'out-overflow-3'],
  );
  assert.deepEqual(
    overflows.map(({ historyVersion }) => historyVersion),
    [3, 3],
  );
  assert.equal(conversationHistories.get('Primary:tgBot:10001')?.length, 3);
});

test('bridge outbox facade does not trigger history flush when auto flush is off', () => {
  const outbox = new Map();
  let deadLetter = [];
  const resolved = [];
  const flushes = [];
  const enqueueCount = new Map();
  const lastEnqueue = new Map();
  const deadLetterSinceStart = new Map();
  const lastOutboundByAccount = new Map();
  const outboundReplayCache = new Map();
  const conversationHistories = new Map();
  const overflows = [];

  const facade = createBncrBridgeOutboxFacade({
    bridgeId: 'bridge-1',
    normalizeAccountId: (accountId) => String(accountId || '').trim(),
    asString: (value, fallback = '') =>
      typeof value === 'string' ? value : value == null ? fallback : String(value),
    now: () => 10,
    backoffMs: () => 100,
    maxRetry: 1,
    maxDeadLetterEntries: 5,
    outbox,
    getDeadLetter: () => deadLetter,
    setDeadLetter: (entries) => {
      deadLetter = entries;
    },
    incrementCounter: (map, accountId) => map.set(accountId, (map.get(accountId) || 0) + 1),
    outboundEnqueueCountByAccount: enqueueCount,
    lastOutboundEnqueueAtByAccount: lastEnqueue,
    prePushGuardSkipCountByAccount: new Map(),
    lastPrePushGuardSkipAtByAccount: new Map(),
    lastPrePushGuardSkipReasonByAccount: new Map(),
    deadLetterSinceStartByAccount: deadLetterSinceStart,
    lastOutboundByAccount,
    outboundReplayCache,
    conversationHistories,
    resolveOutboundHistoryLimit: () => 3,
    resolveOutboundHistoryForce: () => false,
    onConversationHistoryOverflow: (entry) => overflows.push(entry),
    isOutboundAckRequired: () => true,
    scheduleSave() {},
    flushPushQueueBestEffort: (args) => flushes.push(args),
    logInfo() {},
    logOutboundSummary() {},
    logDeadLetterSummary() {},
    resolveMessageAck: (messageId, result = 'acked') => {
      resolved.push([messageId, result]);
      return true;
    },
    markActivity: (accountId, at) => lastOutboundByAccount.set(`${accountId}:activity`, at),
  });

  for (let index = 1; index <= 3; index += 1) {
    facade.markRecentOutboundAcked(makeEntry(`out-off-${index}`));
  }

  assert.deepEqual(overflows, []);
  assert.equal(conversationHistories.get('Primary:tgBot:10001')?.length, 3);
});

test('bridge outbox facade keeps ack when history overflow flush throws', () => {
  const outbox = new Map();
  let deadLetter = [];
  const errors = [];
  const lastOutboundByAccount = new Map();
  const outboundReplayCache = new Map();
  const conversationHistories = new Map();
  const conversationHistoryVersions = new Map();

  const facade = createBncrBridgeOutboxFacade({
    bridgeId: 'bridge-1',
    normalizeAccountId: (accountId) => String(accountId || '').trim(),
    asString: (value, fallback = '') =>
      typeof value === 'string' ? value : value == null ? fallback : String(value),
    now: () => 10,
    backoffMs: () => 100,
    maxRetry: 1,
    maxDeadLetterEntries: 5,
    outbox,
    getDeadLetter: () => deadLetter,
    setDeadLetter: (entries) => {
      deadLetter = entries;
    },
    incrementCounter: (map, accountId) => map.set(accountId, (map.get(accountId) || 0) + 1),
    outboundEnqueueCountByAccount: new Map(),
    lastOutboundEnqueueAtByAccount: new Map(),
    prePushGuardSkipCountByAccount: new Map(),
    lastPrePushGuardSkipAtByAccount: new Map(),
    lastPrePushGuardSkipReasonByAccount: new Map(),
    deadLetterSinceStartByAccount: new Map(),
    lastOutboundByAccount,
    outboundReplayCache,
    conversationHistories,
    conversationHistoryVersions,
    resolveOutboundHistoryLimit: () => 2,
    resolveOutboundHistoryForce: () => true,
    onConversationHistoryOverflow: () => {
      throw new Error('session store unavailable');
    },
    isOutboundAckRequired: () => true,
    scheduleSave() {},
    flushPushQueueBestEffort() {},
    logInfo() {},
    logError: (scope, message) => errors.push([scope, message]),
    logOutboundSummary() {},
    logDeadLetterSummary() {},
    resolveMessageAck: () => true,
    markActivity: (accountId, at) => lastOutboundByAccount.set(`${accountId}:activity`, at),
  });

  assert.doesNotThrow(() => {
    for (let index = 1; index <= 2; index += 1) {
      facade.markRecentOutboundAcked(makeEntry(`out-throw-${index}`));
    }
  });
  assert.equal(
    errors.some(
      ([scope, message]) =>
        scope === 'outbound' && message.includes('history overflow flush failed'),
    ),
    true,
  );
});

import { createHash } from 'node:crypto';
import { chmod, link, readFile, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  dumpRegisterDriftSnapshot,
  normalizeRegisterDriftSnapshot,
} from '../core/register-trace.ts';
import type { BncrRoute, OutboxEntry } from '../core/types.ts';
import {
  buildBncrBotReplyMessageId,
  buildBncrConversationHistoryKeyFromRoute,
  normalizePersistedHistoryKey,
  resetConversationHistoryVersions,
  resolveBncrHistoryLimit,
  resolveBncrSceneKeyFromHistoryKey,
  resolvePersistedHistoryAccountId,
  resolvePersistedHistoryKey,
} from '../messaging/inbound/conversation-history.ts';
import {
  getConversationHistorySerialOwner,
  readConversationHistorySerialHistoryKeys,
} from '../messaging/inbound/conversation-history-serial.ts';
import type {
  BncrOutboundReplayEntry,
  BncrOutboundReplayStatus,
} from '../messaging/inbound/outbound-replay-cache.ts';
import {
  readOpenClawJsonFileWithFallback,
  writeOpenClawJsonFileAtomically,
} from '../openclaw/sdk-helpers.ts';
import type {
  BncrGroupReplyMode,
  BncrPersistedAccountTimestamp,
  BncrPersistedConversationHistoryBucket,
  BncrPersistedConversationHistoryEntry,
  BncrPersistedConversationHistoryMediaEntry,
  BncrPersistedLastSession,
  BncrPersistedOutboundReplayBucket,
  BncrPersistedOutboundReplayEntry,
  BncrPersistedSessionRoute,
  PersistedState as BncrPersistedState,
  BncrSceneRecord,
} from './channel-runtime-types.ts';
import {
  buildAgentSceneRegistryKey,
  resolveSceneRecord,
  setSceneRecord,
} from './scene-registry.ts';
import type {
  BncrHistoryShardCreateInput,
  BncrHistoryShardCreateResult,
  BncrHistoryShardQueue,
  BncrInboundQueue,
  BncrPurgeSessionArtifactsArgs,
  BncrSqliteControlState,
  BncrSqliteHistoryState,
  BncrSqliteOutboundState,
  BncrSqliteStateDatabase,
} from './sqlite-state.ts';

const GROUP_REPLY_MODES = new Set<BncrGroupReplyMode>(['admin', 'mention', 'hybrid', 'all']);
const DEFAULT_PERSISTED_CONVERSATION_HISTORY_LIMIT = 50;

type BncrPersistedStateStoreInput = {
  outbox?: unknown;
  deadLetter?: unknown;
  sessionRoutes?: unknown;
  sceneRegistry?: unknown;
  conversationHistories?: unknown;
  groupHistories?: unknown;
  outboundReplayCache?: unknown;
  // Legacy persisted key from before the outboundReplayCache rename.
  messageCache?: unknown;
  lastSessionByAccount?: unknown;
  lastActivityByAccount?: unknown;
  lastInboundByAccount?: unknown;
  lastOutboundByAccount?: unknown;
  lastDriftSnapshot?: unknown;
};

type PersistedAccountTimestampInput = Partial<BncrPersistedAccountTimestamp>;
type PersistedLastSessionInput = Partial<BncrPersistedLastSession>;
type PersistedSessionRouteInput = Partial<BncrPersistedSessionRoute>;
type PersistedSceneRecordInput = Partial<BncrSceneRecord>;
type PersistedConversationHistoryBucketInput = Partial<BncrPersistedConversationHistoryBucket>;
type PersistedConversationHistoryEntryInput = Partial<BncrPersistedConversationHistoryEntry>;
type PersistedOutboundReplayBucketInput = Partial<BncrPersistedOutboundReplayBucket>;
type PersistedOutboundReplayEntryInput = Partial<BncrOutboundReplayEntry>;

function buildMigratedHistoryMessageId(seed: string): string {
  const digest = createHash('sha1').update(seed).digest('hex').slice(0, 24);
  return `bncr-synthetic:migrated:${digest}`;
}

function formatSqliteCutoverTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

async function moveStateFileToExclusiveBackup(
  statePath: string,
  preferredBackupPath: string,
): Promise<string | null> {
  for (let suffix = 0; ; suffix += 1) {
    const candidate =
      suffix === 0
        ? preferredBackupPath
        : preferredBackupPath.replace(/\.json$/, `-${suffix}.json`);
    let linked = false;
    try {
      await link(statePath, candidate);
      linked = true;
      await chmod(candidate, 0o600);
      await unlink(statePath);
      return candidate;
    } catch (error) {
      if (linked) await unlink(candidate).catch(() => {});
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && !linked) return null;
      if (code === 'EEXIST' && !linked) continue;
      throw error;
    }
  }
}

export function createBncrStateStore(runtime: {
  getStatePath: () => string | null;
  now: () => number;
  asString: (value: unknown, fallback?: string) => string;
  finiteNumberOr: (value: unknown, fallback: number) => number;
  normalizeAccountId: (accountId: string) => string;
  normalizeStoredSessionKey: (
    sessionKey: string,
    canonicalAgentId?: string,
  ) => {
    sessionKey: string;
    route: BncrRoute;
  } | null;
  parseRouteLike: (value: unknown) => BncrRoute | null;
  routeKey: (accountId: string, route: BncrRoute) => string;
  formatDisplayScope: (route: BncrRoute) => string;
  canonicalAgentId: () => string;
  normalizePersistedOutboxEntry: (entry: unknown) => OutboxEntry | null;
  maxDeadLetterEntries: number;
  maxSessionRouteEntries: number;
  maxAccountActivityEntries: number;
  sceneRegistry: Map<string, BncrSceneRecord>;
  conversationHistories: Map<string, BncrPersistedConversationHistoryEntry[]>;
  conversationHistoryVersions?: Map<string, number>;
  outboundReplayCache?: Map<string, BncrPersistedOutboundReplayEntry[]>;
  outbox: Map<string, OutboxEntry>;
  getDeadLetter: () => OutboxEntry[];
  setDeadLetter: (entries: OutboxEntry[]) => void;
  sessionRoutes: Map<string, { accountId: string; route: BncrRoute; updatedAt: number }>;
  routeAliases: Map<string, { accountId: string; route: BncrRoute; updatedAt: number }>;
  lastSessionByAccount: Map<string, { sessionKey: string; scope: string; updatedAt: number }>;
  lastActivityByAccount: Map<string, number>;
  lastInboundByAccount: Map<string, number>;
  lastOutboundByAccount: Map<string, number>;
  getLastDriftSnapshot: () => BncrPersistedState['lastDriftSnapshot'];
  setLastDriftSnapshot: (value: BncrPersistedState['lastDriftSnapshot']) => void;
  sqliteState?: BncrSqliteStateDatabase;
  createSqliteState?: (
    statePath: string | null,
  ) => BncrSqliteStateDatabase | PromiseLike<BncrSqliteStateDatabase | null> | null;
}) {
  const outboundReplayCache =
    runtime.outboundReplayCache ?? new Map<string, BncrPersistedOutboundReplayEntry[]>();
  const conversationHistoryVersions =
    runtime.conversationHistoryVersions ?? new Map<string, number>();
  let sqliteState: BncrSqliteStateDatabase | undefined;
  // Rows present when the last control state was loaded. Anything missing from
  // the live registry at flush time was removed on purpose (for example a scene
  // revoke) and must be deleted even when it belongs to another agent.
  let loadedSceneIndex = new Map<
    string,
    { sceneKey: string; agentId?: string; lastSeenAt?: number }
  >();
  let sqliteStatePromise:
    | {
        generation: number;
        promise: Promise<BncrSqliteStateDatabase | undefined>;
      }
    | undefined;
  let ownsSqliteState = false;
  let sqliteLifecycleGeneration = 0;
  let sqliteLifecycleClosed = false;

  function closeOwnedSqliteState(state: BncrSqliteStateDatabase | undefined): void {
    if (!state || !ownsSqliteState) return;
    try {
      state.close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.toLowerCase().includes('not open')) throw error;
    }
  }

  function beginSqliteLifecycle(): number {
    sqliteLifecycleGeneration += 1;
    sqliteLifecycleClosed = false;
    return sqliteLifecycleGeneration;
  }

  async function closeSqliteLifecycle(generation?: number): Promise<boolean> {
    if (generation !== undefined && generation !== sqliteLifecycleGeneration) return false;
    if (generation === undefined) sqliteLifecycleGeneration += 1;
    sqliteLifecycleClosed = true;

    const activeState = sqliteState;
    sqliteState = undefined;
    const openingState = sqliteStatePromise?.promise;
    closeOwnedSqliteState(activeState);

    if (openingState) {
      try {
        const openedState = await openingState;
        if (openedState !== activeState) closeOwnedSqliteState(openedState);
      } catch {
        // Startup owns the primary error. Cleanup is best effort here.
      }
    }
    return true;
  }

  async function resolveSqliteState(
    statePath: string | null,
  ): Promise<BncrSqliteStateDatabase | undefined> {
    if (sqliteLifecycleClosed) return undefined;
    if (sqliteState) return sqliteState;
    const openingGeneration = sqliteLifecycleGeneration;
    if (sqliteStatePromise?.generation === openingGeneration) {
      return sqliteStatePromise.promise;
    }
    if (!sqliteStatePromise || sqliteStatePromise.generation !== openingGeneration) {
      const pending = {
        generation: openingGeneration,
        promise: Promise.resolve(runtime.sqliteState ?? runtime.createSqliteState?.(statePath))
          .then((state) => {
            const resolved = state ?? undefined;
            ownsSqliteState = Boolean(resolved && !runtime.sqliteState);
            if (
              resolved &&
              (sqliteLifecycleClosed || openingGeneration !== sqliteLifecycleGeneration)
            ) {
              closeOwnedSqliteState(resolved);
              return undefined;
            }
            sqliteState = resolved;
            return resolved;
          })
          .finally(() => {
            if (sqliteStatePromise === pending) sqliteStatePromise = undefined;
          }),
      };
      sqliteStatePromise = pending;
    }
    return sqliteStatePromise.promise;
  }

  function resolvePersistedConversationHistoryLimit(key: string): number {
    const sceneKey = resolveBncrSceneKeyFromHistoryKey(key);
    const scene = resolveSceneRecord(runtime.sceneRegistry, sceneKey, runtime.canonicalAgentId());
    const sceneLimit = resolveBncrHistoryLimit(scene?.historyLimit);
    return Math.max(DEFAULT_PERSISTED_CONVERSATION_HISTORY_LIMIT, Math.ceil(sceneLimit * 1.2));
  }

  function resolveOutboundReplayBucketHistoryKey(
    bucketKey: string,
    entries: readonly BncrOutboundReplayEntry[],
  ): string | null {
    const route = entries.find((entry) => runtime.parseRouteLike(entry?.route))?.route;
    if (route) {
      const accountId = entries.find((entry) =>
        runtime.asString(entry.accountId || '').trim(),
      )?.accountId;
      return buildBncrConversationHistoryKeyFromRoute({
        accountId,
        platform: route.platform,
        groupId: route.groupId,
        userId: route.userId,
      });
    }
    const separator = bucketKey.indexOf(':');
    if (separator < 0 || separator >= bucketKey.length - 1) return null;
    return normalizePersistedHistoryKey(bucketKey);
  }

  function resolveOutboundReplayBucketLimit(
    bucketKey: string,
    entries: readonly BncrOutboundReplayEntry[],
  ): number {
    const historyKey = resolveOutboundReplayBucketHistoryKey(bucketKey, entries);
    if (!historyKey) return DEFAULT_PERSISTED_CONVERSATION_HISTORY_LIMIT;
    const sceneKey = resolveBncrSceneKeyFromHistoryKey(historyKey);
    return resolveBncrHistoryLimit(
      resolveSceneRecord(runtime.sceneRegistry, sceneKey, runtime.canonicalAgentId())?.historyLimit,
    );
  }

  function normalizeOutboundReplayBucket(
    bucketKey: string,
    entries: readonly BncrOutboundReplayEntry[],
  ): BncrOutboundReplayEntry[] {
    return entries
      .slice()
      .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
      .slice(-resolveOutboundReplayBucketLimit(bucketKey, entries));
  }

  function loadPersistedSceneRegistry(persisted: unknown): void {
    runtime.sceneRegistry.clear();
    const items = Array.isArray(persisted) ? (persisted as PersistedSceneRecordInput[]) : [];
    // One bridge can serve sessions that belong to several agents, and two agents
    // may watch the same chat. Every row is kept under its own
    // (agentId, sceneKey) entry so neither agent's admission state, reply mode
    // nor history settings can displace the other's after a restart.
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const sceneKey = runtime.asString(item.sceneKey || '').trim();
      const kind = runtime.asString(item.kind || '').trim();
      const status = runtime.asString(item.status || '').trim();
      const platform = runtime.asString(item.platform || '').trim();
      const lastSeenAt = runtime.finiteNumberOr(item.lastSeenAt, 0);
      if (!sceneKey || !platform || lastSeenAt <= 0) continue;
      if (kind !== 'direct' && kind !== 'group') continue;
      if (status !== 'pending' && status !== 'allowed' && status !== 'denied') continue;

      setSceneRecord(runtime.sceneRegistry, {
        sceneKey,
        kind,
        status,
        platform,
        ...(runtime.asString(item.userId || '').trim()
          ? { userId: runtime.asString(item.userId || '').trim() }
          : {}),
        ...(runtime.asString(item.userName || '').trim()
          ? { userName: runtime.asString(item.userName || '').trim() }
          : {}),
        ...(runtime.asString(item.groupId || '').trim()
          ? { groupId: runtime.asString(item.groupId || '').trim() }
          : {}),
        ...(runtime.asString(item.groupName || '').trim()
          ? { groupName: runtime.asString(item.groupName || '').trim() }
          : {}),
        ...(runtime.asString(item.agentId || '').trim()
          ? { agentId: runtime.asString(item.agentId || '').trim() }
          : {}),
        ...(kind === 'group' &&
        GROUP_REPLY_MODES.has(
          runtime.asString(item.groupReplyMode || '').trim() as BncrGroupReplyMode,
        )
          ? {
              groupReplyMode: runtime
                .asString(item.groupReplyMode || '')
                .trim() as BncrGroupReplyMode,
            }
          : {}),
        ...(typeof item.historyLimit === 'number' &&
        Number.isFinite(item.historyLimit) &&
        Math.floor(item.historyLimit) >= 2
          ? { historyLimit: Math.floor(item.historyLimit) }
          : {}),
        ...(typeof item.historyForce === 'boolean' ? { historyForce: item.historyForce } : {}),
        ...(typeof item.downloadMedia === 'boolean' ? { downloadMedia: item.downloadMedia } : {}),
        ...(runtime.asString(item.customName || '').trim()
          ? { customName: runtime.asString(item.customName || '').trim() }
          : {}),
        ...(runtime.asString(item.category || '').trim()
          ? { category: runtime.asString(item.category || '').trim() }
          : {}),
        ...(typeof item.approvedAt === 'number' && item.approvedAt > 0
          ? { approvedAt: item.approvedAt }
          : {}),
        lastSeenAt,
      });
    }
    loadedSceneIndex = new Map(
      Array.from(runtime.sceneRegistry.entries()).map(([key, record]) => [
        key,
        {
          sceneKey: record.sceneKey,
          ...(runtime.asString(record.agentId || '').trim()
            ? { agentId: runtime.asString(record.agentId || '').trim() }
            : {}),
          lastSeenAt: record.lastSeenAt,
        },
      ]),
    );
  }

  /**
   * 维护命令读库：把 SQLite 控制态里其他 agent 写入的场景行并进本实例视图。
   * 逐行合并、只让更新的行覆盖，避免冲掉本实例尚未落盘的改动。
   * 返回并入的行数；SQLite 控制态不可用时返回 0，调用方沿用内存视图。
   */
  async function mergeSceneRegistryFromSqlite(): Promise<number> {
    const statePath = runtime.getStatePath();
    if (!statePath) return 0;
    let sqlite: BncrSqliteStateDatabase | undefined;
    try {
      sqlite = await resolveSqliteState(statePath);
    } catch {
      return 0;
    }
    if (!sqlite) return 0;
    const storeMode = sqlite.getStoreMode();
    if (storeMode !== 'dual' && storeMode !== 'sqlite') return 0;
    if (typeof sqlite.isControlStateImported === 'function' && !sqlite.isControlStateImported()) {
      return 0;
    }
    let control: BncrSqliteControlState;
    try {
      control = sqlite.loadControlState();
    } catch {
      return 0;
    }
    let merged = 0;
    for (const row of control.sceneRegistry) {
      const key = buildAgentSceneRegistryKey(row.sceneKey, row.agentId ?? '');
      const existing = runtime.sceneRegistry.get(key);
      if (existing && (existing.lastSeenAt ?? 0) >= (row.lastSeenAt ?? 0)) continue;
      setSceneRecord(runtime.sceneRegistry, row);
      merged += 1;
    }
    if (merged === 0) return 0;
    loadedSceneIndex = new Map(
      Array.from(runtime.sceneRegistry.entries()).map(([key, record]) => [
        key,
        {
          sceneKey: record.sceneKey,
          ...(runtime.asString(record.agentId || '').trim()
            ? { agentId: runtime.asString(record.agentId || '').trim() }
            : {}),
          lastSeenAt: record.lastSeenAt,
        },
      ]),
    );
    return merged;
  }

  function collectRemovedSceneRecords(): Array<{
    sceneKey: string;
    agentId?: string;
    lastSeenAt?: number;
  }> {
    const removed: Array<{ sceneKey: string; agentId?: string; lastSeenAt?: number }> = [];
    for (const [key, entry] of loadedSceneIndex) {
      if (!runtime.sceneRegistry.has(key)) removed.push(entry);
    }
    return removed;
  }

  function dumpPersistedSceneRegistry() {
    return Array.from(runtime.sceneRegistry.values()).sort((a, b) => a.lastSeenAt - b.lastSeenAt);
  }

  function normalizePersistedHistoryMediaEntry(
    item: Partial<BncrPersistedConversationHistoryMediaEntry>,
  ): BncrPersistedConversationHistoryMediaEntry | null {
    const path = runtime.asString(item.path || '').trim();
    const url = runtime.asString(item.url || '').trim();
    const sourceRef = runtime.asString(item.sourceRef || '').trim();
    const storedPath = runtime.asString(item.storedPath || '').trim();
    if (!path && !url && !sourceRef && !storedPath) return null;
    const contentType = runtime.asString(item.contentType || '').trim();
    const fileName = runtime.asString(item.fileName || '').trim();
    const kind = runtime.asString(item.kind || '').trim();
    const messageId = runtime.asString(item.messageId || '').trim();
    const mediaId = runtime.asString(item.mediaId || '').trim();
    const originAgentId = runtime.asString(item.originAgentId || '').trim();
    const sourceKind =
      item.sourceKind === 'local' || item.sourceKind === 'url' || item.sourceKind === 'buffer'
        ? item.sourceKind
        : undefined;
    const attachmentScope =
      item.attachmentScope === 'current' || item.attachmentScope === 'historical'
        ? item.attachmentScope
        : 'historical';
    const status =
      item.status === 'ready' ||
      item.status === 'deferred' ||
      item.status === 'fetch_failed' ||
      item.status === 'oversize' ||
      item.status === 'unavailable'
        ? item.status
        : undefined;
    const sizeBytes = runtime.finiteNumberOr(item.sizeBytes, 0);
    return {
      ...(path ? { path } : {}),
      ...(url ? { url } : {}),
      ...(contentType ? { contentType } : {}),
      ...(fileName ? { fileName } : {}),
      ...(kind ? { kind: kind as BncrPersistedConversationHistoryMediaEntry['kind'] } : {}),
      ...(messageId ? { messageId } : {}),
      ...(mediaId ? { mediaId } : {}),
      ...(originAgentId ? { originAgentId } : {}),
      ...(sourceKind ? { sourceKind } : {}),
      ...(sourceRef ? { sourceRef } : {}),
      ...(storedPath ? { storedPath } : {}),
      attachmentScope,
      ...(status ? { status } : {}),
      ...(sizeBytes > 0 ? { sizeBytes } : {}),
    };
  }

  function loadPersistedHistoryBuckets(
    persisted: unknown,
    target: Map<string, BncrPersistedConversationHistoryEntry[]>,
    resolveLimit: (key: string) => number,
    options?: {
      assistantMessageIdsByHistoryKey?: ReadonlyMap<string, ReadonlySet<string>>;
      merge?: boolean;
    },
  ): void {
    if (!options?.merge) target.clear();
    const buckets = Array.isArray(persisted)
      ? (persisted as PersistedConversationHistoryBucketInput[])
      : [];
    for (const bucket of buckets) {
      const key = runtime.asString(bucket?.key || '').trim();
      if (!key) continue;
      const normalizedKey = normalizePersistedHistoryKey(key);
      const entries: BncrPersistedConversationHistoryEntry[] = [];
      const rawEntries = Array.isArray(bucket?.entries)
        ? (bucket.entries as PersistedConversationHistoryEntryInput[])
        : [];
      for (const [entryIndex, entry] of rawEntries.entries()) {
        const sender = runtime.asString(entry?.sender || '').trim();
        const body = runtime.asString(entry?.body || '').trim();
        if (!sender || !body) continue;
        const timestamp = runtime.finiteNumberOr(entry?.timestamp, 0);
        let messageId = runtime.asString(entry?.messageId || '').trim();

        const media: BncrPersistedConversationHistoryMediaEntry[] = [];
        const rawMedia = Array.isArray(entry?.media)
          ? (entry.media as Partial<BncrPersistedConversationHistoryMediaEntry>[])
          : [];
        for (const item of rawMedia) {
          const normalizedMedia = normalizePersistedHistoryMediaEntry(item);
          if (!normalizedMedia) continue;
          if (!normalizedMedia.messageId && messageId) normalizedMedia.messageId = messageId;
          media.push(normalizedMedia);
        }

        const rawRole = entry?.role;
        const assistantMessageIds = options?.assistantMessageIdsByHistoryKey?.get(normalizedKey);
        const role =
          rawRole === 'user' || rawRole === 'assistant' || rawRole === 'system'
            ? rawRole
            : assistantMessageIds?.has(messageId)
              ? 'assistant'
              : 'user';
        if (!messageId) {
          messageId = buildMigratedHistoryMessageId(
            JSON.stringify({
              key: normalizedKey,
              entryIndex,
              sender,
              senderId: runtime.asString(entry?.senderId || '').trim(),
              role,
              body,
              timestamp,
              media: media.map((item) => [item.path, item.contentType, item.kind, item.messageId]),
            }),
          );
        }

        const normalizedEntry: BncrPersistedConversationHistoryEntry = {
          sender,
          ...(runtime.asString(entry?.senderId || '').trim()
            ? { senderId: runtime.asString(entry?.senderId || '').trim() }
            : {}),
          role,
          body,
          ...(timestamp > 0 ? { timestamp } : {}),
          ...(messageId ? { messageId } : {}),
          ...(media.length > 0 ? { media } : {}),
        };
        if (
          messageId &&
          Array.isArray(normalizedEntry.media) &&
          normalizedEntry.media.some((item) => !item.messageId)
        ) {
          normalizedEntry.media = normalizedEntry.media.map((item) =>
            item.messageId
              ? item
              : {
                  ...item,
                  messageId,
                },
          );
        }
        entries.push(normalizedEntry);
      }
      if (entries.length > 0) {
        const limit = resolveLimit(normalizedKey);
        const merged = options?.merge
          ? [...(target.get(normalizedKey) || []), ...entries]
          : entries;
        const seenMessageIds = new Set<string>();
        const deduped: BncrPersistedConversationHistoryEntry[] = [];
        for (const entry of merged) {
          const messageId = runtime.asString(entry.messageId || '').trim();
          if (messageId && seenMessageIds.has(messageId)) continue;
          if (messageId) seenMessageIds.add(messageId);
          deduped.push(entry);
        }
        target.set(normalizedKey, Number.isFinite(limit) ? deduped.slice(-limit) : deduped);
      }
    }
  }

  function loadPersistedConversationHistories(
    persisted: unknown,
    options?: { assistantMessageIdsByHistoryKey?: ReadonlyMap<string, ReadonlySet<string>> },
  ): void {
    loadPersistedHistoryBuckets(
      persisted,
      runtime.conversationHistories,
      (key) => resolvePersistedConversationHistoryLimit(key),
      options,
    );
    // Persisted replacement invalidates freshness markers used by queued flushes.
    resetConversationHistoryVersions(conversationHistoryVersions);
  }

  function collectPersistedOutboundAssistantMessageIds(
    persisted: unknown,
  ): Map<string, Set<string>> {
    const messageIdsByHistoryKey = new Map<string, Set<string>>();
    const buckets = Array.isArray(persisted)
      ? (persisted as Array<{ key?: unknown; entries?: unknown }>)
      : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      const bucketKey = runtime.asString(bucket?.key || '').trim();
      const rawEntries = Array.isArray(bucket.entries) ? bucket.entries : [];
      for (const entry of rawEntries as Array<{
        sender?: unknown;
        body?: unknown;
        messageId?: unknown;
        accountId?: unknown;
        route?: { platform?: unknown; groupId?: unknown; userId?: unknown };
      }>) {
        const sender = runtime.asString(entry?.sender || '').trim();
        const body = runtime.asString(entry?.body || '').trim();
        if (!sender || !body) continue;
        const messageId = runtime.asString(entry?.messageId || '').trim();
        if (!messageId) continue;
        const route = entry?.route;
        const entryAccountId = runtime.asString(entry?.accountId || '').trim() || undefined;
        const historyKey =
          buildBncrConversationHistoryKeyFromRoute({
            accountId: entryAccountId,
            platform: typeof route?.platform === 'string' ? route.platform : undefined,
            groupId: typeof route?.groupId === 'string' ? route.groupId : undefined,
            userId: typeof route?.userId === 'string' ? route.userId : undefined,
          }) ??
          (entryAccountId
            ? resolvePersistedHistoryKey(bucketKey, entryAccountId)
            : normalizePersistedHistoryKey(bucketKey));
        if (!historyKey) continue;
        const scopedMessageIds = messageIdsByHistoryKey.get(historyKey) ?? new Set<string>();
        scopedMessageIds.add(messageId);
        messageIdsByHistoryKey.set(historyKey, scopedMessageIds);
      }
    }
    return messageIdsByHistoryKey;
  }

  function resolvePersistedOutboundReplayMessageId(args: {
    bucketKey: string;
    sender: string;
    senderId?: string;
    body: string;
    timestamp: number;
    media: BncrPersistedConversationHistoryMediaEntry[];
    route?: BncrRoute | null;
    accountId?: string;
    historyMap?: Map<string, BncrPersistedConversationHistoryEntry[]>;
  }): string | undefined {
    const route = args.route;
    const historyKey = route
      ? buildBncrConversationHistoryKeyFromRoute({
          accountId: args.accountId,
          platform: route.platform,
          groupId: route.groupId,
          userId: route.userId,
        })
      : normalizePersistedHistoryKey(args.bucketKey);
    if (!historyKey) return undefined;

    const matchingHistory = args.historyMap
      ?.get(historyKey)
      ?.find(
        (candidate) =>
          candidate.role === 'assistant' &&
          candidate.sender === args.sender &&
          candidate.body === args.body &&
          (args.timestamp <= 0 || candidate.timestamp === args.timestamp),
      );
    const matchingMessageId = runtime.asString(matchingHistory?.messageId || '').trim();
    if (matchingMessageId) return matchingMessageId;

    return buildBncrBotReplyMessageId({
      historyKey,
      sender: args.sender,
      ...(args.senderId ? { senderId: args.senderId } : {}),
      body: args.body,
      ...(args.timestamp > 0 ? { timestamp: args.timestamp } : {}),
      media: args.media.length > 0 ? args.media : undefined,
    });
  }

  function loadPersistedOutboundReplayCache(
    persisted: unknown,
    options?: {
      merge?: boolean;
      historyMap?: Map<string, BncrPersistedConversationHistoryEntry[]>;
    },
    target: Map<string, BncrPersistedOutboundReplayEntry[]> = outboundReplayCache,
  ): void {
    if (!options?.merge) target.clear();
    const buckets = Array.isArray(persisted)
      ? (persisted as PersistedOutboundReplayBucketInput[])
      : [];
    for (const bucket of buckets) {
      const key = runtime.asString(bucket?.key || '').trim();
      if (!key) continue;
      const entriesByHistoryKey = new Map<string, BncrOutboundReplayEntry[]>();
      const rawEntries = Array.isArray(bucket?.entries)
        ? (bucket.entries as PersistedOutboundReplayEntryInput[])
        : [];
      for (const entry of rawEntries) {
        const sender = runtime.asString(entry?.sender || '').trim();
        const body = runtime.asString(entry?.body || '').trim();
        if (!sender || !body) continue;
        const timestamp = runtime.finiteNumberOr(entry?.timestamp, 0);
        const messageId = runtime.asString(entry?.messageId || '').trim();
        const accountId = runtime.asString(entry?.accountId || '').trim();
        const effectiveAccountId = runtime.normalizeAccountId(
          accountId || resolvePersistedHistoryAccountId(key),
        );
        const sessionKey = runtime.asString(entry?.sessionKey || '').trim();
        const type = runtime.asString(entry?.type || '').trim();
        const mediaUrl = runtime.asString(entry?.mediaUrl || '').trim();
        const createdAt = runtime.finiteNumberOr(entry?.createdAt, 0);
        const status = runtime.asString(entry?.status || '').trim();
        const route =
          runtime.parseRouteLike(entry?.route) ||
          runtime.parseRouteLike({
            platform: entry?.route?.platform,
            groupId: entry?.route?.groupId,
            userId: entry?.route?.userId,
          });
        const historyKey = route
          ? buildBncrConversationHistoryKeyFromRoute({
              accountId: effectiveAccountId,
              platform: route.platform,
              groupId: route.groupId,
              userId: route.userId,
            }) || resolvePersistedHistoryKey(key, effectiveAccountId)
          : resolvePersistedHistoryKey(key, effectiveAccountId);
        const media: BncrPersistedConversationHistoryMediaEntry[] = [];
        const rawMedia = Array.isArray(entry?.media)
          ? (entry.media as Partial<BncrPersistedConversationHistoryMediaEntry>[])
          : [];
        for (const item of rawMedia) {
          const normalizedMedia = normalizePersistedHistoryMediaEntry(item);
          if (normalizedMedia) media.push(normalizedMedia);
        }
        const resolvedMessageId =
          messageId ||
          resolvePersistedOutboundReplayMessageId({
            bucketKey: historyKey,
            sender,
            senderId: runtime.asString(entry?.senderId || '').trim(),
            body,
            timestamp,
            media,
            route,
            accountId: effectiveAccountId,
            historyMap: options?.historyMap,
          });
        const normalizedMedia = media.map((item) => ({
          ...item,
          ...(item.messageId || resolvedMessageId
            ? { messageId: item.messageId || resolvedMessageId }
            : {}),
        }));
        const normalizedEntry = {
          sender,
          ...(runtime.asString(entry?.senderId || '').trim()
            ? { senderId: runtime.asString(entry?.senderId || '').trim() }
            : {}),
          body,
          ...(timestamp > 0 ? { timestamp } : {}),
          ...(resolvedMessageId ? { messageId: resolvedMessageId } : {}),
          ...(normalizedMedia.length > 0 ? { media: normalizedMedia } : {}),
          accountId: effectiveAccountId,
          ...(sessionKey ? { sessionKey } : {}),
          ...(route ? { route } : {}),
          ...(type ? { type } : {}),
          ...(mediaUrl ? { mediaUrl } : {}),
          ...(createdAt > 0 ? { createdAt } : {}),
          ...(status === 'pushed' || status === 'acked'
            ? { status: status as BncrOutboundReplayStatus }
            : {}),
        } satisfies BncrOutboundReplayEntry;
        const entries = entriesByHistoryKey.get(historyKey) || [];
        entries.push(normalizedEntry);
        entriesByHistoryKey.set(historyKey, entries);
      }
      for (const [historyKey, entries] of entriesByHistoryKey) {
        const combined = options?.merge ? [...(target.get(historyKey) || []), ...entries] : entries;
        const seenMessageIds = new Set<string>();
        const deduped: BncrOutboundReplayEntry[] = [];
        for (const entry of combined) {
          const messageId = runtime.asString(entry.messageId || '').trim();
          if (messageId && seenMessageIds.has(messageId)) continue;
          if (messageId) seenMessageIds.add(messageId);
          deduped.push(entry);
        }
        if (deduped.length > 0) {
          target.set(historyKey, normalizeOutboundReplayBucket(historyKey, deduped));
        }
      }
    }
  }

  function dumpPersistedHistoryBuckets(
    source: Map<string, BncrPersistedConversationHistoryEntry[]>,
    resolveLimit: (key: string) => number,
  ) {
    return Array.from(source.entries()).map(([key, entries]) => ({
      key,
      entries: Number.isFinite(resolveLimit(key)) ? entries.slice(-resolveLimit(key)) : entries,
    }));
  }

  function dumpPersistedConversationHistories() {
    return dumpPersistedHistoryBuckets(runtime.conversationHistories, (key) =>
      resolvePersistedConversationHistoryLimit(key),
    );
  }

  function dumpPersistedOutboundReplayCache() {
    return Array.from(outboundReplayCache.entries()).map(([key, entries]) => ({
      key,
      entries: normalizeOutboundReplayBucket(key, entries),
    }));
  }

  function dumpPersistedReplayBucketsFromMap(
    source: Map<string, BncrPersistedOutboundReplayEntry[]>,
  ): BncrPersistedOutboundReplayBucket[] {
    return Array.from(source.entries()).map(([key, entries]) => ({
      key,
      entries: normalizeOutboundReplayBucket(key, entries),
    }));
  }

  function buildMergedSqliteHistoryState(
    state: BncrSqliteStateDatabase,
    skipHistoryKeys: readonly string[],
    current?: BncrSqliteHistoryState,
  ): BncrSqliteHistoryState {
    const sqliteHistory =
      current ?? state.loadHistoryState(skipHistoryKeys, getConversationHistorySerialOwner());
    const historyTarget = new Map<string, BncrPersistedConversationHistoryEntry[]>();
    loadPersistedHistoryBuckets(sqliteHistory.historyBuckets, historyTarget, (key) =>
      resolvePersistedConversationHistoryLimit(key),
    );
    loadPersistedHistoryBuckets(
      dumpPersistedConversationHistories(),
      historyTarget,
      (key) => resolvePersistedConversationHistoryLimit(key),
      { merge: true },
    );

    const replayTarget = new Map<string, BncrPersistedOutboundReplayEntry[]>();
    loadPersistedOutboundReplayCache(
      sqliteHistory.replayBuckets,
      { historyMap: runtime.conversationHistories },
      replayTarget,
    );
    loadPersistedOutboundReplayCache(
      dumpPersistedOutboundReplayCache(),
      { merge: true, historyMap: runtime.conversationHistories },
      replayTarget,
    );

    return {
      historyBuckets: dumpPersistedHistoryBuckets(historyTarget, (key) =>
        resolvePersistedConversationHistoryLimit(key),
      ),
      replayBuckets: dumpPersistedReplayBucketsFromMap(replayTarget),
    };
  }

  function saveMergedSqliteHistoryState(
    state: BncrSqliteStateDatabase,
    skipHistoryKeys: readonly string[],
  ): void {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      // Optimistic revision protects rows written by another instance between
      // our read and write; a conflict reloads and merges before retrying.
      const current = state.loadHistoryState(skipHistoryKeys, getConversationHistorySerialOwner());
      const merged = buildMergedSqliteHistoryState(state, skipHistoryKeys, current);
      const revision = state.getHistoryStateRevision();
      try {
        state.saveHistoryState(merged.historyBuckets, merged.replayBuckets, revision);
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('history revision conflict') && attempt < 7) continue;
        throw error;
      }
    }
  }

  async function reconcileHistoryMemoryWithSqlite(historyKey?: string): Promise<void> {
    const state = await resolveSqliteState(runtime.getStatePath());
    if (!state) return;
    const mode = state.getStoreMode();
    if (mode !== 'dual' && mode !== 'sqlite') return;
    const skipHistoryKeys = historyKey ? [historyKey] : readConversationHistorySerialHistoryKeys();
    saveMergedSqliteHistoryState(state, skipHistoryKeys);

    const sqliteHistory = state.loadHistoryState(
      skipHistoryKeys,
      getConversationHistorySerialOwner(),
    );
    loadPersistedHistoryBuckets(
      sqliteHistory.historyBuckets,
      runtime.conversationHistories,
      (key) => resolvePersistedConversationHistoryLimit(key),
    );
    loadPersistedOutboundReplayCache(sqliteHistory.replayBuckets, {
      historyMap: runtime.conversationHistories,
    });
  }

  /**
   * Drop every persisted artifact for one session from SQLite. The caller has
   * already cleared the matching in-memory maps, so the next flush cannot put
   * these rows back. JSON-only stores have nothing to purge here: the next
   * flush rewrites the JSON snapshot from the cleared maps.
   */
  async function purgeSessionArtifacts(args: BncrPurgeSessionArtifactsArgs): Promise<boolean> {
    if (args.guard && !args.guard()) return false;
    const state = await resolveSqliteState(runtime.getStatePath());
    if (!state) return !args.guard || args.guard();
    const mode = state.getStoreMode();
    if (mode !== 'dual' && mode !== 'sqlite') return !args.guard || args.guard();
    const performed = state.purgeSessionArtifacts(args);
    return performed && (!args.guard || args.guard());
  }

  function loadPersistedAccountTimestampMap(target: Map<string, number>, persisted: unknown): void {
    target.clear();
    const items = Array.isArray(persisted)
      ? (persisted.slice(-runtime.maxAccountActivityEntries) as PersistedAccountTimestampInput[])
      : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const accountId = runtime.normalizeAccountId(runtime.asString(item.accountId || ''));
      const updatedAt = runtime.finiteNumberOr(item.updatedAt, 0);
      if (updatedAt <= 0) continue;
      target.set(accountId, updatedAt);
    }
  }

  function dumpPersistedAccountTimestampMap(source: Map<string, number>) {
    return Array.from(source.entries())
      .map(([accountId, updatedAt]) => ({
        accountId,
        updatedAt,
      }))
      .slice(-runtime.maxAccountActivityEntries);
  }

  function loadPersistedLastSessionMap(persisted: unknown): void {
    runtime.lastSessionByAccount.clear();
    const items = Array.isArray(persisted)
      ? (persisted.slice(-runtime.maxAccountActivityEntries) as PersistedLastSessionInput[])
      : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const accountId = runtime.normalizeAccountId(runtime.asString(item.accountId || ''));
      const normalized = runtime.normalizeStoredSessionKey(
        runtime.asString(item.sessionKey || ''),
        runtime.canonicalAgentId(),
      );
      const updatedAt = runtime.finiteNumberOr(item.updatedAt, 0);
      if (!normalized || updatedAt <= 0) continue;

      runtime.lastSessionByAccount.set(accountId, {
        sessionKey: normalized.sessionKey,
        scope: runtime.formatDisplayScope(normalized.route),
        updatedAt,
      });
    }
  }

  function dumpPersistedLastSessionMap() {
    return Array.from(runtime.lastSessionByAccount.entries())
      .map(([accountId, v]) => ({
        accountId,
        sessionKey: v.sessionKey,
        scope: v.scope,
        updatedAt: v.updatedAt,
      }))
      .slice(-runtime.maxAccountActivityEntries);
  }

  function loadPersistedSessionRoutes(persisted: unknown): void {
    runtime.sessionRoutes.clear();
    runtime.routeAliases.clear();
    // Agent-scoped load: only claim session routes this agent owns (own key
    // space); foreign-agent and unattributable legacy rows stay in the shared
    // table untouched.
    const agentId = runtime.canonicalAgentId();
    const prefix = agentId ? `agent:${agentId}:bncr:` : null;
    const rawItems = Array.isArray(persisted) ? (persisted as PersistedSessionRouteInput[]) : [];
    const items = prefix
      ? rawItems
          .filter(
            (item) =>
              !!item &&
              typeof item === 'object' &&
              runtime
                .asString(item.sessionKey || '')
                .trim()
                .startsWith(prefix),
          )
          .slice(-runtime.maxSessionRouteEntries)
      : rawItems.slice(-runtime.maxSessionRouteEntries);
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const normalized = runtime.normalizeStoredSessionKey(
        runtime.asString(item.sessionKey || ''),
        runtime.canonicalAgentId(),
      );
      if (!normalized) continue;

      const route = runtime.parseRouteLike(item.route) || normalized.route;
      const accountId = runtime.normalizeAccountId(runtime.asString(item.accountId || ''));
      const updatedAt = runtime.finiteNumberOr(item.updatedAt, runtime.now());
      const info = { accountId, route, updatedAt };

      runtime.sessionRoutes.set(normalized.sessionKey, info);
      runtime.routeAliases.set(runtime.routeKey(accountId, route), info);
    }
  }

  function dumpPersistedSessionRoutes() {
    return Array.from(runtime.sessionRoutes.entries())
      .map(([sessionKey, v]) => ({
        sessionKey,
        accountId: v.accountId,
        route: v.route,
        updatedAt: v.updatedAt,
      }))
      .slice(-runtime.maxSessionRouteEntries);
  }

  function backfillAccountActivityFromSessionRoutes(): void {
    if (runtime.lastSessionByAccount.size > 0 || runtime.sessionRoutes.size === 0) return;

    for (const [sessionKey, info] of runtime.sessionRoutes.entries()) {
      const acc = runtime.normalizeAccountId(info.accountId);
      const updatedAt = runtime.finiteNumberOr(info.updatedAt, 0);
      if (updatedAt <= 0) continue;

      const current = runtime.lastSessionByAccount.get(acc);
      if (!current || updatedAt >= current.updatedAt) {
        runtime.lastSessionByAccount.set(acc, {
          sessionKey,
          scope: runtime.formatDisplayScope(info.route),
          updatedAt,
        });
      }

      const lastAct = runtime.lastActivityByAccount.get(acc) || 0;
      if (updatedAt > lastAct) runtime.lastActivityByAccount.set(acc, updatedAt);

      const lastIn = runtime.lastInboundByAccount.get(acc) || 0;
      if (updatedAt > lastIn) runtime.lastInboundByAccount.set(acc, updatedAt);
    }
  }

  function dumpSqliteControlState(): BncrSqliteControlState {
    return {
      sessionRoutes: dumpPersistedSessionRoutes(),
      sceneRegistry: dumpPersistedSceneRegistry(),
      lastSessionByAccount: dumpPersistedLastSessionMap(),
      lastActivityByAccount: dumpPersistedAccountTimestampMap(runtime.lastActivityByAccount),
      lastInboundByAccount: dumpPersistedAccountTimestampMap(runtime.lastInboundByAccount),
      lastOutboundByAccount: dumpPersistedAccountTimestampMap(runtime.lastOutboundByAccount),
      lastDriftSnapshot: dumpRegisterDriftSnapshot(runtime.getLastDriftSnapshot() ?? null),
    };
  }

  function applySqliteOutboundState(sqliteOutbound: BncrSqliteOutboundState): void {
    const jsonOutbox = new Map(runtime.outbox);
    const jsonDead = new Map(
      runtime.getDeadLetter().map((entry) => [entry.messageId, entry] as const),
    );
    const sqliteOutbox = new Map<string, OutboxEntry>();
    const sqliteDead = new Map<string, OutboxEntry>();
    for (const entry of sqliteOutbound.outbox) {
      const normalized = runtime.normalizePersistedOutboxEntry(entry);
      if (normalized) sqliteOutbox.set(normalized.messageId, normalized);
    }
    for (const entry of sqliteOutbound.deadLetter) {
      const normalized = runtime.normalizePersistedOutboxEntry(entry);
      if (normalized) sqliteDead.set(normalized.messageId, normalized);
    }

    const knownMessageIds = new Set<string>([...sqliteOutbox.keys(), ...sqliteDead.keys()]);
    runtime.outbox.clear();
    for (const entry of sqliteOutbox.values()) runtime.outbox.set(entry.messageId, entry);
    for (const [messageId, entry] of jsonOutbox) {
      if (!knownMessageIds.has(messageId)) runtime.outbox.set(messageId, entry);
    }

    const deadLetter = [...sqliteDead.values()];
    for (const [messageId, entry] of jsonDead) {
      if (!knownMessageIds.has(messageId)) deadLetter.push(entry);
    }
    runtime.setDeadLetter(deadLetter.slice(-runtime.maxDeadLetterEntries));
  }

  function buildPersistedStateSnapshot(): BncrPersistedState {
    return {
      outbox: Array.from(runtime.outbox.values()),
      deadLetter: runtime.getDeadLetter().slice(-runtime.maxDeadLetterEntries),
      sessionRoutes: dumpPersistedSessionRoutes(),
      sceneRegistry: dumpPersistedSceneRegistry(),
      conversationHistories: dumpPersistedConversationHistories(),
      outboundReplayCache: dumpPersistedOutboundReplayCache(),
      lastSessionByAccount: dumpPersistedLastSessionMap(),
      lastActivityByAccount: dumpPersistedAccountTimestampMap(runtime.lastActivityByAccount),
      lastInboundByAccount: dumpPersistedAccountTimestampMap(runtime.lastInboundByAccount),
      lastOutboundByAccount: dumpPersistedAccountTimestampMap(runtime.lastOutboundByAccount),
      lastDriftSnapshot: dumpRegisterDriftSnapshot(runtime.getLastDriftSnapshot() ?? null),
    };
  }

  function createHistoryShard(
    input: BncrHistoryShardCreateInput,
  ): BncrHistoryShardCreateResult | null {
    if (!sqliteState) return null;
    const mode = sqliteState.getStoreMode();
    if (mode !== 'dual' && mode !== 'sqlite') return null;
    const skipHistoryKeys = input.historyKey
      ? [input.historyKey]
      : readConversationHistorySerialHistoryKeys();
    saveMergedSqliteHistoryState(sqliteState, skipHistoryKeys);
    return sqliteState.createHistoryShard(input);
  }

  function completeHistoryShard(shardId: number): void {
    sqliteState?.completeHistoryShard(shardId, getConversationHistorySerialOwner());
  }

  async function loadState(skipHistoryKeys?: readonly string[]) {
    const statePath = runtime.getStatePath();
    const activeSqliteState = await resolveSqliteState(statePath);
    if (!statePath && !activeSqliteState) return;
    let legacyJsonSha256: string | undefined;
    if (statePath && activeSqliteState && !activeSqliteState.isControlStateImported()) {
      try {
        legacyJsonSha256 = createHash('sha256')
          .update(await readFile(statePath))
          .digest('hex');
      } catch {
        // A missing JSON file is handled by the fallback below; it is not a migration source.
      }
    }
    const defaults = {
      outbox: [],
      deadLetter: [],
      sessionRoutes: [],
    };
    const loaded =
      statePath && activeSqliteState?.getStoreMode() !== 'sqlite'
        ? await readOpenClawJsonFileWithFallback(statePath, defaults)
        : { value: defaults };
    const data = loaded.value as BncrPersistedStateStoreInput;

    runtime.outbox.clear();
    for (const entry of Array.isArray(data.outbox) ? data.outbox : []) {
      const migratedEntry = runtime.normalizePersistedOutboxEntry(entry);
      if (!migratedEntry) continue;
      runtime.outbox.set(migratedEntry.messageId, migratedEntry);
    }

    const deadLetter: OutboxEntry[] = [];
    const persistedDeadLetter = Array.isArray(data.deadLetter)
      ? data.deadLetter.slice(-runtime.maxDeadLetterEntries)
      : [];
    for (const entry of persistedDeadLetter) {
      const migratedEntry = runtime.normalizePersistedOutboxEntry(entry);
      if (!migratedEntry) continue;
      deadLetter.push(migratedEntry);
    }
    runtime.setDeadLetter(deadLetter);

    loadPersistedSessionRoutes(data.sessionRoutes);
    loadPersistedSceneRegistry(data.sceneRegistry);
    const persistedOutboundReplay = data.outboundReplayCache ?? data.messageCache;
    loadPersistedConversationHistories(data.conversationHistories ?? data.groupHistories, {
      assistantMessageIdsByHistoryKey:
        collectPersistedOutboundAssistantMessageIds(persistedOutboundReplay),
    });
    loadPersistedOutboundReplayCache(persistedOutboundReplay, {
      historyMap: runtime.conversationHistories,
    });
    loadPersistedLastSessionMap(data.lastSessionByAccount);
    loadPersistedAccountTimestampMap(runtime.lastActivityByAccount, data.lastActivityByAccount);
    loadPersistedAccountTimestampMap(runtime.lastInboundByAccount, data.lastInboundByAccount);
    loadPersistedAccountTimestampMap(runtime.lastOutboundByAccount, data.lastOutboundByAccount);

    runtime.setLastDriftSnapshot(normalizeRegisterDriftSnapshot(data.lastDriftSnapshot));
    if (activeSqliteState) {
      const mode = activeSqliteState.getStoreMode();
      if ((mode === 'dual' || mode === 'sqlite') && activeSqliteState.isControlStateImported()) {
        const control = activeSqliteState.loadControlState();
        loadPersistedSessionRoutes(control.sessionRoutes);
        loadPersistedSceneRegistry(control.sceneRegistry);
        loadPersistedLastSessionMap(control.lastSessionByAccount);
        loadPersistedAccountTimestampMap(
          runtime.lastActivityByAccount,
          control.lastActivityByAccount,
        );
        loadPersistedAccountTimestampMap(
          runtime.lastInboundByAccount,
          control.lastInboundByAccount,
        );
        loadPersistedAccountTimestampMap(
          runtime.lastOutboundByAccount,
          control.lastOutboundByAccount,
        );
        runtime.setLastDriftSnapshot(control.lastDriftSnapshot);
      } else if (!activeSqliteState.isControlStateImported()) {
        activeSqliteState.importControlState(dumpSqliteControlState(), {
          ...(statePath ? { legacyJsonPath: statePath } : {}),
          ...(legacyJsonSha256 ? { legacyJsonSha256 } : {}),
          storeMode: 'dual',
        });
      }
      const activeMode = activeSqliteState.getStoreMode();
      if (activeMode === 'dual' || activeMode === 'sqlite') {
        if (activeSqliteState.isHistoryImported()) {
          const sqliteHistory = activeSqliteState.loadHistoryState(
            skipHistoryKeys,
            getConversationHistorySerialOwner(),
          );
          loadPersistedConversationHistories(sqliteHistory.historyBuckets);
          loadPersistedOutboundReplayCache(sqliteHistory.replayBuckets, {
            historyMap: runtime.conversationHistories,
          });
        } else {
          saveMergedSqliteHistoryState(activeSqliteState, skipHistoryKeys ?? []);
        }
        if (activeSqliteState.isOutboundImported()) {
          applySqliteOutboundState(
            activeSqliteState.loadOutboundState({
              agentId: runtime.canonicalAgentId() || null,
            }),
          );
          activeSqliteState.saveOutboundState(
            Array.from(runtime.outbox.values()),
            runtime.getDeadLetter(),
            { agentId: runtime.canonicalAgentId() || null },
          );
        } else {
          activeSqliteState.importOutboundState(
            Array.from(runtime.outbox.values()),
            runtime.getDeadLetter(),
          );
        }
      }
    }
    backfillAccountActivityFromSessionRoutes();
  }

  async function flushState() {
    const statePath = runtime.getStatePath();
    const sqliteState = await resolveSqliteState(statePath);
    const sqliteMode = sqliteState?.getStoreMode();
    if (!statePath && !(sqliteMode === 'dual' || sqliteMode === 'sqlite')) return;

    const data = buildPersistedStateSnapshot();

    if (sqliteState && (sqliteMode === 'dual' || sqliteMode === 'sqlite')) {
      sqliteState.saveControlState(
        dumpSqliteControlState(),
        { agentId: runtime.canonicalAgentId() || null },
        collectRemovedSceneRecords(),
      );
      const skipHistoryKeys = readConversationHistorySerialHistoryKeys();
      saveMergedSqliteHistoryState(sqliteState, skipHistoryKeys);
      if (sqliteState.isOutboundImported()) {
        sqliteState.saveOutboundState(
          Array.from(runtime.outbox.values()),
          runtime.getDeadLetter(),
          { agentId: runtime.canonicalAgentId() || null },
        );
      } else {
        sqliteState.importOutboundState(
          Array.from(runtime.outbox.values()),
          runtime.getDeadLetter(),
        );
      }
    }
    if (statePath && sqliteMode !== 'sqlite') {
      if (
        sqliteState &&
        sqliteMode === 'dual' &&
        typeof sqliteState.loadControlState === 'function'
      ) {
        // The JSON file is shared by every agent in this state directory. Use
        // the merged SQLite control state instead of this instance's snapshot
        // so a stale agent process cannot rewrite another agent's access rows
        // in the mirror.
        const control = sqliteState.loadControlState();
        data.sceneRegistry = control.sceneRegistry;
        data.sessionRoutes = control.sessionRoutes;
        data.lastSessionByAccount = control.lastSessionByAccount;
        data.lastActivityByAccount = control.lastActivityByAccount;
        data.lastInboundByAccount = control.lastInboundByAccount;
        data.lastOutboundByAccount = control.lastOutboundByAccount;
        data.lastDriftSnapshot = control.lastDriftSnapshot;
      }
      await writeOpenClawJsonFileAtomically(statePath, data);
    }
  }

  async function exportSqliteStateToJson(): Promise<BncrPersistedState> {
    const statePath = runtime.getStatePath();
    const sqlite = await resolveSqliteState(statePath);
    if (!sqlite) throw new Error('bncr sqlite export requires an active sqlite backend');
    const mode = sqlite.getStoreMode();
    if (mode !== 'dual' && mode !== 'sqlite') {
      throw new Error(`bncr sqlite export requires dual or sqlite mode, got ${String(mode)}`);
    }
    await flushState();
    await loadState();
    return buildPersistedStateSnapshot();
  }

  async function cutoverToSqlite(): Promise<{ backupPath: string | null; storeMode: string }> {
    const statePath = runtime.getStatePath();
    const sqlite = await resolveSqliteState(statePath);
    if (!sqlite) throw new Error('bncr sqlite cutover requires an active sqlite backend');
    const mode = sqlite.getStoreMode();
    if (mode !== 'dual' && mode !== 'sqlite') {
      throw new Error(`bncr sqlite cutover requires dual or sqlite mode, got ${String(mode)}`);
    }
    if (
      !sqlite.isControlStateImported() ||
      !sqlite.isHistoryImported() ||
      !sqlite.isOutboundImported()
    ) {
      throw new Error('bncr sqlite cutover requires control, history, and outbound state imported');
    }

    await flushState();
    const outbound = sqlite.loadOutboundState();
    if (outbound.outbox.length !== runtime.outbox.size) {
      throw new Error('bncr sqlite cutover outbox count mismatch');
    }
    if (outbound.deadLetter.length !== runtime.getDeadLetter().length) {
      throw new Error('bncr sqlite cutover dead-letter count mismatch');
    }
    const outstandingHistoryShards = sqlite.listHistoryShards();
    if (outstandingHistoryShards.length > 0) {
      throw new Error('bncr sqlite cutover requires no outstanding history shards');
    }

    const timestamp = formatSqliteCutoverTimestamp(runtime.now());
    const computedBackupPath = statePath
      ? join(dirname(statePath), `${basename(statePath, '.json')}.pre-sqlite-${timestamp}.json`)
      : null;
    const backupPath =
      mode === 'sqlite'
        ? (sqlite.getMeta('sqlite_cutover_backup_path') ?? computedBackupPath)
        : computedBackupPath;
    let resolvedBackupPath = backupPath;
    if (statePath && mode !== 'sqlite') {
      const publishedBackupPath = await moveStateFileToExclusiveBackup(statePath, backupPath!);
      if (publishedBackupPath) {
        resolvedBackupPath = publishedBackupPath;
        sqlite.setMeta('sqlite_cutover_backup_path', publishedBackupPath);
      }
    }

    sqlite.setStoreMode('sqlite');
    sqlite.setMeta('sqlite_cutover_at', String(runtime.now()));
    return { backupPath: resolvedBackupPath, storeMode: sqlite.getStoreMode() ?? 'sqlite' };
  }

  const historyShardQueue: BncrHistoryShardQueue = {
    createHistoryShard,
    reconcileHistoryMemory: (historyKey) => reconcileHistoryMemoryWithSqlite(historyKey),
    claimNextHistoryShard: () => {
      if (!sqliteState) return null;
      sqliteState.cleanupCompletedHistoryShards();
      return (
        sqliteState.claimNextHistoryShard(
          readConversationHistorySerialHistoryKeys(),
          getConversationHistorySerialOwner(),
        ) ?? null
      );
    },
    completeHistoryShard: (shardId, owner) =>
      sqliteState?.completeHistoryShard(shardId, owner || getConversationHistorySerialOwner()),
    discardHistoryShard: (shardId, owner) =>
      sqliteState?.discardHistoryShard(shardId, owner || getConversationHistorySerialOwner()) ??
      false,
    markHistoryShardProcessing: (shardId, owner) =>
      sqliteState?.markHistoryShardProcessing(
        shardId,
        owner || getConversationHistorySerialOwner(),
      ) ?? false,
    markHistoryShardFailed: (shardId, error, owner) => {
      const result = sqliteState?.markHistoryShardFailed(
        shardId,
        error,
        owner || getConversationHistorySerialOwner(),
      ) ?? {
        attempts: 0,
        terminal: false,
      };
      if (result.terminal && sqliteState) {
        const restored = sqliteState.restoreTerminalHistoryShardsToActive();
        loadPersistedHistoryBuckets(
          restored.historyBuckets,
          runtime.conversationHistories,
          resolvePersistedConversationHistoryLimit,
          { merge: true },
        );
        loadPersistedOutboundReplayCache(restored.replayBuckets, {
          merge: true,
          historyMap: runtime.conversationHistories,
        });
      }
      return result;
    },
    markHistoryShardCompleted: (shardId, owner) =>
      sqliteState?.markHistoryShardCompleted(
        shardId,
        owner || getConversationHistorySerialOwner(),
      ) ?? false,
    renewHistoryShardLease: (shardId, owner) =>
      sqliteState?.renewHistoryShardLease(shardId, owner || getConversationHistorySerialOwner()) ??
      false,
  };

  const inboundQueue: BncrInboundQueue = {
    enqueue: (input) => {
      if (!sqliteState) return null;
      return sqliteState.inboundQueue.enqueue(input);
    },
    hasRunnable: (skipLanes, timestamp, owner) =>
      sqliteState?.inboundQueue.hasRunnable(skipLanes, timestamp, owner) ?? false,
    claimNext: (owner, skipLanes) => sqliteState?.inboundQueue.claimNext(owner, skipLanes) ?? null,
    listRunnableLanes: (timestamp, owner) =>
      sqliteState?.inboundQueue.listRunnableLanes(timestamp, owner) ?? [],
    hasRunnableLane: (laneKey, timestamp, owner) =>
      sqliteState?.inboundQueue.hasRunnableLane(laneKey, timestamp, owner) ?? false,
    claimNextInLane: (laneKey, owner) =>
      sqliteState?.inboundQueue.claimNextInLane(laneKey, owner) ?? null,
    markProcessing: (id, owner) => sqliteState?.inboundQueue.markProcessing(id, owner) ?? false,
    markFailed: (id, error, owner) =>
      sqliteState?.inboundQueue.markFailed(id, error, owner) ?? { attempts: 0, terminal: false },
    defer: (id, delayMs, error, owner) =>
      sqliteState?.inboundQueue.defer(id, delayMs, error, owner) ?? false,
    markCompleted: (id, owner) => sqliteState?.inboundQueue.markCompleted(id, owner) ?? false,
    recoverInFlight: async (owner) => {
      const statePath = runtime.getStatePath();
      const sqlite = await resolveSqliteState(statePath);
      return sqlite?.inboundQueue.recoverInFlight(owner) ?? 0;
    },
    list: () => sqliteState?.inboundQueue.list() ?? [],
  };
  return {
    loadPersistedAccountTimestampMap,
    dumpPersistedAccountTimestampMap,
    loadPersistedLastSessionMap,
    dumpPersistedLastSessionMap,
    loadPersistedSessionRoutes,
    dumpPersistedSessionRoutes,
    loadPersistedSceneRegistry,
    dumpPersistedSceneRegistry,
    mergeSceneRegistryFromSqlite,
    collectRemovedSceneRecords,
    loadPersistedConversationHistories,
    dumpPersistedConversationHistories,
    loadPersistedOutboundReplayCache,
    dumpPersistedOutboundReplayCache,
    backfillAccountActivityFromSessionRoutes,
    loadState,
    flushState,
    purgeSessionArtifacts,
    beginSqliteLifecycle,
    closeSqliteLifecycle,
    exportSqliteStateToJson,
    cutoverToSqlite,
    createHistoryShard,
    completeHistoryShard,
    discardHistoryShard: (shardId: number, owner?: string) =>
      sqliteState?.discardHistoryShard(shardId, owner || getConversationHistorySerialOwner()) ??
      false,
    discardHistoryShardsWithoutPayloadVersion: async (
      version: number,
      skipHistoryKeys?: readonly string[],
    ) => {
      const statePath = runtime.getStatePath();
      const sqlite = await resolveSqliteState(statePath);
      return sqlite?.discardHistoryShardsWithoutPayloadVersion(version, skipHistoryKeys) ?? 0;
    },
    recoverInFlightHistoryShards: async (
      skipHistoryKeys?: readonly string[],
      options?: { includeForeignOwners?: boolean },
    ) => {
      const statePath = runtime.getStatePath();
      const sqlite = await resolveSqliteState(statePath);
      return (
        sqlite?.recoverInFlightHistoryShards(
          skipHistoryKeys,
          options?.includeForeignOwners ? undefined : getConversationHistorySerialOwner(),
        ) ?? 0
      );
    },
    historyShardQueue,
    inboundQueue,
    isInboundQueueReady: () => Boolean(sqliteState),
  };
}

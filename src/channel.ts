import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  GatewayRequestHandlerOptions,
  OpenClawPluginApi,
  OpenClawPluginServiceContext,
} from 'openclaw/plugin-sdk/core';
import {
  BNCR_DEFAULT_ACCOUNT_ID,
  CHANNEL_ID,
  normalizeAccountId,
  resolveAccount,
} from './core/accounts.ts';
import { HOST_DEFAULT_AGENT_ID, resolvePublicFallbackAgent } from './core/agent-surface.ts';
import {
  countInvalidOutboxSessionKeys as countInvalidOutboxSessionKeysFromRuntime,
  countLegacyAccountResidue as countLegacyAccountResidueFromRuntime,
} from './core/diagnostic-counters.ts';
import type { BncrExtendedDiagnostics } from './core/extended-diagnostics.ts';
import {
  matchesTransferOwner as matchesTransferOwnerFromRuntime,
  observeLeaseState,
} from './core/lease-state.ts';
import {
  buildBncrDebugJsonMessage,
  emitBncrLog,
  summarizeBncrTextPreview,
} from './core/logging.ts';
import type { OutboundFailureKind } from './core/outbound-connection-health.ts';
import { buildOutboxEntry as buildOutboxEntryFromRuntime } from './core/outbox-entry-builders.ts';
import { summarizeOutboxEntry } from './core/outbox-summary.ts';
import { normalizePersistedOutboxEntry as normalizePersistedOutboxEntryFromRuntime } from './core/persisted-outbox-entry.ts';
import {
  buildCanonicalBncrSessionKey,
  formatDisplayScope,
  normalizeStoredSessionKey,
  parseRouteLike,
  routeKey,
} from './core/targets.ts';
import type {
  BncrAckObservability,
  BncrConnection,
  BncrDiagnosticsSummary,
  BncrRoute,
  FileRecvTransferState,
  FileSendTransferState,
  OutboxEntry,
} from './core/types.ts';
import {
  type BncrConversationHistoryMap,
  buildBncrConversationHistoryKeyFromRoute,
  resolveBncrHistoryLimit,
} from './messaging/inbound/conversation-history.ts';
import {
  clearConversationHistorySerialLocks,
  readConversationHistorySerialHistoryKeys,
} from './messaging/inbound/conversation-history-serial.ts';
import {
  dispatchBncrInbound,
  dispatchBncrOutboundHistoryFlush,
} from './messaging/inbound/dispatch.ts';
import {
  BNCR_HISTORY_SHARD_PAYLOAD_VERSION,
  type BncrHistoryShardDispatchPayload,
  processBncrHistoryShardSlot,
} from './messaging/inbound/history-shard-worker.ts';
import {
  BncrMediaSourceError,
  createBncrMediaId,
  materializeBncrMediaBuffer,
  readBncrAuthorizedMediaFile,
} from './messaging/inbound/media-assets.ts';
import { assertFetchableMediaUrl } from './messaging/inbound/media-url-policy.ts';
import type { BncrOutboundReplayCache } from './messaging/inbound/outbound-replay-cache.ts';
import type { parseBncrInboundParams } from './messaging/inbound/parse.ts';
import { loadInboundRemoteMedia } from './messaging/inbound/remote-media.ts';
import { runBncrInboundReplyDispatch } from './messaging/inbound/reply-dispatch.ts';
import type { BncrClientSceneStateList } from './messaging/inbound/stale-scenes-command.ts';
import { buildEnqueueFromReplyDebugInfo } from './messaging/outbound/diagnostics.ts';
import { buildBncrMediaOutboundFrame } from './messaging/outbound/media.ts';
import {
  type MediaDedupeCacheEntry,
  normalizeReplyToId,
} from './messaging/outbound/media-dedupe.ts';
import {
  OUTBOUND_DEGRADE_REASON,
  OUTBOUND_FLUSH_REASON,
  OUTBOUND_FLUSH_TRIGGER,
} from './messaging/outbound/reasons.ts';
import type {
  NormalizedReplyPayload,
  OutboundReplyTargetPolicy,
  ReplyPayloadInput,
} from './messaging/outbound/reply-enqueue.ts';
import { resolveOpenClawAgentWorkspaceDir } from './openclaw/agent-runtime.ts';
import type { OpenClawChannelRuntimeApiHolder } from './openclaw/channel-runtime-contracts.ts';
import {
  getOpenClawRuntimeConfig,
  getOpenClawRuntimeConfigOrDefault,
} from './openclaw/config-runtime.ts';
import { runBncrDetachedInboundWork } from './openclaw/detached-turn-runtime.ts';
import { configureBncrInboundSessionRuntime } from './openclaw/inbound-session-runtime.ts';
import { resolveBncrMediaMaxBytes } from './openclaw/media-limit-runtime.ts';
import type { OpenClawLoadedMedia } from './openclaw/media-runtime.ts';
import { resolveOpenClawAgentRoute } from './openclaw/routing-runtime.ts';
import { extractOpenClawToolSend, openClawJsonResult } from './openclaw/sdk-helpers.ts';
import { probeBncrSessionResetRuntime } from './openclaw/session-reset-runtime.ts';
import { createBncrAckOutboxRuntimeGroup } from './plugin/ack-outbox-runtime-group.ts';
import { createBncrBridgeAckFacade } from './plugin/bridge-ack-facade.ts';
import { createBncrBridgeConnectionFacade } from './plugin/bridge-connection-facade.ts';
import { createBncrBridgeDiagnosticsFacade } from './plugin/bridge-diagnostics-facade.ts';
import { createBncrBridgeDrainFacade } from './plugin/bridge-drain-facade.ts';
import { createBncrBridgeExtendedDiagnosticsFacade } from './plugin/bridge-extended-diagnostics-facade.ts';
import {
  cleanupBncrBridgeRuntime,
  shutdownBncrBridgeService,
  startBncrBridgeService,
  stopBncrBridgeService,
} from './plugin/bridge-lifecycle.ts';
import { createBncrBridgeMediaFacade } from './plugin/bridge-media-facade.ts';
import { createBncrBridgeOutboxFacade } from './plugin/bridge-outbox-facade.ts';
import { createBncrBridgeRuntimeSurfaceFacade } from './plugin/bridge-runtime-surface-facade.ts';
import {
  buildBncrAckDiagnosticsRuntime,
  buildBncrStatusProjectionRuntime,
  createBncrBridgeStatusFacade,
} from './plugin/bridge-status-facade.ts';
import { createBncrBridgeStatusWorkerFacade } from './plugin/bridge-status-worker-facade.ts';
import { createBncrBridgeSurfaceHandlersGroup } from './plugin/bridge-surface-handlers-group.ts';
import {
  buildBridgeDrainTriggers,
  buildBridgeLifecycleMarkers,
  buildBridgeStatusProjectionRuntime,
  buildChannelSendTargetRuntime,
  buildInboundSurfaceActivityRuntime,
  buildInboundSurfaceConnectionRuntime,
  createBridgeSupportRuntime,
} from './plugin/bridge-surface-helpers.ts';
import { BNCR_CHANNEL_CAPABILITIES } from './plugin/capabilities.ts';
import { resolveBncrChannelRoot } from './plugin/channel-components.ts';
import {
  buildInboundAcceptedLifecycleDebugInfo,
  buildInboundResponsePayload,
} from './plugin/channel-inbound-helpers.ts';
import type { BncrChannelPluginBridge } from './plugin/channel-plugin-bridge-group.ts';
import { createBncrChannelPluginBridgeGroup } from './plugin/channel-plugin-bridge-group.ts';
import { createBncrChannelPluginSurfaceGroup } from './plugin/channel-plugin-surface-group.ts';
import {
  buildBncrBridgeSurfaceHandlersRuntime,
  buildBncrChannelSendRuntime,
  buildBncrInboundSurfaceRuntime,
} from './plugin/channel-runtime-builders.ts';
import {
  ADAPTIVE_ACK_TIMEOUT_DEFAULT_ENABLED,
  ADAPTIVE_ACK_TIMEOUT_LOG_THROTTLE_MS,
  ADAPTIVE_ACK_TIMEOUT_OBSERVATION_TTL_MS,
  ADAPTIVE_ACK_TIMEOUT_RECOVERY_OK_THRESHOLD,
  BNCR_FILE_ABORT_EVENT,
  BNCR_FILE_CHUNK_EVENT,
  BNCR_FILE_COMPLETE_EVENT,
  BNCR_FILE_INIT_EVENT,
  BNCR_PUSH_EVENT,
  BRIDGE_VERSION,
  CONNECT_TTL_MS,
  FILE_ACK_TIMEOUT_MS,
  FILE_FORCE_CHUNK,
  FILE_INLINE_THRESHOLD,
  FILE_TRANSFER_ACK_TTL_MS,
  FILE_TRANSFER_KEEP_MS,
  FILE_TRANSFER_TERMINAL_KEEP_MS,
  HISTORY_SHARD_WORKER_BATCH_LIMIT,
  HISTORY_SHARD_WORKER_INTERVAL_MS,
  INBOUND_QUEUE_BUSY_RETRY_DELAY_MS,
  INBOUND_QUEUE_HEARTBEAT_FALLBACK_MS,
  MAX_ACCOUNT_ACTIVITY_ENTRIES,
  MAX_DEAD_LETTER_ENTRIES,
  MAX_EARLY_FILE_ACKS,
  MAX_RETRY,
  MAX_SESSION_ROUTE_ENTRIES,
  OUTBOUND_READY_TTL_MS,
  PRE_PUSH_GUARD_RETRY_DELAY_MS,
  PREFERRED_OUTBOUND_TTL_MS,
  PUSH_ACK_TIMEOUT_MS,
  PUSH_DRAIN_ACCOUNT_BUDGET,
  PUSH_DRAIN_ACCOUNT_TIME_BUDGET_MS,
  PUSH_DRAIN_EXCEPTION_RETRY_DELAY_MS,
  PUSH_DRAIN_EXCEPTION_RETRY_LIMIT,
  PUSH_DRAIN_INTERVAL_MS,
  PUSH_DRAIN_STUCK_WARN_MS,
  RECENT_INBOUND_SEND_WINDOW_MS,
  RECOMMENDED_ACK_TIMEOUT_MAX_MS,
  RECOMMENDED_ACK_TIMEOUT_MIN_MS,
  REGISTER_WARMUP_WINDOW_MS,
} from './plugin/channel-runtime-constants.ts';
import type {
  BncrBridgeRuntimePaths,
  BncrChannelConfigRoot,
  BncrChannelSendContext,
  BncrHistoryMediaDownload,
  BncrHistoryMediaDownloadInput,
  BncrSceneRecord,
  PersistedState,
} from './plugin/channel-runtime-types.ts';
import { createBncrChannelSendRuntime } from './plugin/channel-send.ts';
import {
  asString,
  backoffMs,
  clampFiniteNumber,
  finiteNonNegativeNumberOrNull,
  finiteNumberOr,
  isPlainObject,
  now,
  resolveOutboundFileName,
} from './plugin/channel-utils.ts';
import { createBncrClientRpcRuntime } from './plugin/client-rpc-runtime.ts';
import { BNCR_CONFIG_SURFACE } from './plugin/config.ts';
import { createBncrConnectionStateRuntimeGroup } from './plugin/connection-state-runtime-group.ts';
import type { FileAckPayloadState } from './plugin/file-ack-runtime.ts';
import {
  discardInboundStagingFileSync,
  pruneInboundStagingFiles,
} from './plugin/file-inbound-storage.ts';
import { createBncrFileTransferRuntimeGroup } from './plugin/file-transfer-runtime-group.ts';
import { BNCR_GATEWAY_METHODS } from './plugin/gateway-methods.ts';
import { prepareBncrInboundAcceptance } from './plugin/inbound-acceptance.ts';
import {
  buildInboundQueueLaneKey,
  buildLegacyInboundQueueLaneKey,
  FALLBACK_AGENT_QUEUE_SUFFIX,
} from './plugin/inbound-queue-lane.ts';
import { createBncrInboundSurfaceHandlersGroup } from './plugin/inbound-surface-handlers-group.ts';
import { createBncrMediaOrchestratorsRuntimeGroup } from './plugin/media-orchestrators-runtime-group.ts';
import { BNCR_CHANNEL_META } from './plugin/meta.ts';
import type { BncrOutboxAckOkTelemetryPatch } from './plugin/outbox-ack-outcome.ts';
import { createBncrOutboxPushRouteRuntimeGroup } from './plugin/outbox-push-route-runtime-group.ts';
import { runBncrOutboxPush } from './plugin/outbox-unified-push-flow.ts';
import {
  createBncrDeadLetterDiagnosticsHelpers,
  createBncrDiagnosticsSelectionHelpers,
  createBncrOutboxDiagnosticsHelpers,
  createBncrRuntimeAckObservabilityBuilder,
} from './plugin/runtime-diagnostics-snapshot.ts';
import { buildRouteSceneKey, resolveSceneRecord } from './plugin/scene-registry.ts';
import { BNCR_SETUP_SURFACE } from './plugin/setup.ts';
import type { BncrHistoryShardRow, BncrInboundQueueRow } from './plugin/sqlite-state.ts';
import { prepareBncrStateDirectory } from './plugin/state-path-migration.ts';
import { createBncrStateTransientRuntimeGroup } from './plugin/state-transient-runtime-group.ts';
import { createBncrTargetStatusRuntimeGroup } from './plugin/target-status-runtime-group.ts';
import { shouldEmitDedupLog as shouldEmitDedupLogFromRuntime } from './runtime/log-dedupe.ts';
import { buildBncrRuntimeAckStrategy } from './runtime/outbound-ack-timeout.ts';
import { resolveBncrOutboundAckRequired } from './runtime/outbound-flags.ts';
import type { RegisterTraceRuntimeState } from './runtime/register-trace-runtime.ts';
import {
  buildRegisterTraceRuntimeSummary,
  noteRegisterTraceRuntime,
} from './runtime/register-trace-runtime.ts';
import {
  type ChannelAccountWorkerHandle,
  clearAllBncrStatusWorkers,
  startBncrStatusWorker,
  stopBncrStatusWorker,
} from './runtime/status-worker.ts';

type BncrRuntimeStatusInput = Parameters<BncrBridgeRuntime['buildIntegratedDiagnostics']>[1];

let BNCR_DEBUG_VERBOSE = false; // 全局调试日志开关（默认关闭）

type BncrStatusWorkerContext = Parameters<typeof startBncrStatusWorker>[1];

/**
 * 客户端 RPC 的应答统一是 `{ result }`。这里只认这一层信封，别的形状一律当空结果：
 * 传输层细节不在业务分支里重复解释。
 */
export function unwrapClientRpcResult(response: unknown): Record<string, unknown> {
  const value = response as { result?: unknown } | null | undefined;
  return value && typeof value === 'object' && value.result && typeof value.result === 'object'
    ? (value.result as Record<string, unknown>)
    : {};
}

/**
 * 把 `bncr.state.list` 的结果收敛成维护视图读的那份形状：坏条目丢掉、字段类型对齐、
 * 空场景键的条目丢弃。客户端版本旧时回 `unsupported`，这里照传。
 */
export function normalizeClientSceneStateList(
  result: Record<string, unknown>,
): BncrClientSceneStateList {
  const entries = (Array.isArray(result.entries) ? result.entries : [])
    .map((entry) =>
      entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null,
    )
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => ({
      sceneKey: asString(entry.sceneKey).trim(),
      ...(typeof entry.scope === 'string' ? { scope: entry.scope } : {}),
      enabled: entry.enabled === true,
      ...(typeof entry.mode === 'string' ? { mode: entry.mode } : {}),
      ...(typeof entry.rev === 'number' ? { rev: entry.rev } : {}),
    }))
    .filter((entry) => entry.sceneKey);
  return {
    ok: result.ok !== false,
    entries,
    ...(typeof result.invalid === 'number' ? { invalid: result.invalid } : {}),
    ...(result.unsupported === true ? { unsupported: true } : {}),
    ...(typeof result.error === 'string' ? { error: result.error } : {}),
  };
}

class BncrBridgeRuntime {
  // Identity / lifecycle ----------------------------------------------------
  private api: OpenClawPluginApi;

  getApi(): OpenClawPluginApi {
    return this.api;
  }

  private get runtimeApi(): OpenClawPluginApi {
    return this.api;
  }
  private statePath: string | null = null;
  private bridgeId = `${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  private recentMediaDedupeBySession = new Map<string, Map<string, MediaDedupeCacheEntry>>();
  private gatewayPid = process.pid;
  private registerCount = 0;
  private apiGeneration = 0;
  private firstRegisterAt: number | null = null;
  private lastRegisterAt: number | null = null;
  private lastApiRebindAt: number | null = null;
  private pluginSource: string | null = null;
  private pluginVersion: string | null = null;
  private connectionEpoch = 0;
  private primaryLeaseId: string | null = null;
  private acceptedConnections = 0;
  private lastConnectAt: number | null = null;
  private lastDisconnectAt: number | null = null;
  private lastInboundAtGlobal: number | null = null;
  private lastActivityAtGlobal: number | null = null;
  private lastAckAtGlobal: number | null = null;
  private recentConnections = new Map<
    string,
    {
      epoch: number;
      connectedAt: number;
      lastActivityAt: number | null;
      isPrimary: boolean;
    }
  >();

  // Register trace / drift diagnostics --------------------------------------
  private staleCounters = {
    staleConnect: 0,
    staleInbound: 0,
    staleActivity: 0,
    staleAck: 0,
    staleFileInit: 0,
    staleFileChunk: 0,
    staleFileComplete: 0,
    staleFileAbort: 0,
    lastStaleAt: null as number | null,
  };
  private lastApiInstanceId: string | null = null;
  private lastRegistryFingerprint: string | null = null;
  private lastDriftSnapshot: PersistedState['lastDriftSnapshot'] = null;
  private pluginRoot: string | null = null;
  private pluginFile: string | null = null;
  private registerTraceRecent: Array<{
    ts: number;
    bridgeId: string;
    gatewayPid: number;
    registerCount: number;
    apiGeneration: number;
    apiRebound: boolean;
    apiInstanceId: string | null;
    registryFingerprint: string | null;
    source: string | null;
    pluginVersion: string | null;
    stack: string;
    stackBucket: string;
  }> = [];

  // Connection / outbound ownership -----------------------------------------
  private connections = new Map<string, BncrConnection>(); // connectionKey -> connection
  private activeConnectionByAccount = new Map<string, string>(); // accountId -> connectionKey
  private outbox = new Map<string, OutboxEntry>(); // messageId -> entry
  private deadLetter: OutboxEntry[] = [];

  // Session routing / account activity -------------------------------------
  private sessionRoutes = new Map<
    string,
    { accountId: string; route: BncrRoute; updatedAt: number }
  >();
  private sceneRegistry = new Map<string, BncrSceneRecord>();
  getSceneRegistry(): Map<string, BncrSceneRecord> {
    return this.sceneRegistry;
  }
  resolveOutboundAgentId(route: BncrRoute, cfg?: BncrChannelConfigRoot): string {
    const assigned = asString(
      resolveSceneRecord(this.sceneRegistry, buildRouteSceneKey(route), this.canonicalAgentId)
        ?.agentId,
    ).trim();
    if (assigned) return assigned;
    // No row owns this route yet: hand it to public when the host serves that
    // agent, otherwise keep the conversation on the agent already serving it.
    // Callers that already hold the runtime config pass it in; the read below is
    // only for callers that do not.
    const runtimeCfg = cfg ?? getOpenClawRuntimeConfig(this.api as OpenClawChannelRuntimeApiHolder);
    return this.defaultPublicAgentId({ cfg: runtimeCfg, fallbackAgentId: this.servingAgentId() });
  }
  private conversationHistories: BncrConversationHistoryMap = new Map();
  private conversationHistoryVersions = new Map<string, number>();
  private outboundReplayCache: BncrOutboundReplayCache = new Map();
  private routeAliases = new Map<
    string,
    { accountId: string; route: BncrRoute; updatedAt: number }
  >();

  private recentInbound = new Map<string, number>();
  private lastSessionByAccount = new Map<
    string,
    { sessionKey: string; scope: string; updatedAt: number }
  >();
  private lastActivityByAccount = new Map<string, number>();
  private lastInboundByAccount = new Map<string, number>();
  private lastOutboundByAccount = new Map<string, number>();
  private lastAckOkByAccount = new Map<string, number>();
  private lastAckTimeoutByAccount = new Map<string, number>();
  private ackTimeoutCountByAccount = new Map<string, number>();
  private lateAckOkCountByAccount = new Map<string, number>();
  private lastLateAckOkByAccount = new Map<string, number>();
  private lastAckQueueLatencyMsByAccount = new Map<string, number>();
  private lastAckPushLatencyMsByAccount = new Map<string, number>();
  private lastLateAckQueueLatencyMsByAccount = new Map<string, number>();
  private lastLateAckPushLatencyMsByAccount = new Map<string, number>();

  // Adaptive ACK telemetry ---------------------------------------------------
  private adaptiveAckRecoveryOkCountByAccount = new Map<string, number>();
  private adaptiveAckTimeoutLogStateByAccount = new Map<
    string,
    { at: number; timeoutMs: number; reason: string }
  >();
  private channelAccountWorkers = new Map<string, ChannelAccountWorkerHandle>();
  private logDedupeState = new Map<string, { at: number; sig: string }>();
  private canonicalAgentId: string | null = null;

  // Health / status counters ------------------------------------------------
  // 内置健康/回归计数（替代独立脚本）
  private startedAt = now();
  private stopped = false;
  private serviceStarted = false;
  private connectEventsByAccount = new Map<string, number>();
  private inboundEventsByAccount = new Map<string, number>();
  private activityEventsByAccount = new Map<string, number>();
  private ackEventsByAccount = new Map<string, number>();

  // Timers / background workers ---------------------------------------------
  private saveTimer: NodeJS.Timeout | null = null;
  private pushTimer: NodeJS.Timeout | null = null;
  private historyShardWorkerTimer: NodeJS.Timeout | null = null;
  private historyShardWorkerRunning = false;
  private readonly inboundQueueLaneScanners = new Map<string, Promise<void>>();
  private lastInboundQueueWakeupAt = 0;
  private inboundQueueWakeCount = 0;
  private inboundQueueTestWakeObservers: Array<() => void> = [];
  private inboundQueueTestDispatchInbound: ((args: unknown) => Promise<unknown>) | null = null;
  private inboundQueueTestDispatchOutboundHistoryFlush:
    | typeof dispatchBncrOutboundHistoryFlush
    | null = null;
  private inboundQueueTestProcessHistoryShardSlot: typeof processBncrHistoryShardSlot | null = null;
  private pushDrainRunningAccounts = new Set<string>();
  private pushDrainRunningSinceByAccount = new Map<string, number>();
  private pushDrainStuckWarnedAtByAccount = new Map<string, number>();
  private pushDrainExceptionRetryCount = 0;
  private lastGatewayContextAt: number | null = null;
  private outboundEnqueueCountByAccount = new Map<string, number>();
  private lastOutboundEnqueueAtByAccount = new Map<string, number>();
  private prePushGuardSkipCountByAccount = new Map<string, number>();
  private lastPrePushGuardSkipAtByAccount = new Map<string, number>();
  private lastPrePushGuardSkipReasonByAccount = new Map<string, string>();
  private deadLetterSinceStartByAccount = new Map<string, number>();
  private messageAckWaiters = new Map<
    // Refactor boundary note (message ACK runtime):
    // These waiters are part of the outbound message-ack lifecycle, not just a utility map.
    // They are coupled to shutdown cleanup, resolveMessageAck, waitForMessageAck, outbox retry
    // decisions, and diagnostics counts. Any future extraction should move lifecycle tests first,
    // then move storage + resolver/wait APIs together rather than partially splitting the map only.
    string,
    {
      promise: Promise<'acked' | 'timeout'>;
      resolve: (result: 'acked' | 'timeout') => void;
      timer: NodeJS.Timeout;
    }
  >();
  private gatewayContext: GatewayRequestHandlerOptions['context'] | null = null;
  private dispatchOutboundHistoryFlush(args: unknown) {
    return (this.inboundQueueTestDispatchOutboundHistoryFlush ?? dispatchBncrOutboundHistoryFlush)(
      args as Parameters<typeof dispatchBncrOutboundHistoryFlush>[0],
    );
  }
  private processHistoryShardSlot(args: unknown) {
    return (this.inboundQueueTestProcessHistoryShardSlot ?? processBncrHistoryShardSlot)(
      args as Parameters<typeof processBncrHistoryShardSlot>[0],
    );
  }

  // Post-ACK work must not inherit the gateway request root. OpenClaw 12.3
  // releases that root as soon as the handler responds, so any later
  // agent/native-queue submission must enter through a detached admitted root.
  private runBackgroundDetached(run: () => Promise<unknown>): Promise<unknown> {
    return runBncrDetachedInboundWork(this.gatewayContext, run, {
      logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    });
  }

  // Test seam only: keeps admission assertions independent from the heavyweight
  // dispatch payload and history shard state machines.
  setPostAckAdmissionTestHooks(hooks: {
    dispatchOutboundHistoryFlush?: typeof dispatchBncrOutboundHistoryFlush;
    processHistoryShardSlot?: typeof processBncrHistoryShardSlot;
    dispatchInbound?: (args: unknown) => Promise<unknown>;
  }) {
    if (hooks.dispatchOutboundHistoryFlush) {
      this.inboundQueueTestDispatchOutboundHistoryFlush = hooks.dispatchOutboundHistoryFlush;
    }
    if (hooks.processHistoryShardSlot) {
      this.inboundQueueTestProcessHistoryShardSlot = hooks.processHistoryShardSlot;
    }
    if (hooks.dispatchInbound) {
      this.inboundQueueTestDispatchInbound = hooks.dispatchInbound;
    }
    return {
      wake: (reason: string) => this.wakeInboundQueueWorker(reason),
      wakeFromHeartbeat: () => this.wakeInboundQueueWorkerFromHeartbeat(),
      wakeCount: () => this.inboundQueueWakeCount,
      laneScanners: () => this.inboundQueueLaneScanners,
      workerLanes: () => new Set(this.inboundQueueLaneScanners.keys()),
      tick: () => this.triggerInboundQueueMainScanForTest(),
      waitForCompletion: () => this.waitForInboundQueueCompletionForTest(),
      enqueue: (args: Record<string, unknown>) =>
        this.buildInboundSurfaceRuntime().enqueuePersistentInbound?.(args as never) ?? {
          ok: false,
          error: 'enqueue unavailable',
        },
    };
  }

  // File transfer runtime ----------------------------------------------------
  // 文件互传状态（V1：尽力而为，重连不续传）
  private fileSendTransfers = new Map<string, FileSendTransferState>(); // OpenClaw -> Bncr（服务端发起）
  private fileRecvTransfers = new Map<string, FileRecvTransferState>(); // Bncr -> OpenClaw（客户端发起）
  private fileAckWaiters = new Map<
    string,
    {
      promise: Promise<Record<string, unknown>>;
      resolve: (payload: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private earlyFileAcks = new Map<string, FileAckPayloadState>();

  private readonly clientRpcRuntime = createBncrClientRpcRuntime({
    resolvePushOwnerConnId: (accountId) => this.resolveOutboxPushOwner(accountId)?.connId,
    broadcastToConnIds: (event, payload, connIds) =>
      this.gatewayContext?.broadcastToConnIds(event, payload, connIds),
    commitOutboundOwner: (accountId, connId) =>
      this.bridgeConnectionFacade.commitOutboxPushOwner(accountId, connId),
    markOutboundAckSuccess: (args) => this.connectionState.markOutboundAckSuccess(args),
    recordOutboundFailure: (args) => this.recordOutboundFailure(args),
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
  });

  private readonly bridgeSupportRuntime = createBridgeSupportRuntime({
    isStopped: () => this.stopped,
    hasSaveTimer: () => Boolean(this.saveTimer),
    setSaveTimer: (timer) => {
      this.saveTimer = timer;
    },
    flushState: () => this.flushState(),
    normalizeAccountId,
    getCounterValue: (map, accountId) => map.get(accountId) || 0,
    getRuntimeConfig: () => getOpenClawRuntimeConfig(this.api),
    channelId: CHANNEL_ID,
    readCurrentCanonicalAgentId: () => this.canonicalAgentId,
    resolveAgentRoute: (args) =>
      resolveOpenClawAgentRoute(this.api as OpenClawChannelRuntimeApiHolder, {
        ...args,
        peer: args.peer as unknown,
      }),
    readCachedCanonicalAgentId: () => this.canonicalAgentId,
    writeCachedCanonicalAgentId: (agentId) => {
      this.canonicalAgentId = agentId;
    },
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    logWarn: (scope, message, options) => this.logWarn(scope, message, options),
    readDebugVerbose: () => BNCR_DEBUG_VERBOSE,
    writeDebugVerbose: (value) => {
      BNCR_DEBUG_VERBOSE = value;
    },
  });

  constructor(api: OpenClawPluginApi, runtimePaths: BncrBridgeRuntimePaths = {}) {
    this.api = api;
    configureBncrInboundSessionRuntime(api);
    this.bindRuntimePaths(runtimePaths);
  }

  // Lifecycle / logging / register tracing ---------------------------------
  // Read this block first: it establishes bridge identity, logging, status
  // worker wiring, and register-trace state before the message/runtime flows.

  // Basic bridge identity / binding ----------------------------------------

  bindApi(api: OpenClawPluginApi) {
    this.api = api;
    configureBncrInboundSessionRuntime(api);
  }

  bindRuntimePaths(runtimePaths: BncrBridgeRuntimePaths = {}) {
    if (typeof runtimePaths.pluginRoot === 'string' && runtimePaths.pluginRoot.trim()) {
      this.pluginRoot = runtimePaths.pluginRoot;
    }
    if (typeof runtimePaths.pluginFile === 'string' && runtimePaths.pluginFile.trim()) {
      this.pluginFile = runtimePaths.pluginFile;
    }
  }

  getBridgeId() {
    return this.bridgeId;
  }

  // Logging helpers ---------------------------------------------------------

  private logInfo(scope: string | undefined, message: string, options?: { debugOnly?: boolean }) {
    emitBncrLog('info', scope, message, options, () => this.isDebugEnabled());
  }

  private logWarn(scope: string | undefined, message: string, options?: { debugOnly?: boolean }) {
    emitBncrLog('warn', scope, message, options, () => this.isDebugEnabled());
  }

  private logError(scope: string | undefined, message: string, options?: { debugOnly?: boolean }) {
    emitBncrLog('error', scope, message, options, () => this.isDebugEnabled());
  }

  private logInfoJson(
    scope: string | undefined,
    event: string,
    payload: Record<string, unknown>,
    options?: { debugOnly?: boolean },
  ) {
    this.logInfo(scope, buildBncrDebugJsonMessage(event, payload), options);
  }

  private shouldEmitDedupLog(key: string, sig: string, windowMs = 5 * 60 * 1000) {
    return shouldEmitDedupLogFromRuntime({
      state: this.logDedupeState,
      key,
      sig,
      nowMs: now(),
      windowMs,
    });
  }

  private logInfoDedup(
    scope: string | undefined,
    message: string,
    options: { key: string; sig: string; debugOnly?: boolean; windowMs?: number },
  ) {
    if (!this.shouldEmitDedupLog(options.key, options.sig, options.windowMs)) return;
    this.logInfo(scope, message, { debugOnly: options.debugOnly });
  }

  private logInfoDedupJson(
    scope: string | undefined,
    event: string,
    payload: Record<string, unknown>,
    options: { key: string; sig: string; debugOnly?: boolean; windowMs?: number },
  ) {
    if (!this.shouldEmitDedupLog(options.key, options.sig, options.windowMs)) return;
    this.logInfoJson(scope, event, payload, { debugOnly: options.debugOnly });
  }

  private summarizeTextPreview(raw: string, limit = 8) {
    return summarizeBncrTextPreview(raw, limit);
  }

  private summarizeScope(route: BncrRoute) {
    return formatDisplayScope(route);
  }

  // Inbound / outbound summary logs ----------------------------------------

  private logInboundSummary(params: {
    accountId: string;
    route: BncrRoute;
    msgType: string;
    text: string;
    hasMedia: boolean;
  }) {
    const type = params.msgType;
    const preview = this.summarizeTextPreview(params.text);
    this.logInfo('inbound', [type, this.summarizeScope(params.route), preview].join('|'));
  }

  private logOutboundSummary(entry: OutboxEntry) {
    this.logInfo(
      'outbound',
      summarizeOutboxEntry({
        entry,
        asString,
        formatDisplayScope,
        summarizeTextPreview: (raw, limit) => this.summarizeTextPreview(raw, limit),
      }),
    );
  }

  private buildStatusWorkerRuntime() {
    return this.bridgeStatusWorkerFacade;
  }

  // Status-worker lifecycle -------------------------------------------------

  private clearAllChannelAccountWorkers(reason: string) {
    clearAllBncrStatusWorkers(this.buildStatusWorkerRuntime(), reason);
  }

  // Register trace state bridges -------------------------------------------

  private getRegisterTraceRuntimeState(): RegisterTraceRuntimeState {
    return {
      registerCount: this.registerCount,
      apiGeneration: this.apiGeneration,
      firstRegisterAt: this.firstRegisterAt,
      lastRegisterAt: this.lastRegisterAt,
      lastApiRebindAt: this.lastApiRebindAt,
      pluginSource: this.pluginSource,
      pluginVersion: this.pluginVersion,
      lastApiInstanceId: this.lastApiInstanceId,
      lastRegistryFingerprint: this.lastRegistryFingerprint,
      lastDriftSnapshot: this.lastDriftSnapshot ?? null,
      registerTraceRecent: this.registerTraceRecent,
    };
  }

  private applyRegisterTraceRuntimeState(state: RegisterTraceRuntimeState) {
    this.registerCount = state.registerCount;
    this.apiGeneration = state.apiGeneration;
    this.firstRegisterAt = state.firstRegisterAt;
    this.lastRegisterAt = state.lastRegisterAt;
    this.lastApiRebindAt = state.lastApiRebindAt;
    this.pluginSource = state.pluginSource;
    this.pluginVersion = state.pluginVersion;
    this.lastApiInstanceId = state.lastApiInstanceId;
    this.lastRegistryFingerprint = state.lastRegistryFingerprint;
    this.lastDriftSnapshot = state.lastDriftSnapshot;
    this.registerTraceRecent = state.registerTraceRecent;
  }

  private buildRegisterTraceSummary() {
    return buildRegisterTraceRuntimeSummary({
      state: this.getRegisterTraceRuntimeState(),
      warmupWindowMs: REGISTER_WARMUP_WINDOW_MS,
    });
  }

  // Register observation / lease bookkeeping -------------------------------

  noteRegister(meta: {
    source?: string;
    pluginVersion?: string;
    apiRebound?: boolean;
    apiInstanceId?: string;
    registryFingerprint?: string;
  }) {
    const ts = now();
    // The register path is synchronous on the Gateway event loop. Capture a
    // synthetic stack only when a drift snapshot will actually be retained;
    // the warmup window is pure bounded bookkeeping and never needs it.
    const shouldCaptureStack = Date.now() - this.startedAt > REGISTER_WARMUP_WINDOW_MS;
    const stack = shouldCaptureStack
      ? String(new Error().stack || '')
          .split('\n')
          .slice(2, 7)
          .map((line) => line.trim())
          .filter(Boolean)
          .join(' <- ')
      : '';
    const state = this.getRegisterTraceRuntimeState();
    const { trace, capturedDriftSnapshot } = noteRegisterTraceRuntime({
      state,
      meta,
      ts,
      stack,
      bridgeId: this.bridgeId,
      gatewayPid: this.gatewayPid,
      warmupWindowMs: REGISTER_WARMUP_WINDOW_MS,
      maxTraceEntries: 12,
    });
    this.applyRegisterTraceRuntimeState(state);
    if (capturedDriftSnapshot) this.scheduleSave();

    this.logInfo('debug', `register-trace ${JSON.stringify(trace)}`, { debugOnly: true });
  }

  private createLeaseId() {
    return typeof crypto?.randomUUID === 'function'
      ? `lease_${crypto.randomUUID()}`
      : `lease_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
  }

  private acceptConnection() {
    const ts = now();
    const leaseId = this.createLeaseId();
    const connectionEpoch = ++this.connectionEpoch;
    this.primaryLeaseId = leaseId;
    this.acceptedConnections += 1;
    this.lastConnectAt = ts;
    this.recentConnections.set(leaseId, {
      epoch: connectionEpoch,
      connectedAt: ts,
      lastActivityAt: null,
      isPrimary: true,
    });
    for (const [id, entry] of this.recentConnections.entries()) {
      if (id !== leaseId) entry.isPrimary = false;
    }
    while (this.recentConnections.size > 8) {
      const oldest = this.recentConnections.keys().next().value;
      if (!oldest) break;
      this.recentConnections.delete(oldest);
    }
    return { leaseId, connectionEpoch, acceptedAt: ts };
  }

  private observeLease(
    kind:
      | 'connect'
      | 'inbound'
      | 'activity'
      | 'ack'
      | 'file.init'
      | 'file.chunk'
      | 'file.complete'
      | 'file.abort',
    params: { leaseId?: string; connectionEpoch?: number },
  ) {
    const leaseId = typeof params.leaseId === 'string' ? params.leaseId.trim() : '';
    const connectionEpoch =
      typeof params.connectionEpoch === 'number' ? params.connectionEpoch : undefined;
    const observed = observeLeaseState({
      kind,
      params,
      currentLeaseId: this.primaryLeaseId,
      currentConnectionEpoch: this.connectionEpoch,
      now: now(),
      staleCounters: this.staleCounters,
    });
    if (!observed.stale) return observed;
    this.logWarn(
      'stale',
      `observed kind=${kind} lease=${leaseId || '-'} epoch=${connectionEpoch ?? '-'} currentLease=${this.primaryLeaseId || '-'} currentEpoch=${this.connectionEpoch}`,
      { debugOnly: true },
    );
    return observed;
  }

  private shouldIgnoreStaleEvent(params: {
    kind:
      | 'inbound'
      | 'activity'
      | 'ack'
      | 'file.init'
      | 'file.chunk'
      | 'file.complete'
      | 'file.abort';
    payload: { leaseId?: string; connectionEpoch?: number };
    accountId: string;
    connId: string;
    clientId?: string;
  }) {
    const observed = this.observeLease(params.kind, params.payload);
    if (!observed.stale) return false;
    this.logWarn(
      'stale',
      `ignore kind=${params.kind} accountId=${params.accountId} connId=${params.connId} clientId=${params.clientId || '-'} reason=${observed.reason}`,
      { debugOnly: true },
    );
    return true;
  }

  private matchesTransferOwner(params: {
    ownerConnId?: string;
    ownerClientId?: string;
    connId: string;
    clientId?: string;
  }) {
    return matchesTransferOwnerFromRuntime(params);
  }

  private buildRuntimeSurfaceDiagnostics() {
    return this.bridgeRuntimeSurfaceFacade.buildRuntimeSurfaceDiagnostics();
  }

  private buildBridgeStatusProjectionRuntime() {
    return buildBridgeStatusProjectionRuntime({
      buildAccountQueueCounters: (accountId: string) => this.buildAccountQueueCounters(accountId),
      buildExtendedDiagnostics: (
        accountId: string,
        args?: Parameters<typeof this.buildExtendedDiagnostics>[1],
      ) => this.buildExtendedDiagnostics(accountId, args),
      buildRuntimeFlags: (accountId?: string) => this.buildRuntimeFlags(accountId),
      buildRuntimeStatusInput: (
        accountId: string,
        overrides: Parameters<typeof this.buildRuntimeStatusInput>[1],
      ) => this.buildRuntimeStatusInput(accountId, overrides),
      getAccountRuntimeSnapshot: (
        accountId: string,
        runtimeStatusInput: Parameters<typeof this.getAccountRuntimeSnapshot>[1],
      ) => this.getAccountRuntimeSnapshot(accountId, runtimeStatusInput),
      buildIntegratedDiagnostics: (
        accountId: string,
        runtimeStatusInput: Parameters<typeof this.buildIntegratedDiagnostics>[1],
      ) => this.buildIntegratedDiagnostics(accountId, runtimeStatusInput),
      buildDownlinkHealth: (accountId: string) => this.buildDownlinkHealth(accountId),
      resolveChannelRoot: () => resolveBncrChannelRoot(this.pluginRoot || ''),
    });
  }

  private buildBridgeDrainTriggers() {
    return buildBridgeDrainTriggers({
      flushPushQueueBestEffort: (args) => this.flushPushQueueBestEffort(args),
    });
  }

  private buildBridgeLifecycleMarkers() {
    return buildBridgeLifecycleMarkers({
      markLastActivityAt: () => {
        this.lastActivityAtGlobal = now();
      },
      markLastAckAt: () => {
        this.lastAckAtGlobal = now();
      },
    });
  }

  private buildInboundSurfaceActivityRuntime() {
    return buildInboundSurfaceActivityRuntime({
      markInboundGlobalActivity: () => {
        this.lastInboundAtGlobal = now();
      },
      incrementInboundEvents: (accountId: string) => {
        this.incrementCounter(this.inboundEventsByAccount, accountId);
      },
      setLastInboundByAccount: (accountId: string, at: number) => {
        this.lastInboundByAccount.set(accountId, at);
      },
      markActivity: (accountId: string, at: number) => {
        this.markActivity(accountId, at);
      },
    });
  }

  private buildInboundSurfaceConnectionRuntime() {
    return buildInboundSurfaceConnectionRuntime({
      shouldIgnoreStaleEvent: (args: Parameters<typeof this.shouldIgnoreStaleEvent>[0]) =>
        this.shouldIgnoreStaleEvent(args),
      observeLease: (
        kind: Parameters<typeof this.observeLease>[0],
        payload: Parameters<typeof this.observeLease>[1],
      ) => this.observeLease(kind, payload),
      matchesTransferOwner: (args: Parameters<typeof this.matchesTransferOwner>[0]) =>
        this.matchesTransferOwner(args),
      refreshAcceptedFileTransferLiveState: (
        args: Parameters<typeof this.refreshAcceptedFileTransferLiveState>[0],
      ) => this.refreshAcceptedFileTransferLiveState(args),
      refreshLiveConnectionState: (args: Parameters<typeof this.refreshLiveConnectionState>[0]) =>
        this.refreshLiveConnectionState(args),
      isOnline: (accountId: string) => this.isOnline(accountId),
      hasRecentInboundReachability: (accountId: string) =>
        this.hasRecentInboundReachability(accountId),
      getActiveConnectionKey: (accountId: string) =>
        this.activeConnectionByAccount.get(accountId) || null,
      buildActiveConnectionDebugList: (accountId: string) =>
        this.buildActiveConnectionDebugList(accountId),
    });
  }

  private buildChannelSendTargetRuntime() {
    return buildChannelSendTargetRuntime({
      resolveVerifiedTarget: (to: string, accountId: string, preferredAgentId?: string) =>
        this.resolveVerifiedTarget(to, accountId, preferredAgentId),
      rememberSessionRoute: (sessionKey: string, accountId: string, route: BncrRoute) =>
        this.rememberSessionRoute(sessionKey, accountId, route),
      enqueueFromReply: (args: Parameters<BncrBridgeRuntime['enqueueFromReply']>[0]) =>
        this.enqueueFromReply(args),
    });
  }

  private buildExtendedDiagnostics(
    accountId: string,
    options: {
      runtimeStatusInput?: BncrRuntimeStatusInput;
      integratedDiagnostics?: BncrDiagnosticsSummary;
    } = {},
  ): BncrExtendedDiagnostics {
    return this.bridgeExtendedDiagnosticsFacade.buildExtendedDiagnostics(accountId, options);
  }

  isDebugEnabled(): boolean {
    return BNCR_DEBUG_VERBOSE;
  }

  getRuntimeObservation() {
    const activeChannelAccounts = this.channelAccountWorkers.size;
    return {
      serviceRunning: this.serviceStarted,
      channelRunning: activeChannelAccounts > 0,
      activeChannelAccounts,
    };
  }

  startService = async (
    ctx: OpenClawPluginServiceContext,
    debug?: boolean,
    isStartCurrent?: () => boolean,
  ) => {
    const sqliteLifecycle = this.stateStore.beginSqliteLifecycle();
    try {
      const prepared = await prepareBncrStateDirectory(ctx.stateDir);
      if (prepared.copied.length > 0) {
        this.logInfo('state', `migrated legacy state files=${prepared.copied.length}`, {
          debugOnly: true,
        });
      }
      if (!(isStartCurrent?.() ?? true)) {
        await this.stateStore.closeSqliteLifecycle(sqliteLifecycle);
        return false;
      }
      try {
        await pruneInboundStagingFiles(0);
      } catch (error) {
        this.logWarn(
          'file',
          `inbound staging startup cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      const started = await startBncrBridgeService(
        {
          bridgeId: this.bridgeId,
          setStopped: (value) => {
            this.stopped = value;
          },
          setStatePath: (value) => {
            this.statePath = value;
          },
          getRuntimeConfig: () => getOpenClawRuntimeConfig(this.api),
          initializeCanonicalAgentId: (cfg) => this.initializeCanonicalAgentId(cfg),
          logWarn: (scope, message, options) => this.logWarn(scope, message, options),
          loadState: () => this.loadState(),
          cutoverToSqlite: () => this.stateStore.cutoverToSqlite(),
          setDebugFlag: (value) => {
            BNCR_DEBUG_VERBOSE = value;
          },
          refreshDebugFlagFromConfig: (options) => this.refreshDebugFlagFromConfig(options),
          buildIntegratedDiagnostics: (accountId) => this.buildIntegratedDiagnostics(accountId),
          logInfo: (scope, message, options) => this.logInfo(scope, message, options),
          getChannelConfigRoot: (cfg) =>
            (((cfg as BncrChannelConfigRoot | null | undefined)?.channels || null)?.[CHANNEL_ID] as
              | Record<string, unknown>
              | undefined) || {},
          probeSessionResetBridge: probeBncrSessionResetRuntime,
          resumeOutboxDrain: () => {
            if (this.outbox.size === 0 || this.connections.size === 0) return;
            this.schedulePushDrain(0);
          },
          isStartCurrent,
          closeState: async () => {
            await this.stateStore.closeSqliteLifecycle(sqliteLifecycle);
          },
        },
        ctx,
        debug,
      );
      if (!started || this.stopped || !(isStartCurrent?.() ?? true)) {
        await this.stateStore.closeSqliteLifecycle(sqliteLifecycle);
        return false;
      }
      this.startHistoryShardWorker();
      this.startInboundQueueWorker();
      this.serviceStarted = true;
      return true;
    } catch (error) {
      await this.stateStore.closeSqliteLifecycle(sqliteLifecycle).catch(() => {});
      throw error;
    }
  };

  stopService = async () => {
    await stopBncrBridgeService({
      cleanupRuntime: (reason) => this.cleanupRuntimeWaitersAndTimers(reason),
      flushState: () => this.flushState(),
      closeState: async () => {
        await this.stateStore.closeSqliteLifecycle();
      },
      logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    });
  };

  shutdown() {
    shutdownBncrBridgeService({
      cleanupRuntime: (reason) => this.cleanupRuntimeWaitersAndTimers(reason),
      closeState: async () => {
        await this.stateStore.closeSqliteLifecycle();
      },
      logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    });
  }

  private cleanupRuntimeWaitersAndTimers(reason: string) {
    this.serviceStarted = false;
    this.stopHistoryShardWorker(reason);
    this.stopInboundQueueWorker(reason);
    this.clientRpcRuntime.shutdown();
    for (const state of this.fileRecvTransfers.values()) {
      try {
        discardInboundStagingFileSync(state.stagingPath);
      } catch (error) {
        this.logWarn(
          'file',
          `inbound staging cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.fileRecvTransfers.clear();
    cleanupBncrBridgeRuntime(
      {
        bridgeId: this.bridgeId,
        logInfo: (scope, message, options) => this.logInfo(scope, message, options),
        setStopped: (value) => {
          this.stopped = value;
        },
        clearAllChannelAccountWorkers: (cleanupReason) =>
          this.clearAllChannelAccountWorkers(cleanupReason),
        getMessageAckWaiterCount: () => this.messageAckWaiters.size,
        getFileAckWaiterCount: () => this.fileAckWaiters.size,
        getEarlyFileAckCount: () => this.earlyFileAcks.size,
        getOutboxCount: () => this.outbox.size,
        getRunningDrainAccountCount: () => this.pushDrainRunningAccounts.size,
        getChannelAccountWorkerCount: () => this.channelAccountWorkers.size,
        hasSaveTimer: () => Boolean(this.saveTimer),
        hasPushTimer: () => Boolean(this.pushTimer),
        clearSaveTimer: () => {
          if (!this.saveTimer) return;
          clearTimeout(this.saveTimer);
          this.saveTimer = null;
        },
        clearPushTimer: () => {
          if (!this.pushTimer) return;
          clearTimeout(this.pushTimer);
          this.pushTimer = null;
        },
        clearAllMessageAckWaiters: (result) =>
          this.messageAckRuntime.clearAllMessageAckWaiters(result),
        clearAllFileAckWaiters: (cleanupReason) =>
          this.fileAckRuntime.clearAllFileAckWaiters(cleanupReason),
      },
      reason,
    );
  }

  // Persistence / counters / lightweight bookkeeping -----------------------
  // These helpers manage bounded maps, persistence timers, dead-letter summary
  // helpers, and configuration-derived diagnostics flags shared by later flows.

  private scheduleSave() {
    this.bridgeSupportRuntime.scheduleSave();
  }

  private incrementCounter(map: Map<string, number>, accountId: string) {
    this.bridgeSupportRuntime.incrementCounter(map, accountId);
  }

  private getCounter(map: Map<string, number>, accountId: string): number {
    return this.bridgeSupportRuntime.getCounter(map, accountId);
  }

  private buildDeadLetterDiagnostics(accountId: string) {
    return this.deadLetterDiagnosticsHelpers.buildDeadLetterDiagnostics(accountId);
  }

  // Dead-letter / outbox diagnostics helpers -------------------------------

  private logDeadLetterSummary(accountId: string, options?: { force?: boolean; source?: string }) {
    this.deadLetterDiagnosticsHelpers.logDeadLetterSummary(accountId, options);
  }

  private buildOutboxDiagnostics(accountId: string) {
    return this.outboxDiagnosticsHelpers.buildOutboxDiagnostics(accountId);
  }

  private readonly outboxDiagnosticsHelpers = createBncrOutboxDiagnosticsHelpers({
    normalizeAccountId,
    outboxValues: () => this.outbox.values(),
    pendingAllAccounts: () => this.outbox.size,
    resolvePushConnIds: (accountId) => this.resolvePushConnIds(accountId),
  });

  private readonly deadLetterDiagnosticsHelpers = createBncrDeadLetterDiagnosticsHelpers({
    normalizeAccountId,
    getDeadLetterEntries: () => this.deadLetter,
    maxDeadLetterEntries: MAX_DEAD_LETTER_ENTRIES,
    getCounter: (map, accountId) => this.getCounter(map, accountId),
    deadLetterSinceStartByAccount: this.deadLetterSinceStartByAccount,
    getAccountDeadLetterEntries: (accountId) => this.getAccountDeadLetterEntries(accountId),
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    logInfoDedup: (scope, message, options) => this.logInfoDedup(scope, message, options),
  });

  private filterDeadLetterEntries(params: {
    accountId: string;
    reason?: string | null;
    olderThan?: number | null;
  }) {
    return this.deadLetterDiagnosticsHelpers.filterDeadLetterEntries(params);
  }

  // Debug flag / canonical agent resolution --------------------------------

  private async refreshDebugFlagFromConfig(options?: { forceLog?: boolean }) {
    await this.bridgeSupportRuntime.refreshDebugFlagFromConfig(options);
  }

  private async syncDebugFlag() {
    await this.bridgeSupportRuntime.syncDebugFlag();
  }

  private tryResolveBindingAgentId(args: {
    cfg: BncrChannelConfigRoot;
    accountId: string;
    peer?: unknown;
    channelId?: string;
  }): string | null {
    return this.bridgeSupportRuntime.tryResolveBindingAgentId(args);
  }

  private initializeCanonicalAgentId(cfg: BncrChannelConfigRoot) {
    this.bridgeSupportRuntime.initializeCanonicalAgentId(cfg);
  }

  ensureCanonicalAgentId(args: {
    cfg: BncrChannelConfigRoot;
    accountId: string;
    peer?: unknown;
    channelId?: string;
  }): string {
    return this.bridgeSupportRuntime.ensureCanonicalAgentId(args);
  }

  private defaultAdminAgentId(args: {
    cfg: BncrChannelConfigRoot;
    accountId: string;
    peer?: unknown;
    channelId?: string;
  }): string {
    return this.ensureCanonicalAgentId(args);
  }

  private defaultPublicAgentId(args: {
    cfg: BncrChannelConfigRoot;
    fallbackAgentId: string;
  }): string {
    return resolvePublicFallbackAgent(args.cfg, args.fallbackAgentId);
  }

  /**
   * The agent already serving this channel. Canonical resolution guarantees a
   * non-empty id; the host default is the documented last resort for the window
   * before that resolution runs.
   */
  private servingAgentId(): string {
    return this.canonicalAgentId || HOST_DEFAULT_AGENT_ID;
  }

  private countInvalidOutboxSessionKeys(accountId: string): number {
    return countInvalidOutboxSessionKeysFromRuntime({
      accountId,
      outboxEntries: this.outbox.values(),
    });
  }

  private countLegacyAccountResidue(accountId: string): number {
    return countLegacyAccountResidueFromRuntime({
      accountId,
      outboxEntries: this.outbox.values(),
      deadLetterEntries: this.deadLetter,
      sessionRoutes: this.sessionRoutes.values(),
    });
  }

  private buildIntegratedDiagnostics(
    accountId: string,
    runtimeStatusInput?: NonNullable<typeof this.runtimeStatusInputType>,
  ) {
    return this.bridgeDiagnosticsFacade.buildIntegratedDiagnostics(accountId, runtimeStatusInput);
  }

  private buildDownlinkHealth(accountId: string) {
    return this.bridgeDiagnosticsFacade.buildDownlinkHealth(accountId);
  }

  // Persistence facade ------------------------------------------------------
  // These methods keep bridge-owned load/dump call sites readable while the
  // actual bounded-state normalization lives in the transient runtime group.

  private normalizePersistedOutboxEntry(entry: unknown): OutboxEntry | null {
    return normalizePersistedOutboxEntryFromRuntime({
      entry: entry as Parameters<typeof normalizePersistedOutboxEntryFromRuntime>[0]['entry'],
      canonicalAgentId: this.canonicalAgentId || '',
      now,
    });
  }

  private loadPersistedAccountTimestampMap(target: Map<string, number>, persisted: unknown): void {
    this.stateStore.loadPersistedAccountTimestampMap(target, persisted);
  }

  private dumpPersistedAccountTimestampMap(source: Map<string, number>) {
    return this.stateStore.dumpPersistedAccountTimestampMap(source);
  }

  private loadPersistedLastSessionMap(persisted: unknown): void {
    this.stateStore.loadPersistedLastSessionMap(persisted);
  }

  private dumpPersistedLastSessionMap() {
    return this.stateStore.dumpPersistedLastSessionMap();
  }

  private loadPersistedSessionRoutes(persisted: unknown): void {
    this.stateStore.loadPersistedSessionRoutes(persisted);
  }

  private dumpPersistedSessionRoutes() {
    return this.stateStore.dumpPersistedSessionRoutes();
  }

  private backfillAccountActivityFromSessionRoutes(): void {
    this.stateStore.backfillAccountActivityFromSessionRoutes();
  }

  private async loadState() {
    // A hot bridge rebuild must not recover shards whose old serial task is
    // still uploading in this process. Normal process restarts have no active
    // keys and therefore recover every in-flight shard.
    const activeHistoryKeys = readConversationHistorySerialHistoryKeys();
    clearConversationHistorySerialLocks(
      'runtime-restart',
      `${this.bridgeId}:${Date.now()}:${Math.random().toString(16).slice(2, 8)}`,
    );
    const discardedHistoryShards = await this.stateStore.discardHistoryShardsWithoutPayloadVersion(
      BNCR_HISTORY_SHARD_PAYLOAD_VERSION,
      activeHistoryKeys,
    );
    if (discardedHistoryShards > 0) {
      this.logWarn(
        'inbound',
        `history shard incompatible payload discarded|count=${discardedHistoryShards}|requiredVersion=${BNCR_HISTORY_SHARD_PAYLOAD_VERSION}`,
      );
    }
    await this.stateStore.recoverInFlightHistoryShards(activeHistoryKeys, {
      includeForeignOwners: true,
    });
    await this.stateStore.inboundQueue.recoverInFlight();
    await this.stateStore.loadState(activeHistoryKeys);
  }

  private async flushState() {
    await this.stateStore.flushState();
  }

  private startHistoryShardWorker() {
    if (this.historyShardWorkerTimer) {
      clearInterval(this.historyShardWorkerTimer);
      this.historyShardWorkerTimer = null;
    }
    if (this.stopped) return;
    this.historyShardWorkerTimer = setInterval(() => {
      void this.tickHistoryShardWorker();
    }, HISTORY_SHARD_WORKER_INTERVAL_MS);
    this.historyShardWorkerTimer.unref?.();
  }

  private stopHistoryShardWorker(reason: string) {
    if (this.historyShardWorkerTimer) {
      clearInterval(this.historyShardWorkerTimer);
      this.historyShardWorkerTimer = null;
    }
    this.logInfo(
      'history-shard',
      `history-shard worker stopped|bridge=${this.bridgeId}|reason=${reason}`,
      { debugOnly: true },
    );
  }

  private async tickHistoryShardWorker() {
    if (this.historyShardWorkerRunning || this.stopped) return;
    this.historyShardWorkerRunning = true;
    try {
      for (let i = 0; i < HISTORY_SHARD_WORKER_BATCH_LIMIT; i += 1) {
        const shard = this.stateStore.historyShardQueue.claimNextHistoryShard();
        if (!shard) break;
        await this.processHistoryShard(shard);
      }
    } catch (error) {
      this.logWarn('inbound', `history shard worker tick failed: ${String(error)}`);
    } finally {
      this.historyShardWorkerRunning = false;
    }
  }

  private startInboundQueueWorker() {
    this.wakeInboundQueueWorker('start');
  }

  private requestInboundQueueScan(reason: string): void {
    const wakeupAt = now();
    this.lastInboundQueueWakeupAt = wakeupAt;
    this.logInfo('inbound-queue', `wake|reason=${reason}|at=${wakeupAt}`, { debugOnly: true });
    this.inboundQueueWakeCount += 1;
    const scanOwner = `${this.bridgeId}:${wakeupAt}:${Math.random().toString(16).slice(2, 8)}:scan`;
    this.performInboundQueueMainScan(scanOwner);
  }

  private wakeInboundQueueWorker(reason: string) {
    if (this.stopped) return;
    this.requestInboundQueueScan(reason);
  }

  private wakeInboundQueueWorkerFromHeartbeat() {
    if (this.stopped) return;
    if (now() - this.lastInboundQueueWakeupAt < INBOUND_QUEUE_HEARTBEAT_FALLBACK_MS) return;
    this.wakeInboundQueueWorker('heartbeat-fallback');
  }

  private stopInboundQueueWorker(reason: string) {
    this.inboundQueueWakeCount = 0;
    // Active lane scanners delete their own marker in finally. Clearing the map
    // here would allow a duplicate scanner for the same lane during restart.
    this.logInfo(
      'inbound-queue',
      `inbound queue worker stopped|bridge=${this.bridgeId}|reason=${reason}`,
      { debugOnly: true },
    );
  }

  private triggerInboundQueueMainScanForTest(): Promise<void> {
    this.wakeInboundQueueWorker('test-tick');
    // Yield once so the main scan can start lane scanners without waiting for
    // same-lane or other-lane work to finish; the runtime never waits here.
    return new Promise<void>((resolve) => setImmediate(resolve));
  }

  private waitForInboundQueueCompletionForTest(): Promise<void> {
    if (this.inboundQueueLaneScanners.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.inboundQueueTestWakeObservers.push(resolve);
    });
  }

  private notifyInboundQueueTestObservers(): void {
    if (this.inboundQueueLaneScanners.size > 0) return;
    for (const resolve of this.inboundQueueTestWakeObservers.splice(0)) resolve();
  }

  private async dispatchPersistentInbound(args: unknown): Promise<unknown> {
    if (this.inboundQueueTestDispatchInbound) {
      return await this.inboundQueueTestDispatchInbound(args);
    }
    const payload = args as {
      cfg?: BncrChannelConfigRoot;
      parsed?: Parameters<typeof dispatchBncrInbound>[0]['parsed'];
      canonicalAgentId?: string;
      resolvedAgentId?: string;
      shouldDispatch?: boolean;
      shouldAccumulate?: boolean;
      defaultAdminAgentId?: string;
      defaultPublicAgentId?: string;
      queueKey?: string;
      acceptedSessionKey?: string;
      pipelineCommandFallback?: boolean;
      pipelineCommandToAgent?: boolean;
    };
    const cfg = payload.cfg ?? getOpenClawRuntimeConfig(this.api);
    return await dispatchBncrInbound({
      api: this.api,
      channelId: CHANNEL_ID,
      cfg,
      parsed: payload.parsed as Parameters<typeof dispatchBncrInbound>[0]['parsed'],
      canonicalAgentId: payload.canonicalAgentId ?? this.servingAgentId(),
      resolvedAgentId: payload.resolvedAgentId,
      shouldDispatch: payload.shouldDispatch,
      shouldAccumulate: payload.shouldAccumulate,
      sceneRegistry: this.sceneRegistry,
      conversationHistories: this.conversationHistories,
      conversationHistoryVersions: this.conversationHistoryVersions,
      outboundReplayCache: this.outboundReplayCache,
      historyShardQueue: this.stateStore.historyShardQueue,
      defaultAdminAgentId: payload.defaultAdminAgentId ?? this.servingAgentId(),
      defaultPublicAgentId:
        payload.defaultPublicAgentId ??
        this.defaultPublicAgentId({ cfg, fallbackAgentId: this.servingAgentId() }),
      enqueueFallbackAgentTurn: (fallbackArgs) =>
        this.enqueueFallbackAgentTurn({
          queueKey: payload.queueKey,
          accountId: payload.parsed?.accountId,
          sessionKey: (fallbackArgs as { sessionKey?: string } | undefined)?.sessionKey,
          rawPayload: payload,
        }),
      acceptedSessionKey: payload.acceptedSessionKey,
      pipelineCommandFallback: payload.pipelineCommandFallback === true,
      pipelineCommandToAgent: payload.pipelineCommandToAgent === true,
      now,
      rememberSessionRoute: (sessionKey, accountId, route) =>
        this.rememberSessionRoute(sessionKey, accountId, route),
      enqueueFromReply: (args) => this.enqueueFromReply(args),
      setInboundActivity: (accountId, at) => {
        this.lastInboundByAccount.set(accountId, at);
        this.markActivity(accountId, at);
      },
      scheduleSave: () => this.scheduleSave(),
    });
  }

  private enqueueFallbackAgentTurn(args: unknown): void {
    const payload = args as {
      queueKey?: string;
      accountId?: string;
      sessionKey?: string;
      rawPayload?: Record<string, unknown>;
    };
    const originalQueueKey = String(payload.queueKey || '').trim();
    const accountId = String(payload.accountId || '').trim();
    if (!originalQueueKey || !accountId) return;
    const fallbackQueueKey = `${originalQueueKey}${FALLBACK_AGENT_QUEUE_SUFFIX}`;
    const laneKey = buildInboundQueueLaneKey({
      accountId,
      sessionKey: payload.sessionKey,
      fallback: fallbackQueueKey,
    });
    const rawPayload: Record<string, unknown> = {
      ...(payload.rawPayload || {}),
      dispatchLaneKey: laneKey,
      pipelineCommandToAgent: false,
      pipelineCommandFallback: true,
    };
    const result = this.stateStore.inboundQueue.enqueue({
      queueKey: fallbackQueueKey,
      accountId,
      dispatchLaneKey: laneKey,
      payloadJson: JSON.stringify(rawPayload),
    });
    if (result?.created) this.wakeInboundQueueWorker('fallback-agent');
  }

  private isRetryableInboundQueueError(error: unknown): boolean {
    const name = error instanceof Error ? error.name : '';
    const message = error instanceof Error ? error.message : String(error);
    return (
      name === 'GatewayDrainingError' ||
      /gateway (?:is )?(?:temporarily )?(?:unavailable|restarting|paused|draining|shutting down)/i.test(
        message,
      )
    );
  }

  private performInboundQueueMainScan(scanOwner: string): void {
    const lanes = this.stateStore.inboundQueue.listRunnableLanes(now(), scanOwner);
    for (const laneKey of lanes) {
      if (this.stopped) break;
      this.startInboundQueueLaneScanner(laneKey, scanOwner);
    }
  }

  private startInboundQueueLaneScanner(laneKey: string, scanOwner: string): void {
    if (this.inboundQueueLaneScanners.has(laneKey)) return;
    const runner = Promise.resolve()
      .then(() => this.runInboundQueueLaneScanner(laneKey, scanOwner))
      .catch((error) => {
        this.logWarn('inbound-queue', `lane scan failed|lane=${laneKey}|error=${String(error)}`);
      })
      .finally(() => {
        if (this.inboundQueueLaneScanners.get(laneKey) === runner) {
          this.inboundQueueLaneScanners.delete(laneKey);
        }
        // A message can arrive after the lane scanner's final empty check but
        // before its activity marker is released. Recheck after release so that
        // wake is picked up by a fresh main scan instead of waiting for heartbeat.
        if (
          !this.stopped &&
          this.stateStore.inboundQueue.hasRunnableLane(laneKey, now(), scanOwner)
        ) {
          this.wakeInboundQueueWorker('lane-released');
        }
        this.notifyInboundQueueTestObservers();
      });
    this.inboundQueueLaneScanners.set(laneKey, runner);
  }

  private async runInboundQueueLaneScanner(laneKey: string, scanOwner: string): Promise<void> {
    const owner = `${scanOwner}:${laneKey}`;
    while (!this.stopped) {
      const row = this.stateStore.inboundQueue.claimNextInLane(laneKey, owner);
      if (!row) {
        if (!this.stateStore.inboundQueue.hasRunnableLane(laneKey, now(), owner)) break;
        continue;
      }
      const claimedLaneKey =
        row.dispatchLaneKey ??
        buildLegacyInboundQueueLaneKey({
          accountId: row.accountId,
          queueKey: row.queueKey,
        });
      this.logInfoJson(
        'inbound-queue',
        'claim',
        {
          id: row.id,
          queueKey: row.queueKey,
          accountId: row.accountId,
          laneKey: claimedLaneKey,
          legacyLane: !row.dispatchLaneKey,
          activeLanes: this.inboundQueueLaneScanners.size,
        },
        { debugOnly: true },
      );
      await this.processInboundQueueRow(row, claimedLaneKey, owner);
    }
  }

  private async processInboundQueueRow(
    row: BncrInboundQueueRow,
    laneKey: string,
    owner: string,
  ): Promise<void> {
    try {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payloadJson);
      } catch (error) {
        this.stateStore.inboundQueue.markFailed(row.id, error, owner);
        return;
      }
      const payloadObject = payload as Record<string, unknown> | null;
      if (payloadObject && typeof payloadObject === 'object') {
        payloadObject.queueKey = row.queueKey;
      }
      this.stateStore.inboundQueue.markProcessing(row.id, owner);
      this.logInfoJson(
        'inbound-queue',
        'dispatch-start',
        {
          id: row.id,
          accountId: row.accountId,
          laneKey,
          owner,
        },
        { debugOnly: true },
      );
      await this.runBackgroundDetached(() => this.dispatchPersistentInbound(payload));
      this.stateStore.inboundQueue.markCompleted(row.id, owner);
      this.logInfoJson(
        'inbound-queue',
        'dispatch-complete',
        {
          id: row.id,
          accountId: row.accountId,
          laneKey,
          owner,
        },
        { debugOnly: true },
      );
    } catch (error) {
      if (this.isRetryableInboundQueueError(error)) {
        this.stateStore.inboundQueue.defer(row.id, INBOUND_QUEUE_BUSY_RETRY_DELAY_MS, error, owner);
      } else {
        const result = this.stateStore.inboundQueue.markFailed(row.id, error, owner);
        this.logWarn(
          'inbound-queue',
          `failed|id=${row.id}|accountId=${row.accountId}|attempts=${result.attempts}|terminal=${result.terminal}|error=${String(error)}`,
        );
      }
    }
  }

  private async processHistoryShard(shard: BncrHistoryShardRow) {
    const cfg = getOpenClawRuntimeConfig(this.api);
    await this.runBackgroundDetached(() =>
      this.processHistoryShardSlot({
        shard,
        historyShardQueue: this.stateStore.historyShardQueue,
        conversationHistories: this.conversationHistories,
        outboundReplayCache: this.outboundReplayCache,
        runDispatch: (payload: BncrHistoryShardDispatchPayload) =>
          runBncrInboundReplyDispatch({
            api: this.api,
            channelId: CHANNEL_ID,
            cfg,
            ...payload,
            setInboundActivity: (accountId, at) => {
              this.lastInboundByAccount.set(accountId, at);
              this.markActivity(accountId, at);
            },
            scheduleSave: () => this.scheduleSave(),
            enqueueFromReply: (args) => this.enqueueFromReply(args),
          }),
      }),
    );
  }

  private resolveMessageAck(messageId: string, result: 'acked' | 'timeout' = 'acked') {
    return this.messageAckRuntime.resolveMessageAck(messageId, result);
  }

  // Connection / reachability / transfer-owner facades ---------------------
  // This section bridges high-level runtime callers into the connection-state
  // and outbox-route models that decide current owner/reachability state.

  // Gateway context bookkeeping --------------------------------------------

  private rememberGatewayContext(context: GatewayRequestHandlerOptions['context']) {
    this.bridgeConnectionFacade.rememberGatewayContext(context);
  }

  // Outbound route/owner facades -------------------------------------------
  // These are the narrow bridge-owned entrypoints that ask the route model for
  // current push ownership and recent inbound reachability facts.

  private resolveOutboxPushOwner(accountId: string): BncrConnection | null {
    return this.bridgeConnectionFacade.resolveOutboxPushOwner(accountId);
  }

  private commitOutboxPushOwner(accountId: string, connId: string): boolean {
    return this.bridgeConnectionFacade.commitOutboxPushOwner(accountId, connId);
  }

  private resolvePushConnIds(accountId: string): Set<string> {
    return this.bridgeConnectionFacade.resolvePushConnIds(accountId);
  }

  private hasRecentInboundReachability(accountId: string): boolean {
    return this.bridgeConnectionFacade.hasRecentInboundReachability(accountId);
  }

  private resolveRecentInboundConnIds(accountId: string): Set<string> {
    return this.bridgeConnectionFacade.resolveRecentInboundConnIds(accountId);
  }

  private isRecentlyReachableConn(accountId: string, connId?: string, clientId?: string): boolean {
    return this.bridgeConnectionFacade.isRecentlyReachableConn(accountId, connId, clientId);
  }

  private isRevalidatedAttemptedConn(entry: OutboxEntry, connId: string): boolean {
    return this.bridgeConnectionFacade.isRevalidatedAttemptedConn(entry, connId);
  }

  private tryAdoptTransferOwner(args: {
    accountId: string;
    transfer: FileSendTransferState | FileRecvTransferState | undefined;
    connId: string;
    clientId?: string;
  }): boolean {
    return this.bridgeConnectionFacade.tryAdoptTransferOwner(args);
  }

  private isRetryableFileTransferError(error: unknown): boolean {
    return this.bridgeConnectionFacade.isRetryableFileTransferError(error);
  }

  // File-transfer outbound flow --------------------------------------------
  // This block prepares media, chooses transfer mode, sends chunk/complete
  // frames, and feeds successful media pushes back into the shared outbox path.

  private handleFileTransferPushFailure(args: { entry: OutboxEntry; error: unknown }) {
    this.outboxPush.handleFileTransferPushFailure(args);
  }

  private handleFileTransferPushGuardFailure(
    args: Parameters<typeof this.outboxPush.handleFileTransferPushGuardFailure>[0],
  ) {
    this.outboxPush.handleFileTransferPushGuardFailure(args);
  }

  // File-transfer outbound entry builders / dedupe -------------------------

  private buildOutboxEntry(params: {
    accountId: string;
    sessionKey: string;
    route: BncrRoute;
    type?: string;
    msg: string;
    kind?: 'tool' | 'block' | 'final';
    replyToId?: string;
    replyTargetPolicy?: OutboundReplyTargetPolicy;
    extra?: Record<string, unknown>;
    transferMode?: 'text' | 'media';
    mediaUrl?: string;
    mediaLocalRoots?: readonly string[];
    asVoice?: boolean;
    audioAsVoice?: boolean;
    downloadMedia?: boolean;
  }): OutboxEntry {
    return buildOutboxEntryFromRuntime({
      createMessageId: () => randomUUID(),
      now,
      normalizeAccountId,
      accountId: params.accountId,
      sessionKey: params.sessionKey,
      route: params.route,
      type: params.type,
      msg: params.msg,
      kind: params.kind,
      replyToId: asString(params.replyToId || '').trim() || undefined,
      replyTargetPolicy: params.replyTargetPolicy,
      extra: params.extra,
      transferMode: params.transferMode,
      mediaUrl: params.mediaUrl,
      mediaLocalRoots: params.mediaLocalRoots,
      asVoice: params.asVoice,
      audioAsVoice: params.audioAsVoice,
      downloadMedia: params.downloadMedia,
    });
  }

  private pruneMediaDedupeCache(sessionKey: string, currentTime = now()) {
    this.mediaDedupeRuntime.pruneMediaDedupeCache(sessionKey, currentTime);
  }

  private rememberRecentMediaSend(params: {
    sessionKey: string;
    mediaUrl: string;
    text: string;
    replyToId: string;
    createdAt?: number;
  }) {
    this.mediaDedupeRuntime.rememberRecentMediaSend(params);
  }

  private HTTP_URL_RE = /^https?:\/\//i;

  private tryBuildMediaDedupeFallback(params: {
    sessionKey: string;
    mediaUrl: string;
    text: string;
    replyToId: string;
    currentTime?: number;
  }): { text: string; reason: 'same-text-sent-checkmark' | 'text-changed-downgrade' } | null {
    // Only deduplicate local file paths - HTTP URLs bypass dedup
    if (this.HTTP_URL_RE.test(params.mediaUrl)) return null;
    return this.mediaDedupeRuntime.tryBuildMediaDedupeFallback(params);
  }

  private buildFileTransferOutboundFrame(params: {
    entry: OutboxEntry;
    msg: Record<string, unknown>;
    media: { fileName?: string; mimeType?: string; path?: string; base64?: string; type?: string };
    mediaUrl: string;
  }) {
    const wantsVoice = params.msg.asVoice === true || params.msg.audioAsVoice === true;
    const rawKind = params.msg.kind ?? (params.msg as Record<string, unknown>).messageKind;
    const messageKind: 'tool' | 'block' | 'final' | undefined =
      rawKind === 'tool' || rawKind === 'block' || rawKind === 'final'
        ? (rawKind as 'tool' | 'block' | 'final')
        : undefined;

    const hasPayload = !!(params.media.base64 || params.media.path);
    this.logInfoJson(
      'outbound',
      'media-frame',
      {
        mid: params.entry.messageId,
        mode: hasPayload ? (params.media.path ? 'chunk' : 'base64') : 'pass-through',
        type: wantsVoice ? 'voice' : asString(params.msg.type || '') || undefined,
        url: params.mediaUrl.split('?')[0],
        ...(params.media.path ? { path: params.media.path } : {}),
        ...(params.media.base64 ? { base64: true } : {}),
      },
      { debugOnly: true },
    );
    // Collect non-control fields from msg for passthrough into message.*
    const MSG_PASSTHROUGH_KEYS = new Set([
      'platform',
      'groupId',
      'userId',
      'mediaUrl',
      'mediaLocalRoots',
      'asVoice',
      'audioAsVoice',
      'downloadMedia',
      'transferMode',
      'path',
      'base64',
      'fileName',
      'kind',
      'replyToId',
    ]);
    const passthroughExtra: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(params.msg)) {
      if (!MSG_PASSTHROUGH_KEYS.has(key) && value !== undefined) {
        passthroughExtra[key] = value;
      }
    }

    return buildBncrMediaOutboundFrame({
      messageId: params.entry.messageId,
      sessionKey: params.entry.sessionKey,
      route: params.entry.route,
      media: {
        mode: params.media.path ? 'chunk' : 'base64',
        mimeType: params.media.mimeType,
        fileName: params.media.fileName,
        base64: params.media.base64,
        path: params.media.path,
      },
      mediaUrl: params.mediaUrl,
      mediaMsg: asString(params.msg.msg ?? ''),
      fileName: resolveOutboundFileName({
        mediaUrl: params.mediaUrl,
        fileName: params.media.fileName,
        mimeType: params.media.mimeType,
      }),
      hintedType: wantsVoice ? 'voice' : asString(params.msg.type || '') || undefined,
      extra: Object.keys(passthroughExtra).length > 0 ? passthroughExtra : undefined,
      kind: messageKind,
      replyToId: normalizeReplyToId(asString(params.msg.replyToId || '')) || undefined,
      now: now(),
    });
  }

  // Outbound enqueue / push / ACK / retry flow -----------------------------
  // This is the core outbound state machine: build entries, enqueue them,
  // push them, observe ACK outcomes, and terminate in retry or dead-letter.

  private async tryPushEntry(entry: OutboxEntry): Promise<boolean> {
    return runBncrOutboxPush({
      entry,
      gatewayContext: this.gatewayContext,
      owner: this.resolveOutboxPushOwner(entry.accountId),
      resolvePushConnIds: (accountId) => this.resolvePushConnIds(accountId),
      resolveRecentInboundConnIds: (accountId) => this.resolveRecentInboundConnIds(accountId),
      hasRecentInboundReachability: (accountId) => this.hasRecentInboundReachability(accountId),
      isRevalidatedAttemptedConn: (connId) => this.isRevalidatedAttemptedConn(entry, connId),
      recordOutboxPrePushFailure: (flowArgs) => this.recordOutboxPrePushFailure(flowArgs),
      logOutboxPushSkip: (flowArgs) => this.logOutboxPushSkip(flowArgs),
      handleFileTransferPushGuardFailure: (flowArgs) =>
        this.handleFileTransferPushGuardFailure(flowArgs),
      handleTextPushFailure: (flowArgs) => this.handleTextPushFailure(flowArgs),
      handleFileTransferPushFailure: (flowArgs) => this.handleFileTransferPushFailure(flowArgs),
      recordOutboundFailure: (args) => this.recordOutboundFailure(args),
      // Unified push deps
      pushEvent: BNCR_PUSH_EVENT,
      gatewayBroadcastToConnIds: (event, payload, connIds) =>
        this.gatewayContext?.broadcastToConnIds(event, payload, connIds),
      recordOutboxPushSuccess: (args) => this.recordOutboxPushSuccess(args),
      logOutboxRouteSelect: (args) => this.logOutboxRouteSelect(args),
      logOutboxPushOkSummary: (mid) => this.logOutboxPushOkSummary(mid),
      logOutboundSummary: (entry) => this.logOutboundSummary(entry),
      logOutboxPushOk: (args) => this.logOutboxPushOk(args),
      transferMediaToBncrClient: (params) => this.transferMediaToBncrClient(params),
      buildFileTransferOutboundFrame: (params) => this.buildFileTransferOutboundFrame(params),
    });
  }

  private handleTextPushFailure(args: { entry: OutboxEntry; error: unknown }) {
    this.outboxPush.handleTextPushFailure(args);
  }

  // Text outbound push runtime bridge --------------------------------------

  // Outbound diagnostics/logging helpers -----------------------------------
  // Keep the compact logging helpers adjacent to the outbound state machine so
  // queue transitions and emitted diagnostics remain easy to correlate.

  private logOutboxPushSkip(args: {
    messageId: string;
    accountId: string;
    kind?: 'file-transfer';
    reason: string;
    recentInboundReachable?: boolean;
    routeReason?: string;
    connIds?: Iterable<string>;
    ownerConnId?: string;
    ownerClientId?: string;
  }) {
    this.outboxPush.logOutboxPushSkip(args);
  }

  private logOutboxRouteSelect(args: {
    messageId: string;
    accountId: string;
    kind?: 'file-transfer';
    routeReason: string;
    connIds: Iterable<string>;
    ownerConnId: string;
    ownerClientId: string;
    recentInboundReachable: boolean;
    event: string;
  }) {
    this.outboxPush.logOutboxRouteSelect(args);
  }

  private logOutboxPushFailure(args: {
    messageId: string;
    accountId: string;
    retryCount: number;
    kind?: 'file-transfer';
    retryable?: boolean;
    lastError?: string;
  }) {
    this.outboxPush.logOutboxPushFailure(args);
  }

  private logOutboxPushOkSummary(messageId: string) {
    this.outboxPush.logOutboxPushOkSummary(messageId);
  }

  private logOutboxPushFailureSummary(messageId: string, lastError?: string) {
    this.outboxPush.logOutboxPushFailureSummary(messageId, lastError);
  }

  private logOutboxAckSummary(
    scope:
      | 'outbox ack ok'
      | 'outbox ack ok late'
      | 'outbox ack retry'
      | 'outbox ack timeout'
      | 'outbox ack fatal',
    args: {
      messageId: string;
      connId?: string;
      clientId?: string;
      err?: string;
      queueMs?: number | null;
      pushMs?: number | null;
      waitMs?: number | null;
    },
  ) {
    this.outboxAckLogs.logOutboxAckSummary(scope, args);
  }

  private logOutboxAckWait(args: {
    entry: OutboxEntry;
    requireAck: boolean;
    ackResult: 'acked' | 'timeout';
    onlineNow: boolean;
    recentInboundReachable: boolean;
    ackTimeoutMs?: number | null;
  }) {
    this.outboxAckLogs.logOutboxAckWait(args);
  }

  private logOutboxAckReroute(args: Parameters<typeof this.outboxAckLogs.logOutboxAckReroute>[0]) {
    this.outboxAckLogs.logOutboxAckReroute(args);
  }

  private prepareAckHandling(args: {
    params: GatewayRequestHandlerOptions['params'];
    respond: GatewayRequestHandlerOptions['respond'];
    client: GatewayRequestHandlerOptions['client'];
    context: GatewayRequestHandlerOptions['context'];
  }): {
    accountId: string;
    connId: string;
    clientId?: string;
    messageId: string;
    entry: OutboxEntry;
    staleObserved: { stale: boolean };
  } | null {
    return this.messageAckRuntime.prepareAckHandling(args);
  }

  // ACK telemetry and queue outcome transitions ----------------------------
  // This section records account-scoped ACK observability and delegates the
  // concrete queue transition to the dedicated ACK outcome runtime.

  private recordAckOkTelemetry(args: {
    accountId: string;
    entry: OutboxEntry;
    telemetryPatch: BncrOutboxAckOkTelemetryPatch;
  }) {
    const { accountId, entry, telemetryPatch } = args;
    const { ackAt, ackQueueLatencyMs, ackPushLatencyMs } = telemetryPatch;
    this.lastAckOkByAccount.set(accountId, ackAt);
    this.lastAckQueueLatencyMsByAccount.set(accountId, ackQueueLatencyMs);
    if (typeof ackPushLatencyMs === 'number') {
      this.lastAckPushLatencyMsByAccount.set(accountId, ackPushLatencyMs);
    }
    if (telemetryPatch.shouldResetAdaptiveAckRecovery) {
      this.adaptiveAckRecoveryOkCountByAccount.set(accountId, 0);
      this.lateAckOkCountByAccount.set(
        accountId,
        this.getCounter(this.lateAckOkCountByAccount, accountId) + 1,
      );
      this.lastLateAckOkByAccount.set(accountId, ackAt);
      this.lastLateAckQueueLatencyMsByAccount.set(accountId, ackQueueLatencyMs);
      if (typeof ackPushLatencyMs === 'number') {
        this.lastLateAckPushLatencyMsByAccount.set(accountId, ackPushLatencyMs);
      }
      entry.awaitingRetryPush = false;
      entry.lastError = undefined;
    } else if (telemetryPatch.shouldIncrementAdaptiveAckRecovery) {
      this.adaptiveAckRecoveryOkCountByAccount.set(
        accountId,
        this.getCounter(this.adaptiveAckRecoveryOkCountByAccount, accountId) + 1,
      );
    }
  }

  private recordAckTimeoutTelemetry(accountId: string) {
    this.lastAckTimeoutByAccount.set(accountId, now());
    this.ackTimeoutCountByAccount.set(
      accountId,
      this.getCounter(this.ackTimeoutCountByAccount, accountId) + 1,
    );
    this.adaptiveAckRecoveryOkCountByAccount.set(accountId, 0);
  }

  private handleAckOk(args: {
    accountId: string;
    messageId: string;
    connId: string;
    clientId?: string;
    stale: boolean;
    entry: OutboxEntry;
  }) {
    this.outboxAckOutcome.handleAckOk(args);
  }

  private handleAckFatal(args: {
    entry: OutboxEntry;
    messageId: string;
    connId: string;
    clientId?: string;
    error: string;
  }) {
    this.outboxAckOutcome.handleAckFatal(args);
  }

  private handleAckRetry(args: {
    entry: OutboxEntry;
    messageId: string;
    connId: string;
    clientId?: string;
    error: string;
  }) {
    this.outboxAckOutcome.handleAckRetry(args);
  }

  private handleAckOutcome(args: {
    params: GatewayRequestHandlerOptions['params'];
    respond: GatewayRequestHandlerOptions['respond'];
    accountId: string;
    connId: string;
    clientId?: string;
    messageId: string;
    entry: OutboxEntry;
    staleObserved: { stale: boolean };
  }) {
    this.messageAckRuntime.handleAckOutcome(args);
  }

  // Inbound acceptance bridge ----------------------------------------------
  // Keep this handoff near ACK/outbound flow because inbound acceptance feeds
  // reply enqueue and dedupe state that later re-enters the same outbox path.

  private async prepareInboundAcceptance(args: {
    parsed: ReturnType<typeof parseBncrInboundParams>;
    canonicalAgentId: string;
  }): Promise<
    | {
        ok: true;
        accountId: string;
        sessionKey: string;
        inboundText: string;
        hasMedia: boolean;
        resolvedAgentId: string;
        shouldDispatch: boolean;
        shouldAccumulate: boolean;
        dispatchBy: string;
      }
    | {
        ok: false;
        status: boolean;
        payload: ReturnType<typeof buildInboundResponsePayload>;
      }
  > {
    const cfg = getOpenClawRuntimeConfig(this.api as OpenClawChannelRuntimeApiHolder);
    const defaultAdminAgentId = this.defaultAdminAgentId({
      cfg,
      accountId: args.parsed.accountId,
      peer: args.parsed.peer,
      channelId: CHANNEL_ID,
    });
    return await prepareBncrInboundAcceptance({
      api: this.api,
      parsed: args.parsed,
      canonicalAgentId: args.canonicalAgentId,
      asString,
      now,
      getRuntimeConfig: (api) => getOpenClawRuntimeConfig(api as OpenClawChannelRuntimeApiHolder),
      resolveAgentRoute: (params) =>
        resolveOpenClawAgentRoute(this.api as OpenClawChannelRuntimeApiHolder, params),
      buildInboundResponsePayload,
      markInboundDedupSeen: (key) => this.markInboundDedupSeen(key),
      sceneRegistry: this.sceneRegistry,
      defaultAdminAgentId,
      defaultPublicAgentId: this.defaultPublicAgentId({
        cfg,
        fallbackAgentId: defaultAdminAgentId,
      }),
    });
  }

  // Live connection refresh after outbound/inbound events ------------------
  // ACK/push/inbound outcomes may refresh or degrade live connection state.
  // Keep these bridge facades near the outbound flow so causal review stays local.

  private refreshLiveConnectionState(args: {
    accountId: string;
    connId: string;
    clientId?: string;
    outboundReady: boolean;
    preferredForOutbound: boolean;
    inboundOnly: boolean;
    context: GatewayRequestHandlerOptions['context'];
  }) {
    this.bridgeConnectionFacade.refreshLiveConnectionState(args);
  }

  private refreshAcceptedFileTransferLiveState(args: {
    accountId: string;
    connId: string;
    clientId?: string;
    context: GatewayRequestHandlerOptions['context'];
  }) {
    this.bridgeConnectionFacade.refreshAcceptedFileTransferLiveState(args);
  }

  private logOutboxPushOk(args: {
    messageId: string;
    accountId: string;
    kind?: 'file-transfer';
    connIds: Iterable<string>;
    ownerConnId: string;
    ownerClientId: string;
    recentInboundReachable: boolean;
    event: string;
  }) {
    this.outboxPush.logOutboxPushOk(args);
  }

  // Outbox mutation / scheduler helpers ------------------------------------

  private recordOutboxPrePushFailure(args: {
    entry: OutboxEntry;
    lastError: string;
    persist?: boolean;
  }) {
    this.bridgeOutboxFacade.recordOutboxPrePushFailure(args);
  }

  private recordPrePushGuardSkip(args: { accountId: string; reason: string }) {
    this.bridgeOutboxFacade.recordPrePushGuardSkip(args);
  }

  private isPrePushGuardDeferral(entry: OutboxEntry) {
    return this.bridgeOutboxFacade.isPrePushGuardDeferral(entry);
  }

  private recordOutboxPushFailure(args: {
    entry: OutboxEntry;
    error: unknown;
    fallbackError: string;
    persist?: boolean;
  }) {
    this.bridgeOutboxFacade.recordOutboxPushFailure(args);
  }

  private recordOutboxPushSuccess(args: {
    entry: OutboxEntry;
    connIds: Iterable<string>;
    ownerConnId?: string;
    ownerClientId?: string;
    clearLastError?: boolean;
  }) {
    this.bridgeOutboxFacade.recordOutboxPushSuccess(args);
    const targetConnId = String(args.ownerConnId || args.entry.lastPushConnId || '').trim();
    if (targetConnId) {
      this.bridgeConnectionFacade.commitOutboxPushOwner(args.entry.accountId, targetConnId);
    }
  }

  private schedulePushDrain(delayMs = 0) {
    this.bridgeDrainFacade.schedulePushDrain(delayMs);
  }

  private flushPushQueueBestEffort(args?: {
    accountId?: string;
    trigger?: string;
    reason?: string;
  }) {
    this.bridgeDrainFacade.flushPushQueueBestEffort(args);
  }

  private isOutboundAckRequired(accountId?: string) {
    return this.bridgeDrainFacade.isOutboundAckRequired(accountId);
  }

  // Runtime group assembly --------------------------------------------------

  // Runtime group assembly --------------------------------------------------
  // Read this block top-to-bottom as the bridge composition root:
  // 1) connection / lease ownership
  // 2) outbound ACK + drain state machine
  // 3) file-transfer lifecycle
  // 4) route / outbox push selection
  // 5) persistence + status projections
  // 6) bridge-owned facades and host surfaces
  //
  // Wiring rule: once a runtime slice grows, prefer grouped dependencies
  // (state / io / policy / helpers) over widening one anonymous callback bag.
  // The bridge owns composition; leaf runtimes should receive focused slices.

  // Phase 1: connection / lease / reachability ------------------------------
  private readonly connectionStateRuntimeGroup = createBncrConnectionStateRuntimeGroup({
    bridgeId: this.bridgeId,
    now,
    asString,
    connectTtlMs: CONNECT_TTL_MS,
    recentInboundSendWindowMs: RECENT_INBOUND_SEND_WINDOW_MS,
    outboundReadyTtlMs: OUTBOUND_READY_TTL_MS,
    preferredOutboundTtlMs: PREFERRED_OUTBOUND_TTL_MS,
    connections: this.connections,
    activeConnectionByAccount: this.activeConnectionByAccount,
    lastInboundByAccount: this.lastInboundByAccount,
    lastActivityByAccount: this.lastActivityByAccount,
    gcTransientState: () => this.gcTransientState(),
    connectionKey: (accountId, clientId) => this.connectionKey(accountId, clientId),
    buildActiveConnectionDebugList: (accountId, options) =>
      this.buildActiveConnectionDebugList(accountId, options),
    rememberGatewayContext: (context) => this.rememberGatewayContext(context),
    markActivity: (accountId, at) => this.markActivity(accountId, at),
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    logInfoDedupJson: (scope, label, payload, options) =>
      this.logInfoDedupJson(scope, label, isPlainObject(payload) ? payload : { payload }, {
        key: options?.key || label,
        sig: options?.sig || JSON.stringify(payload),
        debugOnly: options?.debugOnly,
      }),
  });

  private readonly connectionState = this.connectionStateRuntimeGroup.connectionState;

  // Phase 2: outbound ACK / drain -------------------------------------------
  private readonly ackOutboxRuntimeGroup = createBncrAckOutboxRuntimeGroup({
    bridgeId: this.bridgeId,
    pushEvent: BNCR_PUSH_EVENT,
    now,
    asString,
    backoffMs,
    isPlainObject,
    clampFiniteNumber: (value, fallback, min, max) =>
      clampFiniteNumber(value, fallback, min ?? fallback, max ?? fallback),
    normalizeAccountId,
    formatDisplayScope,
    isFileTransferEntry: (entry) => {
      const msg = isPlainObject(entry.payload)
        ? (entry.payload as Record<string, unknown>).message
        : null;
      return isPlainObject(msg) && (msg as Record<string, unknown>).transferMode === 'media';
    },
    recommendedAckTimeoutMaxMs: RECOMMENDED_ACK_TIMEOUT_MAX_MS,
    adaptiveAckTimeoutEnabled: ADAPTIVE_ACK_TIMEOUT_DEFAULT_ENABLED,
    defaultAckTimeoutMs: PUSH_ACK_TIMEOUT_MS,
    stopped: () => this.stopped,
    outbox: this.outbox,
    deadLetter: () => this.deadLetter,
    connectionsValues: () => this.connections.values(),
    gatewayContextAvailable: () => Boolean(this.gatewayContext),
    messageAckWaiters: this.messageAckWaiters,
    fileAckWaiterCount: () => this.fileAckWaiters.size,
    activeConnectionCount: (accountId) => this.activeConnectionCount(accountId),
    getAccountPendingOutboxEntries: (accountId) => this.getAccountPendingOutboxEntries(accountId),
    pushDrainRunningAccounts: this.pushDrainRunningAccounts,
    pushDrainRunningSinceByAccount: this.pushDrainRunningSinceByAccount,
    pushDrainStuckWarnedAtByAccount: this.pushDrainStuckWarnedAtByAccount,
    isOnline: (accountId) => this.isOnline(accountId),
    hasRecentInboundReachability: (accountId) => this.hasRecentInboundReachability(accountId),
    isOutboundAckRequired: (accountId) => this.isOutboundAckRequired(accountId),
    resolveMessageAckTimeoutMs: (accountId) => this.resolveMessageAckTimeoutMs(accountId),
    waitForMessageAck: (messageId, waitMs) => this.waitForMessageAck(messageId, waitMs),
    resolvePushConnIds: (accountId) => this.resolvePushConnIds(accountId),
    sleepMs: (ms) => this.sleepMs(ms),
    schedulePushDrain: (delayMs) => this.schedulePushDrain(delayMs),
    tryPushEntry: (entry) => this.tryPushEntry(entry),
    handleFileTransferPushFailure: (args) => this.handleFileTransferPushFailure(args),
    handleTextPushFailure: (args) => this.handleTextPushFailure(args),
    isPrePushGuardDeferral: (entry) => this.isPrePushGuardDeferral(entry),
    resolveAccountIdForSession: (sessionKey) =>
      this.targetRuntime.resolveSessionAccountId(sessionKey),
    scheduleSave: () => this.scheduleSave(),
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    logWarn: (scope, message, options) => this.logWarn(scope, message, options),
    logError: (scope, message) => this.logError(scope, message),
    observeLease: (kind, payload) => this.observeLease(kind, payload),
    rememberGatewayContext: (context) => this.rememberGatewayContext(context),
    markSeen: (accountId, connId, clientId) => this.markSeen(accountId, connId, clientId),
    markOutboundCapability: (args) => this.markOutboundCapability(args),
    markOutboundAckSuccess: (args) => this.connectionState.markOutboundAckSuccess(args),
    recordAckOkTelemetry: (args) => this.recordAckOkTelemetry(args),
    deleteOutboxEntry: (messageId) => this.outbox.delete(messageId),
    setOutboxEntry: (messageId, entry) => this.outbox.set(messageId, entry),
    resolveMessageAck: (messageId, result) => this.resolveMessageAck(messageId, result),
    moveToDeadLetter: (entry, reason) => this.moveToDeadLetter(entry, reason),
    markRecentOutboundAcked: (entry) => this.markRecentOutboundAcked(entry),
    recordAckTimeoutTelemetry: (accountId) => this.recordAckTimeoutTelemetry(accountId),
    recordOutboundFailure: (args) => this.recordOutboundFailure(args),
    flushPushQueueBestEffort: (args) => this.flushPushQueueBestEffort(args),
    flushTriggerTimer: OUTBOUND_FLUSH_TRIGGER.TIMER,
    flushReasonScheduledDrain: OUTBOUND_FLUSH_REASON.SCHEDULED_DRAIN,
    outboundFlushTriggerAckOk: OUTBOUND_FLUSH_TRIGGER.ACK_OK,
    outboundFlushReasonMessageAcked: OUTBOUND_FLUSH_REASON.MESSAGE_ACKED,
    pushDrainExceptionRetryLimit: PUSH_DRAIN_EXCEPTION_RETRY_LIMIT,
    pushDrainExceptionRetryDelayMs: PUSH_DRAIN_EXCEPTION_RETRY_DELAY_MS,
    pushDrainStuckWarnMs: PUSH_DRAIN_STUCK_WARN_MS,
    pushDrainIntervalMs: PUSH_DRAIN_INTERVAL_MS,
    pushDrainAccountTimeBudgetMs: PUSH_DRAIN_ACCOUNT_TIME_BUDGET_MS,
    pushDrainAccountBudget: PUSH_DRAIN_ACCOUNT_BUDGET,
    pushAckTimeoutMs: PUSH_ACK_TIMEOUT_MS,
    maxRetry: MAX_RETRY,
    prePushGuardRetryDelayMs: PRE_PUSH_GUARD_RETRY_DELAY_MS,
  });

  private readonly outboxAckLogs = this.ackOutboxRuntimeGroup.outboxAckLogs;
  private readonly outboxAckOutcome = this.ackOutboxRuntimeGroup.outboxAckOutcome;
  private readonly messageAckRuntime = this.ackOutboxRuntimeGroup.messageAckRuntime;
  private readonly outboxDrainAck = this.ackOutboxRuntimeGroup.outboxDrainAck;
  private readonly outboxDrainSchedule = this.ackOutboxRuntimeGroup.outboxDrainSchedule;
  private readonly outboxDrainRuntime = this.ackOutboxRuntimeGroup.outboxDrainRuntime;

  // Phase 3: file transfer --------------------------------------------------
  // Keep file-transfer wiring adjacent to ACK/outbox wiring because chunk
  // waits, waiter cleanup, and outbound delivery all share the same queue
  // lifecycle and shutdown boundaries.

  private readonly fileTransferRuntimeGroup = createBncrFileTransferRuntimeGroup({
    bridgeId: this.bridgeId,
    now,
    asString,
    clampFiniteNumber: (value, fallback, min, max) =>
      clampFiniteNumber(value, fallback, min ?? fallback, max ?? fallback),
    fileAckTimeoutMs: FILE_ACK_TIMEOUT_MS,
    maxEarlyFileAcks: MAX_EARLY_FILE_ACKS,
    fileAckWaiters: this.fileAckWaiters,
    earlyFileAcks: this.earlyFileAcks,
    getFileAckOwnerInfo: (transferId) => this.fileAckOwnerInfo(transferId),
    fileForceChunk: FILE_FORCE_CHUNK,
    fileInlineThreshold: FILE_INLINE_THRESHOLD,
    normalizeAccountId,
    loadOutboundTransferMedia: (args) => this.loadOutboundTransferMedia(args),
    resolveOutboxPushOwner: (accountId) => this.resolveOutboxPushOwner(accountId),
    hasRecentInboundReachability: (accountId) => this.hasRecentInboundReachability(accountId),
    buildTransferRouteDiagnostics: (args) =>
      this.buildTransferRouteDiagnostics(args) as {
        activeConnectionKey: string | null;
        directConnIds: Set<string>;
        recentConnIds: Set<string>;
        accountConnections: Array<{
          connId: string;
          clientId?: string;
          connectedAt: number;
          lastSeenAt: number;
        }>;
      },
    selectTransferConnIds: (args) => new Set(this.selectTransferConnIds(args)),
    broadcastToConnIds: (event, payload, connIds) =>
      this.gatewayContext!.broadcastToConnIds(event, payload, connIds),
    chunkEvent: BNCR_FILE_CHUNK_EVENT,
    completeEvent: BNCR_FILE_COMPLETE_EVENT,
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    logWarn: (scope, message, options) => this.logWarn(scope, message, options),
  });

  private readonly fileAckRuntime = this.fileTransferRuntimeGroup.fileAckRuntime;
  private readonly fileTransferLogs = this.fileTransferRuntimeGroup.fileTransferLogs;
  private readonly fileTransferSetup = this.fileTransferRuntimeGroup.fileTransferSetup;
  private readonly fileTransferSend = this.fileTransferRuntimeGroup.fileTransferSend;

  // Runtime wiring: route selection / push bookkeeping ----------------------

  // Phase 4: route / push selection ----------------------------------------
  private readonly outboxPushRouteRuntimeGroup = createBncrOutboxPushRouteRuntimeGroup({
    bridgeId: this.bridgeId,
    pushEvent: BNCR_PUSH_EVENT,
    now,
    connectTtlMs: CONNECT_TTL_MS,
    finiteNumberOr,
    outboxSize: () => this.outbox.size,
    gatewayBroadcastToConnIds: (event, payload, connIds) =>
      this.gatewayContext!.broadcastToConnIds(event, payload, connIds),
    recordOutboxPushSuccess: (args) => this.recordOutboxPushSuccess(args),
    recordOutboxPushFailure: (args) => this.recordOutboxPushFailure(args),
    recordOutboxPrePushFailure: (args) => this.recordOutboxPrePushFailure(args),
    recordPrePushGuardSkip: (args) => this.recordPrePushGuardSkip(args),
    moveToDeadLetter: (entry, reason) => this.moveToDeadLetter(entry, reason),
    activeConnectionCount: (accountId) => this.activeConnectionCount(accountId),
    connections: this.connections,
    connectionsValues: () => this.connections.values(),
    activeConnectionByAccount: this.activeConnectionByAccount,
    resolveRecentInboundConnIds: (accountId) => this.resolveRecentInboundConnIds(accountId),
    connectionKey: (accountId, clientId) => this.connectionKey(accountId, clientId),
    isRetryableFileTransferError: (value) => this.isRetryableFileTransferError(value),
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    buildActiveConnectionDebugList: (accountId, options) =>
      this.buildActiveConnectionDebugList(accountId, options),
  });

  private readonly outboxPush = this.outboxPushRouteRuntimeGroup.outboxPush;
  private readonly outboxRoute = this.outboxPushRouteRuntimeGroup.outboxRoute;

  // Runtime wiring: persistence / transient cleanup -------------------------
  // Phase 5: persistence / transient state ---------------------------------
  private readonly stateTransientRuntimeGroup = createBncrStateTransientRuntimeGroup({
    bridgeId: this.bridgeId,
    getStatePath: () => this.statePath,
    now,
    asString,
    finiteNumberOr,
    normalizeAccountId,
    normalizeStoredSessionKey,
    parseRouteLike,
    routeKey,
    formatDisplayScope,
    canonicalAgentId: () => this.canonicalAgentId || '',
    normalizePersistedOutboxEntry: (entry) => this.normalizePersistedOutboxEntry(entry),
    maxDeadLetterEntries: MAX_DEAD_LETTER_ENTRIES,
    maxSessionRouteEntries: MAX_SESSION_ROUTE_ENTRIES,
    maxAccountActivityEntries: MAX_ACCOUNT_ACTIVITY_ENTRIES,
    sceneRegistry: this.sceneRegistry,
    conversationHistories: this.conversationHistories,
    conversationHistoryVersions: this.conversationHistoryVersions,
    outboundReplayCache: this.outboundReplayCache,
    outbox: this.outbox,
    getDeadLetter: () => this.deadLetter,
    setDeadLetter: (entries) => {
      this.deadLetter = entries;
    },
    sessionRoutes: this.sessionRoutes,
    routeAliases: this.routeAliases,
    lastSessionByAccount: this.lastSessionByAccount,
    lastActivityByAccount: this.lastActivityByAccount,
    lastInboundByAccount: this.lastInboundByAccount,
    lastOutboundByAccount: this.lastOutboundByAccount,
    getLastDriftSnapshot: () => this.lastDriftSnapshot,
    setLastDriftSnapshot: (value) => {
      this.lastDriftSnapshot = value;
    },
    connectTtlMs: CONNECT_TTL_MS,
    fileTransferKeepMs: FILE_TRANSFER_KEEP_MS,
    fileTransferTerminalKeepMs: FILE_TRANSFER_TERMINAL_KEEP_MS,
    fileTransferAckTtlMs: FILE_TRANSFER_ACK_TTL_MS,
    connections: this.connections,
    activeConnectionByAccount: this.activeConnectionByAccount,
    recentInbound: this.recentInbound,
    fileSendTransfers: this.fileSendTransfers,
    fileRecvTransfers: this.fileRecvTransfers,
    earlyFileAcks: this.earlyFileAcks,
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
  });

  private readonly stateStore = this.stateTransientRuntimeGroup.stateStore;
  private readonly transientStateRuntime = this.stateTransientRuntimeGroup.transientStateRuntime;

  // Runtime wiring: session routing / target / media dedupe -----------------
  // Phase 6: status / target projections -----------------------------------
  private readonly targetStatusRuntimeGroup = createBncrTargetStatusRuntimeGroup({
    api: this.runtimeApi,
    channelId: CHANNEL_ID,
    canonicalAgentId: this.canonicalAgentId,
    getPluginRoot: () => this.pluginRoot,
    startedAt: this.startedAt,
    debugVerbose: BNCR_DEBUG_VERBOSE,
    adaptiveAckTimeoutEnabled: ADAPTIVE_ACK_TIMEOUT_DEFAULT_ENABLED,
    defaultMessageAckTimeoutMs: PUSH_ACK_TIMEOUT_MS,
    fileAckTimeoutMs: FILE_ACK_TIMEOUT_MS,
    maxAckTimeoutMs: RECOMMENDED_ACK_TIMEOUT_MAX_MS,
    now,
    normalizeAccountId,
    sessionRoutes: this.sessionRoutes,
    routeAliases: this.routeAliases,
    lastSessionByAccount: this.lastSessionByAccount,
    markActivity: (accountId, at) => this.markActivity(accountId, at),
    scheduleSave: () => this.scheduleSave(),
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    logWarn: (scope, message, options) => this.logWarn(scope, message, options),
    ensureCanonicalAgentId: (args) => this.ensureCanonicalAgentId(args),
    recentMediaDedupeBySession: this.recentMediaDedupeBySession,
    resolveMessageAckTimeoutMs: (accountId) => this.resolveMessageAckTimeoutMs(accountId),
    isOnline: (accountId) => this.isOnline(accountId),
    outboxValues: () => this.outbox.values(),
    deadLetterEntries: () => this.deadLetter,
    sessionRouteValues: () => this.sessionRoutes.values(),
    countInvalidOutboxSessionKeys: (accountId) => this.countInvalidOutboxSessionKeys(accountId),
    countLegacyAccountResidue: (accountId) => this.countLegacyAccountResidue(accountId),
    connectEventsByAccount: this.connectEventsByAccount,
    inboundEventsByAccount: this.inboundEventsByAccount,
    activityEventsByAccount: this.activityEventsByAccount,
    ackEventsByAccount: this.ackEventsByAccount,
    activeConnectionCount: (accountId) => this.activeConnectionCount(accountId),
    lastActivityByAccount: this.lastActivityByAccount,
    lastInboundByAccount: this.lastInboundByAccount,
    lastOutboundByAccount: this.lastOutboundByAccount,
    buildRuntimeAckObservability: (accountId) => this.buildRuntimeAckObservability(accountId),
    buildRuntimeAckStrategy: (ackObservability) => this.buildRuntimeAckStrategy(ackObservability),
    lastAckOkByAccount: this.lastAckOkByAccount,
    lastAckTimeoutByAccount: this.lastAckTimeoutByAccount,
    getAckTimeoutCount: (accountId) => this.getCounter(this.ackTimeoutCountByAccount, accountId),
    getAccountPendingOutboxEntries: (accountId) => this.getAccountPendingOutboxEntries(accountId),
    getAccountDeadLetterEntries: (accountId) => this.getAccountDeadLetterEntries(accountId),
    connectionsValues: () => this.connections.values(),
    connectTtlMs: CONNECT_TTL_MS,
  });

  private readonly targetRuntime = this.targetStatusRuntimeGroup.targetRuntime;
  private readonly mediaDedupeRuntime = this.targetStatusRuntimeGroup.mediaDedupeRuntime;

  // Runtime wiring: status / diagnostics ------------------------------------
  private readonly statusRuntime = this.targetStatusRuntimeGroup.statusRuntime;
  private declare readonly runtimeStatusInputType?: Parameters<
    typeof this.statusRuntime.buildIntegratedDiagnostics
  >[1];

  // Phase 7: bridge-owned facades ------------------------------------------
  // These facades expose stable replacement points for lifecycle, status,
  // diagnostics, drain, and media behavior without leaking the bridge's full
  // internal state surface into every caller.
  private readonly bridgeStatusFacade = createBncrBridgeStatusFacade({
    statusProjection: buildBncrStatusProjectionRuntime({
      buildRuntimeStatusInput: (accountId, overrides) =>
        this.statusRuntime.buildRuntimeStatusInput(accountId, overrides),
      buildStatusMeta: (accountId) => this.statusRuntime.buildStatusMeta(accountId),
      getAccountRuntimeSnapshot: (accountId, runtimeStatusInput) =>
        this.statusRuntime.getAccountRuntimeSnapshot(accountId, runtimeStatusInput),
      buildStatusHeadline: (accountId) => this.statusRuntime.buildStatusHeadline(accountId),
      getStatusHeadline: (accountId) => this.statusRuntime.getStatusHeadline(accountId),
      getChannelSummary: (defaultAccountId) =>
        this.statusRuntime.getChannelSummary(defaultAccountId),
    }),
    ackDiagnostics: buildBncrAckDiagnosticsRuntime({
      buildRuntimeAckObservability: (accountId) => this.runtimeAckObservabilityBuilder(accountId),
      buildRuntimeAckStrategy: (ackObservability) =>
        buildBncrRuntimeAckStrategy({
          ackObservability,
          defaultAckTimeoutMs: PUSH_ACK_TIMEOUT_MS,
          maxAckTimeoutMs: RECOMMENDED_ACK_TIMEOUT_MAX_MS,
        }),
    }),
  });

  private readonly bridgeDiagnosticsFacade = createBncrBridgeDiagnosticsFacade({
    buildRuntimeFlags: (accountId) => this.statusRuntime.buildRuntimeFlags(accountId),
    buildAccountQueueCounters: (accountId) =>
      this.statusRuntime.buildAccountQueueCounters(accountId),
    buildIntegratedDiagnostics: (accountId, runtimeStatusInput?: BncrRuntimeStatusInput) =>
      this.statusRuntime.buildIntegratedDiagnostics(accountId, runtimeStatusInput),
    buildDownlinkHealth: (accountId) => this.statusRuntime.buildDownlinkHealth(accountId),
  });

  private readonly bridgeRuntimeSurfaceFacade = createBncrBridgeRuntimeSurfaceFacade({
    getApi: () => this.api,
  });

  private readonly bridgeStatusWorkerFacade = createBncrBridgeStatusWorkerFacade({
    workers: this.channelAccountWorkers,
    bridgeId: this.bridgeId,
    isOnline: (accountId) => this.isOnline(accountId),
    hasRecentInboundReachability: (accountId) => this.hasRecentInboundReachability(accountId),
    lastActivityByAccount: this.lastActivityByAccount,
    lastInboundByAccount: this.lastInboundByAccount,
    lastOutboundByAccount: this.lastOutboundByAccount,
    getActiveConnectionKey: (accountId) => this.activeConnectionByAccount.get(accountId) || null,
    connectionsValues: () => this.connections.values(),
    buildStatusMeta: (accountId) => this.buildStatusMeta(accountId),
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    logInfoDedup: (scope, message, options) => this.logInfoDedup(scope, message, options),
  });

  private readonly bridgeExtendedDiagnosticsFacade = createBncrBridgeExtendedDiagnosticsFacade({
    normalizeAccountId,
    buildIntegratedDiagnostics: (accountId, runtimeStatusInput) =>
      this.buildIntegratedDiagnostics(accountId, runtimeStatusInput),
    buildOutboxDiagnostics: (accountId) => this.buildOutboxDiagnostics(accountId),
    buildRuntimeAckObservability: (accountId) => this.buildRuntimeAckObservability(accountId),
    getCounter: (map, accountId) => this.getCounter(map, accountId),
    prePushGuardSkipCountByAccount: this.prePushGuardSkipCountByAccount,
    lastPrePushGuardSkipAtByAccount: this.lastPrePushGuardSkipAtByAccount,
    lastPrePushGuardSkipReasonByAccount: this.lastPrePushGuardSkipReasonByAccount,
    hasGatewayContext: () => Boolean(this.gatewayContext),
    buildRuntimeSurfaceDiagnostics: () => this.buildRuntimeSurfaceDiagnostics(),
    getRegisterState: () => ({
      bridgeId: this.bridgeId,
      gatewayPid: this.gatewayPid,
      pluginVersion: this.pluginVersion,
      pluginSource: this.pluginSource,
      lastApiInstanceId: this.lastApiInstanceId,
      lastRegistryFingerprint: this.lastRegistryFingerprint,
      registerCount: this.registerCount,
      firstRegisterAt: this.firstRegisterAt,
      lastRegisterAt: this.lastRegisterAt,
      lastApiRebindAt: this.lastApiRebindAt,
      apiGeneration: this.apiGeneration,
      registerTraceRecent: this.registerTraceRecent,
      lastDriftSnapshot: this.lastDriftSnapshot ?? null,
    }),
    buildRegisterTraceSummary: () => this.buildRegisterTraceSummary(),
    activeConnectionCount: (accountId) => this.activeConnectionCount(accountId),
    getConnectionState: () => ({
      lastGatewayContextAt: this.lastGatewayContextAt,
      primaryLeaseId: this.primaryLeaseId,
      connectionEpoch: this.connectionEpoch,
      acceptedConnections: this.acceptedConnections,
      lastConnectAt: this.lastConnectAt,
      lastDisconnectAt: this.lastDisconnectAt,
      lastActivityAtGlobal: this.lastActivityAtGlobal,
      lastInboundAtGlobal: this.lastInboundAtGlobal,
      lastAckAtGlobal: this.lastAckAtGlobal,
      recentConnections: this.recentConnections,
    }),
    getOutboundState: () => ({
      outboundEnqueueCountByAccount: this.outboundEnqueueCountByAccount,
      lastOutboundEnqueueAtByAccount: this.lastOutboundEnqueueAtByAccount,
    }),
    buildDeadLetterDiagnostics: (accountId) => this.buildDeadLetterDiagnostics(accountId),
    bridgeVersion: BRIDGE_VERSION,
    staleCounters: this.staleCounters,
    now,
  });

  private readonly bridgeAckFacade = createBncrBridgeAckFacade({
    normalizeAccountId,
    now,
    pushAckTimeoutMs: PUSH_ACK_TIMEOUT_MS,
    adaptiveAckTimeoutDefaultEnabled: ADAPTIVE_ACK_TIMEOUT_DEFAULT_ENABLED,
    adaptiveAckTimeoutLogThrottleMs: ADAPTIVE_ACK_TIMEOUT_LOG_THROTTLE_MS,
    adaptiveAckTimeoutObservationTtlMs: ADAPTIVE_ACK_TIMEOUT_OBSERVATION_TTL_MS,
    adaptiveAckTimeoutRecoveryOkThreshold: ADAPTIVE_ACK_TIMEOUT_RECOVERY_OK_THRESHOLD,
    recommendedAckTimeoutMinMs: RECOMMENDED_ACK_TIMEOUT_MIN_MS,
    recommendedAckTimeoutMaxMs: RECOMMENDED_ACK_TIMEOUT_MAX_MS,
    getCounter: (map, accountId) => this.getCounter(map, accountId),
    ackTimeoutCountByAccount: this.ackTimeoutCountByAccount,
    lateAckOkCountByAccount: this.lateAckOkCountByAccount,
    lastLateAckPushLatencyMsByAccount: this.lastLateAckPushLatencyMsByAccount,
    lastLateAckOkByAccount: this.lastLateAckOkByAccount,
    adaptiveAckRecoveryOkCountByAccount: this.adaptiveAckRecoveryOkCountByAccount,
    adaptiveAckTimeoutLogStateByAccount: this.adaptiveAckTimeoutLogStateByAccount,
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    buildRuntimeAckObservability: (accountId) =>
      this.bridgeStatusFacade.buildRuntimeAckObservability(accountId),
    buildRuntimeAckStrategy: (ackObservability) =>
      this.bridgeStatusFacade.buildRuntimeAckStrategy(ackObservability),
    waitForMessageAck: (messageId, waitMs) =>
      this.messageAckRuntime.waitForMessageAck(messageId, waitMs),
    resolveMessageAck: (messageId, result) =>
      this.messageAckRuntime.resolveMessageAck(messageId, result),
    fileAckKey: (transferId, stage, chunkIndex) =>
      this.fileAckRuntime.fileAckKey(transferId, stage, chunkIndex),
    waitForFileAck: (params) => this.fileAckRuntime.waitForFileAck(params),
    resolveFileAck: (params) => this.fileAckRuntime.resolveFileAck(params),
  });

  private readonly bridgeConnectionFacade = createBncrBridgeConnectionFacade({
    now,
    asString,
    normalizeAccountId,
    connectionState: this.connectionState,
    outboxRoute: this.outboxRoute,
    rememberGatewayContext: (context) => {
      this.gatewayContext = context;
      this.lastGatewayContextAt = now();
    },
    markActivity: (accountId, at) => {
      this.lastActivityByAccount.set(normalizeAccountId(accountId), at ?? now());
    },
  });

  private readonly bridgeOutboxFacade = createBncrBridgeOutboxFacade({
    bridgeId: this.bridgeId,
    normalizeAccountId,
    asString,
    now,
    backoffMs,
    maxRetry: MAX_RETRY,
    maxDeadLetterEntries: MAX_DEAD_LETTER_ENTRIES,
    outbox: this.outbox,
    getDeadLetter: () => this.deadLetter,
    setDeadLetter: (entries) => {
      this.deadLetter = entries;
    },
    incrementCounter: (map, accountId) => this.incrementCounter(map, accountId),
    outboundEnqueueCountByAccount: this.outboundEnqueueCountByAccount,
    lastOutboundEnqueueAtByAccount: this.lastOutboundEnqueueAtByAccount,
    prePushGuardSkipCountByAccount: this.prePushGuardSkipCountByAccount,
    lastPrePushGuardSkipAtByAccount: this.lastPrePushGuardSkipAtByAccount,
    lastPrePushGuardSkipReasonByAccount: this.lastPrePushGuardSkipReasonByAccount,
    deadLetterSinceStartByAccount: this.deadLetterSinceStartByAccount,
    lastOutboundByAccount: this.lastOutboundByAccount,
    outboundReplayCache: this.outboundReplayCache,
    conversationHistories: this.conversationHistories,
    conversationHistoryVersions: this.conversationHistoryVersions,
    resolveOutboundHistoryLimit: (entry) => {
      const platform = entry.route?.platform || '';
      const groupId = entry.route?.groupId || '0';
      const userId = entry.route?.userId || '0';
      const sceneKey = groupId !== '0' ? `${platform}:${groupId}` : `${platform}:${userId}`;
      return resolveBncrHistoryLimit(
        resolveSceneRecord(this.sceneRegistry, sceneKey, this.canonicalAgentId)?.historyLimit,
      );
    },
    resolveOutboundHistoryForce: (entry) => {
      const platform = entry.route?.platform || '';
      const groupId = entry.route?.groupId || '0';
      const userId = entry.route?.userId || '0';
      const sceneKey = groupId !== '0' ? `${platform}:${groupId}` : `${platform}:${userId}`;
      return (
        resolveSceneRecord(this.sceneRegistry, sceneKey, this.canonicalAgentId)?.historyForce !==
        false
      );
    },
    resolveOutboundSender: (entry) => {
      try {
        const account = resolveAccount(getOpenClawRuntimeConfig(this.api), entry.accountId);
        return { sender: account.name, senderId: entry.accountId };
      } catch {
        return { sender: 'OpenClaw', senderId: entry.accountId };
      }
    },
    onConversationHistoryOverflow: (entry, historyVersion) =>
      this.flushConversationHistoryFromOutbound(entry, historyVersion),
    isOutboundAckRequired: (accountId) => this.isOutboundAckRequired(accountId),
    scheduleSave: () => this.scheduleSave(),
    flushPushQueueBestEffort: (args) => this.flushPushQueueBestEffort(args),
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    logError: (scope, message, options) => this.logError(scope, message, options),
    logOutboundSummary: (entry) => this.logOutboundSummary(entry),
    logDeadLetterSummary: (accountId, options) => this.logDeadLetterSummary(accountId, options),
    resolveMessageAck: (messageId, result) =>
      this.messageAckRuntime.resolveMessageAck(messageId, result),
    markActivity: (accountId, at) => this.markActivity(accountId, at),
  });

  private readonly bridgeDrainFacade = createBncrBridgeDrainFacade({
    bridgeId: this.bridgeId,
    asString,
    normalizeAccountId,
    getApi: () => this.api,
    getStopped: () => this.stopped,
    getPushTimer: () => this.pushTimer,
    setPushTimer: (timer) => {
      this.pushTimer = timer;
    },
    getRetryCount: () => this.pushDrainExceptionRetryCount,
    setRetryCount: (count) => {
      this.pushDrainExceptionRetryCount = count;
    },
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    logError: (scope, message) => this.logError(scope, message),
    flushPushQueue: (args) => this.flushPushQueue(args),
    schedulePushDrain: (delayMs = 0) => this.schedulePushDrain(delayMs),
    resolveOutboundAckRequired: (args) => resolveBncrOutboundAckRequired(args),
    retryLimit: PUSH_DRAIN_EXCEPTION_RETRY_LIMIT,
    retryDelayMs: PUSH_DRAIN_EXCEPTION_RETRY_DELAY_MS,
  });

  // Runtime-backed bridge facades ------------------------------------------
  // These methods sit after the runtime groups so the bridge-owned public and
  // semi-public helpers still read as one contiguous facade layer.

  private buildRuntimeFlags(accountId?: string) {
    return this.bridgeDiagnosticsFacade.buildRuntimeFlags(accountId);
  }

  private getAccountPendingOutboxEntries(accountId: string) {
    return this.diagnosticsSelectionHelpers.getAccountPendingOutboxEntries(accountId);
  }

  private getAccountDeadLetterEntries(accountId: string) {
    return this.diagnosticsSelectionHelpers.getAccountDeadLetterEntries(accountId);
  }

  private buildAccountQueueCounters(accountId: string) {
    return this.bridgeDiagnosticsFacade.buildAccountQueueCounters(accountId);
  }

  private buildActiveConnectionDebugList(
    accountId: string,
    options?: { includeOutboundState?: boolean },
  ) {
    return this.diagnosticsSelectionHelpers.buildActiveConnectionDebugList(accountId, options);
  }

  private readonly diagnosticsSelectionHelpers = createBncrDiagnosticsSelectionHelpers({
    normalizeAccountId,
    outboxValues: () => this.outbox.values(),
    getDeadLetterEntries: () => this.deadLetter,
    connectionsValues: () => this.connections.values(),
  });

  // Outbox drain/runtime bridges -------------------------------------------

  private maybeLogOutboxDrainStuck(args: { accountId: string; trigger: string; reason: string }) {
    this.outboxDrainRuntime.maybeLogOutboxDrainStuck(args);
  }

  private async runAccountDrainCycle(args: {
    accountId: string;
    trigger: string;
    reason?: string;
    globalNextDelay: number | null;
  }): Promise<number | null> {
    return await this.outboxDrainRuntime.runAccountDrainCycle(args);
  }

  private async flushPushQueue(args?: {
    accountId?: string;
    trigger?: string;
    reason?: string;
  }): Promise<void> {
    await this.outboxDrainRuntime.flushPushQueue(args);
  }

  private async waitForMessageAck(messageId: string, waitMs: number): Promise<'acked' | 'timeout'> {
    return await this.bridgeAckFacade.waitForMessageAck(messageId, waitMs);
  }

  // Connection-state runtime bridges ---------------------------------------

  private connectionKey(accountId: string, clientId?: string): string {
    const acc = normalizeAccountId(accountId);
    const cid = asString(clientId || '').trim();
    return `${acc}::${cid || 'default'}`;
  }

  private gcTransientState() {
    this.transientStateRuntime.gcTransientState();
  }

  private cleanupFileTransfers() {
    this.transientStateRuntime.cleanupFileTransfers();
  }

  private markSeen(accountId: string, connId: string, clientId?: string) {
    this.connectionState.markSeen(accountId, connId, clientId);
  }

  private markOutboundCapability(args: {
    accountId: string;
    connId: string;
    clientId?: string;
    outboundReady?: boolean;
    preferredForOutbound?: boolean;
    inboundOnly?: boolean;
    at?: number;
  }) {
    this.connectionState.markOutboundCapability(args);
  }

  private recordOutboundFailure(args: {
    accountId: string;
    connIds: Iterable<string>;
    kind: OutboundFailureKind;
  }) {
    // Health accounting owns the decision about whether this event says
    // anything about the connection. Business rejections and pre-push absence
    // are deliberately excluded; capability degradation must follow that same
    // decision instead of reinterpreting the error kind here.
    const recordsConnectionHealth = this.connectionState.recordOutboundFailure(args);
    if (!recordsConnectionHealth) return;
    const reason =
      args.kind === 'ack-timeout'
        ? OUTBOUND_DEGRADE_REASON.ACK_TIMEOUT
        : OUTBOUND_DEGRADE_REASON.PUSH_UNCONFIRMED;
    for (const connId of new Set(args.connIds)) {
      this.connectionState.degradeOutboundCapability({
        accountId: args.accountId,
        connId,
        reason,
      });
    }
  }

  private hasAlternativeLiveConnection(
    accountId: string,
    currentConnId?: string,
    currentClientId?: string,
  ): boolean {
    return this.connectionState.hasAlternativeLiveConnection(
      accountId,
      currentConnId,
      currentClientId,
    );
  }

  private degradeOutboundCapability(args: {
    accountId: string;
    connId?: string;
    clientId?: string;
    reason: string;
    at?: number;
  }) {
    this.connectionState.degradeOutboundCapability(args);
  }

  private isOnline(accountId: string): boolean {
    return this.connectionState.isOnline(accountId);
  }

  private activeConnectionCount(accountId: string): number {
    return this.connectionState.activeConnectionCount(accountId);
  }

  // Session routing / status / public bridge surface -----------------------
  // The tail of the bridge exposes account/session helpers, status facades,
  // queue inspection, reply enqueue, and the final plugin/channel factories.

  // Session routing and dedupe surface -------------------------------------

  private isPrimaryConnection(accountId: string, clientId?: string): boolean {
    const acc = normalizeAccountId(accountId);
    const key = this.connectionKey(acc, clientId);
    const primary = this.activeConnectionByAccount.get(acc);
    if (!primary) return true;
    return primary === key;
  }

  private markInboundDedupSeen(key: string): boolean {
    const t = now();
    const last = this.recentInbound.get(key);
    this.recentInbound.set(key, t);

    // 90s 内重复包直接丢弃
    return typeof last === 'number' && t - last <= 90_000;
  }

  rememberSessionRoute(sessionKey: string, accountId: string, route: BncrRoute) {
    this.targetRuntime.rememberSessionRoute(sessionKey, accountId, route);
  }

  /**
   * Remove every artifact of one pruned chat session.
   *
   * The archived transcript file is handled separately by the host session
   * store; this clears the bridge-owned state so the session stops showing up
   * in routing, history replay, and outbound queues. In-memory maps are cleared
   * first so the debounced flush cannot write the removed rows back.
   */
  private async purgeSceneSessionState(args: {
    sceneKey: string;
    agentId: string;
    sessionKey: string | null;
    /** Rechecked at the destructive boundary so a message can revive the scene. */
    assertCurrent?: () => boolean;
  }): Promise<void> {
    const sceneKey = asString(args.sceneKey).trim();
    if (!sceneKey) return;

    const sessionKeys = new Set<string>();
    const directSessionKey = asString(args.sessionKey).trim();
    if (directSessionKey) sessionKeys.add(directSessionKey);
    // Unowned legacy rows have no agentId, so the canonical session key cannot
    // be rebuilt from the scene alone. Fall back to every remembered route that
    // still points at this chat.
    if (sessionKeys.size === 0) {
      for (const [key, info] of this.sessionRoutes.entries()) {
        if (buildRouteSceneKey(info.route) === sceneKey) sessionKeys.add(key);
      }
    }

    const historyKeys = new Set<string>();
    const bufferKeys = new Set<string>();
    const collectHistoryKey = (accountId: string, route: BncrRoute) => {
      const historyKey = buildBncrConversationHistoryKeyFromRoute({
        accountId,
        platform: route.platform,
        groupId: route.groupId,
        userId: route.userId,
      });
      if (!historyKey) return;
      historyKeys.add(historyKey);
      bufferKeys.add(historyKey);
    };
    for (const sessionKey of sessionKeys) {
      const info = this.sessionRoutes.get(sessionKey);
      if (info) collectHistoryKey(info.accountId, info.route);
    }
    if (historyKeys.size === 0) {
      // No live route survived; recover the bucket from the history/replay maps
      // themselves so a pruned scene does not leave orphaned buckets behind.
      const matchesScene = (key: string) => key === sceneKey || key.endsWith(`:${sceneKey}`);
      for (const key of this.conversationHistories.keys()) {
        if (matchesScene(key)) {
          historyKeys.add(key);
          bufferKeys.add(key);
        }
      }
      for (const key of this.outboundReplayCache.keys()) {
        if (matchesScene(key)) {
          historyKeys.add(key);
          bufferKeys.add(key);
        }
      }
    }

    // Purge persisted artifacts before clearing the live maps. The SQLite write
    // transaction rechecks the scene snapshot, so a message that arrives while
    // the async store is resolving prevents this destructive step. Once the
    // guard passes, the in-memory cleanup below is synchronous and a later
    // message can repopulate only the live session it owns.
    const purged = await this.stateStore.purgeSessionArtifacts({
      historyKeys: Array.from(historyKeys),
      bufferKeys: Array.from(bufferKeys),
      sessionKeys: Array.from(sessionKeys),
      ...(args.assertCurrent ? { guard: args.assertCurrent } : {}),
    });
    if (!purged) return;

    for (const sessionKey of sessionKeys) {
      const info = this.sessionRoutes.get(sessionKey);
      this.sessionRoutes.delete(sessionKey);
      if (info) {
        const aliasKey = routeKey(info.accountId, info.route);
        if (this.routeAliases.get(aliasKey) === info) this.routeAliases.delete(aliasKey);
        const lastSession = this.lastSessionByAccount.get(info.accountId);
        if (lastSession && lastSession.sessionKey === sessionKey) {
          this.lastSessionByAccount.delete(info.accountId);
        }
      }
      this.recentMediaDedupeBySession.delete(sessionKey);
      for (const [messageId, entry] of this.outbox) {
        if (entry.sessionKey === sessionKey) this.outbox.delete(messageId);
      }
      this.deadLetter = this.deadLetter.filter((entry) => entry.sessionKey !== sessionKey);
    }
    for (const key of historyKeys) {
      this.conversationHistories.delete(key);
      this.outboundReplayCache.delete(key);
      this.conversationHistoryVersions.delete(key);
    }
    this.scheduleSave();
  }

  /**
   * Ask the connected Bncr client to drop its own per-scene state.
   *
   * A single `/bncr prune <SceneId>` is parsed by the client from the command
   * text; a batch sweep has no such text, so the host names the scenes and the
   * client deletes the rows it owns. Failure is reported, never rolled back.
   */
  private async clearClientSceneState(args: {
    sceneKeys: string[];
    accountId: string;
  }): Promise<{ ok: boolean; cleared?: number; unsupported?: boolean; error?: string }> {
    const sceneKeys = Array.from(
      new Set(args.sceneKeys.map((key) => asString(key).trim()).filter(Boolean)),
    );
    if (sceneKeys.length === 0) return { ok: true, cleared: 0 };
    const response = await this.callClientRpc('bncr.state.clear', { sceneKeys }, args.accountId);
    const result = unwrapClientRpcResult(response);
    return {
      ok: result.ok !== false,
      ...(typeof result.cleared === 'number' ? { cleared: result.cleared } : {}),
      ...(result.unsupported === true ? { unsupported: true } : {}),
      ...(typeof result.error === 'string' ? { error: result.error } : {}),
    };
  }

  /**
   * Read the client's own per-scene gate state (oc/occ + mode).
   *
   * Cleanup only ever pushes deletions; this is the read side. The scene
   * registry is the host's view of which chats exist, so comparing the two
   * surfaces the client rows whose scene row is gone.
   */
  private async listClientSceneStates(args: {
    accountId: string;
  }): Promise<BncrClientSceneStateList> {
    const response = await this.callClientRpc('bncr.state.list', {}, args.accountId);
    return normalizeClientSceneStateList(unwrapClientRpcResult(response));
  }

  /**
   * Maintenance commands read the store before they judge.
   *
   * Every agent instance keeps its own in-memory scene registry, so a row that
   * another instance wrote after this one started would stay invisible and
   * prune/stale would report "no scene row". Merge the SQLite control state in
   * first; a store failure falls back to the in-memory view.
   */
  private async refreshSceneRegistryFromStore(): Promise<void> {
    await this.stateStore.mergeSceneRegistryFromSqlite();
  }

  resolveRouteBySession(sessionKey: string, accountId: string): BncrRoute | null {
    return this.targetRuntime.resolveRouteBySession(sessionKey, accountId);
  }

  async downloadHistoryMedia(
    args: BncrHistoryMediaDownloadInput,
  ): Promise<BncrHistoryMediaDownload> {
    args.assertCurrent?.();
    const accountId = normalizeAccountId(args.accountId);
    const agentId = asString(args.agentId).trim();
    const sessionKey = asString(args.sessionKey).trim();
    const source = asString(args.source).trim();
    const requestedMediaRef = asString(args.mediaRef).trim();
    if (!agentId) throw new Error('bncr_download_media requires a trusted agent context');
    if (!sessionKey) throw new Error('bncr_download_media requires a trusted session context');
    if (!source) throw new BncrMediaSourceError('SOURCE_REQUIRED', 'media source is required');
    if (args.sourceKind !== 'url' && args.sourceKind !== 'local') {
      throw new BncrMediaSourceError(
        'SOURCE_KIND_INVALID',
        'sourceKind must be either url or local',
      );
    }

    const maxBytes = resolveBncrMediaMaxBytes(this.api, accountId);
    const cfg = getOpenClawRuntimeConfigOrDefault<BncrChannelConfigRoot>(this.api, {});
    const mediaRef = requestedMediaRef || createBncrMediaId();
    const workspaceDir = resolveOpenClawAgentWorkspaceDir(this.api, cfg, agentId);
    let contentType = asString(args.contentType).trim() || undefined;
    let fileName = asString(args.fileName).trim() || undefined;
    let sizeBytes: number | undefined;
    let materialized: { mediaUri: string; localPath: string };

    args.assertCurrent?.();
    if (args.sourceKind === 'url') {
      try {
        await assertFetchableMediaUrl(source);
      } catch (error) {
        throw new BncrMediaSourceError('SOURCE_KIND_INVALID', 'media url is invalid', {
          cause: error,
        });
      }
      let loaded: Awaited<ReturnType<typeof loadInboundRemoteMedia>>;
      try {
        loaded = await loadInboundRemoteMedia(this.api, source, maxBytes);
      } catch (error) {
        throw new BncrMediaSourceError(
          error instanceof Error && /too large/i.test(error.message)
            ? 'SOURCE_TOO_LARGE'
            : 'SOURCE_FETCH_FAILED',
          'media url could not be downloaded',
          { cause: error },
        );
      }
      args.assertCurrent?.();
      contentType = loaded.contentType || contentType;
      fileName = loaded.fileName || fileName;
      sizeBytes = loaded.buffer.byteLength;
      materialized = await materializeBncrMediaBuffer({
        workspaceDir,
        mediaRef,
        buffer: loaded.buffer,
        contentType,
        fileName,
        assertCurrent: args.assertCurrent,
      });
    } else {
      let loaded: { path: string; buffer: Buffer };
      try {
        // BNCR: authorization and the file read share one boundary; the tool
        // may read only its resolved workspace or the host media store.
        loaded = await readBncrAuthorizedMediaFile(source, maxBytes, [workspaceDir]);
      } catch (error) {
        throw new BncrMediaSourceError(
          error instanceof Error && /too large/i.test(error.message)
            ? 'SOURCE_TOO_LARGE'
            : 'SOURCE_NOT_FOUND',
          'media source is not available',
          { cause: error },
        );
      }
      args.assertCurrent?.();
      sizeBytes = loaded.buffer.byteLength;
      fileName = fileName || path.basename(loaded.path);
      materialized = await materializeBncrMediaBuffer({
        workspaceDir,
        mediaRef,
        buffer: loaded.buffer,
        contentType,
        fileName,
        assertCurrent: args.assertCurrent,
      });
    }

    args.assertCurrent?.();
    return {
      ...(requestedMediaRef ? { mediaRef: requestedMediaRef } : {}),
      mediaUri: materialized.mediaUri,
      localPath: materialized.localPath,
      ...(contentType ? { contentType } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(fileName ? { fileName } : {}),
    };
  }

  // 严谨目标解析：
  // 1) 标准 to 仅认 Bncr:<platform>:0:<userId> / Bncr:<platform>:<groupId>:0
  // 2) 仍接受 strict sessionKey 作为内部兼容输入
  // 3) 输入侧额外兼容 Bncr:<platform>:User:<userId> / Bncr:<platform>:Group:<groupId>
  // 4) 其他旧格式直接失败，并输出标准格式提示日志
  resolveVerifiedTarget(
    rawTarget: string,
    accountId: string,
    preferredAgentId?: string,
  ): { sessionKey: string; route: BncrRoute; displayScope: string } {
    return this.targetRuntime.resolveVerifiedTarget(rawTarget, accountId, preferredAgentId);
  }

  private markActivity(accountId: string, at = now()) {
    this.bridgeConnectionFacade.markActivity(accountId, at);
  }

  // File ACK surface helpers ------------------------------------------------

  // File ACK waiter/read-model facade --------------------------------------
  // Keep file ACK keying, waiter wakeup, and transfer owner projection close
  // together because they form one debugging and lifecycle boundary.

  private fileAckOwnerInfo(transferId: string) {
    const st = this.fileSendTransfers.get(transferId);
    return {
      ...(st?.ownerConnId ? { ownerConnId: st.ownerConnId } : {}),
      ...(st?.ownerClientId ? { ownerClientId: st.ownerClientId } : {}),
    };
  }

  private waitForFileAck(params: {
    transferId: string;
    stage: string;
    chunkIndex?: number;
    timeoutMs?: number;
  }) {
    return this.bridgeAckFacade.waitForFileAck(params);
  }

  private resolveFileAck(params: {
    transferId: string;
    stage: string;
    chunkIndex?: number;
    payload: Record<string, unknown>;
    ok: boolean;
  }) {
    return this.bridgeAckFacade.resolveFileAck(params);
  }

  // Structure note (adaptive ACK observability):
  // This log gate stays in the bridge because it reads and throttles account-level adaptive
  // timeout state that is shared with status/telemetry surfaces. If this area changes later,
  // prefer extracting a pure read-model helper rather than another stateful runtime wrapper.
  private maybeLogAdaptiveAckTimeout(args: {
    accountId: string;
    timeoutMs: number;
    reason: string;
    lastLateAckPushLatencyMs: number | null;
    nowMs?: number;
  }) {
    this.bridgeAckFacade.maybeLogAdaptiveAckTimeout(args);
  }

  // Structure note (adaptive ACK decision boundary):
  // Keep the final timeout decision in the bridge. It is the aggregation point for multiple
  // account-scoped telemetry maps plus runtime policy constants, and splitting it further would
  // mostly widen runtime injection without making ownership clearer.
  private resolveMessageAckTimeoutMs(accountId?: string) {
    return this.bridgeAckFacade.resolveMessageAckTimeoutMs(accountId || BNCR_DEFAULT_ACCOUNT_ID);
  }

  // Structure note (runtime ACK snapshot):
  // This method intentionally remains a bridge-owned read-model builder because it projects
  // several runtime maps into one diagnostics/status snapshot. Future cleanup should extract
  // pure snapshot shaping only, not move the underlying state ownership out of the bridge.
  private buildRuntimeAckObservability(accountId: string) {
    return this.bridgeAckFacade.buildRuntimeAckObservability(accountId);
  }

  private readonly runtimeAckObservabilityBuilder = createBncrRuntimeAckObservabilityBuilder({
    normalizeAccountId,
    getCounter: (map, accountId) => this.getCounter(map, accountId),
    ackTimeoutCountByAccount: this.ackTimeoutCountByAccount,
    lateAckOkCountByAccount: this.lateAckOkCountByAccount,
    lastLateAckPushLatencyMsByAccount: this.lastLateAckPushLatencyMsByAccount,
    lastLateAckOkByAccount: this.lastLateAckOkByAccount,
    adaptiveAckRecoveryOkCountByAccount: this.adaptiveAckRecoveryOkCountByAccount,
    lastAckOkByAccount: this.lastAckOkByAccount,
    lastAckTimeoutByAccount: this.lastAckTimeoutByAccount,
    lastAckQueueLatencyMsByAccount: this.lastAckQueueLatencyMsByAccount,
    lastAckPushLatencyMsByAccount: this.lastAckPushLatencyMsByAccount,
    lastLateAckQueueLatencyMsByAccount: this.lastLateAckQueueLatencyMsByAccount,
    adaptiveAckTimeoutEnabled: ADAPTIVE_ACK_TIMEOUT_DEFAULT_ENABLED,
    defaultAckTimeoutMs: PUSH_ACK_TIMEOUT_MS,
    resolveMessageAckTimeoutMs: (accountId) => this.resolveMessageAckTimeoutMs(accountId),
    minAckTimeoutMs: RECOMMENDED_ACK_TIMEOUT_MIN_MS,
    maxAckTimeoutMs: RECOMMENDED_ACK_TIMEOUT_MAX_MS,
    lateAckObservationTtlMs: ADAPTIVE_ACK_TIMEOUT_OBSERVATION_TTL_MS,
    recoveryOkThreshold: ADAPTIVE_ACK_TIMEOUT_RECOVERY_OK_THRESHOLD,
    now,
  });

  // Structure note (runtime ACK strategy facade):
  // Keep this facade adjacent to the bridge-owned observability snapshot so status/runtime
  // surfaces continue to read one coherent source of truth.
  private buildRuntimeAckStrategy(ackObservability: BncrAckObservability) {
    return this.bridgeAckFacade.buildRuntimeAckStrategy(ackObservability);
  }

  // Status and diagnostics public read-models ------------------------------
  // These methods are the bridge-owned projection layer consumed by status,
  // diagnostics handlers, and plugin surfaces.

  private buildRuntimeStatusInput(
    accountId: string,
    overrides: Parameters<typeof this.bridgeStatusFacade.buildRuntimeStatusInput>[1] = {},
  ) {
    return this.bridgeStatusFacade.buildRuntimeStatusInput(accountId, overrides);
  }

  // Structure note (status facade):
  // This stays as a thin bridge facade on purpose. The bridge owns which account-scoped state
  // participates in status projection, while statusRuntime owns the formatting/projection logic.
  private buildStatusMeta(accountId: string) {
    return this.bridgeStatusFacade.buildStatusMeta(accountId);
  }

  getAccountRuntimeSnapshot(
    accountId: string,
    runtimeStatusInput = this.buildRuntimeStatusInput(accountId, { running: true }),
  ) {
    return this.bridgeStatusFacade.getAccountRuntimeSnapshot(accountId, runtimeStatusInput);
  }

  // Structure note (status headline facade):
  // Keep headline projection adjacent to buildStatusMeta so status entrypoints remain obvious
  // from the bridge surface instead of being scattered across additional wrapper layers.
  private buildStatusHeadline(accountId: string): string {
    return this.bridgeStatusFacade.buildStatusHeadline(accountId);
  }

  getStatusHeadline(accountId: string): string {
    return this.bridgeStatusFacade.getStatusHeadline(accountId);
  }

  getChannelSummary(defaultAccountId: string) {
    return this.bridgeStatusFacade.getChannelSummary(defaultAccountId);
  }

  // Outbound queue terminal flow -------------------------------------------
  // These methods close the loop between enqueue, due-entry collection,
  // retry exhaustion, and dead-letter settlement.

  private enqueueOutbound(entry: OutboxEntry) {
    this.bridgeOutboxFacade.enqueueOutbound(entry);
  }

  // Structure note (dead-letter terminal sink):
  // This remains bridge-owned because dead-lettering is the terminal transition sink for the
  // outbound state machine: it settles waiters, mutates bounded deadLetter memory, updates
  // counters, schedules persistence, and emits summary logs in one ownership boundary.
  private moveToDeadLetter(entry: OutboxEntry, reason: string) {
    this.bridgeOutboxFacade.moveToDeadLetter(entry, reason);
  }

  collectDue(accountId: string, maxBatch: number): Array<Record<string, unknown>> {
    return this.bridgeOutboxFacade.collectDue({ accountId, maxBatch });
  }

  // File-transfer outbound flow --------------------------------------------
  // This cluster keeps transfer media loading, route diagnostics, bridge-side
  // transfer logs, and orchestrator/runtime facades in one scan path.

  private async loadOutboundTransferMedia(params: {
    accountId: string;
    mediaUrl: string;
    mediaLocalRoots?: readonly string[];
  }): Promise<{
    loaded: OpenClawLoadedMedia;
    size: number;
    mimeType?: string;
    fileName: string;
  }> {
    return await this.bridgeMediaFacade.loadOutboundTransferMedia(params);
  }

  private buildTransferRouteDiagnostics(args: {
    accountId: string;
    recentInboundReachable: boolean;
  }) {
    return this.bridgeMediaFacade.buildTransferRouteDiagnostics(args);
  }

  private selectTransferConnIds(args: {
    directConnIds: Set<string>;
    recentConnIds: Set<string>;
    recentInboundReachable: boolean;
    ownerConnId?: string;
  }) {
    return this.bridgeMediaFacade.selectTransferConnIds(args);
  }

  private logFileChunkDiag(args: {
    accountId: string;
    sessionKey: string;
    mediaUrl: string;
    hasGatewayContext: boolean;
    activeConnectionKey: string | null;
    ownerConnId?: string;
    ownerClientId?: string;
    directConnIds: Iterable<string>;
    recentInboundReachable: boolean;
    recentConnIds: Iterable<string>;
    accountConnections: Array<{
      connId: string;
      clientId?: string;
      connectedAt: number;
      lastSeenAt: number;
    }>;
  }) {
    this.bridgeMediaFacade.logFileChunkDiag(args);
  }

  private logFileTransferStart(args: {
    transferId: string;
    accountId: string;
    sessionKey: string;
    mediaUrl: string;
    fileName: string;
    mimeType?: string;
    fileSize: number;
    chunkSize: number;
    totalChunks: number;
    connIds: ReadonlySet<string>;
    ownerConnId?: string;
    ownerClientId?: string;
  }) {
    this.bridgeMediaFacade.logFileTransferStart(args);
  }

  private logFileTransferChunkSend(args: {
    transferId: string;
    accountId: string;
    chunkIndex: number;
    attempt: number;
    offset: number;
    size: number;
    connIds: ReadonlySet<string>;
  }) {
    this.bridgeMediaFacade.logFileTransferChunkSend(args);
  }

  private logFileTransferChunkAck(args: {
    transferId: string;
    accountId: string;
    chunkIndex: number;
    attempt: number;
  }) {
    this.bridgeMediaFacade.logFileTransferChunkAck(args);
  }

  private logFileTransferChunkAckFail(args: {
    transferId: string;
    accountId: string;
    chunkIndex: number;
    attempt: number;
    error: unknown;
  }) {
    this.bridgeMediaFacade.logFileTransferChunkAckFail(args);
  }

  private logFileTransferCompleteSend(args: {
    transferId: string;
    accountId: string;
    connIds: ReadonlySet<string>;
  }) {
    this.bridgeMediaFacade.logFileTransferCompleteSend(args);
  }

  private logFileTransferCompleteAck(args: {
    transferId: string;
    accountId: string;
    payload: { path: string };
  }) {
    this.bridgeMediaFacade.logFileTransferCompleteAck(args);
  }

  private buildInitialFileSendTransferState(args: {
    transferId: string;
    accountId: string;
    sessionKey: string;
    route: BncrRoute;
    fileName: string;
    mimeType?: string;
    fileSize: number;
    chunkSize: number;
    totalChunks: number;
    fileSha256: string;
    ownerConnId?: string;
    ownerClientId?: string;
  }): FileSendTransferState {
    return this.bridgeMediaFacade.buildInitialFileSendTransferState(args) as FileSendTransferState;
  }

  // Phase 8: media orchestration and host handoff ---------------------------
  private readonly mediaOrchestratorsRuntimeGroup = createBncrMediaOrchestratorsRuntimeGroup({
    now,
    asString,
    fileSendTransfers: this.fileSendTransfers,
    getGatewayContext: () =>
      this.gatewayContext
        ? {
            broadcastToConnIds: (event: string, payload: unknown, connIds: ReadonlySet<string>) =>
              this.gatewayContext!.broadcastToConnIds(event, payload, connIds),
          }
        : null,
    fileInitEvent: BNCR_FILE_INIT_EVENT,
    fileAbortEvent: BNCR_FILE_ABORT_EVENT,
    prepareOutboundTransfer: (args) => this.fileTransferSetup.prepareOutboundTransfer(args),
    sendChunk: (args) => this.fileTransferSend.sendChunk(args),
    sendComplete: (args) => this.fileTransferSend.sendComplete(args),
    waitForFileAck: (args) => this.waitForFileAck(args),
    logFileTransferChunkAck: (args) => this.logFileTransferChunkAck(args),
    logFileTransferChunkAckFail: (args) => this.logFileTransferChunkAckFail(args),
    logFileTransferCompleteAck: (args) => this.logFileTransferCompleteAck(args),
    recordOutboundFailure: (args) => this.recordOutboundFailure(args),
    logInfo: (scope, message, options) => this.logInfo(scope, message, options),
    logEnqueueFromReply: (args) => this.logEnqueueFromReply(args),
    enqueueOutbound: (entry) => this.enqueueOutbound(entry),
    buildOutboxEntry: (args) => this.buildOutboxEntry(args),
    rememberRecentMediaSend: (args) => this.rememberRecentMediaSend(args),
    tryBuildMediaDedupeFallback: (args) => this.tryBuildMediaDedupeFallback(args),
  });

  private readonly fileTransferOrchestrator =
    this.mediaOrchestratorsRuntimeGroup.fileTransferOrchestrator;

  // Structure note (bridge-local wait primitive):
  // Keep this tiny sleep helper near the file-transfer orchestrator facade so
  // transfer retry/wait flows remain easy to trace without searching upward.
  private async sleepMs(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, clampFiniteNumber(ms, 0, 0, 120_000)));
  }

  private async waitChunkAck(params: {
    transferId: string;
    chunkIndex: number;
    timeoutMs?: number;
  }): Promise<void> {
    return this.bridgeMediaFacade.waitChunkAck(params);
  }

  private async waitCompleteAck(params: {
    transferId: string;
    timeoutMs?: number;
  }): Promise<{ path: string }> {
    return this.bridgeMediaFacade.waitCompleteAck(params);
  }

  private async transferMediaToBncrClient(params: {
    accountId: string;
    sessionKey: string;
    route: BncrRoute;
    mediaUrl: string;
    mediaLocalRoots?: readonly string[];
  }): Promise<{
    mode: 'base64' | 'chunk';
    mimeType?: string;
    fileName?: string;
    base64?: string;
    path?: string;
  }> {
    return this.bridgeMediaFacade.transferMediaToBncrClient(params);
  }

  public async enqueueFromReply(params: {
    accountId: string;
    sessionKey: string;
    route: BncrRoute;
    payload: ReplyPayloadInput;
    mediaLocalRoots?: readonly string[];
    replyTargetPolicy?: OutboundReplyTargetPolicy;
  }) {
    return this.bridgeMediaFacade.enqueueFromReply(params);
  }

  listRecentOutbound(sessionKey: string, accountId: string) {
    return this.bridgeOutboxFacade.listRecentOutbound(sessionKey, accountId);
  }

  listRecentOutboundByAccount(accountId: string) {
    return this.bridgeOutboxFacade.listRecentOutboundByAccount(accountId);
  }

  private markRecentOutboundAcked(entry: OutboxEntry) {
    this.bridgeOutboxFacade.markRecentOutboundAcked(entry);
  }

  private flushConversationHistoryFromOutbound(entry: OutboxEntry, historyVersion?: number) {
    const cfg = getOpenClawRuntimeConfig(this.api);
    const canonicalAgentId = this.servingAgentId();
    void this.runBackgroundDetached(() =>
      this.dispatchOutboundHistoryFlush({
        api: this.api,
        channelId: CHANNEL_ID,
        cfg,
        entry,
        ...(historyVersion !== undefined ? { historyVersion } : {}),
        canonicalAgentId,
        sceneRegistry: this.sceneRegistry,
        conversationHistories: this.conversationHistories,
        conversationHistoryVersions: this.conversationHistoryVersions,
        outboundReplayCache: this.outboundReplayCache,
        historyShardQueue: this.stateStore.historyShardQueue,
        defaultAdminAgentId: canonicalAgentId,
        defaultPublicAgentId: this.defaultPublicAgentId({ cfg, fallbackAgentId: canonicalAgentId }),
        now,
        rememberSessionRoute: (sessionKey: string, accountId: string, route: BncrRoute) =>
          this.rememberSessionRoute(sessionKey, accountId, route),
        enqueueFromReply: (args: Parameters<BncrBridgeRuntime['enqueueFromReply']>[0]) =>
          this.enqueueFromReply(args),
        setInboundActivity: (accountId: string, at: number) => {
          this.lastInboundByAccount.set(accountId, at);
          this.markActivity(accountId, at);
        },
        scheduleSave: () => this.scheduleSave(),
      }),
    ).catch((err) => {
      this.logWarn('inbound', `outbound history flush failed: ${String(err)}`);
    });
  }

  private logEnqueueFromReply(args: {
    accountId: string;
    sessionKey: string;
    route: BncrRoute;
    payload: NormalizedReplyPayload;
  }) {
    this.bridgeMediaFacade.logEnqueueFromReply(args);
  }

  private readonly replyMediaOrchestrator =
    this.mediaOrchestratorsRuntimeGroup.replyMediaOrchestrator;

  private readonly bridgeMediaFacade = createBncrBridgeMediaFacade({
    getApi: () => this.api,
    resolveOutboundFileName,
    outboxRoute: this.outboxRoute,
    fileTransferOrchestrator: this.fileTransferOrchestrator,
    replyMediaOrchestrator: this.replyMediaOrchestrator,
    logInfoJson: (scope, event, payload, options) =>
      this.logInfoJson(scope, event, payload, options),
    buildEnqueueFromReplyDebugInfo,
    fileTransferLogs: {
      logFileChunkDiag: (args) => this.fileTransferLogs.logFileChunkDiag(args),
      logFileTransferStart: (args) => this.fileTransferLogs.logFileTransferStart(args),
      logFileTransferChunkSend: (args) => this.fileTransferLogs.logFileTransferChunkSend(args),
      logFileTransferChunkAck: (args) => this.fileTransferLogs.logFileTransferChunkAck(args),
      logFileTransferChunkAckFail: (args) =>
        this.fileTransferLogs.logFileTransferChunkAckFail(args),
      logFileTransferCompleteSend: (args) =>
        this.fileTransferLogs.logFileTransferCompleteSend(args),
      logFileTransferCompleteAck: (args) => this.fileTransferLogs.logFileTransferCompleteAck(args),
      buildInitialFileSendTransferState: (args) =>
        this.fileTransferLogs.buildInitialFileSendTransferState(args) as FileSendTransferState,
    },
    normalizeAccountId,
  });

  // Surface runtime assembly -----------------------------------------------
  // The bridge remains the ownership root, but these builders keep the final
  // gateway/inbound/channel send wiring readable by concern instead of as one
  // long inline callback bag.

  // Final host surfaces -----------------------------------------------------
  // These builders sit last on purpose: they consume the already-assembled
  // bridge facades/runtime groups and project the final gateway/inbound/send
  // surfaces that the host calls.

  private buildBridgeSurfaceHandlersRuntime() {
    const statusProjection = this.buildBridgeStatusProjectionRuntime();
    const drainTriggers = this.buildBridgeDrainTriggers();
    const lifecycleMarkers = this.buildBridgeLifecycleMarkers();
    return buildBncrBridgeSurfaceHandlersRuntime({
      bridgeId: this.bridgeId,
      gatewayPid: this.gatewayPid,
      pushEvent: BNCR_PUSH_EVENT,
      bridgeVersion: BRIDGE_VERSION,
      getApi: () => this.api,
      channelId: CHANNEL_ID,
      asString,
      now,
      finiteNonNegativeNumberOrNull,
      syncDebugFlag: () => this.syncDebugFlag(),
      logInfo: (scope, message, options) => this.logInfo(scope, message, options),
      logWarn: (scope, message, options) => this.logWarn(scope, message, options),
      normalizeAccountId,
      pluginRoot: this.pluginRoot || '',
      ...statusProjection,
      isPrimaryConnection: (accountId, clientId) => this.isPrimaryConnection(accountId, clientId),
      acceptConnection: () => this.acceptConnection(),
      refreshLiveConnectionState: (args) => this.refreshLiveConnectionState(args),
      ...drainTriggers,
      wakeInboundQueueWorkerFromHeartbeat: () => this.wakeInboundQueueWorkerFromHeartbeat(),
      shouldIgnoreStaleEvent: (args) => this.shouldIgnoreStaleEvent(args),
      incrementConnectEvents: (accountId) =>
        this.incrementCounter(this.connectEventsByAccount, accountId),
      incrementActivityEvents: (accountId) =>
        this.incrementCounter(this.activityEventsByAccount, accountId),
      incrementAckEvents: (accountId) => this.incrementCounter(this.ackEventsByAccount, accountId),
      ...lifecycleMarkers,
      messageAckWaiterCount: () => this.messageAckWaiters.size,
      fileAckWaiterCount: () => this.fileAckWaiters.size,
      prepareAckHandling: (args) => this.prepareAckHandling(args),
      handleAckOutcome: (args) => this.handleAckOutcome(args),
      fileSendTransfers: this.fileSendTransfers,
      observeLease: (kind, payload) => this.observeLease(kind, payload),
      tryAdoptTransferOwner: (args) => this.tryAdoptTransferOwner(args),
      refreshAcceptedFileTransferLiveState: (args) =>
        this.refreshAcceptedFileTransferLiveState(args),
      resolveFileAck: (args) => this.resolveFileAck(args),
      countInvalidOutboxSessionKeys: (accountId) => this.countInvalidOutboxSessionKeys(accountId),
      countLegacyAccountResidue: (accountId) => this.countLegacyAccountResidue(accountId),
      activeConnectionCount: (accountId) => this.activeConnectionCount(accountId),
      getMessageAckWaiterCount: () => this.messageAckWaiters.size,
      getFileAckWaiterCount: () => this.fileAckWaiters.size,
      filterDeadLetterEntries: (args) => this.filterDeadLetterEntries(args),
      listDeadLetterEntries: () => this.deadLetter.slice(),
      buildDeadLetterDiagnostics: (accountId) => this.buildDeadLetterDiagnostics(accountId),
      replaceDeadLetterEntries: (nextEntries) => {
        this.deadLetter = nextEntries;
      },
      scheduleSave: () => this.scheduleSave(),
      logDeadLetterSummary: (accountId, args) => this.logDeadLetterSummary(accountId, args),
    });
  }

  private buildInboundSurfaceRuntime() {
    const inboundConnectionRuntime = this.buildInboundSurfaceConnectionRuntime();
    const inboundActivityRuntime = this.buildInboundSurfaceActivityRuntime();
    return buildBncrInboundSurfaceRuntime({
      getApi: () => this.api,
      channelId: CHANNEL_ID,
      bridgeId: this.bridgeId,
      pluginRoot: this.pluginRoot || '',
      asString,
      now,
      normalizeAccountId,
      finiteNonNegativeNumberOrNull,
      syncDebugFlag: () => this.syncDebugFlag(),
      ...inboundConnectionRuntime,
      logInfo: (scope, message, options) => this.logInfo(scope, message, options),
      logWarn: (scope, message, options) => this.logWarn(scope, message, options),
      logError: (scope, message, options) => this.logError(scope, message, options),
      buildInboundResponsePayload,
      buildInboundAcceptedLifecycleDebugInfo,
      ...inboundActivityRuntime,
      ensureCanonicalAgentId: (args) => this.ensureCanonicalAgentId(args),
      defaultAdminAgentId: (args) => this.defaultAdminAgentId(args),
      defaultPublicAgentId: (args) => this.defaultPublicAgentId(args),
      sceneRegistry: this.sceneRegistry,
      conversationHistories: this.conversationHistories,
      conversationHistoryVersions: this.conversationHistoryVersions,
      outboundReplayCache: this.outboundReplayCache,
      historyShardQueue: this.stateStore.historyShardQueue,
      prepareInboundAcceptance: (args) => this.prepareInboundAcceptance(args),
      logInboundSummary: (args) => this.logInboundSummary(args),
      flushPushQueueBestEffort: (args) => this.flushPushQueueBestEffort(args),
      enqueuePersistentInbound: (args) => {
        // Runtime wiring is built before startService opens SQLite, so the
        // queue must be checked per request instead of once at construction.
        if (!this.stateStore.isInboundQueueReady()) {
          return { ok: false, unavailable: true, error: 'sqlite inbound queue unavailable' };
        }
        const result = this.stateStore.inboundQueue.enqueue(args);
        if (!result) {
          return { ok: false, unavailable: true, error: 'sqlite inbound queue unavailable' };
        }
        if (result.created) this.wakeInboundQueueWorker('inbound-enqueue');
        return { ok: true, duplicate: result.duplicate };
      },
      rememberSessionRoute: (sessionKey, accountId, route) =>
        this.rememberSessionRoute(sessionKey, accountId, route),
      enqueueFromReply: (args: Parameters<BncrBridgeRuntime['enqueueFromReply']>[0]) =>
        this.enqueueFromReply(args),
      scheduleSave: () => this.scheduleSave(),
      purgeSceneSession: (args) => this.purgeSceneSessionState(args),
      clearClientSceneState: (args) => this.clearClientSceneState(args),
      listClientSceneState: (args) => this.listClientSceneStates(args),
      refreshSceneRegistryFromStore: () => this.refreshSceneRegistryFromStore(),
      buildCanonicalSessionKey: (route: BncrRoute) =>
        buildCanonicalBncrSessionKey(route, this.servingAgentId()),
      fileRecvTransfers: this.fileRecvTransfers,
      resolveInboundFileTransferMaxBytes: (accountId: string) =>
        resolveBncrMediaMaxBytes(this.api, accountId),
    });
  }

  private buildChannelSendRuntime() {
    const targetRuntime = this.buildChannelSendTargetRuntime();
    return buildBncrChannelSendRuntime({
      channelId: CHANNEL_ID,
      asString,
      syncDebugFlag: () => this.syncDebugFlag(),
      logInfo: (scope, message, options) => this.logInfo(scope, message, options),
      ...targetRuntime,
      listOutboxEntries: () => Array.from(this.outbox.values()),
      resolveSceneDownloadMedia: (to: string) => {
        const parts = to.split(':');
        if (parts.length >= 3) {
          const key = `${parts[1]}:${parts[2]}`;
          const sc = resolveSceneRecord(this.sceneRegistry, key, this.canonicalAgentId);
          // Scene boolean wins (including explicit false); else fall to global.
          if (typeof sc?.downloadMedia === 'boolean') return sc.downloadMedia;
          const g = resolveSceneRecord(this.sceneRegistry, '__global__', this.canonicalAgentId);
          if (typeof g?.downloadMedia === 'boolean') return g.downloadMedia;
        }
        return undefined;
      },
    });
  }

  // Gateway / diagnostics surface assembly ---------------------------------
  // These groups bind bridge-owned state and methods into gateway-facing
  // handlers without moving ownership of the underlying runtime maps.

  private readonly bridgeSurfaceHandlersGroup = createBncrBridgeSurfaceHandlersGroup(
    this.buildBridgeSurfaceHandlersRuntime(),
  );

  private readonly connectionHandlers = this.bridgeSurfaceHandlersGroup.connectionHandlers;

  handleConnect = async (ctx: GatewayRequestHandlerOptions) =>
    this.connectionHandlers.handleConnect(ctx);

  handleActivity = async (ctx: GatewayRequestHandlerOptions) =>
    this.connectionHandlers.handleActivity(ctx);

  handleAck = async (ctx: GatewayRequestHandlerOptions) => this.connectionHandlers.handleAck(ctx);

  private readonly diagnosticsHandlers = this.bridgeSurfaceHandlersGroup.diagnosticsHandlers;

  handleDiagnostics = async (ctx: GatewayRequestHandlerOptions) =>
    this.diagnosticsHandlers.handleDiagnostics(ctx);

  handleDeadLetterInspect = async (ctx: GatewayRequestHandlerOptions) =>
    this.diagnosticsHandlers.handleDeadLetterInspect(ctx);

  handleDeadLetterPrune = async (ctx: GatewayRequestHandlerOptions) =>
    this.diagnosticsHandlers.handleDeadLetterPrune(ctx);

  handleRpcResponse = async (ctx: GatewayRequestHandlerOptions) =>
    this.clientRpcRuntime.handleResponse(ctx);

  callClientRpc = async (method: string, args: Record<string, unknown>, accountId: string) =>
    this.clientRpcRuntime.call(method, args, normalizeAccountId(accountId));

  handleFileInit = async (ctx: GatewayRequestHandlerOptions) =>
    this.fileInboundHandlers.handleFileInit(ctx);

  handleFileChunk = async (ctx: GatewayRequestHandlerOptions) =>
    this.fileInboundHandlers.handleFileChunk(ctx);

  handleFileComplete = async (ctx: GatewayRequestHandlerOptions) =>
    this.fileInboundHandlers.handleFileComplete(ctx);

  handleFileAbort = async (ctx: GatewayRequestHandlerOptions) =>
    this.fileInboundHandlers.handleFileAbort(ctx);

  handleFileAck = async (ctx: GatewayRequestHandlerOptions) =>
    this.connectionHandlers.handleFileAck(ctx);

  // Inbound surface assembly ------------------------------------------------
  // This group owns inbound event acceptance, reply bridging, and inbound file
  // transfer surfaces that sit beside gateway ACK/connect handlers.

  private readonly inboundSurfaceHandlersGroup = createBncrInboundSurfaceHandlersGroup(
    this.buildInboundSurfaceRuntime(),
  );

  private readonly fileInboundHandlers = this.inboundSurfaceHandlersGroup.fileInboundHandlers;

  private readonly inboundHandlers = this.inboundSurfaceHandlersGroup.inboundHandlers;

  handleInbound = async (ctx: GatewayRequestHandlerOptions) =>
    this.inboundHandlers.handleInbound(ctx);

  // Status worker lifecycle -------------------------------------------------

  channelStartAccount = async (ctx: BncrStatusWorkerContext) => {
    await startBncrStatusWorker(this.buildStatusWorkerRuntime(), ctx);
  };

  channelStopAccount = async (ctx: Partial<BncrStatusWorkerContext>) => {
    await stopBncrStatusWorker(this.buildStatusWorkerRuntime(), ctx);
  };

  /**
   * Merge host-level outbound fields (forceDocument, gifPlayback, silent)
   * into extra before dispatching to channel-send runtime.
   */
  private mergeHostFields(ctx: BncrChannelSendContext): BncrChannelSendContext {
    if (!ctx.forceDocument && !ctx.gifPlayback && !ctx.silent) {
      return ctx;
    }
    const extra = { ...(typeof ctx.extra === 'object' && ctx.extra !== null ? ctx.extra : {}) };
    if (ctx.forceDocument === true) extra.forceDocument = true;
    if (ctx.gifPlayback === true) extra.gifPlayback = true;
    if (ctx.silent === true) extra.silent = true;
    // Promote host flags into extra so marker params can override them via mergeMarkerAndHostFields
    return { ...ctx, extra, forceDocument: undefined, gifPlayback: undefined, silent: undefined };
  }

  // Channel send surface assembly ------------------------------------------
  private readonly channelSendRuntime = createBncrChannelSendRuntime(
    this.buildChannelSendRuntime(),
  );

  channelSendText = async (ctx: BncrChannelSendContext) =>
    this.channelSendRuntime.channelSendText(this.mergeHostFields(ctx));

  channelSendMedia = async (ctx: BncrChannelSendContext) =>
    this.channelSendRuntime.channelSendMedia(this.mergeHostFields(ctx));

  channelMessageSendText = async (ctx: BncrChannelSendContext) =>
    this.channelSendRuntime.channelMessageSendText(this.mergeHostFields(ctx));

  channelMessageSendMedia = async (ctx: BncrChannelSendContext) =>
    this.channelSendRuntime.channelMessageSendMedia(this.mergeHostFields(ctx));

  channelMessageSendPayload = async (ctx: BncrChannelSendContext) =>
    this.channelSendRuntime.channelMessageSendPayload(this.mergeHostFields(ctx));
}

// Plugin surface export -----------------------------------------------------

export function createBncrBridge(
  api: OpenClawPluginApi,
  runtimePaths: BncrBridgeRuntimePaths = {},
) {
  return new BncrBridgeRuntime(api, runtimePaths);
}

export function createBncrChannelPlugin(getBridge: () => BncrBridgeRuntime) {
  const bridgeGroup = createBncrChannelPluginBridgeGroup({
    channelId: CHANNEL_ID,
    defaultAccountId: BNCR_DEFAULT_ACCOUNT_ID,
    getBridge: () => getBridge() as unknown as BncrChannelPluginBridge,
  });

  return createBncrChannelPluginSurfaceGroup({
    channelId: CHANNEL_ID,
    sceneRegistry: getBridge().getSceneRegistry(),
    getApi: () => getBridge().getApi(),
    // A missing config read API keeps the passthrough at its default (on).
    getConfig: () => getOpenClawRuntimeConfigOrDefault(getBridge().getApi(), {}),
    getMessageSendBridge: bridgeGroup.getMessageSendBridge,
    getOutboundBridge: bridgeGroup.getOutboundBridge,
    getMessagingBridge: bridgeGroup.getMessagingBridge,
    getStatusBridge: bridgeGroup.getStatusBridge,
    getToolActionBridge: bridgeGroup.getToolActionBridge,
    getGatewayBridge: bridgeGroup.getGatewayBridge,
    getBridgeCallBridge: bridgeGroup.getBridgeCallBridge,
    channelMeta: BNCR_CHANNEL_META,
    channelCapabilities: BNCR_CHANNEL_CAPABILITIES,
    gatewayMethods: BNCR_GATEWAY_METHODS,
    configSurface: BNCR_CONFIG_SURFACE,
    setupSurface: BNCR_SETUP_SURFACE,
    extractToolSend: extractOpenClawToolSend,
    openClawJsonResult,
  }).plugin;
}

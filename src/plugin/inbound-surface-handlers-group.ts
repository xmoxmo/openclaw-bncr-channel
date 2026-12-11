import type { GatewayRequestHandlerOptions } from 'openclaw/plugin-sdk/core';
import type { BncrConnection, BncrRoute } from '../core/types.ts';
import type { BncrOutboundReplayCache } from '../messaging/inbound/outbound-replay-cache.ts';
import type { BncrClientSceneStateList } from '../messaging/inbound/stale-scenes-command.ts';
import {
  createBncrFileInboundHandlersComponent,
  createBncrInboundHandlersComponent,
} from './channel-components.ts';
import type {
  buildInboundAcceptedLifecycleDebugInfo,
  buildInboundResponsePayload,
} from './channel-inbound-helpers.ts';
import type { createBncrFileInboundHandlers } from './file-inbound-handlers.ts';
import type { BncrHistoryShardQueue } from './sqlite-state.ts';

export function createBncrInboundSurfaceHandlersGroup(runtime: {
  getApi: Parameters<typeof createBncrFileInboundHandlersComponent>[0]['getApi'];
  channelId: string;
  bridgeId: string;
  pluginRoot: string;
  asString: (value: unknown, fallback?: string) => string;
  now: () => number;
  normalizeAccountId: (value: string) => string;
  finiteNonNegativeNumberOrNull: (value: unknown) => number | null;
  syncDebugFlag: () => Promise<void>;
  shouldIgnoreStaleEvent: (args: {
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
  }) => boolean;
  observeLease: (
    kind:
      | 'connect'
      | 'inbound'
      | 'activity'
      | 'ack'
      | 'file.init'
      | 'file.chunk'
      | 'file.complete'
      | 'file.abort',
    payload: { leaseId?: string; connectionEpoch?: number },
  ) => { stale: boolean };
  matchesTransferOwner: Parameters<typeof createBncrFileInboundHandlers>[0]['matchesTransferOwner'];
  refreshAcceptedFileTransferLiveState: (args: {
    accountId: string;
    connId: string;
    clientId?: string;
    context: GatewayRequestHandlerOptions['context'];
  }) => void;
  buildCanonicalSessionKey: Parameters<
    typeof createBncrFileInboundHandlersComponent
  >[0]['buildCanonicalSessionKey'];
  refreshLiveConnectionState: (args: {
    accountId: string;
    connId: string;
    clientId?: string;
    outboundReady: boolean;
    preferredForOutbound: boolean;
    inboundOnly: boolean;
    context: GatewayRequestHandlerOptions['context'];
  }) => void;
  logInfo: (scope: string, message: string, options?: { debugOnly?: boolean }) => void;
  logWarn: Parameters<typeof createBncrFileInboundHandlers>[0]['logWarn'];
  logError: (scope: string, message: string, options?: { debugOnly?: boolean }) => void;
  buildInboundResponsePayload: typeof buildInboundResponsePayload;
  buildInboundAcceptedLifecycleDebugInfo: typeof buildInboundAcceptedLifecycleDebugInfo;
  isOnline: (accountId: string) => boolean;
  hasRecentInboundReachability: (accountId: string) => boolean;
  getActiveConnectionKey: (accountId: string) => string | null;
  buildActiveConnectionDebugList: (accountId: string) => BncrConnection[];
  markLastInboundAt: (accountId: string) => void;
  ensureCanonicalAgentId: Parameters<
    typeof createBncrInboundHandlersComponent
  >[0]['ensureCanonicalAgentId'];
  defaultAdminAgentId: Parameters<
    typeof createBncrInboundHandlersComponent
  >[0]['defaultAdminAgentId'];
  defaultPublicAgentId: Parameters<
    typeof createBncrInboundHandlersComponent
  >[0]['defaultPublicAgentId'];
  sceneRegistry: Parameters<typeof createBncrInboundHandlersComponent>[0]['sceneRegistry'];
  conversationHistories: Parameters<
    typeof createBncrInboundHandlersComponent
  >[0]['conversationHistories'];
  conversationHistoryVersions?: Parameters<
    typeof createBncrInboundHandlersComponent
  >[0]['conversationHistoryVersions'];
  outboundReplayCache: BncrOutboundReplayCache;
  historyShardQueue?: BncrHistoryShardQueue;
  prepareInboundAcceptance: Parameters<
    typeof createBncrInboundHandlersComponent
  >[0]['prepareInboundAcceptance'];
  logInboundSummary: (args: {
    accountId: string;
    route: BncrRoute;
    msgType: string;
    text: string;
    hasMedia: boolean;
  }) => void;
  flushPushQueueBestEffort: (args?: {
    accountId?: string;
    trigger?: string;
    reason?: string;
  }) => void;
  enqueuePersistentInbound?:
    | ((args: {
        queueKey: string;
        accountId: string;
        payloadJson: string;
        dispatchLaneKey?: string | null;
      }) => {
        ok: boolean;
        duplicate?: boolean;
        error?: string;
        unavailable?: boolean;
      })
    | null;
  rememberSessionRoute: (sessionKey: string, accountId: string, route: BncrRoute) => void;
  enqueueFromReply: Parameters<typeof createBncrInboundHandlersComponent>[0]['enqueueFromReply'];
  setInboundActivity: (accountId: string, at: number) => void;
  scheduleSave: () => void;
  purgeSceneSession?: (args: {
    sceneKey: string;
    agentId: string;
    sessionKey: string | null;
  }) => Promise<void> | void;
  /** Ask the Bncr client to drop its own per-scene state for these scenes. */
  clearClientSceneState?: (args: {
    sceneKeys: string[];
    accountId: string;
  }) => Promise<
    { ok?: boolean; cleared?: number; unsupported?: boolean; error?: string } | undefined | null
  >;
  /** Read the Bncr client's own scene gate table (orphan listing). */
  listClientSceneState?: (args: {
    accountId: string;
  }) => Promise<BncrClientSceneStateList | undefined | null>;
  /** 维护命令读库：把其他 agent 实例写入的场景行并进本实例视图。 */
  refreshSceneRegistryFromStore?: () => void | Promise<void>;
  fileRecvTransfers: Parameters<
    typeof createBncrFileInboundHandlersComponent
  >[0]['fileRecvTransfers'];
  resolveInboundFileTransferMaxBytes: (accountId: string) => number;
}) {
  const fileInboundHandlers = createBncrFileInboundHandlersComponent({
    getApi: runtime.getApi,
    asString: runtime.asString,
    now: runtime.now,
    normalizeAccountId: runtime.normalizeAccountId,
    finiteNonNegativeNumberOrNull: runtime.finiteNonNegativeNumberOrNull,
    shouldIgnoreStaleEvent: runtime.shouldIgnoreStaleEvent,
    observeLease: runtime.observeLease,
    matchesTransferOwner: runtime.matchesTransferOwner,
    refreshAcceptedFileTransferLiveState: runtime.refreshAcceptedFileTransferLiveState,
    logWarn: runtime.logWarn,
    buildCanonicalSessionKey: runtime.buildCanonicalSessionKey,
    fileRecvTransfers: runtime.fileRecvTransfers,
    resolveInboundFileTransferMaxBytes: runtime.resolveInboundFileTransferMaxBytes,
  });

  const inboundHandlers = createBncrInboundHandlersComponent({
    getApi: runtime.getApi,
    channelId: runtime.channelId,
    bridgeId: runtime.bridgeId,
    pluginRoot: runtime.pluginRoot,
    asString: runtime.asString,
    now: runtime.now,
    syncDebugFlag: runtime.syncDebugFlag,
    shouldIgnoreStaleEvent: runtime.shouldIgnoreStaleEvent,
    buildInboundResponsePayload: runtime.buildInboundResponsePayload,
    refreshLiveConnectionState: runtime.refreshLiveConnectionState,
    logInfo: runtime.logInfo,
    logError: runtime.logError,
    buildInboundAcceptedLifecycleDebugInfo: runtime.buildInboundAcceptedLifecycleDebugInfo,
    isOnline: runtime.isOnline,
    hasRecentInboundReachability: runtime.hasRecentInboundReachability,
    getActiveConnectionKey: runtime.getActiveConnectionKey,
    buildActiveConnectionDebugList: runtime.buildActiveConnectionDebugList,
    markLastInboundAt: runtime.markLastInboundAt,
    ensureCanonicalAgentId: runtime.ensureCanonicalAgentId,
    defaultAdminAgentId: runtime.defaultAdminAgentId,
    defaultPublicAgentId: runtime.defaultPublicAgentId,
    sceneRegistry: runtime.sceneRegistry,
    conversationHistories: runtime.conversationHistories,
    conversationHistoryVersions: runtime.conversationHistoryVersions,
    outboundReplayCache: runtime.outboundReplayCache,
    historyShardQueue: runtime.historyShardQueue,
    prepareInboundAcceptance: runtime.prepareInboundAcceptance,
    logInboundSummary: runtime.logInboundSummary,
    flushPushQueueBestEffort: runtime.flushPushQueueBestEffort,
    enqueuePersistentInbound: runtime.enqueuePersistentInbound,
    rememberSessionRoute: runtime.rememberSessionRoute,
    enqueueFromReply: runtime.enqueueFromReply,
    setInboundActivity: runtime.setInboundActivity,
    scheduleSave: runtime.scheduleSave,
    purgeSceneSession: runtime.purgeSceneSession,
    clearClientSceneState: runtime.clearClientSceneState,
    listClientSceneState: runtime.listClientSceneState,
    refreshSceneRegistryFromStore: runtime.refreshSceneRegistryFromStore,
  });

  return {
    fileInboundHandlers,
    inboundHandlers,
  };
}

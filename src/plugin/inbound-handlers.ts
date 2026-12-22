import type { GatewayRequestHandlerOptions } from 'openclaw/plugin-sdk/core';
import { buildBncrDebugJsonMessage } from '../core/logging.ts';
import type { BncrConnection, BncrRoute } from '../core/types.ts';
import type { BncrConversationHistoryMap } from '../messaging/inbound/conversation-history.ts';
import type { BncrOutboundReplayCache } from '../messaging/inbound/outbound-replay-cache.ts';
import type { parseBncrInboundParams } from '../messaging/inbound/parse.ts';
import type { ReplyPayloadInput } from '../messaging/outbound/reply-enqueue.ts';
import { runBncrDetachedInboundWork } from '../openclaw/detached-turn-runtime.ts';
import type {
  buildInboundResponsePayload,
  resolveInboundSessionContext,
} from './channel-inbound-helpers.ts';
import type { BncrChannelConfigRoot, BncrSceneRecord } from './channel-runtime-types.ts';
import { buildBncrGatewayEventContext } from './gateway-event-context.ts';
import { buildInboundQueueLaneKeyForInbound } from './inbound-queue-lane.ts';
import type { BncrHistoryShardQueue } from './sqlite-state.ts';

type InboundLifecycleStage = 'accepted';
type LeaseEventKind =
  | 'inbound'
  | 'activity'
  | 'ack'
  | 'file.init'
  | 'file.chunk'
  | 'file.complete'
  | 'file.abort';
type InboundResponseArgs =
  | { kind: 'stale-ignored'; accountId: string; msgId?: string | null }
  | {
      kind: 'accepted';
      accountId: string;
      sessionKey: string;
      msgId?: string | null;
      taskKey?: string | null;
    }
  | { kind: 'invalid-peer' }
  | { kind: 'invalid-session'; accountId: string; msgId?: string | null };

type ParsedInboundParams = ReturnType<typeof parseBncrInboundParams>;
type InboundResponsePayload = ReturnType<typeof buildInboundResponsePayload>;
type EnsureCanonicalAgentIdPeer = Parameters<typeof resolveInboundSessionContext>[0]['peer'];
type InboundAcceptanceResult =
  | {
      ok: true;
      accountId?: string;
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
      payload: Record<string, unknown>;
    };

export type BncrInboundHandlersRuntime = {
  channelId: string;
  bridgeId: string;
  asString: (value: unknown, fallback?: string) => string;
  now: () => number;
  syncDebugFlag: () => Promise<void>;
  parseInboundParams: (params: unknown) => ParsedInboundParams;
  shouldIgnoreStaleEvent: (args: {
    kind: LeaseEventKind;
    payload: { leaseId?: string; connectionEpoch?: number };
    accountId: string;
    connId: string;
    clientId?: string;
  }) => boolean;
  buildInboundResponsePayload: (args: InboundResponseArgs) => InboundResponsePayload;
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
  logError: (scope: string, message: string, options?: { debugOnly?: boolean }) => void;
  buildInboundAcceptedLifecycleDebugInfo: (args: {
    stage: InboundLifecycleStage;
    bridge: string;
    accountId: string;
    connId: string;
    clientId?: string;
    outboundReady: boolean;
    preferredForOutbound: boolean;
    inboundOnly: boolean;
    onlineAfterSeen: boolean;
    recentInboundReachable: boolean;
    activeConnectionKey: string | null;
    activeConnections: BncrConnection[];
  }) => Record<string, unknown>;
  isOnline: (accountId: string) => boolean;
  hasRecentInboundReachability: (accountId: string) => boolean;
  getActiveConnectionKey: (accountId: string) => string | null;
  buildActiveConnectionDebugList: (accountId: string) => BncrConnection[];
  markLastInboundAt: (accountId: string) => void;
  getConfig: () => BncrChannelConfigRoot;
  ensureCanonicalAgentId: (args: {
    cfg: BncrChannelConfigRoot;
    accountId: string;
    peer: EnsureCanonicalAgentIdPeer;
    channelId: string;
  }) => string;
  defaultAdminAgentId: (args: {
    cfg: BncrChannelConfigRoot;
    accountId: string;
    peer: EnsureCanonicalAgentIdPeer;
    channelId: string;
  }) => string;
  defaultPublicAgentId: (args: { cfg: BncrChannelConfigRoot; fallbackAgentId: string }) => string;
  sceneRegistry: Map<string, BncrSceneRecord>;
  conversationHistories: BncrConversationHistoryMap;
  conversationHistoryVersions?: Map<string, number>;
  outboundReplayCache: BncrOutboundReplayCache;
  historyShardQueue?: BncrHistoryShardQueue;
  prepareInboundAcceptance: (args: {
    parsed: ParsedInboundParams;
    canonicalAgentId: string;
  }) => Promise<InboundAcceptanceResult>;
  formatDisplayScope: (route: BncrRoute) => string;
  logInboundSummary: (args: {
    accountId: string;
    route: BncrRoute;
    msgType: string;
    text: string;
    hasMedia: boolean;
  }) => void;
  enqueueFromReply: (args: {
    accountId: string;
    sessionKey: string;
    route: BncrRoute;
    payload: ReplyPayloadInput;
    mediaLocalRoots?: readonly string[];
  }) => Promise<void>;
  respond: GatewayRequestHandlerOptions['respond'];
  flushOnInboundAccepted: (accountId: string) => void;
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
  dispatchInbound: (args: {
    cfg: BncrChannelConfigRoot;
    parsed: ParsedInboundParams;
    canonicalAgentId: string;
    resolvedAgentId: string;
    shouldDispatch: boolean;
    shouldAccumulate: boolean;
    sceneRegistry: Map<string, BncrSceneRecord>;
    conversationHistories: BncrConversationHistoryMap;
    conversationHistoryVersions?: Map<string, number>;
    outboundReplayCache: BncrOutboundReplayCache;
    historyShardQueue?: BncrHistoryShardQueue;
    defaultAdminAgentId: string;
    defaultPublicAgentId: string;
    now: () => number;
  }) => Promise<unknown>;
};

export function createBncrInboundHandlers(runtime: Omit<BncrInboundHandlersRuntime, 'respond'>) {
  return {
    handleInbound: async ({ params, respond, client, context }: GatewayRequestHandlerOptions) => {
      await runtime.syncDebugFlag();
      const parsed = runtime.parseInboundParams(params);
      const { accountId, platform, route, msgType, msgId, peer, extracted } = parsed;
      const gatewayContext = buildBncrGatewayEventContext({
        params,
        client,
        context,
        asString: runtime.asString,
        normalizeAccountId: (value) => value,
        now: runtime.now,
      });
      const { connId, clientId, outboundReady, preferredForOutbound, inboundOnly } = gatewayContext;
      if (
        runtime.shouldIgnoreStaleEvent({
          kind: 'inbound',
          payload: params ?? {},
          accountId,
          connId,
          clientId,
        })
      ) {
        respond(
          true,
          runtime.buildInboundResponsePayload({
            kind: 'stale-ignored',
            accountId,
            msgId: msgId ?? null,
          }),
        );
        return;
      }
      runtime.refreshLiveConnectionState({
        accountId,
        connId,
        clientId,
        outboundReady,
        preferredForOutbound,
        inboundOnly,
        context: gatewayContext.context,
      });
      runtime.logInfo(
        'inbound',
        `lifecycle ${JSON.stringify(
          runtime.buildInboundAcceptedLifecycleDebugInfo({
            stage: 'accepted',
            bridge: runtime.bridgeId,
            accountId,
            connId,
            clientId,
            outboundReady,
            preferredForOutbound,
            inboundOnly,
            onlineAfterSeen: runtime.isOnline(accountId),
            recentInboundReachable: runtime.hasRecentInboundReachability(accountId),
            activeConnectionKey: runtime.getActiveConnectionKey(accountId),
            activeConnections: runtime.buildActiveConnectionDebugList(accountId),
          }),
        )}`,
        { debugOnly: true },
      );
      runtime.markLastInboundAt(accountId);

      const cfg = runtime.getConfig();
      const canonicalAgentId = runtime.ensureCanonicalAgentId({
        cfg,
        accountId,
        peer,
        channelId: runtime.channelId,
      });
      const defaultAdminAgentId = runtime.defaultAdminAgentId({
        cfg,
        accountId,
        peer,
        channelId: runtime.channelId,
      });
      const acceptance = await runtime.prepareInboundAcceptance({ parsed, canonicalAgentId });
      if (!acceptance.ok) {
        const reason = runtime
          .asString((acceptance.payload as { reason?: unknown })?.reason || '')
          .trim();
        runtime.logInfo(
          'inbound',
          `accept reject|accountId=${accountId}|msgId=${msgId ?? '-'}|scope=${runtime.formatDisplayScope(route)}|chatType=${peer.kind}|msgType=${msgType}|status=${acceptance.status}|reason=${reason || '-'}|isAdmin=${parsed.isAdmin === true}|platformShouldRespond=${parsed.shouldRespond === true}`,
        );
        respond(acceptance.status, acceptance.payload);
        return;
      }

      const {
        sessionKey,
        inboundText,
        hasMedia,
        resolvedAgentId,
        shouldDispatch,
        shouldAccumulate,
        dispatchBy,
      } = acceptance;
      runtime.logInfo(
        'inbound',
        `accept ok|accountId=${accountId}|msgId=${msgId ?? '-'}|scope=${runtime.formatDisplayScope(route)}|chatType=${peer.kind}|msgType=${msgType}|sessionKey=${sessionKey}|agent=${resolvedAgentId}|dispatch=${shouldDispatch}|dispatchBy=${dispatchBy}|accumulate=${shouldAccumulate}|isAdmin=${parsed.isAdmin === true}|platformShouldRespond=${parsed.shouldRespond === true}`,
      );
      runtime.logInfo(
        'inbound',
        buildBncrDebugJsonMessage('inbound-accepted', {
          accountId,
          msgId: msgId ?? null,
          platform,
          chatType: peer.kind,
          scope: runtime.formatDisplayScope(route),
          sessionKey,
          msgType,
          textLen: inboundText.length,
          textPreview: inboundText,
          hasMedia,
        }),
        { debugOnly: true },
      );
      runtime.logInboundSummary({
        accountId,
        route,
        msgType,
        text: inboundText,
        hasMedia,
      });

      const enqueuePersistentInbound = runtime.enqueuePersistentInbound;
      if (enqueuePersistentInbound) {
        const queueKey = parsed.dedupKey || `${accountId}|${msgId || 'no-msg-id'}`;
        let enqueued: ReturnType<
          NonNullable<Omit<BncrInboundHandlersRuntime, 'respond'>['enqueuePersistentInbound']>
        >;
        try {
          const rawPayload = {
            parsed,
            canonicalAgentId,
            resolvedAgentId,
            shouldDispatch,
            shouldAccumulate,
            defaultAdminAgentId,
            defaultPublicAgentId: runtime.defaultPublicAgentId({
              cfg,
              fallbackAgentId: defaultAdminAgentId,
            }),
          };
          const { laneKey: dispatchLaneKey, pipelineCommand } = buildInboundQueueLaneKeyForInbound({
            accountId,
            sessionKey: acceptance.sessionKey,
            fallback: queueKey,
            text: extracted.text,
          });
          enqueued = enqueuePersistentInbound({
            queueKey,
            accountId,
            dispatchLaneKey,
            payloadJson: JSON.stringify({
              ...rawPayload,
              dispatchLaneKey,
              acceptedSessionKey: acceptance.sessionKey,
              pipelineCommandToAgent: pipelineCommand,
            }),
          });
        } catch (error) {
          runtime.logError('inbound', `persistent enqueue failed: ${String(error)}`, {
            debugOnly: true,
          });
          respond(false, {
            error: 'inbound persistence failed',
            accountId,
            msgId: msgId ?? null,
          });
          return;
        }
        if (enqueued.unavailable === true) {
          runtime.logInfo(
            'inbound',
            'persistent enqueue unavailable; using ack-first fallback|accountId=' +
              accountId +
              '|msgId=' +
              (msgId ?? '-'),
            { debugOnly: true },
          );
        } else {
          if (!enqueued.ok) {
            runtime.logInfo(
              'inbound',
              'persistent enqueue rejected: ' + String(enqueued.error || 'unknown'),
              { debugOnly: true },
            );
            respond(false, {
              error: 'inbound persistence failed',
              accountId,
              msgId: msgId ?? null,
            });
            return;
          }
          runtime.logInfo(
            'inbound',
            'persistent enqueue ok|accountId=' +
              accountId +
              '|msgId=' +
              String(msgId ?? '-') +
              '|duplicate=' +
              (enqueued.duplicate === true),
            { debugOnly: true },
          );
          respond(
            true,
            runtime.buildInboundResponsePayload({
              kind: 'accepted',
              accountId,
              sessionKey,
              msgId: msgId ?? null,
              taskKey: extracted.taskKey ?? null,
            }),
          );
          runtime.flushOnInboundAccepted(accountId);
          return;
        }
      }

      respond(
        true,
        runtime.buildInboundResponsePayload({
          kind: 'accepted',
          accountId,
          sessionKey,
          msgId: msgId ?? null,
          taskKey: extracted.taskKey ?? null,
        }),
      );
      runtime.flushOnInboundAccepted(accountId);

      // Ack-first handlers must run follow-up work on an independent admitted
      // root. Otherwise the host releases this request admission after respond,
      // and later native/agent queue submissions are mistaken for draining.
      void runBncrDetachedInboundWork(
        { resolveGatewayContext: context?.resolveGatewayContext },
        async () => {
          await runtime.dispatchInbound({
            cfg,
            parsed,
            canonicalAgentId,
            resolvedAgentId,
            shouldDispatch,
            shouldAccumulate,
            sceneRegistry: runtime.sceneRegistry,
            conversationHistories: runtime.conversationHistories,
            conversationHistoryVersions: runtime.conversationHistoryVersions,
            outboundReplayCache: runtime.outboundReplayCache,
            historyShardQueue: runtime.historyShardQueue,
            defaultAdminAgentId,
            defaultPublicAgentId: runtime.defaultPublicAgentId({
              cfg,
              fallbackAgentId: defaultAdminAgentId,
            }),
            now: runtime.now,
          });
        },
      ).catch((err) => {
        runtime.logError('inbound', `process failed: ${String(err)}`, { debugOnly: true });
      });
    },
  };
}

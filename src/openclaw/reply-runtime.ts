import { createRequire } from 'node:module';
import type {
  OpenClawChannelRuntimeApiHolder,
  OpenClawChannelRuntimeContext,
  OpenClawReplyDispatcherPayload,
  OpenClawReplyDispatchInfo,
} from './channel-runtime-contracts.ts';

type ReplyResolver = (
  ctx: OpenClawChannelRuntimeContext,
  replyOptions?: Record<string, unknown>,
  configOverride?: Record<string, unknown>,
) => Promise<unknown> | unknown;

type ReplyResolverModule = {
  getReplyFromConfig?: ReplyResolver;
};

let cachedReplyResolverModule: ReplyResolverModule | null | undefined;

function resolveReplyResolver(): ReplyResolver | undefined {
  return cachedReplyResolverModule?.getReplyFromConfig;
}

const requireHook = createRequire(import.meta.url);
try {
  cachedReplyResolverModule = requireHook(
    'openclaw/plugin-sdk/reply-runtime',
  ) as ReplyResolverModule;
} catch {
  cachedReplyResolverModule = null;
}

function resolveReplyApi(api: OpenClawChannelRuntimeApiHolder): Record<string, unknown> {
  const reply = api?.runtime?.channel?.reply;
  if (!reply || typeof reply !== 'object') {
    throw new Error('OpenClaw channel reply API is unavailable');
  }
  return reply as Record<string, unknown>;
}

type BufferedBlockDispatcherParams = {
  ctx: OpenClawChannelRuntimeContext;
  cfg: unknown;
  dispatcherOptions: {
    deliver: (
      payload: OpenClawReplyDispatcherPayload,
      info?: OpenClawReplyDispatchInfo,
    ) => Promise<void> | void;
    onError?: (err: unknown) => void;
  };
  replyOptions?: {
    disableBlockStreaming?: boolean;
    shouldEmitToolResult?: () => boolean;
  };
  replyResolver?: (
    ctx: OpenClawChannelRuntimeContext,
    replyOptions?: Record<string, unknown>,
    configOverride?: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
};

function isPlainConfigPatch(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function mergeOwnerPatchIntoHostConfigOverride(args: {
  existingOverride: unknown;
  ownerPatch: Record<string, unknown>;
}): Record<string, unknown> {
  const { existingOverride, ownerPatch } = args;
  const ownerCommands = ownerPatch.commands;
  if (!isPlainConfigPatch(ownerCommands) || !Array.isArray(ownerCommands.ownerAllowFrom)) {
    throw new Error('OpenClaw channel reply owner config patch is malformed');
  }
  const ownerAllowFrom = ownerCommands.ownerAllowFrom as unknown[];
  if (existingOverride === undefined || existingOverride === null) return ownerPatch;
  if (!isPlainConfigPatch(existingOverride)) {
    throw new Error('OpenClaw channel reply configOverride is not a merge patch object');
  }
  const existingCommands = existingOverride.commands;
  if (existingCommands === undefined) {
    return { ...existingOverride, ...ownerPatch };
  }
  if (existingCommands === null || !isPlainConfigPatch(existingCommands)) {
    throw new Error(
      'OpenClaw channel reply configOverride commands conflict with the per-turn owner patch',
    );
  }
  const existingOwners = existingCommands.ownerAllowFrom;
  if (existingOwners !== undefined && existingOwners !== null && !Array.isArray(existingOwners)) {
    throw new Error(
      'OpenClaw channel reply configOverride ownerAllowFrom conflicts with the per-turn owner patch',
    );
  }
  const mergedOwners = Array.isArray(existingOwners)
    ? [...new Set([...existingOwners, ...ownerAllowFrom])]
    : [...ownerAllowFrom];
  return {
    ...existingOverride,
    commands: {
      ...existingCommands,
      ...ownerCommands,
      ownerAllowFrom: mergedOwners,
    },
  };
}

export function resolveOpenClawEnvelopeFormatOptions(
  api: OpenClawChannelRuntimeApiHolder,
  cfg: unknown,
): unknown {
  const reply = resolveReplyApi(api);
  const resolveEnvelopeFormatOptions = reply.resolveEnvelopeFormatOptions;
  if (typeof resolveEnvelopeFormatOptions !== 'function') {
    throw new Error('OpenClaw channel reply resolveEnvelopeFormatOptions API is unavailable');
  }
  return resolveEnvelopeFormatOptions(cfg);
}

export function formatOpenClawAgentEnvelope(
  api: OpenClawChannelRuntimeApiHolder,
  params: {
    channel: string;
    from: string;
    timestamp: number;
    previousTimestamp?: unknown;
    envelope?: unknown;
    body: string;
  },
): string {
  const reply = resolveReplyApi(api);
  const formatAgentEnvelope = reply.formatAgentEnvelope as
    | ((params: {
        channel: string;
        from: string;
        timestamp: number;
        previousTimestamp?: unknown;
        envelope?: unknown;
        body: string;
      }) => string)
    | undefined;
  if (typeof formatAgentEnvelope !== 'function') {
    throw new Error('OpenClaw channel reply formatAgentEnvelope API is unavailable');
  }
  return formatAgentEnvelope(params);
}

export async function dispatchOpenClawReplyWithBufferedBlockDispatcher(
  api: OpenClawChannelRuntimeApiHolder,
  params: {
    ctx: OpenClawChannelRuntimeContext;
    cfg: unknown;
    dispatcherOptions: {
      deliver: (
        payload: OpenClawReplyDispatcherPayload,
        info?: OpenClawReplyDispatchInfo,
      ) => Promise<void> | void;
      onError?: (err: unknown) => void;
    };
    replyOptions?: {
      disableBlockStreaming?: boolean;
      shouldEmitToolResult?: () => boolean;
    };
    /** Owner-only configOverride for one ordinary agent turn, never command dispatch. */
    agentTurnOwnerConfigOverride?: Record<string, unknown>;
  },
): Promise<unknown> {
  const reply = resolveReplyApi(api);
  const { agentTurnOwnerConfigOverride, ...dispatchParams } = params;
  const ownerConfigOverride = agentTurnOwnerConfigOverride as Record<string, unknown> | undefined;
  const dispatchReplyWithBufferedBlockDispatcher = reply.dispatchReplyWithBufferedBlockDispatcher as
    | ((params: BufferedBlockDispatcherParams) => Promise<unknown> | unknown)
    | undefined;
  if (typeof dispatchReplyWithBufferedBlockDispatcher !== 'function') {
    throw new Error(
      'OpenClaw channel reply dispatchReplyWithBufferedBlockDispatcher API is unavailable',
    );
  }
  if (!ownerConfigOverride) {
    return dispatchReplyWithBufferedBlockDispatcher(dispatchParams);
  }
  const runtimeReplyResolver = reply.getReplyFromConfig as ReplyResolver | undefined;
  const sdkReplyResolver = resolveReplyResolver();
  const replyResolver = (runtimeReplyResolver ?? sdkReplyResolver) as NonNullable<
    BufferedBlockDispatcherParams['replyResolver']
  >;
  if (typeof replyResolver !== 'function') {
    throw new Error('OpenClaw reply-runtime getReplyFromConfig API is unavailable');
  }
  return dispatchReplyWithBufferedBlockDispatcher({
    ...dispatchParams,
    replyResolver: (
      ctx: OpenClawChannelRuntimeContext,
      replyOptions?: Record<string, unknown>,
      existingOverride?: unknown,
    ) =>
      replyResolver(
        ctx,
        replyOptions,
        mergeOwnerPatchIntoHostConfigOverride({
          existingOverride,
          ownerPatch: ownerConfigOverride,
        }),
      ),
  } as BufferedBlockDispatcherParams);
}

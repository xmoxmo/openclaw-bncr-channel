import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { OpenClawInboundRuntime } from './channel-runtime-contracts.ts';

type InboundRuntimeShape = {
  buildContext?: (params: unknown) => unknown;
  run?: (params: unknown) => unknown;
  runPreparedReply?: (params: unknown) => unknown;
  dispatchReply?: (params: unknown) => unknown;
};

type ChannelRuntimeShape = {
  inbound?: InboundRuntimeShape;
  [key: string]: unknown;
};

type RuntimeApiHolder = Pick<OpenClawPluginApi, 'runtime'>;

export function resolveBncrChannelInboundRuntime(api: RuntimeApiHolder): OpenClawInboundRuntime {
  const channelRuntime = api?.runtime?.channel as ChannelRuntimeShape | undefined;
  const inboundRuntime = channelRuntime?.inbound;
  if (inboundRuntime?.buildContext && inboundRuntime?.run) {
    return {
      buildContext: inboundRuntime.buildContext as OpenClawInboundRuntime['buildContext'],
      run: inboundRuntime.run as OpenClawInboundRuntime['run'],
      runPreparedReply: inboundRuntime.runPreparedReply,
      dispatchReply: inboundRuntime.dispatchReply,
    };
  }

  throw new Error(
    'OpenClaw channel inbound runtime is unavailable: expected runtime.channel.inbound.buildContext and run',
  );
}

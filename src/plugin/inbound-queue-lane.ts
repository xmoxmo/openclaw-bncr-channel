import { normalizeAccountId } from '../core/accounts.ts';

export const PIPELINE_COMMAND_LANE_SUFFIX = 'pipeline-command';
export const FALLBACK_AGENT_QUEUE_SUFFIX = ':fallback-agent';

function normalizeLanePart(value: unknown): string {
  return Array.from(String(value || '').trim())
    .filter((char) => char !== '\u0000')
    .join('');
}

export function buildInboundQueueLaneKey(args: {
  accountId?: string | null;
  sessionKey?: string | null;
  fallback?: string | null;
}): string {
  const accountId = normalizeAccountId(normalizeLanePart(args.accountId));
  const sessionKey = normalizeLanePart(args.sessionKey) || normalizeLanePart(args.fallback);
  return `${accountId}\u0000${sessionKey || 'unknown'}`;
}

// Legacy rows have no persisted lane. Their effective lane matches the
// pre-lane worker semantics: one serialized dispatch lane per account.
export function buildLegacyInboundQueueLaneKey(args: {
  accountId?: string | null;
  queueKey?: string | null;
}): string {
  void args.queueKey;
  return String(args.accountId || '').trim();
}

export function isPipelineCommandInbound(args: { text?: string | null }): boolean {
  return String(args.text || '')
    .trimStart()
    .startsWith('/');
}

export function buildInboundQueueLaneKeyForInbound(args: {
  accountId?: string | null;
  sessionKey?: string | null;
  fallback?: string | null;
  text?: string | null;
}): { laneKey: string; pipelineCommand: boolean } {
  const pipelineCommand = isPipelineCommandInbound(args);
  if (pipelineCommand) {
    const accountId = normalizeAccountId(normalizeLanePart(args.accountId));
    return { laneKey: `${accountId}\u0000${PIPELINE_COMMAND_LANE_SUFFIX}`, pipelineCommand: true };
  }
  return {
    laneKey: buildInboundQueueLaneKey(args),
    pipelineCommand: false,
  };
}

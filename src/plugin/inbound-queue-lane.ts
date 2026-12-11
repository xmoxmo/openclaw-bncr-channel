import { normalizeAccountId } from '../core/accounts.ts';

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

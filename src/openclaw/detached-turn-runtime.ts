import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { runDetachedWebhookWork } from 'openclaw/plugin-sdk/webhook-request-guards';

// STATUS(2026-12-03): EXPERIMENTAL HALF-FIX, NOT VERIFIED EFFECTIVE.
// There is no evidence that this adapter is active or fixes the problem in the
// current runtime. The committed source exists only in the working repository;
// public v0.9.9 does not contain it, and the current dist/index.js is still the
// public v0.9.9 build. A root fix requires OpenClaw to provide a public,
// host-owned post-ACK channel ingress and authority handoff interface.
// Do not record this module as a completed WS authority-decoupling fix.
//
// Host adapter layer:
// - public SDK path: GatewayRequestHandlerOptions.context.resolveGatewayContext + runDetachedWebhookWork
// - internal helper fallback: withPluginRuntimeGatewayContextResolver
// TODO(upstream-202441): replace the internal helper probe with a public SDK
// detach primitive once OpenClaw exports one. Keep all BNCR call sites here.
//
// Existing internal contract (OpenClaw 2026.11.6):
//   withPluginRuntimeGatewayContextResolver(resolver, work, {
//     inheritRequestScope: false,
//   })
// drops the WS request client / hasCurrentClientAuthority / context while
// keeping the gateway binding resolver. runDetachedWebhookWork still owns the
// admitted root, so the existing ACK-first behavior is preserved.

type GatewayContextResolver = () => unknown;
type DetachedScopeBridge = {
  moduleName: string;
  withResolver: (resolver: GatewayContextResolver, run: () => Promise<unknown>) => Promise<unknown>;
};
type GatewayScopeModuleCandidate = { name: string; file: string };

type GatewayRequestScope = {
  resolveGatewayContext?: unknown;
};

export type BncrDetachedScopeLog = (
  scope: string,
  message: string,
  options?: { debugOnly?: boolean },
) => void;

export type RunBncrDetachedInboundWorkOptions = {
  logInfo?: BncrDetachedScopeLog;
};

type HostDetachedScopeModule = {
  withPluginRuntimeGatewayContextResolver?: (
    resolver: GatewayContextResolver,
    run: () => Promise<unknown>,
    options?: { inheritRequestScope?: boolean },
  ) => Promise<unknown>;
};

const loggedStates = new Set<string>();
let detachedScopeBridgePromise: Promise<DetachedScopeBridge | null> | undefined;

function getDetachedScopeBridgePromise(): Promise<DetachedScopeBridge | null> {
  detachedScopeBridgePromise ??= Promise.resolve(resolveDetachedScopeBridge());
  return detachedScopeBridgePromise;
}

function findGatewayScopeModuleFiles(): GatewayScopeModuleCandidate[] {
  const require = createRequire(import.meta.url);
  let candidateDir: string;
  try {
    candidateDir = dirname(require.resolve('openclaw/plugin-sdk/core'));
  } catch {
    return [];
  }
  const found = new Map<string, string>();
  const seenDirs = new Set<string>();
  for (let depth = 0; depth < 6; depth += 1) {
    if (seenDirs.has(candidateDir)) break;
    seenDirs.add(candidateDir);
    const distDir = join(candidateDir, 'dist');
    try {
      const names = readdirSync(distDir);
      for (const name of names) {
        if (!/^gateway-request-scope-[A-Za-z0-9_-]+\.mjs$/.test(name)) continue;
        if (!found.has(name)) found.set(name, join(distDir, name));
      }
    } catch {
      // Walk upward: the SDK entry lives in <package>/dist/plugin-sdk/.
    }
    const parent = dirname(candidateDir);
    if (parent === candidateDir) break;
    candidateDir = parent;
  }
  return [...found].map(([name, file]) => ({ name, file }));
}

function resolveDetachedScopeBridge(): DetachedScopeBridge | null {
  for (const candidate of findGatewayScopeModuleFiles()) {
    let loaded: HostDetachedScopeModule | null;
    try {
      loaded = require(candidate.file) as HostDetachedScopeModule;
    } catch {
      continue;
    }
    const withResolver = loaded?.withPluginRuntimeGatewayContextResolver;
    if (typeof withResolver !== 'function') continue;
    return {
      moduleName: candidate.name,
      withResolver: (resolver, run) =>
        withResolver(resolver, run, { inheritRequestScope: false }) as Promise<unknown>,
    };
  }
  return null;
}

function readScopeResolver(
  scope: GatewayRequestScope | null | undefined,
): GatewayContextResolver | null {
  return typeof scope?.resolveGatewayContext === 'function'
    ? (scope.resolveGatewayContext as GatewayContextResolver)
    : null;
}

function logBridgeStateOnce(
  options: RunBncrDetachedInboundWorkOptions,
  bridge: DetachedScopeBridge | null,
  hasResolver: boolean,
): void {
  if (!options.logInfo || loggedStates.has('detached')) return;
  loggedStates.add('detached');
  if (bridge && hasResolver) {
    options.logInfo(
      'inbound',
      `detached scope adapter=internal-host-helper|helper=${bridge.moduleName}|transport-authority=detached`,
      { debugOnly: true },
    );
    return;
  }
  options.logInfo(
    'inbound',
    `detached scope adapter=unavailable|bridge=${Boolean(bridge)}|resolver=${hasResolver}|transport-authority=inherited`,
    { debugOnly: true },
  );
}

export async function runBncrDetachedInboundWork(
  scope: GatewayRequestScope | null | undefined,
  run: () => Promise<unknown>,
  options: RunBncrDetachedInboundWorkOptions = {},
): Promise<unknown> {
  const resolver = readScopeResolver(scope);
  // Keep the admitted-root wrapper synchronous. The host helper probe is
  // lazy so plugin load/reload never blocks on dynamic module imports.
  const bridgePromise = getDetachedScopeBridgePromise();
  return await runDetachedWebhookWork(async () => {
    const bridge = await bridgePromise;
    logBridgeStateOnce(options, bridge, Boolean(resolver));
    if (!bridge || !resolver) return await run();
    return await bridge.withResolver(resolver, run);
  });
}

export function resetBncrDetachedScopeBridgeForTests(): void {
  detachedScopeBridgePromise = undefined;
  loggedStates.clear();
}

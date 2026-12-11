import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const pluginPackageName = '@xmoxmo/bncr';
const sdkCoreSpecifier = 'openclaw/plugin-sdk/core';
const linkType = process.platform === 'win32' ? 'junction' : 'dir';

// The Gateway may register the channel repeatedly in one process (startup,
// config publish, plugin reload). Runtime roots and module resolution are
// immutable for a running process, but synchronous filesystem probes are
// expensive on this host. Cache only successful resolutions; failures are
// never cached so a later repair still gets a fresh attempt.
const openClawPackageRootCache = new Map<string, string[]>();
const sdkCorePathByRequire = new WeakMap<NodeRequire, string | null>();
const sdkCorePathByRoot = new Map<string, string | null>();

function withCached(map: Map<string, string[]>, key: string, read: () => string[]) {
  const cached = map.get(key);
  if (cached) return cached;
  const value = read();
  if (value.length > 0) map.set(key, value);
  return value;
}

function withNullableCached(
  map: Map<string, string | null>,
  key: string,
  read: () => string | null,
) {
  if (map.has(key)) return map.get(key) ?? null;
  const value = read();
  if (value) map.set(key, value);
  return value;
}

export function resolveBncrPluginRoot(filePath: string) {
  let current =
    fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()
      ? filePath
      : path.dirname(filePath);
  while (true) {
    const pkgPath = path.join(current, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: string };
        if (pkg.name === pluginPackageName) return current;
      } catch {
        // Keep walking; package metadata is diagnostic-only for root resolution.
      }
    }
    if (fs.existsSync(path.join(current, 'openclaw.plugin.json'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.dirname(filePath);
    current = parent;
  }
}

function resolveSdkCorePathFromPackageRoot(runtimeRoot: string): string | null {
  if (!runtimeRoot) return null;
  return withNullableCached(sdkCorePathByRoot, runtimeRoot, () => {
    const pkgRequire = createRequire(path.join(runtimeRoot, 'package.json'));
    let resolved: string | null;
    try {
      resolved = pkgRequire.resolve(sdkCoreSpecifier);
    } catch {
      return null;
    }
    const withinRoot =
      resolved && path.isAbsolute(resolved)
        ? path.relative(path.resolve(runtimeRoot), path.resolve(resolved))
        : '';
    return resolved && withinRoot && !withinRoot.startsWith('..') && !path.isAbsolute(withinRoot)
      ? resolved
      : null;
  });
}

function resolveGlobalNodeModulesRoots(): string[] {
  let execPath = process.execPath;
  try {
    execPath = fs.realpathSync(execPath);
  } catch {
    // keep the original exec path when realpath fails
  }
  const execDir = path.dirname(execPath);
  const roots = [
    path.join(execDir, '..', 'lib', 'node_modules'),
    path.join(execDir, 'node_modules'),
  ];
  if (process.env.APPDATA) {
    roots.push(path.join(process.env.APPDATA, 'npm', 'node_modules'));
  }
  return roots;
}

function readOpenClawPackageMetadata(pkgPath: string): { name: string; version: string } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      name?: unknown;
      version?: unknown;
    };
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    const version = typeof parsed.version === 'string' ? parsed.version.trim() : '';
    return name && version ? { name, version } : null;
  } catch {
    return null;
  }
}

function unique(items: string[]) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item) continue;
    const normalized = path.normalize(item);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function readOpenClawPackageRoot(startPath: string): string[] {
  return withCached(openClawPackageRootCache, startPath, () =>
    readOpenClawPackageRootUncached(startPath),
  );
}

function readOpenClawPackageRootUncached(startPath: string): string[] {
  // Trusted runtime root. Require the full name+version manifest so a
  // partial metadata file cannot be mistaken for the running OpenClaw root.
  let current = startPath;
  try {
    current = fs.realpathSync(startPath);
  } catch {
    // keep original path when realpath fails
  }
  let cursor = current;
  while (true) {
    const statPath = fs.existsSync(cursor) ? cursor : path.dirname(cursor);
    const pkgPath = path.join(statPath, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const metadata = readOpenClawPackageMetadata(pkgPath);
      if (metadata?.name === 'openclaw') {
        try {
          return [fs.realpathSync(statPath)];
        } catch {
          return [statPath];
        }
      }
    }
    const parent = path.dirname(statPath);
    if (parent === statPath) break;
    cursor = parent;
  }
  return [];
}

function readTrustedRuntimeRoots(): string[] {
  return unique(
    [process.argv[1] || '', process.execPath]
      .flatMap((candidate) => readOpenClawPackageRoot(candidate))
      .filter(Boolean),
  );
}

function collectOpenClawCandidates(pluginDir: string) {
  const runtimeCandidates = readTrustedRuntimeRoots();
  if (runtimeCandidates.length > 0) return runtimeCandidates;

  const directCandidates = [
    path.join(pluginDir, 'node_modules', 'openclaw'),
    path.join('/usr/lib/node_modules', 'openclaw'),
    path.join('/usr/local/lib/node_modules', 'openclaw'),
    path.join('/opt/homebrew/lib/node_modules', 'openclaw'),
    path.join(process.env.HOME || '', '.npm-global/lib/node_modules', 'openclaw'),
  ];

  for (const root of resolveGlobalNodeModulesRoots()) {
    directCandidates.push(path.join(root, 'openclaw'));
  }

  const packageRoots = unique(
    directCandidates.flatMap((candidate) => readOpenClawPackageRoot(candidate)),
  );

  return packageRoots.filter((candidate) => {
    const pkgJson = path.join(candidate, 'package.json');
    return Boolean(readOpenClawPackageMetadata(pkgJson)?.name === 'openclaw');
  });
}

function resolveSdkCorePath(pluginRequire: NodeRequire): string | null {
  const cached = sdkCorePathByRequire.get(pluginRequire);
  if (cached !== undefined) return cached;
  let resolved: string | null;
  try {
    resolved = pluginRequire.resolve(sdkCoreSpecifier);
  } catch {
    resolved = null;
  }
  // A failed resolution is not cached: repair may create the link later.
  if (resolved) sdkCorePathByRequire.set(pluginRequire, resolved);
  return resolved;
}

function hasLinkToOpenClawRoot(linkPath: string, runtimeRoot: string): boolean {
  if (!runtimeRoot) return false;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(linkPath);
  } catch {
    return false;
  }
  if (!stat.isSymbolicLink()) return false;

  let existingTarget: string;
  try {
    existingTarget = fs.realpathSync(linkPath);
  } catch {
    return false;
  }

  let declaredTarget: string;
  try {
    declaredTarget = fs.readlinkSync(linkPath);
  } catch {
    return false;
  }

  const declaredAbsolute = path.resolve(path.dirname(linkPath), declaredTarget);
  const normalizedDeclared = path.normalize(declaredAbsolute);
  const normalizedExisting = path.normalize(existingTarget);
  const normalizedRuntimeRoot = path.normalize(path.resolve(runtimeRoot));
  let declaredResolvesToRuntimeRoot = normalizedDeclared === normalizedRuntimeRoot;
  if (!declaredResolvesToRuntimeRoot) {
    try {
      declaredResolvesToRuntimeRoot =
        path.normalize(fs.realpathSync(declaredAbsolute)) === normalizedRuntimeRoot;
    } catch {
      declaredResolvesToRuntimeRoot = false;
    }
  }
  return (
    declaredResolvesToRuntimeRoot &&
    normalizedExisting === normalizedRuntimeRoot &&
    Boolean(readOpenClawPackageMetadata(path.join(runtimeRoot, 'package.json')))
  );
}

function hasUsableOpenClawLinkFromRoots(pluginDir: string, runtimeRoots: string[]): boolean {
  // Fast path checks only the two symlink positions bncr itself may use.
  // It never enumerates node_modules, so missing SDK files are left to the
  // normal module-resolution failure instead of triggering a full scan.
  if (runtimeRoots.length === 0) return false;

  const linkPaths = unique([
    path.join(pluginDir, 'node_modules', 'openclaw'),
    path.join(pluginDir, '..', 'node_modules', 'openclaw'),
  ]);
  for (const linkPath of linkPaths) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(linkPath);
    } catch {
      continue;
    }
    if (!stat.isSymbolicLink()) continue;
    if (runtimeRoots.some((runtimeRoot) => hasLinkToOpenClawRoot(linkPath, runtimeRoot))) {
      return true;
    }
  }
  return false;
}

export function hasUsableOpenClawLink(pluginDir: string): boolean {
  return hasUsableOpenClawLinkFromRoots(pluginDir, readTrustedRuntimeRoots());
}

function ensurePluginNodeModulesLink(pluginDir: string, targetRoot: string) {
  const nodeModulesDir = path.join(pluginDir, 'node_modules');
  const linkPath = path.join(nodeModulesDir, 'openclaw');
  fs.mkdirSync(nodeModulesDir, { recursive: true });

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(linkPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') throw error;
    fs.symlinkSync(targetRoot, linkPath, linkType as fs.symlink.Type);
    return;
  }

  if (!stat.isSymbolicLink()) return;

  let existingTarget: string;
  try {
    existingTarget = fs.realpathSync(linkPath);
  } catch {
    const declaredTarget = fs.readlinkSync(linkPath);
    throw new Error(
      `refusing to replace broken existing OpenClaw symlink ${linkPath} -> ${declaredTarget}`,
    );
  }
  const normalizedExisting = path.normalize(existingTarget);
  const normalizedTarget = path.normalize(fs.realpathSync(targetRoot));
  if (normalizedExisting === normalizedTarget) return;
  throw new Error(`refusing to replace existing OpenClaw symlink ${linkPath} -> ${existingTarget}`);
}

export function resolveBncrRuntimeSourceDir(pluginDir: string) {
  const pluginRoot = resolveBncrPluginRoot(pluginDir);
  const rootSource = path.join(pluginRoot, 'src');
  if (fs.existsSync(path.join(rootSource, 'channel.ts'))) return rootSource;

  const direct = path.join(pluginDir, 'src');
  if (fs.existsSync(path.join(direct, 'channel.ts'))) return direct;

  const parent = path.join(pluginDir, '..', 'src');
  if (fs.existsSync(path.join(parent, 'channel.ts'))) return parent;

  return direct;
}

export function ensureBncrOpenClawSdkResolution(pluginDir: string, pluginRequire: NodeRequire) {
  const resolvedSdkPath = resolveSdkCorePath(pluginRequire);
  if (resolvedSdkPath) return;

  const runtimeRoots = readTrustedRuntimeRoots();
  const rootWithSdk = runtimeRoots.find((root) => resolveSdkCorePathFromPackageRoot(root));
  if (rootWithSdk) {
    try {
      ensurePluginNodeModulesLink(pluginDir, rootWithSdk);
      if (resolveSdkCorePath(pluginRequire)) return;
    } catch (error) {
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      throw new Error(
        `bncr found ${sdkCoreSpecifier} in the running OpenClaw root ${rootWithSdk}, but could not bind it from ${pluginDir}. ${detail}`,
      );
    }
  }

  if (hasUsableOpenClawLinkFromRoots(pluginDir, runtimeRoots)) return;

  let lastError = '';
  const candidates = collectOpenClawCandidates(pluginDir);
  for (const candidate of candidates) {
    try {
      ensurePluginNodeModulesLink(pluginDir, candidate);
      if (resolveSdkCorePath(pluginRequire)) return;
    } catch (error) {
      lastError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
  }

  const suffix = candidates.length
    ? ` Tried candidates: ${candidates.join(', ')}.`
    : ' No trusted OpenClaw package root was found from the running CLI, plugin path, or global npm roots.';
  const extra = lastError ? ` Last repair error: ${lastError}.` : '';
  throw new Error(
    `bncr failed to resolve ${sdkCoreSpecifier} from ${pluginDir}.${suffix}${extra} ` +
      `Repair manually by inspecting ${path.join(pluginDir, 'node_modules', 'openclaw')}; if it is a stale bncr-owned link, remove it and recreate the symlink to "$(npm root -g)/openclaw".`,
  );
}

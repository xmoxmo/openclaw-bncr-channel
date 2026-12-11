import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ensureBncrOpenClawSdkResolution,
  readOpenClawPackageRoot,
} from '../../src/bootstrap/runtime-discovery.ts';

test('runtime root and SDK resolution cache successful probes only', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-cache-'));
  try {
    const runtimeRoot = path.join(root, 'openclaw');
    const binPath = path.join(runtimeRoot, 'bin', 'openclaw');
    const pluginDir = path.join(root, 'plugin');
    const linkPath = path.join(pluginDir, 'node_modules', 'openclaw');
    const packagePath = path.join(runtimeRoot, 'package.json');
    let resolveCalls = 0;

    await mkdir(path.join(runtimeRoot, 'bin'), { recursive: true });
    await mkdir(path.join(pluginDir, 'node_modules'), { recursive: true });
    await writeFile(packagePath, JSON.stringify({ name: 'openclaw', version: '0.0.0-test' }));
    await symlink(runtimeRoot, linkPath, 'dir');

    const pluginRequire = {
      resolve(specifier) {
        resolveCalls += 1;
        assert.equal(specifier, 'openclaw/plugin-sdk/core');
        return path.join(runtimeRoot, 'exports', 'plugin-sdk', 'core.js');
      },
    };

    const previousArgv1 = process.argv[1];
    process.argv[1] = binPath;
    try {
      assert.deepEqual(readOpenClawPackageRoot(binPath), [runtimeRoot]);
      assert.deepEqual(readOpenClawPackageRoot(binPath), [runtimeRoot]);

      // Same module.require is used by repeated plugin registrations; the
      // successful SDK resolution should be reused without another resolve.
      ensureBncrOpenClawSdkResolution(pluginDir, pluginRequire);
      ensureBncrOpenClawSdkResolution(pluginDir, pluginRequire);

      // Overwrite package metadata directly (bypassing cache invalidation) to
      // prove the second trusted-root probe reused the cached result.
      await writeFile(packagePath, JSON.stringify({ name: 'not-openclaw' }));
      assert.deepEqual(readOpenClawPackageRoot(binPath), [runtimeRoot]);
    } finally {
      process.argv[1] = previousArgv1;
    }

    assert.equal(resolveCalls, 1);
    assert.equal(JSON.parse(await readFile(packagePath, 'utf8')).name, 'not-openclaw');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime root cache is keyed by start path', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-cache-key-'));
  try {
    const firstRoot = path.join(root, 'first');
    const secondRoot = path.join(root, 'second');
    const firstBin = path.join(firstRoot, 'bin', 'openclaw');
    const secondBin = path.join(secondRoot, 'bin', 'openclaw');
    for (const [runtimeRoot, binPath] of [
      [firstRoot, firstBin],
      [secondRoot, secondBin],
    ]) {
      await mkdir(path.dirname(binPath), { recursive: true });
      await writeFile(
        path.join(runtimeRoot, 'package.json'),
        JSON.stringify({ name: 'openclaw', version: '0.0.0-test' }),
      );
    }

    assert.deepEqual(readOpenClawPackageRoot(firstBin), [firstRoot]);
    assert.deepEqual(readOpenClawPackageRoot(secondBin), [secondRoot]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

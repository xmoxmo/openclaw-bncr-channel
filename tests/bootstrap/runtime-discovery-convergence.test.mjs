import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ensureBncrOpenClawSdkResolution,
  hasUsableOpenClawLink,
  readOpenClawPackageRoot,
} from '../../src/bootstrap/runtime-discovery.ts';

async function makeOpenClawRoot(root, { exportsMap = false } = {}) {
  const sdkDir = path.join(root, 'exports', 'plugin-sdk');
  await mkdir(path.join(root, 'bin'), { recursive: true });
  await mkdir(sdkDir, { recursive: true });
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'openclaw',
      version: '0.0.0-test',
      ...(exportsMap ? { exports: { './plugin-sdk/core': './exports/plugin-sdk/core.js' } } : {}),
    }),
  );
  await writeFile(path.join(sdkDir, 'core.js'), 'export {};\n');
  return root;
}

function makeResolver(calls) {
  return {
    resolve(specifier) {
      calls.push(specifier);
      if (calls.length === 1) {
        const error = new Error('sdk not resolvable from plugin in this test');
        error.code = 'MODULE_NOT_FOUND';
        throw error;
      }
      return '/resolved/openclaw/plugin-sdk/core.js';
    },
  };
}

test('trusted runtime root is shared by discovery, link check, and repair', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-converge-trusted-'));
  try {
    const runtimeRoot = await realpath(
      await makeOpenClawRoot(path.join(root, 'openclaw'), { exportsMap: true }),
    );
    const pluginDir = path.join(root, 'plugin');
    const linkPath = path.join(pluginDir, 'node_modules', 'openclaw');
    await mkdir(path.join(pluginDir, 'node_modules'), { recursive: true });

    const previousArgv1 = process.argv[1];
    process.argv[1] = path.join(runtimeRoot, 'bin', 'openclaw');
    const calls = [];
    try {
      assert.deepEqual(readOpenClawPackageRoot(process.argv[1]), [runtimeRoot]);
      assert.equal(hasUsableOpenClawLink(pluginDir), false);
      assert.doesNotThrow(() => ensureBncrOpenClawSdkResolution(pluginDir, makeResolver(calls)));
      assert.equal(hasUsableOpenClawLink(pluginDir, undefined), true);
    } finally {
      process.argv[1] = previousArgv1;
    }

    assert.deepEqual(calls, ['openclaw/plugin-sdk/core', 'openclaw/plugin-sdk/core']);
    assert.equal(await readlink(linkPath), runtimeRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fallback candidates keep a valid global link when no trusted runtime root exists', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-converge-fallback-'));
  try {
    const runtimeRoot = await realpath(await makeOpenClawRoot(path.join(root, 'openclaw')));
    const pluginDir = path.join(root, 'plugin');
    const linkPath = path.join(pluginDir, 'node_modules', 'openclaw');
    await mkdir(path.join(pluginDir, 'bin'), { recursive: true });
    await mkdir(path.join(pluginDir, 'node_modules'), { recursive: true });
    await symlink(runtimeRoot, linkPath, 'dir');

    const previousArgv1 = process.argv[1];
    process.argv[1] = path.join(pluginDir, 'bin', 'bncr');
    const calls = [];
    try {
      assert.deepEqual(readOpenClawPackageRoot(process.argv[1]), []);
      assert.equal(hasUsableOpenClawLink(pluginDir), false);
      assert.doesNotThrow(() => ensureBncrOpenClawSdkResolution(pluginDir, makeResolver(calls)));
    } finally {
      process.argv[1] = previousArgv1;
    }

    assert.deepEqual(calls, ['openclaw/plugin-sdk/core', 'openclaw/plugin-sdk/core']);
    assert.equal(await readlink(linkPath), runtimeRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('incomplete runtime manifest is rejected consistently by every discovery entry point', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-converge-incomplete-'));
  try {
    const runtimeRoot = path.join(root, 'openclaw');
    const pluginDir = path.join(root, 'plugin');
    const linkPath = path.join(pluginDir, 'node_modules', 'openclaw');
    await mkdir(path.join(runtimeRoot, 'bin'), { recursive: true });
    await mkdir(path.join(pluginDir, 'node_modules'), { recursive: true });
    await writeFile(path.join(runtimeRoot, 'package.json'), JSON.stringify({ name: 'openclaw' }));
    await symlink(runtimeRoot, linkPath, 'dir');

    const previousArgv1 = process.argv[1];
    process.argv[1] = path.join(runtimeRoot, 'bin', 'openclaw');
    try {
      assert.deepEqual(readOpenClawPackageRoot(process.argv[1]), []);
      assert.equal(hasUsableOpenClawLink(pluginDir), false);
      assert.throws(() =>
        ensureBncrOpenClawSdkResolution(pluginDir, {
          resolve() {
            const error = new Error('sdk not resolvable in this test');
            error.code = 'MODULE_NOT_FOUND';
            throw error;
          },
        }),
      );
    } finally {
      process.argv[1] = previousArgv1;
    }

    assert.equal(await readlink(linkPath), runtimeRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

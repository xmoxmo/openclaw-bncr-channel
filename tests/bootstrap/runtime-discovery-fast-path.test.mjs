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

function makeRequire(resolveImpl) {
  return {
    resolve: resolveImpl,
  };
}

test('runtime discovery accepts a valid existing SDK symlink without filesystem scanning', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-fast-path-'));
  try {
    const pluginDir = path.join(root, 'plugin');
    const targetRoot = path.join(root, 'openclaw');
    const linkPath = path.join(pluginDir, 'node_modules', 'openclaw');
    await mkdir(path.join(pluginDir, 'node_modules'), { recursive: true });
    await mkdir(path.join(targetRoot, 'dist', 'plugin-sdk'), { recursive: true });
    await writeFile(
      path.join(targetRoot, 'package.json'),
      JSON.stringify({ name: 'openclaw', version: '0.0.0-test' }),
    );
    await writeFile(path.join(targetRoot, 'dist', 'plugin-sdk', 'core.js'), 'export {};\n');
    await symlink(targetRoot, linkPath, 'dir');

    const calls = [];
    const previousArgv1 = process.argv[1];
    process.argv[1] = path.join(targetRoot, 'bin', 'openclaw');
    const pluginRequire = makeRequire((specifier) => {
      calls.push(specifier);
      if (specifier === 'openclaw/plugin-sdk/core') {
        const error = new Error('sdk not resolvable in this test');
        error.code = 'MODULE_NOT_FOUND';
        throw error;
      }
      return specifier;
    });

    try {
      ensureBncrOpenClawSdkResolution(pluginDir, pluginRequire);
    } finally {
      process.argv[1] = previousArgv1;
    }

    assert.equal(calls.length, 1);
    assert.equal(calls[0], 'openclaw/plugin-sdk/core');
    assert.equal(await readlink(linkPath), targetRoot);
    assert.equal(await realpath(linkPath), await realpath(targetRoot));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime discovery still refuses to replace a wrong SDK symlink', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-fast-path-wrong-'));
  try {
    const pluginDir = path.join(root, 'plugin');
    const wrongTarget = path.join(root, 'wrong-openclaw');
    const linkPath = path.join(pluginDir, 'node_modules', 'openclaw');
    await mkdir(path.join(pluginDir, 'node_modules'), { recursive: true });
    await mkdir(path.join(wrongTarget, 'dist', 'plugin-sdk'), { recursive: true });
    await writeFile(
      path.join(wrongTarget, 'package.json'),
      JSON.stringify({ name: 'openclaw', version: '0.0.0-test' }),
    );
    await writeFile(path.join(wrongTarget, 'dist', 'plugin-sdk', 'core.js'), 'export {};\n');
    await symlink(wrongTarget, linkPath, 'dir');

    const previousArgv1 = process.argv[1];
    process.argv[1] = path.join(wrongTarget, 'bin', 'openclaw');
    try {
      ensureBncrOpenClawSdkResolution(
        pluginDir,
        makeRequire(() => {
          const error = new Error('sdk not resolvable in this test');
          error.code = 'MODULE_NOT_FOUND';
          throw error;
        }),
      );
      assert.equal(await readlink(linkPath), wrongTarget);
    } finally {
      process.argv[1] = previousArgv1;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime discovery accepts the plugin root symlink when called from dist', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-fast-path-dist-'));
  try {
    const pluginRoot = path.join(root, 'plugin');
    const distDir = path.join(pluginRoot, 'dist');
    const targetRoot = path.join(root, 'openclaw');
    const linkPath = path.join(pluginRoot, 'node_modules', 'openclaw');
    await mkdir(path.join(pluginRoot, 'node_modules'), { recursive: true });
    await mkdir(distDir, { recursive: true });
    await mkdir(path.join(targetRoot, 'dist', 'plugin-sdk'), { recursive: true });
    await writeFile(
      path.join(targetRoot, 'package.json'),
      JSON.stringify({ name: 'openclaw', version: '0.0.0-test' }),
    );
    await writeFile(path.join(targetRoot, 'dist', 'plugin-sdk', 'core.js'), 'export {};\n');
    await symlink(targetRoot, linkPath, 'dir');

    const calls = [];
    const previousArgv1 = process.argv[1];
    process.argv[1] = path.join(targetRoot, 'bin', 'openclaw');
    const pluginRequire = makeRequire((specifier) => {
      calls.push(specifier);
      throw new Error('sdk not resolvable in this test');
    });

    try {
      ensureBncrOpenClawSdkResolution(distDir, pluginRequire);
    } finally {
      process.argv[1] = previousArgv1;
    }

    assert.deepEqual(calls, ['openclaw/plugin-sdk/core']);
    assert.equal(await readlink(linkPath), targetRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime discovery rejects a runtime root with incomplete package metadata', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-fast-path-metadata-'));
  try {
    const pluginDir = path.join(root, 'plugin');
    const targetRoot = path.join(root, 'openclaw');
    const linkPath = path.join(pluginDir, 'node_modules', 'openclaw');
    const wrongTarget = path.join(root, 'wrong-openclaw');
    await mkdir(path.join(pluginDir, 'node_modules'), { recursive: true });
    await mkdir(targetRoot, { recursive: true });
    await mkdir(wrongTarget, { recursive: true });
    await writeFile(path.join(targetRoot, 'package.json'), JSON.stringify({ name: 'openclaw' }));
    await writeFile(
      path.join(wrongTarget, 'package.json'),
      JSON.stringify({ name: 'openclaw', version: '0.0.0-test' }),
    );
    await symlink(targetRoot, linkPath, 'dir');

    const previousArgv1 = process.argv[1];
    process.argv[1] = path.join(targetRoot, 'bin', 'openclaw');
    try {
      ensureBncrOpenClawSdkResolution(
        pluginDir,
        makeRequire(() => {
          const error = new Error('sdk not resolvable in this test');
          error.code = 'MODULE_NOT_FOUND';
          throw error;
        }),
      );
    } catch (error) {
      assert.match(String(error), /refusing to replace existing OpenClaw symlink/);
    } finally {
      process.argv[1] = previousArgv1;
    }

    assert.equal(await readlink(linkPath), targetRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime root discovery survives a host layout change', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-host-layout-'));
  try {
    const movedRoot = path.join(
      root,
      'opt',
      'vendor',
      'openclaw',
      'lib',
      'node_modules',
      'openclaw',
    );
    const binDir = path.join(movedRoot, 'bin');
    await mkdir(binDir, { recursive: true });
    await writeFile(
      path.join(movedRoot, 'package.json'),
      JSON.stringify({ name: 'openclaw', version: '0.0.0-test' }),
    );

    assert.deepEqual(readOpenClawPackageRoot(path.join(binDir, 'openclaw')), [movedRoot]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime root discovery follows a wrapper symlink through realpath', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-wrapper-'));
  try {
    const realRoot = path.join(root, 'real', 'openclaw');
    const wrapperRoot = path.join(root, 'wrapper', 'openclaw');
    await mkdir(path.join(realRoot, 'bin'), { recursive: true });
    await mkdir(path.dirname(wrapperRoot), { recursive: true });
    await writeFile(
      path.join(realRoot, 'package.json'),
      JSON.stringify({ name: 'openclaw', version: '0.0.0-test' }),
    );
    await symlink(realRoot, wrapperRoot, 'dir');

    assert.deepEqual(readOpenClawPackageRoot(path.join(wrapperRoot, 'bin', 'openclaw')), [
      await realpath(realRoot),
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('trusted link check rejects a stale symlink after host relocation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-relocated-'));
  try {
    const pluginDir = path.join(root, 'plugin');
    const oldRoot = path.join(root, 'old', 'openclaw');
    const newRoot = path.join(root, 'new', 'openclaw');
    const linkPath = path.join(pluginDir, 'node_modules', 'openclaw');
    await mkdir(path.join(pluginDir, 'node_modules'), { recursive: true });
    await mkdir(path.join(oldRoot, 'bin'), { recursive: true });
    await mkdir(path.join(newRoot, 'bin'), { recursive: true });
    for (const target of [oldRoot, newRoot]) {
      await writeFile(
        path.join(target, 'package.json'),
        JSON.stringify({ name: 'openclaw', version: '0.0.0-test' }),
      );
    }
    await symlink(oldRoot, linkPath, 'dir');

    const previousArgv1 = process.argv[1];
    process.argv[1] = path.join(newRoot, 'bin', 'openclaw');
    try {
      assert.equal(hasUsableOpenClawLink(pluginDir), false);
    } finally {
      process.argv[1] = previousArgv1;
    }

    assert.equal(await readlink(linkPath), oldRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('trusted link check accepts a wrapper symlink resolving to the runtime root', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-wrapper-link-'));
  try {
    const pluginDir = path.join(root, 'plugin');
    const realRoot = path.join(root, 'real', 'openclaw');
    const wrapperRoot = path.join(root, 'wrapper', 'openclaw');
    const linkPath = path.join(pluginDir, 'node_modules', 'openclaw');
    await mkdir(path.join(pluginDir, 'node_modules'), { recursive: true });
    await mkdir(path.join(realRoot, 'bin'), { recursive: true });
    await mkdir(path.dirname(wrapperRoot), { recursive: true });
    await writeFile(
      path.join(realRoot, 'package.json'),
      JSON.stringify({ name: 'openclaw', version: '0.0.0-test' }),
    );
    await symlink(realRoot, wrapperRoot, 'dir');
    await symlink(wrapperRoot, linkPath, 'dir');

    const previousArgv1 = process.argv[1];
    process.argv[1] = path.join(wrapperRoot, 'bin', 'openclaw');
    try {
      assert.equal(hasUsableOpenClawLink(pluginDir), true);
    } finally {
      process.argv[1] = previousArgv1;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime root SDK repair runs before falling back to filesystem scanning', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bncr-runtime-root-sdk-'));
  try {
    const pluginDir = path.join(root, 'plugin');
    const targetRoot = await realpath(await mkdtemp(path.join(root, 'openclaw-')));
    const sdkDir = path.join(targetRoot, 'exports', 'plugin-sdk');
    const linkPath = path.join(pluginDir, 'node_modules', 'openclaw');
    await mkdir(path.join(pluginDir, 'node_modules'), { recursive: true });
    await mkdir(sdkDir, { recursive: true });
    await writeFile(
      path.join(targetRoot, 'package.json'),
      JSON.stringify({
        name: 'openclaw',
        version: '0.0.0-test',
        type: 'module',
        exports: {
          './plugin-sdk/core': './exports/plugin-sdk/core.js',
        },
      }),
    );
    await writeFile(path.join(sdkDir, 'core.js'), 'export {};\n');
    await symlink(path.join(root, 'missing-openclaw'), linkPath, 'dir');

    const previousArgv1 = process.argv[1];
    process.argv[1] = path.join(targetRoot, 'bin', 'openclaw');
    let resolveCalls = 0;
    try {
      ensureBncrOpenClawSdkResolution(
        pluginDir,
        makeRequire(() => {
          resolveCalls += 1;
          const error = new Error('sdk not resolvable in this test');
          error.code = 'MODULE_NOT_FOUND';
          throw error;
        }),
      );
    } catch (error) {
      assert.match(String(error), /could not bind it from/);
    } finally {
      process.argv[1] = previousArgv1;
    }

    assert.equal(resolveCalls, 1);
    assert.equal(await readlink(linkPath), path.join(root, 'missing-openclaw'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

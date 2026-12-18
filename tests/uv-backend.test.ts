import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildIsolatedPythonEnv,
  buildUvToolEnv,
  ensureUvEnvironment,
  parseUvLockRootMetadata,
  resolvePythonVersionFromLock,
  venvPythonPath,
  type UvProgressEvent
} from '../src/main/agent/envs/uv'

test('uv helpers build isolated UTF-8 Python env and managed cache paths', () => {
  const pyEnv = buildIsolatedPythonEnv('/envs/clinical/venv')
  assert.equal(pyEnv.PYTHONUTF8, '1')
  assert.equal(pyEnv.PYTHONIOENCODING, 'utf-8')
  assert.equal(pyEnv.PYTHONNOUSERSITE, '1')

  assert.equal(
    venvPythonPath('/envs/a/venv', 'win32-x64'),
    join('/envs/a/venv', 'Scripts', 'python.exe')
  )
  assert.equal(
    venvPythonPath('/envs/a/venv', 'darwin-arm64'),
    join('/envs/a/venv', 'bin', 'python')
  )

  const prevVenv = process.env.VIRTUAL_ENV
  const prevPyPath = process.env.PYTHONPATH
  process.env.VIRTUAL_ENV = '/dirty/venv'
  process.env.PYTHONPATH = '/dirty/site'
  try {
    const toolEnv = buildUvToolEnv('/phi-root')
    assert.equal(toolEnv.UV_CACHE_DIR, join('/phi-root', 'cache', 'uv'))
    assert.equal(toolEnv.UV_PYTHON_INSTALL_DIR, join('/phi-root', 'runtimes', 'python'))
    assert.equal(toolEnv.UV_NO_BUILD, '1')
    assert.equal(toolEnv.VIRTUAL_ENV, undefined)
    assert.equal(toolEnv.PYTHONPATH, undefined)
  } finally {
    if (prevVenv === undefined) delete process.env.VIRTUAL_ENV
    else process.env.VIRTUAL_ENV = prevVenv
    if (prevPyPath === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = prevPyPath
  }
})

test('ensureUvEnvironment enforces --require-hashes --only-binary :all:, supports mirror, and caches ready state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-uv-test-'))
  const specDir = join(root, 'spec')
  try {
    await mkdir(specDir, { recursive: true })
    await writeFile(join(specDir, 'uv.lock'), 'version = 1\n', 'utf8')

    const calls: string[][] = []
    const progress: UvProgressEvent[] = []
    const fakeRunUv = async (args: string[]): Promise<string> => {
      calls.push(args)
      if (args[0] === 'venv') {
        const venvTarget = args[args.length - 1]
        await mkdir(join(venvTarget, 'bin'), { recursive: true })
        await writeFile(join(venvTarget, 'bin', 'python'), '#!/bin/sh\n', 'utf8')
      }
      return ''
    }

    const res1 = await ensureUvEnvironment({
      root,
      envId: 'clinical',
      specDir,
      platform: 'darwin-arm64',
      indexUrl: 'https://pypi.tuna.tsinghua.edu.cn/simple',
      onProgress: (e) => progress.push(e),
      runUv: fakeRunUv
    })

    assert.equal(res1.created, true)
    assert.equal(calls.length, 3)
    assert.equal(calls[0][0], 'venv')
    assert.equal(calls[0][calls[0].indexOf('--python') + 1], '3.14')
    assert.ok(calls[0].includes('--managed-python'))
    assert.ok(calls[0].includes('--relocatable'))
    assert.equal(calls[1][0], 'export')
    assert.ok(calls[1].includes('--frozen'))
    assert.ok(calls[1].includes('--emit-find-links'))
    assert.equal(calls[2][0], 'pip')
    assert.ok(calls[2].includes('--require-hashes'))
    assert.ok(calls[2].includes('--only-binary'))
    assert.ok(calls[2].includes(':all:'))
    assert.ok(calls[2].includes('https://pypi.tuna.tsinghua.edu.cn/simple'))
    assert.equal(progress[progress.length - 1]?.phase, 'done')

    // Second call hits fast path without invoking uv again
    const res2 = await ensureUvEnvironment({
      root,
      envId: 'clinical',
      specDir,
      platform: 'darwin-arm64',
      runUv: fakeRunUv
    })
    assert.equal(res2.created, false)
    assert.equal(calls.length, 3)

    // Removing the venv python binary invalidates the fast path and triggers rebuild
    rmSync(res2.pythonPath, { force: true })
    const res3 = await ensureUvEnvironment({
      root,
      envId: 'clinical',
      specDir,
      platform: 'darwin-arm64',
      runUv: fakeRunUv
    })
    assert.equal(res3.created, true)
    assert.equal(calls.length, 6)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parseUvLockRootMetadata extracts root metadata and normalizes non-dot virtual paths', () => {
  const lockText = [
    'version = 1',
    'requires-python = ">=3.11,<3.13"',
    '',
    '[[package]]',
    'name = "numpy"',
    'version = "2.1.0"',
    'source = { registry = "https://pypi.org/simple" }',
    '',
    '[[package]]',
    'name = "phi-single-cell"',
    'version = "2.0.0"',
    'source = { virtual = "envs/single-cell" }',
    ''
  ].join('\n')

  const parsed = parseUvLockRootMetadata(lockText)
  assert.ok(parsed)
  assert.equal(parsed.name, 'phi-single-cell')
  assert.equal(parsed.version, '2.0.0')
  assert.equal(parsed.requiresPython, '>=3.11,<3.13')
  assert.ok(parsed.normalizedLockText.includes('source = { virtual = "." }'))
})

test('ensureUvEnvironment recovers when uv export panics with could not find root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-uv-recover-'))
  const specDir = join(root, 'spec')
  try {
    await mkdir(specDir, { recursive: true })
    await writeFile(
      join(specDir, 'uv.lock'),
      [
        'version = 1',
        'requires-python = ">=3.12,<3.13"',
        '',
        '[[package]]',
        'name = "phi-single-cell"',
        'version = "2.0.0"',
        'source = { virtual = "." }',
        ''
      ].join('\n'),
      'utf8'
    )

    const exportCwds: Array<string | undefined> = []
    let exportAttempts = 0
    const fakeRunUv = async (
      args: string[],
      opts: { cwd?: string; env: NodeJS.ProcessEnv }
    ): Promise<string> => {
      if (args[0] === 'venv') {
        await mkdir(join(args[args.length - 1], 'bin'), { recursive: true })
        return ''
      }
      if (args[0] === 'export') {
        exportAttempts += 1
        exportCwds.push(opts.cwd)
        if (exportAttempts === 1) {
          throw new Error(
            "uv export --frozen exited with 101\nthread 'main2' panicked at crates/uv-resolver/src/lock/export/mod.rs:77:18:\ncould not find root"
          )
        }
        return ''
      }
      return ''
    }

    const res = await ensureUvEnvironment({
      root,
      envId: 'single-cell',
      specDir,
      platform: 'darwin-arm64',
      runUv: fakeRunUv
    })

    assert.equal(res.created, true)
    assert.equal(exportAttempts, 2)
    assert.equal(exportCwds[0], specDir)
    assert.ok(exportCwds[1] && exportCwds[1] !== specDir)
    assert.equal(existsSync(join(root, 'envs', 'single-cell', 'export-spec')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolvePythonVersionFromLock extracts Python minor version from uv.lock requires-python', () => {
  assert.equal(
    resolvePythonVersionFromLock('version = 1\nrequires-python = "==3.14.*"\n\n[[package]]\n'),
    '3.14'
  )
  assert.equal(
    resolvePythonVersionFromLock('version = 1\nrequires-python = ">=3.12,<3.13"\n\n[[package]]\n'),
    '3.12'
  )
  assert.equal(resolvePythonVersionFromLock('version = 1\n\n[[package]]\n'), undefined)
})

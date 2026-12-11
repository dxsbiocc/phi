import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildIsolatedPythonEnv,
  buildUvToolEnv,
  ensureUvEnvironment,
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
    assert.ok(calls[0].includes('--managed-python'))
    assert.ok(calls[0].includes('--relocatable'))
    assert.equal(calls[1][0], 'export')
    assert.ok(calls[1].includes('--frozen'))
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
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

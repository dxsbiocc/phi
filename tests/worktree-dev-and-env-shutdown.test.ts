import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { isFileLoadingAllowed, resolveConfig } from 'vite'

import { resolveRendererFsAllow } from '../electron.vite.config'
import {
  ENVIRONMENT_SERVICE_DISPOSED_MESSAGE,
  isEnvironmentServiceDisposedError
} from '../src/main/agent/environment/background'
import { registerEnvironmentIpc } from '../src/main/ipc/environment-ipc'
import type { EnvironmentSnapshot } from '../src/shared/environmentTypes'
import { IPC } from '../src/shared/ipcChannels'

test('resolveRendererFsAllow permits symlinked worktree node_modules without opening parent roots', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'phi-vite-fs-allow-'))
  try {
    const sharedNodeModules = join(tempRoot, 'main-repo', 'node_modules')
    const fontFile = join(
      sharedNodeModules,
      '@fontsource-variable',
      'dm-sans',
      'files',
      'dm-sans-latin-wght-normal.woff2'
    )
    const siblingSecret = join(tempRoot, 'main-repo', 'private-notes.txt')
    const worktreeDir = join(tempRoot, 'main-repo', '.worktrees', 'feat-branch')

    mkdirSync(join(sharedNodeModules, '@fontsource-variable', 'dm-sans', 'files'), {
      recursive: true
    })
    writeFileSync(fontFile, 'woff2')
    writeFileSync(siblingSecret, 'do-not-serve')
    mkdirSync(worktreeDir, { recursive: true })
    writeFileSync(join(worktreeDir, 'package.json'), '{"name":"phi-worktree"}\n')
    writeFileSync(join(worktreeDir, '.git'), 'gitdir: ../../.git/worktrees/feat-branch\n')
    symlinkSync(sharedNodeModules, join(worktreeDir, 'node_modules'), 'dir')

    const allow = resolveRendererFsAllow(worktreeDir)
    const realFontFile = realpathSync(fontFile)
    const realSiblingSecret = realpathSync(siblingSecret)

    const resolvedConfig = await resolveConfig(
      {
        configFile: false,
        root: worktreeDir,
        server: {
          fs: {
            strict: true,
            allow
          }
        }
      },
      'serve'
    )
    assert.equal(
      isFileLoadingAllowed(resolvedConfig, realFontFile),
      true,
      'Vite dev server must allow fonts resolved through a worktree node_modules symlink'
    )
    assert.equal(
      isFileLoadingAllowed(resolvedConfig, realSiblingSecret),
      false,
      'Vite dev server must not open arbitrary sibling files outside the worktree and node_modules'
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('resolveRendererFsAllow covers the active repository node_modules realpath', () => {
  const allow = resolveRendererFsAllow(resolve())
  const realNodeModules = realpathSync(resolve('node_modules'))
  assert.ok(
    allow.includes(realNodeModules),
    `expected ${realNodeModules} to be included in renderer.server.fs.allow`
  )
})

test('registerEnvironmentIpc quietly falls back to cached snapshot when disposed during shutdown', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'phi-env-ipc-shutdown-'))
  try {
    const cached: EnvironmentSnapshot = {
      scannedAt: '2026-12-26T00:00:00.000Z',
      firstScanCompleted: true,
      summaryDismissed: true,
      tools: [{ id: 'docker', label: 'Docker', status: 'ready', source: 'detected' }],
      hostDependencies: [],
      hostTools: []
    }
    writeFileSync(join(tempRoot, 'environment.json'), JSON.stringify(cached))

    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const disposedError = new Error(ENVIRONMENT_SERVICE_DISPOSED_MESSAGE)
    assert.equal(isEnvironmentServiceDisposedError(disposedError), true)
    assert.equal(isEnvironmentServiceDisposedError(new Error('probe crashed')), false)

    registerEnvironmentIpc({
      ipcMain: {
        handle(channel, listener) {
          handlers.set(channel, listener as (...args: unknown[]) => unknown)
        }
      },
      agentDir: tempRoot,
      environment: {
        get: () => Promise.reject(disposedError),
        redetect: () => Promise.reject(disposedError),
        dismissSummary: () => Promise.reject(disposedError),
        setToolPath: () => Promise.reject(disposedError)
      },
      getActiveWindow: () => null,
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] })
      },
      getUiLanguage: () => 'zh-CN'
    })

    const getResult = (await handlers.get(IPC.environment.get)?.({})) as {
      snapshot: EnvironmentSnapshot
      showSummary: boolean
    }
    assert.equal(getResult.showSummary, false)
    assert.deepEqual(getResult.snapshot, cached)

    const dismissResult = (await handlers.get(IPC.environment.dismissSummary)?.(
      {}
    )) as EnvironmentSnapshot
    assert.deepEqual(dismissResult, cached)

    await assert.rejects(
      async () => handlers.get(IPC.environment.redetect)?.({}),
      /Environment service is disposed/
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('registerEnvironmentIpc still rethrows unexpected environment:get failures', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  registerEnvironmentIpc({
    ipcMain: {
      handle(channel, listener) {
        handlers.set(channel, listener as (...args: unknown[]) => unknown)
      }
    },
    environment: {
      get: () => Promise.reject(new Error('Environment worker exited with code 1')),
      redetect: () => Promise.reject(new Error('unused')),
      dismissSummary: () => Promise.reject(new Error('unused')),
      setToolPath: () => Promise.reject(new Error('unused'))
    },
    getActiveWindow: () => null,
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] })
    },
    getUiLanguage: () => 'zh-CN'
  })

  await assert.rejects(
    async () => handlers.get(IPC.environment.get)?.({}),
    /Environment worker exited with code 1/
  )
})

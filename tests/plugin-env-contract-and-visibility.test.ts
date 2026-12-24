import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import {
  buildEnvBuildTool,
  formatEnvBuildReadyMessage,
  normalizePluginEnvironmentRef,
  resolveLocalEnvPythonPath
} from '../src/main/agent/content/env-build-tool'
import { dispatchEnvironmentBuild } from '../src/main/agent/content/env-host-dispatch'
import { tryEstimateBuild } from '../src/main/agent/envs/estimate'
import { resolveRemoteEnvPythonPath } from '../src/main/agent/remote-runtime/environment-record'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { indexRemoteReadyHostsByRef } from '../src/renderer/src/features/environment/lib/environmentPanel'
import {
  clearRemoteReadyHostsCache,
  invalidateRemoteHostEnvironmentCache,
  readRemoteReadyHostsCache,
  refreshRemoteReadyHostsCache,
  updateRemoteHostEnvironmentCache
} from '../src/renderer/src/lib/remoteEnvironmentCache'
import { InstalledEnvironmentsSection } from '../src/renderer/src/features/environment/components/InstalledEnvironmentsSection'
import type { ManagedEnvironmentEntry } from '../src/shared/environmentTypes'

test('normalizePluginEnvironmentRef accepts plugin:<pluginId>/<envName> and rejects conflicting pluginId', () => {
  assert.deepEqual(
    normalizePluginEnvironmentRef('plugin:spatial-transcriptomics/spatial-transcriptomics'),
    {
      ref: 'plugin:spatial-transcriptomics',
      pluginId: 'spatial-transcriptomics'
    }
  )
  assert.deepEqual(normalizePluginEnvironmentRef('plugin:viz', 'visualization'), {
    ref: 'plugin:viz',
    pluginId: 'visualization'
  })
  assert.deepEqual(normalizePluginEnvironmentRef('phi:python@1'), {
    ref: 'phi:python@1'
  })
  assert.throws(
    () => normalizePluginEnvironmentRef('plugin:spatial-transcriptomics/st', 'other-plugin'),
    /conflicting pluginId/
  )
})

test('env_build tool and dispatchEnvironmentBuild normalize qualified plugin:<id>/<env> refs before RPC', async () => {
  const captured: Array<{ method: string; params: Record<string, unknown> }> = []
  const tool = buildEnvBuildTool(
    async (method, params) => {
      captured.push({ method, params: params as Record<string, unknown> })
      return {
        status: 'ready',
        ref: 'plugin:spatial-transcriptomics',
        envId: '46f7f00006fb40c0caab8c7a59f76144b4c0c9843af4d240623b983280d7088c',
        backend: 'uv',
        pythonPath:
          '/home/dev/.phi/runtime/envs/46f7f00006fb40c0caab8c7a59f76144b4c0c9843af4d240623b983280d7088c/venv/bin/python',
        message: formatEnvBuildReadyMessage({
          ref: 'plugin:spatial-transcriptomics',
          envId: '46f7f00006fb40c0caab8c7a59f76144b4c0c9843af4d240623b983280d7088c',
          remote: true,
          backend: 'uv',
          pythonPath:
            '/home/dev/.phi/runtime/envs/46f7f00006fb40c0caab8c7a59f76144b4c0c9843af4d240623b983280d7088c/venv/bin/python'
        })
      }
    },
    { runtimeSessionId: 'rt-1' }
  )

  const res = await tool.execute(
    'call-1',
    {
      ref: 'plugin:spatial-transcriptomics/spatial-transcriptomics',
      reason: 'Build spatial env'
    },
    undefined,
    { cwd: '/data/task' } as Parameters<typeof tool.execute>[3],
    undefined
  )

  assert.equal(res.isError, undefined)
  assert.equal(captured.length, 1)
  assert.equal(captured[0]?.method, 'environments.build')
  assert.equal(captured[0]?.params.ref, 'plugin:spatial-transcriptomics')
  assert.equal(captured[0]?.params.pluginId, 'spatial-transcriptomics')
  assert.match(res.content[0]?.text ?? '', /\/venv\/bin\/python/)
  assert.match(res.content[0]?.text ?? '', /Specialist/)

  let dispatchedRemote: Record<string, unknown> | undefined
  await dispatchEnvironmentBuild(
    {
      runtimeSessionId: 'rt-1',
      ref: 'plugin:spatial-transcriptomics/spatial-transcriptomics'
    },
    {
      agentDir: '/tmp/nonexistent-agent-dir',
      builds: undefined,
      confirmBuild: undefined,
      ownsRemote: () => true,
      buildRemote: async (p) => {
        dispatchedRemote = p as Record<string, unknown>
        return { status: 'ready', ref: 'plugin:spatial-transcriptomics', message: 'ok' }
      }
    }
  )
  assert.equal(dispatchedRemote?.ref, 'plugin:spatial-transcriptomics')
  assert.equal(dispatchedRemote?.pluginId, 'spatial-transcriptomics')
})

test('tryEstimateBuild counts locked packages in uv.lock and r.lock.json instead of returning 0', () => {
  const uvLock = [
    'version = 1',
    '[[package]]',
    'name = "phi-env-spatial-transcriptomics"',
    'version = "0.1.0"',
    'source = { virtual = "." }',
    '',
    '[[package]]',
    'name = "scanpy"',
    'version = "1.12.5"',
    'source = { registry = "https://pypi.org/simple" }',
    '',
    '[[package]]',
    'name = "anndata"',
    'version = "0.13.5"',
    'source = { registry = "https://pypi.org/simple" }'
  ].join('\n')

  assert.deepEqual(tryEstimateBuild('/tmp/unused-root', uvLock), {
    packages: 2,
    cachedPackages: 0
  })

  const rLock = JSON.stringify({
    Packages: {
      Seurat: { Version: '5.1.0' },
      ggplot2: { Version: '3.5.1' },
      dplyr: { Version: '1.1.4' }
    }
  })
  assert.deepEqual(tryEstimateBuild('/tmp/unused-root', rLock), {
    packages: 3,
    cachedPackages: 0
  })
})

test('indexRemoteReadyHostsByRef and InstalledEnvironmentsSection surface remote-ready badges', () => {
  setUiLanguage('zh-CN')
  const remoteByRef = indexRemoteReadyHostsByRef([
    {
      hostLabel: 'GPU',
      environments: [
        {
          ref: 'project:remote-46f7f000',
          baseRef: 'plugin:spatial-transcriptomics',
          state: 'ready',
          aliases: ['plugin:spatial-transcriptomics']
        },
        {
          ref: 'project:remote-incomplete',
          baseRef: 'plugin:clinical',
          state: 'incomplete'
        }
      ]
    }
  ])

  assert.deepEqual(remoteByRef['plugin:spatial-transcriptomics'], ['GPU'])
  assert.equal(remoteByRef['plugin:clinical'], undefined)

  const entry: ManagedEnvironmentEntry = {
    ref: 'plugin:spatial-transcriptomics',
    envId: 'plugin-spatial-transcriptomics-spatial-transcriptomics-1234567890ab',
    state: 'absent',
    source: 'plugin',
    pluginId: 'spatial-transcriptomics',
    ownerLabel: 'Spatial Transcriptomics',
    label: 'spatial-transcriptomics',
    packages: [],
    referrers: [],
    consumers: [{ kind: 'plugin', name: 'spatial-transcriptomics' }],
    estimate: { packages: 142, cachedPackages: 0 }
  }

  const theme = createTheme()
  const html = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(InstalledEnvironmentsSection, {
        environments: [entry],
        loading: false,
        busyEnvId: null,
        checkingEnvId: null,
        trimmingCache: false,
        checkResults: {},
        remoteReadyHostsByRef: remoteByRef,
        remoteHostCount: 1,
        onOpenRemoteSettings: () => undefined,
        onBuild: () => undefined,
        onRemove: () => undefined,
        onOpen: () => undefined,
        onClean: () => undefined,
        onTrimCache: () => undefined
      })
    )
  )

  assert.match(html, /远程已就绪 · GPU/)
  assert.match(html, /管理远程环境/)
  assert.match(html, /142 个包/)
})

test('resolveRemoteEnvPythonPath omits pythonPath for R-only environments and handles uv/conda', () => {
  assert.equal(
    resolveRemoteEnvPythonPath({
      ref: 'plugin:spatial-transcriptomics',
      prefix: '/home/dev/.phi/runtime/envs/abc',
      backend: 'uv'
    }),
    '/home/dev/.phi/runtime/envs/abc/venv/bin/python'
  )
  assert.equal(
    resolveRemoteEnvPythonPath({
      ref: 'phi:r@1',
      prefix: '/home/dev/.phi/runtime/envs/r1',
      backend: 'conda',
      packages: ['r-base=4.3.3', 'r-ggplot2']
    }),
    undefined
  )
  assert.equal(
    resolveRemoteEnvPythonPath({
      ref: 'plugin:bulk-rna-seq',
      prefix: '/home/dev/.phi/runtime/envs/r2',
      backend: 'conda',
      packages: ['bioconductor-deseq2']
    }),
    undefined
  )
  assert.equal(
    resolveRemoteEnvPythonPath({
      ref: 'plugin:mixed',
      prefix: '/home/dev/.phi/runtime/envs/mix',
      backend: 'conda',
      packages: ['r-base=4.3.3', 'python=3.11']
    }),
    '/home/dev/.phi/runtime/envs/mix/bin/python'
  )
})

test('resolveLocalEnvPythonPath uses POSIX paths for WSL2 even on Windows host', () => {
  assert.equal(
    resolveLocalEnvPythonPath('/home/user/.phi/runtime/envs/env1', 'uv', 'wsl2', 'win32'),
    '/home/user/.phi/runtime/envs/env1/venv/bin/python'
  )
  assert.equal(
    resolveLocalEnvPythonPath('/home/user/.phi/runtime/envs/env2', 'conda', 'wsl2', 'win32'),
    '/home/user/.phi/runtime/envs/env2/bin/python'
  )
  assert.equal(
    resolveLocalEnvPythonPath('/home/user/.phi/runtime/envs/env3', 'r-yaml', 'wsl2', 'win32'),
    undefined
  )
})

test('tryEstimateBuild supports CRLF uv.lock (ignoring subtables) and nested/inline r.yaml', () => {
  const crlfUvLock = [
    'version = 1',
    '[[package]]',
    'name = "root"',
    'source = { editable = "." }',
    '[[package]]',
    'name = "numpy"',
    'source = { registry = "https://pypi.org/simple" }',
    '[package.metadata]',
    'source = { editable = "nested-metadata" }'
  ].join('\r\n')
  assert.deepEqual(tryEstimateBuild('/tmp/unused', crlfUvLock), {
    packages: 1,
    cachedPackages: 0
  })

  const nestedRYaml = [
    'r_version: "4.4.1"',
    'packages:',
    '  - name: ggplot2',
    '    deps:',
    '      - rlang',
    '      - cli',
    '  - name: dplyr',
    'notes: "ok"'
  ].join('\n')
  assert.deepEqual(tryEstimateBuild('/tmp/unused', nestedRYaml), {
    packages: 2,
    cachedPackages: 0
  })

  assert.deepEqual(
    tryEstimateBuild('/tmp/unused', 'packages: [ggplot2, dplyr, Seurat] # core R packages\n'),
    {
      packages: 3,
      cachedPackages: 0
    }
  )
  assert.deepEqual(tryEstimateBuild('/tmp/unused', 'packages: []\n'), {
    packages: 0,
    cachedPackages: 0
  })
})

test('refreshRemoteReadyHostsCache uses per-host TTL caching, skips negative caching, and prevents stale overwrites', async () => {
  clearRemoteReadyHostsCache()
  let hostListCalls = 0
  let envListCalls = 0
  let now = 10_000

  const api = {
    listRemoteHosts: async () => {
      hostListCalls += 1
      return [{ id: 'gpu-1', label: 'GPU' }]
    },
    listRemoteManagedEnvironments: async () => {
      envListCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 10))
      return {
        environments: [
          {
            ref: 'project:remote-1',
            baseRef: 'plugin:spatial-transcriptomics',
            state: 'ready' as const,
            aliases: ['plugin:spatial-transcriptomics']
          }
        ]
      }
    }
  }

  const [first, second] = await Promise.all([
    refreshRemoteReadyHostsCache(api, { activeRemoteHostId: 'gpu-1', now: () => now }),
    refreshRemoteReadyHostsCache(api, { activeRemoteHostId: 'gpu-1', now: () => now })
  ])
  assert.equal(hostListCalls, 1)
  assert.equal(envListCalls, 1)
  assert.deepEqual(first.byRef['plugin:spatial-transcriptomics'], ['GPU'])
  assert.deepEqual(second, first)

  // Switching to a local project (activeRemoteHostId = undefined) still hits per-host cache: 0 SSH calls.
  now += 30_000
  const switched = await refreshRemoteReadyHostsCache(api, {
    activeRemoteHostId: undefined,
    now: () => now
  })
  assert.equal(hostListCalls, 1)
  assert.equal(envListCalls, 1)
  assert.deepEqual(switched.byRef['plugin:spatial-transcriptomics'], ['GPU'])

  // Direct single-host cache update from Settings -> Remote reflects immediately without SSH.
  updateRemoteHostEnvironmentCache('gpu-1', 'GPU', [], { now })
  const afterDirectUpdate = await refreshRemoteReadyHostsCache(api, {
    activeRemoteHostId: 'gpu-1',
    now: () => now
  })
  assert.equal(envListCalls, 1)
  assert.equal(afterDirectUpdate.byRef['plugin:spatial-transcriptomics'], undefined)

  // Single-host invalidation forces re-probe only after invalidation.
  invalidateRemoteHostEnvironmentCache('gpu-1')
  await refreshRemoteReadyHostsCache(api, { activeRemoteHostId: 'gpu-1', now: () => now })
  assert.equal(envListCalls, 2)

  // Transient SSH failure must NOT be negatively cached.
  clearRemoteReadyHostsCache()
  let shouldFail = true
  let failProbes = 0
  const flakyApi = {
    listRemoteHosts: async () => [{ id: 'gpu-1', label: 'GPU' }],
    listRemoteManagedEnvironments: async () => {
      failProbes += 1
      if (shouldFail) throw new Error('ssh timeout')
      return {
        environments: [
          {
            ref: 'project:r1',
            baseRef: 'plugin:spatial-transcriptomics',
            state: 'ready' as const
          }
        ]
      }
    }
  }
  const failed = await refreshRemoteReadyHostsCache(flakyApi, { now: () => now })
  assert.deepEqual(failed.byRef, {})
  shouldFail = false
  const recovered = await refreshRemoteReadyHostsCache(flakyApi, { now: () => now })
  assert.equal(failProbes, 2)
  assert.deepEqual(recovered.byRef['plugin:spatial-transcriptomics'], ['GPU'])

  // Generation guard: a slower earlier probe must not overwrite a newer forced refresh.
  clearRemoteReadyHostsCache()
  let resolveSlow!: (v: {
    environments: Array<{ ref: string; baseRef: string; state: 'ready' }>
  }) => void
  let callNum = 0
  const racingApi = {
    listRemoteHosts: async () => [{ id: 'gpu-1', label: 'GPU' }],
    listRemoteManagedEnvironments: async () => {
      callNum += 1
      if (callNum === 1) {
        return new Promise<{
          environments: Array<{ ref: string; baseRef: string; state: 'ready' }>
        }>((resolve) => {
          resolveSlow = resolve
        })
      }
      return {
        environments: [{ ref: 'project:new', baseRef: 'plugin:new-env', state: 'ready' as const }]
      }
    }
  }
  const slowPromise = refreshRemoteReadyHostsCache(racingApi, { now: () => now })
  await new Promise((resolve) => setTimeout(resolve, 0))
  const fastResult = await refreshRemoteReadyHostsCache(racingApi, { force: true, now: () => now })
  assert.deepEqual(fastResult.byRef['plugin:new-env'], ['GPU'])
  resolveSlow({
    environments: [{ ref: 'project:old', baseRef: 'plugin:old-env', state: 'ready' }]
  })
  await slowPromise
  const finalCached = await refreshRemoteReadyHostsCache(racingApi, { now: () => now })
  assert.deepEqual(finalCached.byRef['plugin:new-env'], ['GPU'])
  assert.equal(finalCached.byRef['plugin:old-env'], undefined)

  // Partial cache hit: if host B is offline, host A's cached data is still immediately readable.
  clearRemoteReadyHostsCache()
  const partialApi = {
    listRemoteHosts: async () => [
      { id: 'gpu-ok', label: 'GPU-OK' },
      { id: 'gpu-offline', label: 'GPU-OFFLINE' }
    ],
    listRemoteManagedEnvironments: async (hostId: string) => {
      if (hostId === 'gpu-offline') throw new Error('offline')
      return {
        environments: [
          { ref: 'project:ok', baseRef: 'plugin:spatial-transcriptomics', state: 'ready' as const }
        ]
      }
    }
  }
  await refreshRemoteReadyHostsCache(partialApi, { now: () => now })
  const immediatePartial = readRemoteReadyHostsCache(undefined, now)
  assert.equal(immediatePartial?.hostCount, 2)
  assert.deepEqual(immediatePartial?.byRef['plugin:spatial-transcriptomics'], ['GPU-OK'])

  clearRemoteReadyHostsCache()
})

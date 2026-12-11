import assert from 'node:assert/strict'
import test from 'node:test'

import {
  PluginInstallJobs,
  type PluginInstallJobHandle
} from '../src/main/agent/plugins/plugin-install-jobs'

function jobsAt(maxFinished?: number): PluginInstallJobs {
  let tick = 0
  return new PluginInstallJobs({
    ...(maxFinished === undefined ? {} : { maxFinished }),
    now: () => {
      tick += 1
      return new Date(Date.UTC(2026, 9, 15, 10, 0, 0) + tick * 1000)
    }
  })
}

function start(
  jobs: PluginInstallJobs,
  pluginId = 'phi-demo',
  overrides: Partial<{
    title: string
    version: string
    action: 'install' | 'upgrade' | 'uninstall'
  }> = {}
): PluginInstallJobHandle {
  const handle = jobs.begin({
    pluginId,
    title: overrides.title ?? 'Demo plugin',
    version: overrides.version ?? '1.2.3',
    action: overrides.action ?? 'install'
  })
  assert.ok(handle, 'the first attempt for a plugin is tracked')
  return handle
}

test('starting a plugin install records the plugin, version, action and start time', () => {
  const jobs = jobsAt()
  const handle = start(jobs, 'phi-demo', { title: 'Demo plugin', version: '1.2.3' })

  assert.deepEqual(jobs.list(), [
    {
      id: 'plugin-install-1',
      pluginId: 'phi-demo',
      title: 'Demo plugin',
      version: '1.2.3',
      action: 'install',
      state: 'running',
      startedAt: '2026-10-15T10:00:01.000Z'
    }
  ])
  assert.equal(handle.job.state, 'running')
})

test('a successful install records its finish time and clears the running state', () => {
  const jobs = jobsAt()
  const handle = start(jobs, 'phi-demo', { action: 'upgrade', version: '2.0.0' })
  handle.succeed()

  const [job] = jobs.list()
  assert.equal(job.state, 'succeeded')
  assert.equal(job.finishedAt, '2026-10-15T10:00:02.000Z')
  assert.equal(job.failure, undefined)
  assert.equal(job.action, 'upgrade')
  assert.equal(job.version, '2.0.0')
})

test('a failed install keeps a stable failure code instead of the raw error', () => {
  const jobs = jobsAt()
  const handle = start(jobs, 'phi-demo', { action: 'upgrade' })
  handle.fail('upgrade-failed')

  const [job] = jobs.list()
  assert.equal(job.state, 'failed')
  assert.equal(job.failure, 'upgrade-failed')
  assert.equal(job.finishedAt, '2026-10-15T10:00:02.000Z')
  // Late calls cannot flip a terminal attempt.
  handle.succeed()
  assert.equal(jobs.list()[0].state, 'failed')
})

test('concurrent attempts for the same plugin are de-duplicated', () => {
  const jobs = jobsAt()
  const first = start(jobs, 'phi-demo')
  const duplicate = jobs.begin({
    pluginId: 'phi-demo',
    title: 'Demo plugin',
    version: '9.9.9',
    action: 'upgrade'
  })

  assert.equal(duplicate, undefined)
  assert.equal(jobs.list().length, 1)
  assert.equal(jobs.list()[0].state, 'running')
  assert.equal(jobs.list()[0].version, '1.2.3')

  first.succeed()
  const next = start(jobs, 'phi-demo', { action: 'upgrade', version: '2.0.0' })
  assert.equal(next.job.id, 'plugin-install-2')
  assert.deepEqual(
    jobs.list().map((job) => `${job.pluginId}:${job.action}`),
    ['phi-demo:upgrade']
  )
})

test('different plugins install concurrently and finished records stay capped', () => {
  const jobs = jobsAt(2)
  const first = start(jobs, 'plugin-a')
  const second = start(jobs, 'plugin-b')
  assert.equal(jobs.list().filter((job) => job.state === 'running').length, 2)

  first.succeed()
  second.fail('install-failed')
  const third = start(jobs, 'plugin-c')
  third.succeed()

  assert.deepEqual(
    jobs.list().map((job) => job.pluginId),
    ['plugin-c', 'plugin-b']
  )
})

test('plugin uninstall attempts track running, succeeded and failed states', () => {
  const jobs = jobsAt()
  const handle = start(jobs, 'phi-demo', {
    title: 'Demo plugin',
    version: '1.2.3',
    action: 'uninstall'
  })
  assert.equal(handle.job.action, 'uninstall')
  assert.equal(handle.job.state, 'running')
  handle.fail('uninstall-failed')
  assert.equal(jobs.list()[0]?.failure, 'uninstall-failed')
})

test('plugin IPC queues concurrent installs safely while keeping setEnabled non-blocking', async () => {
  const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const semver = (await import('semver')).default
  const ts = (await import('typescript')).default
  const { errorMessage } = await import('../src/shared/errorCodes')
  const { IPC } = await import('../src/shared/ipcChannels')
  const { getRuntimeRoot } = await import('../src/main/agent/envs/runtime')
  const { runPackageMutation } = await import('../src/main/agent/packages/mutation-queue')
  const { createPhiPluginManagementView } =
    await import('../src/main/agent/plugins/phi-plugin-management-view')
  const loader = await import('../src/main/agent/plugins/loader')
  const validate = await import('../src/main/agent/plugins/validate')

  const compiled = ts.transpileModule(readFileSync('src/main/ipc/phi-plugins-ipc.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const ipcExports: { registerPhiPluginIpc?: (options: unknown) => void } = {}
  new Function('require', 'exports', compiled)((specifier: string) => {
    if (specifier === 'semver') return semver
    if (specifier === 'electron') {
      return { dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } }
    }
    if (specifier.endsWith('/errorCodes')) return { errorMessage }
    if (specifier.endsWith('/ipcChannels')) return { IPC }
    if (specifier.endsWith('/app-settings'))
      return { readAppSettings: () => ({ uiLanguage: 'en' }) }
    if (specifier.endsWith('/app-logger')) return { writeAppLog: () => undefined }
    if (specifier.endsWith('/envs/gc')) {
      return {
        collectGarbageAsync: async () => ({ removed: [], orphans: [], skipped: [], logsRemoved: 0 })
      }
    }
    if (specifier.endsWith('/envs/runtime')) return { getRuntimeRoot }
    if (specifier.endsWith('/mutation-queue')) return { runPackageMutation }
    if (specifier.endsWith('/phi-plugin-management-view')) return { createPhiPluginManagementView }
    if (specifier.endsWith('/plugins/loader')) return loader
    if (specifier.endsWith('/plugins/validate')) return validate
    if (specifier.endsWith('/visualization-catalog')) {
      return { visualizationTemplateCatalog: () => [] }
    }
    if (specifier.endsWith('/native-ui-copy')) return { nativeUiCopy: () => ({}) }
    if (specifier.endsWith('/official-website-plugin-detail')) {
      return {
        getOfficialWebsitePluginDetail: async () => ({ status: 'unavailable', reason: 'failed' })
      }
    }
    throw new Error(`Unexpected specifier in phi-plugins-ipc test: ${specifier}`)
  }, ipcExports)

  const root = mkdtempSync(join(tmpdir(), 'phi-plugin-ipc-concurrency-'))
  const agentDir = join(root, 'agent')
  mkdirSync(agentDir, { recursive: true })

  function writePluginFixture(id: string, toolPrefix: string, skillName: string): string {
    const dir = join(root, id)
    const skillDir = join(dir, 'skills', skillName)
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(dir, 'phi-package.yaml'),
      [
        'schemaVersion: 1',
        `id: ${id}`,
        'type: plugin',
        'version: 1.0.0',
        `title: ${id.toUpperCase()}`,
        `summary: Summary for ${id}`,
        `toolPrefix: ${toolPrefix}`,
        'components:',
        '  skills:',
        `    - skills/${skillName}`
      ].join('\n') + '\n'
    )
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      ['---', `name: ${skillName}`, `description: Skill for ${id}.`, '---', '# Instructions'].join(
        '\n'
      ) + '\n'
    )
    return dir
  }

  try {
    const dirA = writePluginFixture('alpha-plugin', 'alpha', 'alpha-skill')
    const dirB = writePluginFixture('beta-plugin', 'beta', 'beta-skill')
    const dirC = writePluginFixture('gamma-plugin', 'gamma', 'gamma-skill')

    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
    const jobs = jobsAt()
    ipcExports.registerPhiPluginIpc!({
      ipcMain: {
        handle(channel: string, listener: (...args: unknown[]) => Promise<unknown>) {
          handlers.set(channel, listener)
        }
      },
      lifecycle: {
        invalidateAgentSession: async () => undefined,
        logUnexpectedError: (err: unknown) => {
          throw err
        }
      },
      workspace: { agentDir },
      plugins: {
        installedPluginNamespace: async () => ({}),
        environmentBuilds: { start: async () => ({}) as never },
        installJobs: jobs
      },
      windows: { getActiveWindow: () => null }
    })

    const installHandler = handlers.get(IPC.phiPlugins.installFromDirectory)!
    const setEnabledHandler = handlers.get(IPC.phiPlugins.setEnabled)!
    const uninstallHandler = handlers.get(IPC.phiPlugins.uninstall)!

    const alphaInstalled = (await installHandler({}, dirA)) as { ok: boolean }
    assert.equal(alphaInstalled.ok, true)

    let releaseQueue!: () => void
    const heldLock = runPackageMutation(
      () =>
        new Promise<void>((resolve) => {
          releaseQueue = resolve
        })
    )

    const betaPromise = installHandler({}, dirB) as Promise<{ ok: boolean }>
    const gammaPromise = installHandler({}, dirC) as Promise<{ ok: boolean }>

    const runningIds = jobs
      .list()
      .filter((job) => job.state === 'running')
      .map((job) => job.pluginId)
      .sort()
    assert.deepEqual(runningIds, ['beta-plugin', 'gamma-plugin'])

    const toggledWhileLocked = (await setEnabledHandler({}, 'alpha-plugin', false)) as {
      ok: boolean
    }
    assert.equal(toggledWhileLocked.ok, true)

    releaseQueue()
    await heldLock
    const [betaRes, gammaRes] = await Promise.all([betaPromise, gammaPromise])
    assert.equal(betaRes.ok, true)
    assert.equal(gammaRes.ok, true)

    const installedIds = loader
      .listInstalledPlugins({ agentDir })
      .map((item) => `${item.id}:${item.enabled}`)
      .sort()
    assert.deepEqual(installedIds, ['alpha-plugin:false', 'beta-plugin:true', 'gamma-plugin:true'])

    const uninstallRes = (await uninstallHandler({}, 'beta-plugin')) as { ok: boolean }
    assert.equal(uninstallRes.ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

import type { CurrentSessionPayload } from '../src/main/agent/session/current-session-reads'
import {
  compactCurrentSession,
  getCurrentAutoCompactionSettings,
  setCurrentAutoCompactionSettings,
  type SessionCompactionControlOptions
} from '../src/main/agent/session/session-compaction-control'
import { sessionResources } from '../src/main/agent/engine/kernel-session-support'

const execFileAsync = promisify(execFile)
import {
  createPhiSession,
  findPhiSessionById,
  readSessionEvents,
  recordKernelRuntimeReference
} from '../src/main/agent/session/session-store'
import { phiOnlySessionPath } from '../src/main/agent/session/sessions'

async function withPhiDir<T>(callback: (agentDir: string) => Promise<T>): Promise<T> {
  const previous = process.env.PI_CODING_AGENT_DIR
  const agentDir = realpathSync(mkdtempSync(join(tmpdir(), 'phi-session-compaction-control-')))
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    return await callback(agentDir)
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(agentDir, { recursive: true, force: true })
  }
}

test('manual compaction routes a live local kernel session and publishes its timeline notice', () =>
  withPhiDir(async (agentDir) => {
    const phi = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const manifest = recordKernelRuntimeReference(phi.sessionId, {
      kind: 'phi-kernel',
      version: 1,
      kernelSessionId: 'kernel-session',
      host: { kind: 'local', agentDir }
    })
    const sessionPath = phiOnlySessionPath(phi.sessionId)
    const current: CurrentSessionPayload = {
      path: sessionPath,
      phiSessionId: phi.sessionId,
      cwd: '/workspace',
      displayCwd: '/workspace',
      sessionGeneration: 4,
      permissionMode: 'auto',
      workMode: 'direct',
      status: 'idle',
      unreadKind: null
    }
    const manualCompactionIds = new Set<string>()
    const manualCompactionOperations = new Map<string, unknown>()
    const broadcasts: unknown[] = []
    const order: string[] = []
    let captureArgs: unknown[] | undefined
    let flushes = 0
    const postCompactUsage = {
      tokens: 3000,
      contextWindow: 128000,
      percent: 2.34,
      categories: [{ id: 'conversation' as const, tokens: 3000 }]
    }
    const routedSession = {
      compact: async (control?: { assertCurrent(): void }) => {
        order.push('compact')
        control?.assertCurrent()
        return {
          summary: 'Kernel history summary.',
          shortSummary: 'Kernel summary',
          tokensBefore: 12000,
          tokensAfter: 3000
        }
      },
      getContextUsage: async () => postCompactUsage
    }
    const options: SessionCompactionControlOptions = {
      workspace: { agentDir },
      state: {
        getCurrentPayload: () => current,
        getCurrentSessionKey: () => sessionPath,
        getCurrentSessionPath: () => undefined,
        getCurrentCwd: () => current.cwd,
        getCurrentPermissionMode: () => current.permissionMode,
        manualCompactionIds,
        manualCompactionOperations: manualCompactionOperations as never
      },
      sessions: {
        findPhiManifestForSession: () => manifest,
        runtimeSessionPathForSnapshot: () => undefined,
        ensurePhiSessionId: () => phi.sessionId,
        hasActivePromptRun: () => false,
        captureSessionControlTarget: (...args) => {
          captureArgs = args
          return {
            current,
            rpc: true,
            assertCurrent: () => order.push('assert'),
            acceptManual: () => order.push('accept'),
            resolved: async () => ({ session: routedSession }) as never
          }
        },
        getSessionGeneration: () => current.sessionGeneration
      },
      events: {
        sendToAllWindows: (_channel, data) => broadcasts.push(data),
        notifySessionChanged: () => undefined,
        logUnexpectedError: (error) => assert.fail(String(error)),
        flushPendingContinuations: () => {
          flushes += 1
        }
      }
    }

    const outcome = await compactCurrentSession(
      {
        sessionPath,
        phiSessionId: phi.sessionId,
        sessionGeneration: current.sessionGeneration
      },
      options
    )

    assert.deepEqual(captureArgs, [sessionPath, phi.sessionId, true])
    assert.ok(order.indexOf('accept') < order.indexOf('compact'))
    assert.deepEqual(outcome, {
      sessionPath,
      phiSessionId: phi.sessionId,
      tokensBefore: 12000,
      tokensAfter: 3000,
      shortSummary: 'Kernel summary'
    })
    assert.equal(manualCompactionIds.size, 0)
    assert.equal(manualCompactionOperations.size, 0)
    assert.equal(flushes, 1)
    assert.equal(broadcasts.length, 1)
    assert.deepEqual(findPhiSessionById(phi.sessionId)?.contextUsage, postCompactUsage)
    assert.deepEqual(
      readSessionEvents(phi.sessionId).map((stored) => {
        const event: Record<string, unknown> = { ...stored }
        delete event.eventId
        delete event.sessionId
        delete event.createdAt
        return event
      }),
      [
        {
          type: 'context_compacted',
          action: 'manual',
          reason: 'user',
          summary: 'Kernel history summary.',
          shortSummary: 'Kernel summary',
          tokensBefore: 12000,
          tokensAfter: 3000
        }
      ]
    )
    assert.equal(
      findPhiSessionById(phi.sessionId)?.kernelRuntimeRef?.kernelSessionId,
      'kernel-session'
    )
  }))

test('kernel session auto-compaction preserves thresholdPercent and getAutoCompaction does not wipe overrides', () =>
  withPhiDir(async (agentDir) => {
    const resources = sessionResources({
      sessionId: 'resource-check',
      cwd: agentDir,
      agentDir,
      enableToolApproval: false,
      sessionManager: { kind: 'memory', cwd: agentDir },
      autoCompaction: { enabled: true, thresholdPercent: 80 }
    }) as Record<string, unknown>
    assert.deepEqual(resources.autoCompaction, { enabled: true, thresholdPercent: 80 })

    const thresholdOnlyResources = sessionResources({
      sessionId: 'resource-threshold-only',
      cwd: agentDir,
      agentDir,
      enableToolApproval: false,
      sessionManager: { kind: 'memory', cwd: agentDir },
      autoCompaction: { thresholdPercent: 70 }
    }) as Record<string, unknown>
    assert.deepEqual(thresholdOnlyResources.autoCompaction, { thresholdPercent: 70 })

    const settingsModuleUrl = pathToFileURL(
      join(process.cwd(), 'node_modules/@oh-my-pi/pi-coding-agent/src/config/settings.ts')
    ).href
    const phiSettingsUrl = pathToFileURL(
      join(process.cwd(), 'src/main/agent/engine/in-process/settings.ts')
    ).href
    const sessionRuntimeUrl = pathToFileURL(
      join(process.cwd(), 'src/main/agent/engine/in-process/session-runtime.ts')
    ).href
    const stateUrl = pathToFileURL(
      join(process.cwd(), 'src/main/agent/engine/in-process/state.ts')
    ).href
    const marker = 'PHI_COMPACTION_SETTINGS='
    const script = `
import { Settings } from ${JSON.stringify(settingsModuleUrl)}
import { cfgCompactionAsyncEnabled, cfgCompactionEnabled } from '@oh-my-pi/pi-coding-agent/session/context-settings'
import {
  applyAutoCompactionOverrides,
  disableSpeculativeCompactionDeferral
} from ${JSON.stringify(phiSettingsUrl)}
import {
  getSessionAutoCompactionSettings,
  setSessionAutoCompactionSettings
} from ${JSON.stringify(sessionRuntimeUrl)}
import { sessions } from ${JSON.stringify(stateUrl)}

const agentDir = ${JSON.stringify(agentDir)}
const runtimeSessionId = 'kernel-compaction-settings-session'
const settings = await Settings.loadIsolated({ cwd: agentDir, agentDir })
applyAutoCompactionOverrides(settings, { enabled: true, thresholdPercent: 80 })
disableSpeculativeCompactionDeferral(settings)
const fakeSession = {
  settings,
  get autoCompactionEnabled() {
    return cfgCompactionEnabled.get(settings)
  }
}
sessions.set(runtimeSessionId, { result: { session: fakeSession }, agentDir })
try {
  const asyncEnabled = cfgCompactionAsyncEnabled.get(settings)
  const firstRead = getSessionAutoCompactionSettings({ sessionId: runtimeSessionId })
  const updated = setSessionAutoCompactionSettings({
    sessionId: runtimeSessionId,
    overrides: { enabled: false, thresholdPercent: 70 }
  })
  const secondRead = getSessionAutoCompactionSettings({ sessionId: runtimeSessionId })
  console.log(${JSON.stringify(marker)} + JSON.stringify({ asyncEnabled, firstRead, updated, secondRead }))
} finally {
  sessions.delete(runtimeSessionId)
}
`
    const { stdout } = await execFileAsync('bun', ['--eval', script], {
      cwd: process.cwd(),
      timeout: 30_000
    })
    const line = stdout.split('\n').find((item) => item.startsWith(marker))
    assert.ok(line, `Expected Bun scenario output, got:\n${stdout}`)
    const workerReceipts = JSON.parse(line.slice(marker.length)) as {
      asyncEnabled: boolean
      firstRead: {
        enabled: boolean
        thresholdPercent: number
        thresholdTokens: number
        defaults: { enabled: boolean; thresholdPercent: number; thresholdTokens: number }
      }
      updated: {
        enabled: boolean
        thresholdPercent: number
        thresholdTokens: number
        defaults: { enabled: boolean; thresholdPercent: number; thresholdTokens: number }
      }
      secondRead: {
        enabled: boolean
        thresholdPercent: number
        thresholdTokens: number
        defaults: { enabled: boolean; thresholdPercent: number; thresholdTokens: number }
      }
    }
    assert.equal(workerReceipts.asyncEnabled, false)
    assert.equal(workerReceipts.firstRead.enabled, true)
    assert.equal(workerReceipts.firstRead.thresholdPercent, 80)
    assert.equal(workerReceipts.firstRead.defaults.enabled, true)
    assert.equal(workerReceipts.updated.enabled, false)
    assert.equal(workerReceipts.updated.thresholdPercent, 70)
    // Reading again must NOT reset live overrides back to baseline.
    assert.equal(workerReceipts.secondRead.enabled, false)
    assert.equal(workerReceipts.secondRead.thresholdPercent, 70)
    assert.equal(workerReceipts.secondRead.defaults.enabled, true)

    // Saving settings on a live RPC/kernel SSH session succeeds with confirmed defaults from receipt.
    const phi = createPhiSession({
      kind: 'project',
      projectId: 'proj-1',
      cwd: agentDir,
      cwdRealPath: agentDir,
      permissionMode: 'ask',
      projectLocation: {
        kind: 'ssh',
        hostProfileId: 'host-1',
        remoteRoot: '/remote/work',
        canonicalRoot: '/remote/work'
      }
    })
    const manifest = recordKernelRuntimeReference(phi.sessionId, {
      kind: 'phi-kernel',
      version: 1,
      kernelSessionId: 'remote-kernel-session',
      host: {
        kind: 'ssh',
        hostProfileId: 'host-1',
        projectId: 'proj-1',
        projectRoot: '/remote/work',
        runtimeRoot: '/remote/runtime',
        home: '/remote/home',
        agentDir: '/remote/home/.omp/agent'
      }
    })
    const sessionPath = phiOnlySessionPath(phi.sessionId)
    const current: CurrentSessionPayload = {
      path: sessionPath,
      phiSessionId: phi.sessionId,
      cwd: agentDir,
      displayCwd: '/remote/work',
      projectLocation: manifest.projectLocation,
      sessionGeneration: 2,
      permissionMode: 'ask',
      workMode: 'direct',
      status: 'idle',
      unreadKind: null
    }
    let liveState = workerReceipts.firstRead
    const controlOptions: SessionCompactionControlOptions = {
      workspace: { agentDir },
      state: {
        getCurrentPayload: () => current,
        getCurrentSessionKey: () => sessionPath,
        getCurrentSessionPath: () => undefined,
        getCurrentCwd: () => current.cwd,
        getCurrentPermissionMode: () => current.permissionMode,
        manualCompactionIds: new Set(),
        manualCompactionOperations: new Map() as never
      },
      sessions: {
        findPhiManifestForSession: () => findPhiSessionById(phi.sessionId),
        runtimeSessionPathForSnapshot: () => undefined,
        ensurePhiSessionId: () => phi.sessionId,
        hasActivePromptRun: () => false,
        captureSessionControlTarget: () => ({
          current,
          rpc: true,
          assertCurrent: () => undefined,
          acceptManual: () => undefined,
          resolved: async () =>
            ({
              session: {
                getAutoCompactionSettings: async () => liveState,
                setAutoCompactionSettings: async (overrides: {
                  enabled?: boolean
                  thresholdPercent?: number
                }) => {
                  liveState = {
                    enabled: overrides.enabled ?? liveState.defaults.enabled,
                    thresholdPercent:
                      overrides.thresholdPercent ?? liveState.defaults.thresholdPercent,
                    thresholdTokens: -1,
                    defaults: liveState.defaults
                  }
                  return liveState
                }
              }
            }) as never
        }),
        getSessionGeneration: () => current.sessionGeneration
      },
      events: {
        sendToAllWindows: () => undefined,
        notifySessionChanged: () => undefined,
        logUnexpectedError: (err) => assert.fail(String(err)),
        flushPendingContinuations: () => undefined
      }
    }
    const target = {
      sessionPath,
      phiSessionId: phi.sessionId,
      sessionGeneration: current.sessionGeneration
    }
    const saved = await setCurrentAutoCompactionSettings(
      target,
      { enabled: true, thresholdPercent: 90 },
      controlOptions
    )
    assert.equal(saved.enabled, true)
    assert.equal(saved.thresholdPercent, 90)
    assert.deepEqual(saved.overrides, { enabled: true, thresholdPercent: 90 })

    const reloaded = await getCurrentAutoCompactionSettings(target, controlOptions)
    assert.equal(reloaded.enabled, true)
    assert.equal(reloaded.thresholdPercent, 90)
    assert.deepEqual(reloaded.overrides, { enabled: true, thresholdPercent: 90 })
  }))

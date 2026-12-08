import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { IPC } from '../src/shared/ipcChannels'
import type { PermissionMode, Project } from '../src/main/agent/projects'
import type {
  PhiEngine,
  ToolApprovalRequest as EngineToolApprovalRequest
} from '../src/main/agent/engine/types'
import type {
  CreateAgentSessionOptions,
  InlineExtension,
  RuntimeSessionManager
} from '../src/main/agent/runtime/runtime-adapter'
import type { ToolCallApprovalHandler } from '../src/main/agent/runtime/runtime-tool-approval'
import type { ToolApprovalRequest } from '../src/main/agent/tool-approval'
import type { PhiSessionManifest } from '../src/main/agent/session/session-store'
import { SessionKeyRegistry } from '../src/main/app-state/session-key-registry'
import { SessionPreferences } from '../src/main/app-state/session-preferences'
import { SessionState } from '../src/main/app-state/session-state'
import { SessionLifecycle } from '../src/main/agent/session/session-lifecycle'
import type { AgentSessionCreationDeps } from '../src/main/session-runtime/agent-session-creation'

const electronMockUrl = 'phi-test:ssh-permission-parity-electron'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: electronMockUrl, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url !== electronMockUrl) {
      return nextLoad(url, context)
    }
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        const state = {
          focusedWindow: null,
          windows: []
        };

        export const BrowserWindow = {
          getFocusedWindow() {
            return state.focusedWindow;
          },
          getAllWindows() {
            return state.windows;
          }
        };

        export const dialog = {
          showOpenDialog: async () => ({ canceled: true, filePaths: [] })
        };

        export const app = {
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getLocale: () => 'en-US'
        };

        export const shell = {
          openExternal: async () => undefined
        };

        export const safeStorage = {
          isEncryptionAvailable: () => false
        };

        export const __electronMock = {
          reset() {
            state.focusedWindow = null;
            state.windows = [];
          },
          setFocusedWindow(window) {
            state.focusedWindow = window;
          },
          setWindows(windows) {
            state.windows = windows;
          }
        };
      `
    }
  }
})

type ElectronMock = {
  reset(): void
  setFocusedWindow(window: FakeWindow | null): void
  setWindows(windows: FakeWindow[]): void
}

class FakeWebContents extends EventEmitter {
  destroyed = false
  readonly sent: Array<{ channel: string; payload: unknown }> = []

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
    this.emit('sent', channel, payload)
  }
}

class FakeWindow extends EventEmitter {
  destroyed = false
  readonly webContents = new FakeWebContents()

  isDestroyed(): boolean {
    return this.destroyed
  }
}

const { __electronMock } = (await import('electron')) as unknown as {
  __electronMock: ElectronMock
}

const { createProject, createRemoteProject, getProject, getProjectByCwd } =
  await import('../src/main/agent/projects')
const { saveRemoteHostProfile } = await import('../src/main/agent/remote-hosts')
const { ensureRemoteProjectAnchor } = await import('../src/main/agent/remote-project-anchor')
const {
  clearSessionManifestCache,
  createPhiSession,
  findPhiSessionById,
  recordKernelRuntimeReference,
  updateSessionManifest
} = await import('../src/main/agent/session/session-store')
const { phiOnlySessionPath } = await import('../src/main/agent/session/sessions')
const { createSessionCreationApprovalDependencies, createSessionCreationExtensionFactories } =
  await import('../src/main/agent/session/session-creation-approvals')
const { resolveRuntimeToolApproval } =
  await import('../src/main/agent/runtime/runtime-tool-approval')
const {
  cancelToolApprovals,
  clearSessionOutsideProjectGrants,
  resolveToolApproval,
  TOOL_DENIED_REASON
} = await import('../src/main/agent/tool-approval')
const { createSessionResolution } = await import('../src/main/session-runtime/session-resolution')
const { registerProjectsIpc } = await import('../src/main/ipc/projects-ipc')
const { createAgentSessionCreation } =
  await import('../src/main/session-runtime/agent-session-creation')
const {
  assembleSessionCreationResources,
  createSessionCreationResourceLookup,
  emptySessionCreationAgentScan
} = await import('../src/main/agent/session/session-creation-resources')
const { buildSessionCreationOptions } =
  await import('../src/main/agent/session/session-creation-options')

type HostKind = 'local' | 'ssh'

interface ApprovalDecisionPlan {
  approved: boolean
  alwaysAllowInSession?: boolean
}

interface RecordedPrompt {
  request: ToolApprovalRequest
  decision: ApprovalDecisionPlan
}

interface AttributionRecord {
  mainRequested: Array<{ sessionId: string; approvalId: string; toolName: string }>
  mainApproved: Array<{ sessionId: string; approvalId: string }>
  mainDenied: Array<{ sessionId: string; approvalId: string }>
  mainCancelled: Array<{ sessionId: string; approvalId: string }>
  backgroundRequested: Array<{
    sessionId: string
    agentRunId: string
    approvalId: string
    toolName: string
    cwd: string
  }>
  backgroundResolved: Array<{
    approvalId: string
    decision: 'approved' | 'denied' | 'cancelled'
  }>
}

interface SessionActor {
  readonly kind: HostKind
  readonly project: Project
  readonly manifest: PhiSessionManifest
  readonly sessionKey: string
  readonly sessionPath: string
  readonly sessionCwd: string
  readonly expectedDisplayCwd: string
  readonly sessionState: SessionState
  readonly handlers: readonly ToolCallApprovalHandler[]
  readonly attribution: AttributionRecord
  readonly activeRunRef: {
    current: { phiSessionId: string; sessionGeneration: number; runId: string } | undefined
  }
  readonly abortController: AbortController
  invoke(input: {
    toolName: string
    input: Record<string, unknown>
    toolCallId?: string
    agentRunId?: string
    outsideProject?: string
  }): Promise<{
    result: unknown
    promptCount: number
    prompts: RecordedPrompt[]
  }>
  updateProjectPermissionViaIpc(mode: PermissionMode): Promise<Project>
}

interface ParityEnvironment {
  readonly phiDir: string
  readonly localProjectDir: string
  readonly remoteRoot: string
  readonly window: FakeWindow
  readonly nextDecision: { current: ApprovalDecisionPlan }
  createActor(
    kind: HostKind,
    options?: {
      initialMode?: PermissionMode
      withActiveRun?: boolean
      attachKernelRuntimeRef?: boolean
      bindByPathOnly?: boolean
    }
  ): Promise<SessionActor>
  cleanup(): void
}

async function collectHandlers(extensions: InlineExtension[]): Promise<ToolCallApprovalHandler[]> {
  const handlers: ToolCallApprovalHandler[] = []
  const api = {
    on(eventName: string, handler: (...args: unknown[]) => unknown): void {
      if (eventName === 'tool_call') {
        handlers.push(handler as ToolCallApprovalHandler)
      }
    }
  }
  for (const extension of extensions) {
    const factory = typeof extension === 'function' ? extension : extension.factory
    await factory(api)
  }
  return handlers
}

async function createParityEnvironment(): Promise<ParityEnvironment> {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const rootDir = mkdtempSync(join(tmpdir(), 'phi-ssh-permission-parity-'))
  const phiDir = join(rootDir, 'agent')
  const localProjectDir = join(rootDir, 'local-project')
  const remoteRoot = '/srv/remote-project'
  mkdirSync(phiDir, { recursive: true, mode: 0o700 })
  mkdirSync(localProjectDir, { recursive: true })
  process.env.PI_CODING_AGENT_DIR = phiDir
  clearSessionManifestCache()

  const window = new FakeWindow()
  __electronMock.reset()
  __electronMock.setFocusedWindow(window)
  __electronMock.setWindows([window])

  const nextDecision: { current: ApprovalDecisionPlan } = { current: { approved: true } }
  const promptsByCall: RecordedPrompt[] = []

  const onSent = (channel: string, payload: unknown): void => {
    if (channel !== IPC.tool.approvalRequested) return
    const request = payload as ToolApprovalRequest
    const decision = { ...nextDecision.current }
    promptsByCall.push({ request, decision })
    queueMicrotask(() => {
      resolveToolApproval(request.requestId, decision.approved, window.webContents, {
        ...(decision.alwaysAllowInSession ? { alwaysAllowInSession: true } : {})
      })
    })
  }
  window.webContents.on('sent', onSent)

  const hostProfile = saveRemoteHostProfile({
    label: 'Parity SSH Host',
    hostAlias: 'parity-ssh-host'
  })

  const createdSessionIds: string[] = []
  const abortControllers: AbortController[] = []
  let projectCounter = 0

  const createActor: ParityEnvironment['createActor'] = async (kind, options = {}) => {
    const initialMode = options.initialMode ?? 'ask'
    const withActiveRun = options.withActiveRun ?? true
    const idx = ++projectCounter

    let project: Project
    let sessionCwd: string
    let expectedDisplayCwd: string

    if (kind === 'local') {
      const projectDir = join(localProjectDir, `proj-${idx}`)
      mkdirSync(projectDir, { recursive: true })
      project = createProject({
        name: `Local Project ${idx}`,
        workingDirectory: projectDir,
        permissionMode: initialMode
      })
      sessionCwd = project.workingDirectory
      expectedDisplayCwd = project.workingDirectory
    } else {
      const canonicalRemote = `${remoteRoot}-${idx}`
      project = await createRemoteProject(
        {
          name: `SSH Project ${idx}`,
          hostProfileId: hostProfile.id,
          remoteRoot: canonicalRemote,
          permissionMode: initialMode
        },
        {
          connectImpl: async () => ({
            exec: async () => ({
              code: 0,
              signal: null,
              stdout: `${canonicalRemote}\n`,
              stderr: ''
            }),
            readTextFile: async () => '',
            writeTextFile: async () => undefined,
            mkdirp: async () => undefined,
            exists: async () => true,
            uploadFile: async () => undefined,
            close: async () => undefined
          })
        }
      )
      sessionCwd = ensureRemoteProjectAnchor(project.id, phiDir)
      expectedDisplayCwd = canonicalRemote
    }

    const created = createPhiSession({
      kind: 'project',
      projectId: project.id,
      ...(project.location.kind === 'ssh'
        ? { projectLocation: project.location, remoteRuntime: 'rpc' as const }
        : {}),
      cwd: sessionCwd,
      cwdRealPath: sessionCwd,
      permissionMode: project.permissionMode
    })
    createdSessionIds.push(created.sessionId)
    if (options.attachKernelRuntimeRef) {
      recordKernelRuntimeReference(
        created.sessionId,
        project.location.kind === 'ssh'
          ? {
              kind: 'phi-kernel',
              version: 1,
              kernelSessionId: `k-ssh-resumed-${idx}`,
              host: {
                kind: 'ssh',
                hostProfileId: project.location.hostProfileId,
                projectId: project.id,
                projectRoot: project.location.canonicalRoot,
                runtimeRoot: '/srv/runtime',
                home: '/home/researcher',
                agentDir: '/home/researcher/.phi'
              }
            }
          : {
              kind: 'phi-kernel',
              version: 1,
              kernelSessionId: `k-local-resumed-${idx}`,
              host: { kind: 'local', agentDir: phiDir }
            }
      )
    }
    const manifest = findPhiSessionById(created.sessionId)!
    const sessionPath = phiOnlySessionPath(created.sessionId)

    const preferences = new SessionPreferences()
    const sessionState = new SessionState({
      freshSessionCounter: 0,
      cwd: sessionCwd,
      selectedModel: null,
      sessionKey: `path:${sessionPath}`
    })
    const sessionKeys = new SessionKeyRegistry({
      getFreshSessionCounter: () => sessionState.freshSessionCounter,
      phiOnlySessionPath
    })
    const sessionKey = sessionKeys.createPhiKey(created.sessionId, sessionCwd)
    if (!options.bindByPathOnly) {
      sessionKeys.setPhiSessionId(sessionKey, created.sessionId)
    }

    const activeRunRef: SessionActor['activeRunRef'] = {
      current: withActiveRun
        ? {
            phiSessionId: created.sessionId,
            sessionGeneration: 1,
            runId: `${kind}-run-${idx}`
          }
        : undefined
    }

    const resolution = createSessionResolution({
      promptRuns: {
        activeRun: (key) =>
          sessionKeys.sameCanonical(key, sessionKey) ? activeRunRef.current : undefined
      },
      sessionKeys,
      modelSelections: preferences.modelSelections,
      thinkingLevels: preferences.thinkingLevels,
      permissionModes: preferences.permissionModes,
      getSelectedModel: () => null,
      getDefaultThinkingLevel: () => 'high'
    })

    sessionState.switchTo(sessionPath, sessionCwd, initialMode, {
      createSessionKey: (path, cwd) => sessionKeys.createKey(path, cwd),
      resolveSessionPermissionMode: resolution.resolveSessionPermissionMode,
      resolveSessionKeyAlias: (key) => sessionKeys.canonicalize(key),
      sessionPermissionModes: preferences.permissionModes
    })

    const ipcHandlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
    registerProjectsIpc({
      ipcMain: {
        handle: (channel, listener) => {
          ipcHandlers.set(channel, listener as (...args: unknown[]) => Promise<unknown>)
        }
      },
      windows: {
        getActiveWindow: () => window as unknown as Electron.BrowserWindow,
        requireMainWindowRenderer: () => window as unknown as Electron.BrowserWindow
      },
      workspace: {
        agentDir: phiDir,
        getTerminalManager: () => null
      },
      projects: {
        requireProject: (id) => {
          const found = getProject(id)
          if (!found) throw new Error(`Missing project ${id}`)
          return found
        },
        applyCurrentPermissionMode: (id, updatedProject, mode) => {
          sessionState.applyProjectPermissionMode(id, updatedProject, mode, {
            findPhiManifestForSession: resolution.findPhiManifestForSession,
            resolveSessionKeyAlias: (key) => sessionKeys.canonicalize(key),
            sessionPermissionModes: preferences.permissionModes,
            notifySessionChanged: () => undefined
          })
        },
        resolveRuntimeModelSelection: () => null,
        remoteRuntimeRoot: () => ({ configured: '/srv/runtime' })
      },
      sessions: {
        createLocal: () => {
          throw new Error('unused')
        },
        createRemote: () => {
          throw new Error('unused')
        },
        switchTo: async () => undefined
      },
      notebooks: {
        disposeRemoteBackend: async () => undefined
      },
      remote: {
        checkConnection: async () => undefined,
        scheduleProjectCheck: () => undefined
      }
    })

    const attribution: AttributionRecord = {
      mainRequested: [],
      mainApproved: [],
      mainDenied: [],
      mainCancelled: [],
      backgroundRequested: [],
      backgroundResolved: []
    }

    const approvalDeps = createSessionCreationApprovalDependencies({
      classifyLocal: () => undefined,
      permissionMode: resolution.resolveSessionPermissionMode,
      activeRun: (key) =>
        sessionKeys.sameCanonical(key, sessionKey) ? activeRunRef.current : undefined,
      sessionPath: phiOnlySessionPath,
      background: {
        backgroundRequested: (req) => {
          attribution.backgroundRequested.push({
            sessionId: req.sessionId,
            agentRunId: req.agentRunId,
            approvalId: req.approvalId,
            toolName: req.toolName,
            cwd: req.cwd
          })
        },
        backgroundResolved: (approvalId, decision) => {
          attribution.backgroundResolved.push({ approvalId, decision })
        }
      },
      runner: {
        requested: (sessionId, approvalId, metadata) => {
          attribution.mainRequested.push({
            sessionId,
            approvalId,
            toolName: metadata.toolName
          })
        },
        approved: (sessionId, approvalId) => {
          attribution.mainApproved.push({ sessionId, approvalId })
        },
        denied: (sessionId, approvalId) => {
          attribution.mainDenied.push({ sessionId, approvalId })
        },
        cancelled: (sessionId, approvalId) => {
          attribution.mainCancelled.push({ sessionId, approvalId })
        }
      }
    })

    const abortController = new AbortController()
    abortControllers.push(abortController)

    // Real production wiring: useRpc = false for both Local and SSH sessions.
    const extensions = createSessionCreationExtensionFactories(
      {
        useRpc: false,
        signal: abortController.signal,
        sessionKey,
        snapshot: { path: sessionPath, cwd: sessionCwd, permissionMode: initialMode },
        generation: 1,
        sessionManifestId: created.sessionId,
        project
      },
      approvalDeps
    )
    const handlers = await collectHandlers(extensions)
    assert.equal(handlers.length, 1, `${kind} session must install one tool_call approval handler`)

    let callCounter = 0
    const invoke: SessionActor['invoke'] = async (call) => {
      const promptStart = promptsByCall.length
      const responses: Array<{ requestId: string; result: unknown }> = []
      const fakeEngine = {
        events: {
          respondToolApproval: async (requestId: string, result: unknown) => {
            responses.push({ requestId, result })
          }
        }
      } as unknown as PhiEngine

      const reqId = `${kind}-approval-${++callCounter}`
      const request: EngineToolApprovalRequest = {
        requestId: reqId,
        toolCallId: call.toolCallId ?? `${kind}-tc-${callCounter}`,
        toolName: call.toolName,
        input: call.input,
        ...(call.agentRunId ? { agentRunId: call.agentRunId } : {}),
        ...(call.outsideProject ? { outsideProject: call.outsideProject } : {})
      }

      await resolveRuntimeToolApproval({
        engine: fakeEngine,
        sessionId: created.sessionId,
        request,
        handlers,
        signal: abortController.signal
      })

      assert.equal(responses.length, 1, 'resolveRuntimeToolApproval must send exactly one response')
      assert.equal(responses[0]?.requestId, reqId)

      const prompts = promptsByCall.slice(promptStart)
      return {
        result: responses[0]?.result,
        promptCount: prompts.length,
        prompts
      }
    }

    const updateProjectPermissionViaIpc: SessionActor['updateProjectPermissionViaIpc'] = async (
      mode
    ) => {
      const handler = ipcHandlers.get(IPC.projects.updatePermissionMode)
      assert.ok(handler, 'IPC.projects.updatePermissionMode must be registered')
      return (await handler({}, project.id, mode)) as Project
    }

    return {
      kind,
      project,
      manifest,
      sessionKey,
      sessionPath,
      sessionCwd,
      expectedDisplayCwd,
      sessionState,
      handlers,
      attribution,
      activeRunRef,
      abortController,
      invoke,
      updateProjectPermissionViaIpc
    }
  }

  return {
    phiDir,
    localProjectDir,
    remoteRoot,
    window,
    nextDecision,
    createActor,
    cleanup: () => {
      for (const controller of abortControllers) controller.abort()
      cancelToolApprovals()
      for (const sessionId of createdSessionIds) {
        clearSessionOutsideProjectGrants(sessionId)
      }
      window.webContents.removeListener('sent', onSent)
      __electronMock.reset()
      clearSessionManifestCache()
      if (previousAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR
      } else {
        process.env.PI_CODING_AGENT_DIR = previousAgentDir
      }
      rmSync(rootDir, { recursive: true, force: true })
    }
  }
}

test('Local vs SSH parity: ordinary in-project tools across ask -> auto -> full -> ask live switches', async (t) => {
  const env = await createParityEnvironment()
  t.after(() => env.cleanup())

  const local = await env.createActor('local', { initialMode: 'ask' })
  const ssh = await env.createActor('ssh', { initialMode: 'ask' })
  const actors = [local, ssh] as const

  const ordinaryCalls = [
    { toolName: 'write', input: { path: 'src/notes.md', content: 'hello' } },
    { toolName: 'edit', input: { path: 'src/notes.md', old_string: 'hello', new_string: 'world' } },
    { toolName: 'bash', input: { command: 'ls -la' } },
    { toolName: 'read', input: { path: 'src/notes.md' } }
  ] as const

  type ModeCounts = Record<string, number>
  const runSuite = async (actor: SessionActor): Promise<ModeCounts> => {
    const counts: ModeCounts = {}
    for (const call of ordinaryCalls) {
      const outcome = await actor.invoke({ toolName: call.toolName, input: call.input })
      assert.equal(outcome.result, undefined, `${actor.kind} ${call.toolName} should be allowed`)
      counts[call.toolName] = outcome.promptCount
      for (const prompt of outcome.prompts) {
        assert.equal(prompt.request.cwd, actor.expectedDisplayCwd)
        assert.equal(prompt.request.sessionId, actor.manifest.sessionId)
      }
    }
    return counts
  }

  // Phase 1: Default `ask` — mutating tools prompt once each; read-only `read` never prompts.
  const askCounts: Record<HostKind, ModeCounts> = {
    local: await runSuite(local),
    ssh: await runSuite(ssh)
  }
  assert.deepEqual(askCounts.local, { write: 1, edit: 1, bash: 1, read: 0 })
  assert.deepEqual(askCounts.ssh, askCounts.local)

  // Phase 2: Live switch `ask` -> `auto` via real projects-ipc on ALREADY-EXISTING sessions.
  for (const actor of actors) {
    const updated = await actor.updateProjectPermissionViaIpc('auto')
    assert.equal(updated.permissionMode, 'auto')
    assert.equal(actor.sessionState.permissionMode, 'auto')
    assert.equal(findPhiSessionById(actor.manifest.sessionId)?.permissionMode, 'auto')
  }
  const autoCounts: Record<HostKind, ModeCounts> = {
    local: await runSuite(local),
    ssh: await runSuite(ssh)
  }
  assert.deepEqual(autoCounts.local, { write: 0, edit: 0, bash: 0, read: 0 })
  assert.deepEqual(autoCounts.ssh, autoCounts.local)

  // Phase 3: Live switch `auto` -> `full` via real projects-ipc.
  for (const actor of actors) {
    const updated = await actor.updateProjectPermissionViaIpc('full')
    assert.equal(updated.permissionMode, 'full')
    assert.equal(actor.sessionState.permissionMode, 'full')
  }
  const fullCounts: Record<HostKind, ModeCounts> = {
    local: await runSuite(local),
    ssh: await runSuite(ssh)
  }
  assert.deepEqual(fullCounts.local, { write: 0, edit: 0, bash: 0, read: 0 })
  assert.deepEqual(fullCounts.ssh, fullCounts.local)

  // Phase 4: Live switch `full` -> `ask` — mutating tools immediately prompt again.
  for (const actor of actors) {
    const updated = await actor.updateProjectPermissionViaIpc('ask')
    assert.equal(updated.permissionMode, 'ask')
    assert.equal(actor.sessionState.permissionMode, 'ask')
  }
  const askAgainCounts: Record<HostKind, ModeCounts> = {
    local: await runSuite(local),
    ssh: await runSuite(ssh)
  }
  assert.deepEqual(askAgainCounts.local, { write: 1, edit: 1, bash: 1, read: 0 })
  assert.deepEqual(askAgainCounts.ssh, askAgainCounts.local)

  // Main attribution counts match identically (6 mutating prompts in phases 1 + 4).
  assert.equal(local.attribution.mainRequested.length, 6)
  assert.equal(ssh.attribution.mainRequested.length, 6)
  assert.equal(local.attribution.mainApproved.length, 6)
  assert.equal(ssh.attribution.mainApproved.length, 6)
  assert.equal(local.attribution.backgroundRequested.length, 0)
  assert.equal(ssh.attribution.backgroundRequested.length, 0)
})

test('Local vs SSH parity: outside-project write and read prompt in ask, auto, and full, with read-only session grants', async (t) => {
  const env = await createParityEnvironment()
  t.after(() => env.cleanup())

  const local = await env.createActor('local', { initialMode: 'ask' })
  const ssh = await env.createActor('ssh', { initialMode: 'ask' })
  const actors = [local, ssh] as const

  for (const mode of ['ask', 'auto', 'full'] as const) {
    for (const actor of actors) {
      await actor.updateProjectPermissionViaIpc(mode)
    }

    // Outside-project write must prompt in EVERY permission mode, and never creates a session grant.
    env.nextDecision.current = { approved: true, alwaysAllowInSession: true }
    const localWrite = await local.invoke({
      toolName: 'write',
      input: { path: '/data/shared/out.txt', content: 'data' },
      outsideProject: '/data/shared/out.txt'
    })
    const sshWrite = await ssh.invoke({
      toolName: 'write',
      input: { path: '/data/shared/out.txt', content: 'data' },
      outsideProject: '/data/shared/out.txt'
    })
    assert.equal(localWrite.promptCount, 1, `local outside write must prompt in ${mode}`)
    assert.equal(sshWrite.promptCount, 1, `ssh outside write must prompt in ${mode}`)
    assert.equal(localWrite.prompts[0]?.request.outsideProject?.readOnly, false)
    assert.equal(sshWrite.prompts[0]?.request.outsideProject?.readOnly, false)

    // Outside-project read (without grant) must prompt in EVERY permission mode.
    env.nextDecision.current = { approved: true, alwaysAllowInSession: false }
    const localRead = await local.invoke({
      toolName: 'read',
      input: { path: '/data/ungoverned/info.txt' },
      outsideProject: '/data/ungoverned/info.txt'
    })
    const sshRead = await ssh.invoke({
      toolName: 'read',
      input: { path: '/data/ungoverned/info.txt' },
      outsideProject: '/data/ungoverned/info.txt'
    })
    assert.equal(localRead.promptCount, 1, `local outside read must prompt in ${mode}`)
    assert.equal(sshRead.promptCount, 1, `ssh outside read must prompt in ${mode}`)
    assert.equal(localRead.prompts[0]?.request.outsideProject?.readOnly, true)
    assert.equal(sshRead.prompts[0]?.request.outsideProject?.readOnly, true)
  }

  // Session read-only outside-project directory grant works identically on Local and SSH.
  for (const actor of actors) {
    await actor.updateProjectPermissionViaIpc('auto')
  }

  for (const actor of actors) {
    env.nextDecision.current = { approved: true, alwaysAllowInSession: true }
    const first = await actor.invoke({
      toolName: 'read',
      input: { path: '/data/shared-refs/sample-a.tsv' },
      outsideProject: '/data/shared-refs/sample-a.tsv'
    })
    assert.equal(first.promptCount, 1)
    assert.equal(first.prompts[0]?.request.outsideProject?.directory, '/data/shared-refs')
    assert.equal(first.result, undefined)

    // Subsequent read in the same granted directory does NOT prompt.
    env.nextDecision.current = { approved: true, alwaysAllowInSession: false }
    const second = await actor.invoke({
      toolName: 'read',
      input: { path: '/data/shared-refs/sample-b.tsv' },
      outsideProject: '/data/shared-refs/sample-b.tsv'
    })
    assert.equal(second.promptCount, 0, `${actor.kind} should honor outside-project read grant`)
    assert.equal(second.result, undefined)

    // Read in an ungranted sibling directory STILL prompts.
    const third = await actor.invoke({
      toolName: 'read',
      input: { path: '/data/other-refs/sample-c.tsv' },
      outsideProject: '/data/other-refs/sample-c.tsv'
    })
    assert.equal(third.promptCount, 1, `${actor.kind} must still prompt for ungranted directory`)

    // Write in the granted read-only directory STILL prompts.
    const writeInGrantedDir = await actor.invoke({
      toolName: 'write',
      input: { path: '/data/shared-refs/mutate.tsv', content: 'x' },
      outsideProject: '/data/shared-refs/mutate.tsv'
    })
    assert.equal(
      writeInGrantedDir.promptCount,
      1,
      `${actor.kind} must never auto-allow writes from a read-only outside grant`
    )

    // Switching back to `ask`: granted read-only outside path stays auto-allowed, while
    // outside-project bash still prompts.
    await actor.updateProjectPermissionViaIpc('ask')
    const grantedReadInAsk = await actor.invoke({
      toolName: 'read',
      input: { path: '/data/shared-refs/sample-d.tsv' },
      outsideProject: '/data/shared-refs/sample-d.tsv'
    })
    assert.equal(grantedReadInAsk.promptCount, 0)
    const outsideBashInAsk = await actor.invoke({
      toolName: 'bash',
      input: { command: 'ls /data/shared-refs' },
      outsideProject: '/data/shared-refs'
    })
    assert.equal(outsideBashInAsk.promptCount, 1)
  }
})

test('Local vs SSH parity: denied approval blocks consistently with TOOL_DENIED_REASON', async (t) => {
  const env = await createParityEnvironment()
  t.after(() => env.cleanup())

  const local = await env.createActor('local', { initialMode: 'ask' })
  const ssh = await env.createActor('ssh', { initialMode: 'ask' })
  env.nextDecision.current = { approved: false }

  for (const actor of [local, ssh] as const) {
    for (const call of [
      { toolName: 'write', input: { path: 'a.txt', content: 'no' } },
      { toolName: 'edit', input: { path: 'a.txt', old_string: 'x', new_string: 'y' } },
      { toolName: 'bash', input: { command: 'rm -rf tmp' } }
    ]) {
      const outcome = await actor.invoke(call)
      assert.equal(outcome.promptCount, 1)
      assert.deepEqual(outcome.result, {
        block: true,
        reason: TOOL_DENIED_REASON
      })
    }

    // Outside-project read denial in `auto` mode also blocks identically.
    await actor.updateProjectPermissionViaIpc('auto')
    const outsideDenied = await actor.invoke({
      toolName: 'read',
      input: { path: '/data/private/secret.txt' },
      outsideProject: '/data/private/secret.txt'
    })
    assert.equal(outsideDenied.promptCount, 1)
    assert.deepEqual(outsideDenied.result, {
      block: true,
      reason: TOOL_DENIED_REASON
    })

    assert.equal(actor.attribution.mainRequested.length, 4)
    assert.equal(actor.attribution.mainDenied.length, 4)
    assert.equal(actor.attribution.mainApproved.length, 0)
  }
})

test('Local vs SSH parity: subagent (agentRunId) tool calls route through background attribution and obey live permission mode', async (t) => {
  const env = await createParityEnvironment()
  t.after(() => env.cleanup())

  const local = await env.createActor('local', { initialMode: 'ask' })
  const ssh = await env.createActor('ssh', { initialMode: 'ask' })
  const agentRunId = 'subagent-worker-42'

  for (const actor of [local, ssh] as const) {
    env.nextDecision.current = { approved: true }

    // Under `ask`: mutating subagent tools prompt and attribute to background tracker, not main run.
    for (const call of [
      { toolName: 'write', input: { path: 'sub/out.txt', content: 'ok' } },
      { toolName: 'edit', input: { path: 'sub/out.txt', old_string: 'ok', new_string: 'done' } },
      { toolName: 'bash', input: { command: 'python3 analyze.py' } }
    ]) {
      const outcome = await actor.invoke({ ...call, agentRunId })
      assert.equal(outcome.promptCount, 1)
      assert.equal(outcome.result, undefined)
      assert.equal(outcome.prompts[0]?.request.agentRunId, agentRunId)
      assert.equal(outcome.prompts[0]?.request.runId, agentRunId)
      assert.equal(outcome.prompts[0]?.request.cwd, actor.expectedDisplayCwd)
    }

    // Read-only subagent tool does NOT prompt in `ask`.
    const subRead = await actor.invoke({
      toolName: 'read',
      input: { path: 'sub/out.txt' },
      agentRunId
    })
    assert.equal(subRead.promptCount, 0)
    assert.equal(subRead.result, undefined)

    // Denied subagent call blocks and records background denial.
    env.nextDecision.current = { approved: false }
    const subDenied = await actor.invoke({
      toolName: 'bash',
      input: { command: 'echo denied' },
      agentRunId
    })
    assert.equal(subDenied.promptCount, 1)
    assert.deepEqual(subDenied.result, { block: true, reason: TOOL_DENIED_REASON })

    assert.equal(actor.attribution.mainRequested.length, 0)
    assert.equal(actor.attribution.backgroundRequested.length, 4)
    assert.deepEqual(
      actor.attribution.backgroundResolved.map((entry) => entry.decision),
      ['approved', 'approved', 'approved', 'denied']
    )

    // Live switch to `auto`: in-project subagent mutating tools no longer prompt.
    await actor.updateProjectPermissionViaIpc('auto')
    env.nextDecision.current = { approved: true }
    for (const call of [
      { toolName: 'write', input: { path: 'sub/auto.txt', content: 'ok' } },
      { toolName: 'edit', input: { path: 'sub/auto.txt', old_string: 'ok', new_string: 'v2' } },
      { toolName: 'bash', input: { command: 'echo auto' } }
    ]) {
      const outcome = await actor.invoke({ ...call, agentRunId })
      assert.equal(outcome.promptCount, 0, `${actor.kind} subagent ${call.toolName} in auto`)
      assert.equal(outcome.result, undefined)
    }
    assert.equal(actor.attribution.backgroundRequested.length, 4)

    // Outside-project subagent read in `auto` STILL prompts via background attribution.
    const subOutside = await actor.invoke({
      toolName: 'read',
      input: { path: '/data/external/ref.fa' },
      agentRunId,
      outsideProject: '/data/external/ref.fa'
    })
    assert.equal(subOutside.promptCount, 1)
    assert.equal(subOutside.result, undefined)
    assert.equal(actor.attribution.backgroundRequested.length, 5)
    assert.equal(actor.attribution.backgroundRequested[4]?.agentRunId, agentRunId)
    assert.equal(actor.attribution.backgroundRequested[4]?.cwd, actor.expectedDisplayCwd)
    assert.equal(actor.attribution.backgroundResolved[4]?.decision, 'approved')
  }
})

test('Local vs SSH parity: reconnected / resumed session manifest lookup honors live permission updates immediately', async (t) => {
  const env = await createParityEnvironment()
  t.after(() => env.cleanup())

  const localResumed = await env.createActor('local', {
    initialMode: 'ask',
    withActiveRun: false,
    bindByPathOnly: true,
    attachKernelRuntimeRef: true
  })

  const sshResumed = await env.createActor('ssh', {
    initialMode: 'ask',
    withActiveRun: false,
    bindByPathOnly: true,
    attachKernelRuntimeRef: true
  })

  assert.equal(localResumed.manifest.kernelRuntimeRef?.host.kind, 'local')
  assert.equal(sshResumed.manifest.kernelRuntimeRef?.host.kind, 'ssh')

  for (const actor of [localResumed, sshResumed] as const) {
    // Initially `ask` (no active prompt run; manifest resolved via phi-session path).
    const before = await actor.invoke({ toolName: 'bash', input: { command: 'pwd' } })
    assert.equal(before.promptCount, 1)
    assert.equal(before.result, undefined)

    // Live manifest update (as performed by projects-ipc or sessions-ipc) takes effect immediately.
    updateSessionManifest(actor.manifest.sessionId, { permissionMode: 'auto' })
    const afterAuto = await actor.invoke({
      toolName: 'write',
      input: { path: 'a.txt', content: '1' }
    })
    assert.equal(afterAuto.promptCount, 0, `${actor.kind} resumed session must obey live auto`)
    assert.equal(afterAuto.result, undefined)

    // Live switch via projects-ipc back to `ask` immediately re-enables gating.
    await actor.updateProjectPermissionViaIpc('ask')
    const afterAsk = await actor.invoke({
      toolName: 'edit',
      input: { path: 'a.txt', old_string: '1', new_string: '2' }
    })
    assert.equal(afterAsk.promptCount, 1, `${actor.kind} resumed session must obey live ask`)
    assert.equal(afterAsk.result, undefined)

    // Now simulate a new active run starting on the resumed session and switching to `auto`.
    actor.activeRunRef.current = {
      phiSessionId: actor.manifest.sessionId,
      sessionGeneration: 2,
      runId: `${actor.kind}-resumed-run-2`
    }
    await actor.updateProjectPermissionViaIpc('auto')
    const duringRunAuto = await actor.invoke({ toolName: 'bash', input: { command: 'echo ok' } })
    assert.equal(duringRunAuto.promptCount, 0)
    assert.equal(duringRunAuto.result, undefined)
  }
})

test('Real createAgentSessionCreation installs approval extension (useRpc = false) for both Local and SSH even when starting in auto', async (t) => {
  const env = await createParityEnvironment()
  t.after(() => env.cleanup())

  const localAuto = await env.createActor('local', { initialMode: 'auto' })
  const sshAuto = await env.createActor('ssh', { initialMode: 'auto' })

  for (const actor of [localAuto, sshAuto] as const) {
    const capturedOptions: CreateAgentSessionOptions[] = []
    const observedUseRpc: boolean[] = []
    const lifecycle = new SessionLifecycle<{
      session: {
        sessionFile?: string
        runtimeSessionId: string
        abort(): Promise<void>
        dispose(): Promise<void>
        subscribe(listener: () => void): () => void
      }
    }>()

    const sessionKeys = new SessionKeyRegistry({
      getFreshSessionCounter: () => 0,
      phiOnlySessionPath
    })
    sessionKeys.setPhiSessionId(actor.sessionKey, actor.manifest.sessionId)
    const preferences = new SessionPreferences()
    const resolution = createSessionResolution({
      promptRuns: { activeRun: () => undefined },
      sessionKeys,
      modelSelections: preferences.modelSelections,
      thinkingLevels: preferences.thinkingLevels,
      permissionModes: preferences.permissionModes,
      getSelectedModel: () => null,
      getDefaultThinkingLevel: () => 'high'
    })

    const approvalDeps = createSessionCreationApprovalDependencies({
      classifyLocal: () => undefined,
      permissionMode: resolution.resolveSessionPermissionMode,
      activeRun: () => undefined,
      sessionPath: phiOnlySessionPath,
      background: {
        backgroundRequested: () => undefined,
        backgroundResolved: () => undefined
      },
      runner: {
        requested: () => undefined,
        approved: () => undefined,
        denied: () => undefined,
        cancelled: () => undefined
      }
    })

    const stubManager: RuntimeSessionManager = {
      kind: 'persistent',
      cwd: actor.sessionCwd,
      path: actor.sessionPath,
      getCwd: () => actor.sessionCwd,
      getSessionFile: () => actor.sessionPath,
      appendSessionInfo: () => undefined,
      setSessionName: async () => true
    }

    const deps = {
      workspace: {
        agentDir: env.phiDir,
        getPersonaMarkdown: () => '',
        getBundledAgentsDir: () => env.phiDir
      },
      state: {
        sessionState: {
          sessionKey: actor.sessionKey,
          sessionPath: actor.sessionPath,
          cwd: actor.sessionCwd,
          permissionMode: 'auto',
          updateCreatedSessionPath: () => undefined
        },
        sessionKeys: {
          canonicalize: (key: string) => sessionKeys.canonicalize(key),
          phiSessionIdFor: (key: string) => sessionKeys.phiSessionIdFor(key),
          recordOrigin: () => undefined,
          sameCanonical: (left: string, right: string) => sessionKeys.sameCanonical(left, right)
        },
        lifecycles: {
          forKey: () => lifecycle,
          waitForCleanup: async () => undefined,
          installAbortController: () => undefined
        },
        promptRuns: {
          generationFor: () => 0,
          activeRun: () => undefined
        },
        modelSelections: preferences.modelSelections
      },
      context: {
        getPromptGeneration: () => 0,
        getActiveRun: () => undefined,
        findManifest: resolution.findPhiManifestForSession,
        getProject,
        getProjectByCwd,
        normalizeMemory: () => ({ enabled: false, learn: false }),
        remoteBinding: () => `binding:${actor.manifest.sessionId}`
      },
      sessions: {
        resolution,
        origins: {
          currentRuntimeOriginScope: () => ({ hostProfileId: 'h', canonicalRoot: env.remoteRoot })
        },
        findById: findPhiSessionById,
        updateManifest: updateSessionManifest,
        appendEvent: () => ({ type: 'stored' }),
        runtimeSessionPathForSnapshot: () => actor.sessionPath,
        uiSessionPathForKey: () => actor.sessionPath,
        linkPromptRunRuntimeSessionPath: () => undefined,
        linkMaterializedRuntimeSessionPath: () => undefined,
        notifySessionChanged: () => undefined
      },
      runtime: {
        getModelRuntime: async () => ({
          getProviders: () => [],
          getModels: () => [],
          getModel: () => undefined,
          getProviderAuthStatus: () => ({ authenticated: true }),
          listCredentials: async () => [],
          login: async () => undefined,
          logout: async () => undefined
        }),
        resolveRuntimeModelSelection: () => null,
        selectionThinking: (_model: unknown, desired: string) => ({ phi: desired }),
        createSessionManager: () => stubManager,
        createRemoteSessionManager: () => stubManager,
        createAgentSession: async (options: CreateAgentSessionOptions) => {
          capturedOptions.push(options)
          return {
            session: {
              sessionFile: actor.sessionPath,
              runtimeSessionId: `runtime-${actor.kind}`,
              abort: async () => undefined,
              dispose: async () => undefined,
              subscribe: () => () => undefined
            }
          }
        },
        ownsRemoteRuntimeSession: () => false,
        projectRemoteRuntimeRoot: () => ({ configured: '/srv/runtime' }),
        requireProject: (id: string) => getProject(id)!,
        loadRemoteProjectInstructions: async () => []
      },
      resources: {
        notebook: {
          getProjectByCwd: () => undefined,
          status: () => ({ state: 'idle', hasEndpoint: false }),
          activePath: () => undefined,
          list: () => ({ notebooks: [], truncated: false })
        },
        createApprovalExtensions: (
          context: Parameters<typeof createSessionCreationExtensionFactories>[0],
          dependencies: Parameters<typeof createSessionCreationExtensionFactories>[1]
        ) => {
          observedUseRpc.push(context.useRpc)
          return createSessionCreationExtensionFactories(context, dependencies)
        },
        approvalDependencies: approvalDeps,
        writeAppLog: () => undefined
      },
      linking: { recordRuntimeOrigin: () => undefined },
      events: {
        publish: () => undefined,
        subscribeToCreatedSession: () => undefined
      },
      cleanup: {
        getSessionControllerKey: (snapshot: { path?: string; cwd: string }, generation: number) =>
          `${snapshot.path ?? snapshot.cwd}:${generation}`,
        abortAndDisposeSession: async () => undefined,
        abortSessionWithoutCancellingApprovals: async () => undefined,
        logUnexpectedError: () => undefined
      },
      services: {
        createResourceLookup: createSessionCreationResourceLookup,
        emptyAgentScan: emptySessionCreationAgentScan,
        discoverLocalAgents: () => ({ agents: [], diagnostics: [] }),
        loadRemoteAgents: async () => ({ agents: [], diagnostics: [] }),
        loadRemoteSkills: async () => ({ sources: [], summaries: [], entries: [] }),
        loadRemoteMcp: async () => ({ runtimeServers: [] }),
        diagnosticLog: () => ({
          event: 'agent_definition_warning',
          metadata: { filePath: '', message: '' }
        }),
        assembleResources: (input: Parameters<typeof assembleSessionCreationResources>[0]) => {
          const assembled = assembleSessionCreationResources(input)
          if (assembled.resourceLoader) {
            assembled.resourceLoader.reload = async () => undefined
          }
          return assembled
        },
        buildOptions: buildSessionCreationOptions
      }
    } as unknown as AgentSessionCreationDeps<
      { phiSessionId: string; runId: string; cancelled: boolean },
      {
        session: {
          sessionFile?: string
          runtimeSessionId: string
          abort(): Promise<void>
          dispose(): Promise<void>
          subscribe(listener: () => void): () => void
        }
      }
    >

    const creation = createAgentSessionCreation(deps)
    await creation.getAgentSession(actor.sessionKey, {
      path: actor.sessionPath,
      cwd: actor.sessionCwd,
      permissionMode: 'auto'
    })

    assert.deepEqual(observedUseRpc, [false], `${actor.kind} must create session with useRpc=false`)
    assert.equal(capturedOptions.length, 1)
    const loader = capturedOptions[0]?.resourceLoader
    assert.ok(loader, `${actor.kind} must pass resourceLoader to createAgentSession`)
    const handlers = await loader.getToolCallHandlers()
    // runtime-adapter.ts:1046 derives enableToolApproval = toolCallHandlers.length > 0.
    // Because handlers.length === 1 even when starting in 'auto', switching auto -> ask works live.
    assert.equal(
      handlers.length,
      1,
      `${actor.kind} must register tool_call approval bridge even when starting in auto`
    )
    assert.equal(
      Boolean(capturedOptions[0]?.remoteProject),
      actor.kind === 'ssh',
      `${actor.kind} remoteProject binding must match host kind`
    )
  }
})

function collectTsFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full))
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full)
    }
  }
  return results
}

test('Static desktop entrypoint audit: no production file under src/main sets useRpc = true', () => {
  const mainDir = join(process.cwd(), 'src', 'main')
  const files = collectTsFiles(mainDir)
  assert.ok(files.length > 0)

  const violations: string[] = []
  for (const filePath of files) {
    const source = readFileSync(filePath, 'utf-8')
    if (/\buseRpc\s*[:=]\s*true\b/.test(source)) {
      violations.push(filePath)
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Unexpected useRpc=true in desktop main entrypoints: ${violations.join(', ')}`
  )

  const sessionCreationSource = readFileSync(
    join(mainDir, 'session-runtime', 'agent-session-creation.ts'),
    'utf-8'
  )
  assert.match(
    sessionCreationSource,
    /\bconst\s+useRpc\s*=\s*false\b/,
    'agent-session-creation.ts must keep useRpc = false for both Local and SSH'
  )

  const runtimeAdapterSource = readFileSync(
    join(mainDir, 'agent', 'runtime', 'runtime-adapter.ts'),
    'utf-8'
  )
  assert.match(
    runtimeAdapterSource,
    /enableToolApproval:\s*toolCallHandlers\.length\s*>\s*0/,
    'runtime-adapter.ts must enable the approval bridge whenever toolCallHandlers are registered'
  )
})

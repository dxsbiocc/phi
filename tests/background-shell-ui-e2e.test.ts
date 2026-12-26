import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import type { BackgroundShellJob } from '../src/shared/backgroundJobTypes'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import {
  SessionRoutingEngine,
  type RoutedSessionDriver,
  type RoutedSessionFactory
} from '../src/main/agent/engine/session-routing-engine'
import type {
  PhiEngine,
  PhiSessionCreateParams,
  WorkerSessionState
} from '../src/main/agent/engine/types'
import { BackgroundJobsStore } from '../src/renderer/src/features/jobs/lib/backgroundJobsStore'
import { BackgroundJobRow } from '../src/renderer/src/features/jobs/components/BackgroundJobRow'
import {
  backgroundJobCategoryTitle,
  categorizeBackgroundJobs
} from '../src/renderer/src/features/jobs/lib/backgroundJobCategories'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { groupBackgroundJobs } from '../src/renderer/src/features/jobs/lib/backgroundJobGroups'

const bunRuntime = 'Bun' in globalThis
if (!bunRuntime) {
  nodeTest('background shell UI E2E suite (via Bun runtime)', () => {
    const result = spawnSync(resolveBunExecutable(), ['test', fileURLToPath(import.meta.url)], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 180_000
    })
    assert.equal(
      result.status,
      0,
      `Bun test failed (status=${result.status}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`
    )
  })
}
const test: typeof nodeTest = bunRuntime
  ? nodeTest
  : ((() => undefined) as unknown as typeof nodeTest)

const { createSession } = bunRuntime
  ? await import('../src/main/agent/engine/in-process/session-creation')
  : ({} as typeof import('../src/main/agent/engine/in-process/session-creation'))
const { abortSession, cancelSessionShellJob, disposeSession, listSessionShellJobs } = bunRuntime
  ? await import('../src/main/agent/engine/in-process/session-runtime')
  : ({} as typeof import('../src/main/agent/engine/in-process/session-runtime'))
const { sessions } = bunRuntime
  ? await import('../src/main/agent/engine/in-process/state')
  : ({} as typeof import('../src/main/agent/engine/in-process/state'))
const { PHI_CONTAINER_SESSION_LABEL } = bunRuntime
  ? await import('../src/main/agent/engine/phi-extension')
  : ({} as typeof import('../src/main/agent/engine/phi-extension'))

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM'
  }
}

function createFakeDocker(rootDir: string): { binDir: string; statePath: string } {
  const binDir = join(rootDir, 'fake-docker-bin')
  const statePath = join(rootDir, 'docker-state.json')
  spawnSync('mkdir', ['-p', binDir])
  writeFileSync(statePath, '[]', 'utf8')
  const dockerBin = join(binDir, 'docker')
  const script = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    `const statePath = ${JSON.stringify(statePath)};`,
    'const args = process.argv.slice(2);',
    'const read = () => JSON.parse(fs.readFileSync(statePath, "utf8"));',
    'const write = (v) => fs.writeFileSync(statePath, JSON.stringify(v));',
    'if (args[0] === "ps") {',
    '  const filters = [];',
    '  for (let i = 0; i < args.length; i += 1) {',
    '    if (args[i] === "--filter" && args[i + 1]?.startsWith("label=")) {',
    '      filters.push(args[i + 1].slice("label=".length));',
    '    }',
    '  }',
    '  const ids = read().filter((c) => !c.removed && filters.every((f) => c.labels.includes(f))).map((c) => c.id);',
    '  if (ids.length) process.stdout.write(ids.join("\\n") + "\\n");',
    '  process.exit(0);',
    '}',
    'if (args[0] === "stop") {',
    '  const ids = new Set(args.slice(1).filter((a) => !a.startsWith("-") && a !== "2"));',
    '  write(read().map((c) => (ids.has(c.id) ? { ...c, stopped: true } : c)));',
    '  process.exit(0);',
    '}',
    'if (args[0] === "rm") {',
    '  const ids = new Set(args.slice(1).filter((a) => !a.startsWith("-")));',
    '  write(read().map((c) => (ids.has(c.id) ? { ...c, removed: true } : c)));',
    '  process.exit(0);',
    '}',
    'const labels = [];',
    'for (let i = 0; i < args.length; i += 1) {',
    '  if (args[i] === "--label" && args[i + 1]) labels.push(args[i + 1]);',
    '}',
    'if (args.includes("run")) {',
    '  const id = "ctr" + Math.random().toString(16).slice(2, 14);',
    '  const state = read();',
    '  state.push({ id, labels, stopped: false, removed: false });',
    '  write(state);',
    '  setInterval(() => {}, 1000);',
    '} else {',
    '  process.exit(0);',
    '}'
  ].join('\n')
  writeFileSync(dockerBin, script, { mode: 0o755 })
  chmodSync(dockerBin, 0o755)
  return { binDir, statePath }
}

function legacyStubEngine(): PhiEngine {
  const unsupported = async (): Promise<never> => {
    throw new Error('legacy engine should not be called for routed session')
  }
  return {
    sessions: {
      create: unsupported,
      prompt: unsupported,
      followUp: unsupported,
      contextUsage: unsupported,
      autoCompactionSettings: unsupported,
      compact: unsupported,
      setAutoCompactionSettings: unsupported,
      setModel: unsupported,
      setThinkingLevel: unsupported,
      rename: unsupported,
      enterPlanMode: unsupported,
      cancelPlanMode: unsupported,
      abort: unsupported,
      dispose: unsupported,
      hasActiveAsyncWork: async () => false,
      onEvent: () => () => undefined,
      onState: () => () => undefined,
      onApproval: () => () => undefined,
      respondToolApproval: unsupported
    },
    agentRuns: {
      list: async () => [],
      steer: unsupported,
      stop: unsupported,
      wait: unsupported
    },
    shellJobs: {
      list: async () => [],
      cancel: unsupported
    },
    models: { list: async () => [] },
    decisions: { evaluate: unsupported },
    resources: { inspect: unsupported, reload: unsupported },
    mcp: { list: async () => [], reload: unsupported },
    memory: { read: unsupported, deleteLesson: unsupported, clear: unsupported },
    settings: { read: unsupported, write: unsupported },
    host: { register: () => () => undefined },
    stop: async () => undefined
  } as unknown as PhiEngine
}

test(
  'E2E UI + runtime: bash background job & docker run appear in UI panel, refresh on tool_execution_end, and cleanly terminate on UI stop and session abort',
  { timeout: 20_000 },
  async (t) => {
    if (process.platform !== 'linux' && process.platform !== 'darwin') {
      t.skip(`unsupported platform: ${process.platform}`)
      return
    }

    const root = mkdtempSync(join(tmpdir(), 'phi-ui-shell-e2e-'))
    const kernelSessionId = `kernel-sess-${randomUUID()}`
    const logicalSessionId = `logical-sess-${randomUUID()}`
    const phiSessionId = `phi-sess-${randomUUID()}`
    const origPath = process.env.PATH
    let pid1: number | undefined
    let grandchildPid: number | undefined
    let detachedPid: number | undefined
    let scrubbedPid: number | undefined
    let orphanPid: number | undefined

    try {
      const fakeDocker = createFakeDocker(root)
      process.env.PATH = `${fakeDocker.binDir}:${origPath ?? '/usr/bin:/bin'}`

      // 1. Create real worker session
      await createSession({
        sessionId: kernelSessionId,
        cwd: root,
        agentDir: root,
        sessionManager: { kind: 'memory', cwd: root }
      })

      // 2. Wire SessionRoutingEngine with distinct logicalSessionId vs kernelSessionId
      const driver: RoutedSessionDriver = {
        isLive: true,
        kernelSessionId: () => kernelSessionId,
        state: () => ({ isStreaming: false }) as unknown as WorkerSessionState,
        prompt: async () => ({ isStreaming: false }) as unknown as WorkerSessionState,
        followUp: async () => ({ isStreaming: false }) as unknown as WorkerSessionState,
        contextUsage: async () => null,
        rename: async () => ({ isStreaming: false }) as unknown as WorkerSessionState,
        abort: async () => {
          await abortSession({ sessionId: kernelSessionId })
          return { isStreaming: false } as unknown as WorkerSessionState
        },
        dispose: async () => {
          await disposeSession({ sessionId: kernelSessionId })
        },
        shellJobs: {
          list: async () =>
            ((await listSessionShellJobs()) as Record<string, unknown>[]).filter(
              (job) => job.agentSessionId === kernelSessionId
            ),
          cancel: async (jobId: string) =>
            cancelSessionShellJob({ sessionId: kernelSessionId, jobId })
        }
      }
      const factory: RoutedSessionFactory = { create: async () => driver }
      const engine = new SessionRoutingEngine(legacyStubEngine(), () => factory)
      await engine.sessions.create({
        sessionId: logicalSessionId,
        cwd: root,
        agentDir: root,
        phiSessionId
      } as unknown as PhiSessionCreateParams)

      // 3. Wire BackgroundJobsStore backed by SessionRoutingEngine (exact desktop IPC contract)
      let agentEventListener: ((event: Record<string, unknown>) => void) | undefined
      const toBackgroundShellJobs = async (): Promise<BackgroundShellJob[]> => {
        const raw = (await engine.shellJobs.list({})) as Array<Record<string, unknown>>
        return raw
          .filter((item) => item.agentSessionId === logicalSessionId)
          .map((item) => ({
            agentSessionId: String(item.agentSessionId),
            jobId: String(item.jobId),
            sessionId: phiSessionId,
            sessionPath: `phi-session:${phiSessionId}`,
            sessionTitle: 'STARsolo Benchmark',
            command: String(item.command),
            state: item.state as BackgroundShellJob['state'],
            startedAt: new Date(Number(item.startedAt)).toISOString()
          }))
      }
      const fakeApi = {
        listAgentJobs: async () => [],
        listShellJobs: toBackgroundShellJobs,
        stopShellJob: async (agentSessionId: string, jobId: string) => {
          const res = await engine.shellJobs.cancel({ sessionId: agentSessionId, jobId })
          assert.equal(res.ok, true)
        },
        listWrapperRuns: async () => [],
        listEnvironmentBuilds: async () => [],
        listLocalConnectorJobs: async () => [],
        listRemoteProjectUploads: async () => [],
        listRemoteJupyterJobs: async () => [],
        listNotebookAiGenerationJobs: async () => [],
        listPluginInstallJobs: async () => [],
        onAgentEvent: (listener: (event: Record<string, unknown>) => void) => {
          agentEventListener = listener
          return () => {
            agentEventListener = undefined
          }
        }
      } as unknown as Window['api']

      const store = new BackgroundJobsStore({
        getApi: () => fakeApi,
        setInterval: () => 0 as unknown as ReturnType<typeof globalThis.setInterval>,
        clearInterval: () => undefined
      })
      const release = store.retain()
      await store.refresh()
      assert.equal(store.getSnapshot().data.shellJobs.length, 0)

      // 4. Launch async bash script that spawns a grandchild AND a detached nohup process
      const entry = sessions.get(kernelSessionId)!
      const bashTool = entry.result.session.getToolByName('bash') as {
        execute: (id: string, args: Record<string, unknown>) => Promise<unknown>
      }
      const pidFile1 = join(root, 'job1.pid')
      const grandchildPidFile = join(root, 'grandchild.pid')
      const detachedPidFile = join(root, 'detached.pid')
      const scrubbedPidFile = join(root, 'scrubbed.pid')
      const workerScript = join(root, 'run_pipeline.sh')
      writeFileSync(
        workerScript,
        [
          '#!/bin/sh',
          `echo $$ > ${pidFile1}`,
          'sleep 30 &',
          `echo $! > ${grandchildPidFile}`,
          `nohup sleep 30 >/dev/null 2>&1 &`,
          `echo $! > ${detachedPidFile}`,
          `env -i /bin/sleep 30 >/dev/null 2>&1 &`,
          `echo $! > ${scrubbedPidFile}`,
          'wait'
        ].join('\n'),
        { mode: 0o755 }
      )
      await bashTool.execute('tc-1', {
        command: `/bin/sh ${workerScript} &`
      })
      const waitForPid = async (file: string): Promise<number | undefined> => {
        const deadline = Date.now() + 5000
        while (Date.now() < deadline) {
          try {
            const parsed = Number(readFileSync(file, 'utf8').trim())
            if (Number.isInteger(parsed) && parsed > 1) return parsed
          } catch {
            // Wait for child process to write pid file.
          }
          await new Promise((r) => setTimeout(r, 30))
        }
        return undefined
      }
      pid1 = await waitForPid(pidFile1)
      grandchildPid = await waitForPid(grandchildPidFile)
      detachedPid = await waitForPid(detachedPidFile)
      scrubbedPid = await waitForPid(scrubbedPidFile)
      assert.ok(pid1 && isProcessAlive(pid1), 'bash script process must be alive')
      assert.ok(grandchildPid && isProcessAlive(grandchildPid), 'grandchild process must be alive')
      assert.ok(detachedPid && isProcessAlive(detachedPid), 'detached nohup process must be alive')
      assert.ok(scrubbedPid && isProcessAlive(scrubbedPid), 'env -i child process must be alive')
      assert.notEqual(pid1, grandchildPid, 'grandchild PID must be distinct from script PID')
      assert.notEqual(pid1, detachedPid, 'detached PID must be distinct from script PID')
      assert.notEqual(pid1, scrubbedPid, 'env -i child PID must be distinct from script PID')

      // Emit tool_execution_end for bash -> BackgroundJobsStore must refresh shellJobs immediately!
      agentEventListener?.({ type: 'tool_execution_end', toolName: 'bash' })
      const uiDeadline = Date.now() + 3000
      while (store.getSnapshot().data.shellJobs.length === 0 && Date.now() < uiDeadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      const snapshot = store.getSnapshot()
      assert.equal(snapshot.data.shellJobs.length, 1, 'bash background job must appear in UI store')
      assert.equal(snapshot.data.shellJobs[0]!.agentSessionId, logicalSessionId)
      assert.equal(snapshot.data.shellJobs[0]!.state, 'running')
      assert.ok(!snapshot.data.shellJobs[0]!.command.includes('PHI_OWNER_SESSION_ID'))

      // Render UI category & row and verify the running bash job is in the dedicated `shell` group
      const grouped = groupBackgroundJobs([...snapshot.jobs.active, ...snapshot.jobs.recent])
      const sections = categorizeBackgroundJobs(grouped)
      const shellSection = sections.find((s) => s.id === 'shell')
      assert.ok(shellSection && shellSection.items.length === 1, 'bash job must be in shell group')
      assert.equal(shellSection.defaultExpanded, true)
      assert.equal(
        sections.find((s) => s.id === 'compute'),
        undefined,
        'bash job must not be mixed into notebook/compute group'
      )
      setUiLanguage('zh-CN')
      assert.equal(backgroundJobCategoryTitle('shell'), '后台命令与脚本')
      setUiLanguage('en')
      assert.equal(backgroundJobCategoryTitle('shell'), 'Bash & Scripts')
      const displayItem = shellSection.items[0]!
      assert.equal(displayItem.kind, 'job')
      const shellItem = displayItem.job
      assert.equal(shellItem.kind, 'shell')
      const markup = renderToStaticMarkup(
        createElement(
          ThemeProvider,
          { theme: createTheme() },
          createElement(BackgroundJobRow, {
            item: shellItem,
            nowMs: Date.now(),
            busy: false,
            onOpen: () => undefined,
            onStop: () => undefined
          })
        )
      )
      assert.ok(
        markup.includes('run_pipeline.sh'),
        'rendered UI row must show clean script command'
      )
      assert.ok(!markup.includes('PHI_OWNER_SESSION_ID'), 'UI must not leak ownership headers')

      // 5. Stop from UI Background Jobs panel -> must kill script, grandchild, detached nohup, AND env -i child
      await fakeApi.stopShellJob(shellItem.run.agentSessionId, shellItem.run.jobId)
      const stopDeadline = Date.now() + 3000
      while (
        (isProcessAlive(pid1) ||
          isProcessAlive(grandchildPid) ||
          isProcessAlive(detachedPid) ||
          isProcessAlive(scrubbedPid)) &&
        Date.now() < stopDeadline
      ) {
        await new Promise((r) => setTimeout(r, 30))
      }
      assert.equal(isProcessAlive(pid1), false, 'UI Stop button must kill the script process')
      assert.equal(
        isProcessAlive(grandchildPid),
        false,
        'UI Stop button must kill grandchild process'
      )
      assert.equal(
        isProcessAlive(detachedPid),
        false,
        'UI Stop button must kill detached nohup process'
      )
      assert.equal(
        isProcessAlive(scrubbedPid),
        false,
        'UI Stop button must kill env -i scrubbed child process before root reparenting'
      )

      // 6. Launch nested script calling `docker run`, then trigger Session Abort (frontend Stop button)
      const scriptPath = join(root, 'run_starsolo_sample.sh')
      writeFileSync(scriptPath, '#!/bin/sh\ndocker run --rm star:2.7.10b STAR --runThreadN 16\n', {
        mode: 0o755
      })
      await bashTool.execute('tc-2', {
        command: `sh ${scriptPath} &`
      })
      const dockerDeadline = Date.now() + 5000
      while (Date.now() < dockerDeadline) {
        const containers = JSON.parse(readFileSync(fakeDocker.statePath, 'utf8')) as unknown[]
        if (containers.length > 0) break
        await new Promise((r) => setTimeout(r, 30))
      }
      const containersBefore = JSON.parse(readFileSync(fakeDocker.statePath, 'utf8')) as Array<{
        labels: string[]
        stopped: boolean
        removed: boolean
      }>
      assert.equal(containersBefore.length, 1)
      assert.ok(
        containersBefore[0]!.labels.includes(`${PHI_CONTAINER_SESSION_LABEL}=${kernelSessionId}`)
      )

      await engine.sessions.abort({ sessionId: logicalSessionId })

      const dockerCleanupDeadline = Date.now() + 5_000
      let containersAfter = JSON.parse(readFileSync(fakeDocker.statePath, 'utf8')) as Array<{
        stopped: boolean
        removed: boolean
      }>
      while (
        (!containersAfter[0]?.stopped || !containersAfter[0]?.removed) &&
        Date.now() < dockerCleanupDeadline
      ) {
        await new Promise((r) => setTimeout(r, 25))
        containersAfter = JSON.parse(readFileSync(fakeDocker.statePath, 'utf8')) as Array<{
          stopped: boolean
          removed: boolean
        }>
      }
      assert.equal(containersAfter[0]!.stopped, true, 'session abort must stop docker container')
      assert.equal(containersAfter[0]!.removed, true, 'session abort must remove docker container')

      // Emit agent_end (as happens on chat abort) -> store must refresh shellJobs automatically!
      agentEventListener?.({ type: 'agent_end' })
      const clearDeadline = Date.now() + 3000
      while (store.getSnapshot().jobs.active.length > 0 && Date.now() < clearDeadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(
        store.getSnapshot().jobs.active.length,
        0,
        'zero active jobs may remain in UI after abort + agent_end'
      )

      // 7. Foreground bash (NO async:true) spawning a detached daemon (`setsid`/detached) must STILL appear in UI `shell` group and be killable!
      const orphanPidFile = join(root, 'orphan.pid')
      const spawnerScript = join(root, 'spawn_detached.mjs')
      writeFileSync(
        spawnerScript,
        [
          "import { spawn } from 'node:child_process'",
          "import { writeFileSync } from 'node:fs'",
          `const child = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })`,
          `writeFileSync(${JSON.stringify(orphanPidFile)}, String(child.pid))`,
          'child.unref()'
        ].join('\n')
      )
      await bashTool.execute('tc-orphan', {
        command: `${process.execPath} ${spawnerScript}`
      })
      orphanPid = await waitForPid(orphanPidFile)
      assert.ok(orphanPid && isProcessAlive(orphanPid), 'foreground detached process must be alive')
      // Poll past PROCESS_SNAPSHOT_COALESCE_MS (500ms) since step 6's agent_end refresh cached the OS snapshot.
      const orphanAppearDeadline = Date.now() + 3000
      let orphanJob = store
        .getSnapshot()
        .data.shellJobs.find((item) => item.jobId === `proc:${orphanPid}`)
      while (!orphanJob && Date.now() < orphanAppearDeadline) {
        await store.refresh()
        orphanJob = store
          .getSnapshot()
          .data.shellJobs.find((item) => item.jobId === `proc:${orphanPid}`)
        if (!orphanJob) await new Promise((r) => setTimeout(r, 100))
      }
      assert.ok(
        orphanJob && orphanJob.state === 'running',
        'orphaned non-async detached process must surface in UI shellJobs'
      )
      await fakeApi.stopShellJob(orphanJob.agentSessionId, orphanJob.jobId)
      const orphanStopDeadline = Date.now() + 3000
      while (isProcessAlive(orphanPid) && Date.now() < orphanStopDeadline) {
        await new Promise((r) => setTimeout(r, 30))
      }
      assert.equal(
        isProcessAlive(orphanPid),
        false,
        'UI Stop on orphaned proc:<pid> job must kill the process'
      )
      release()
    } finally {
      process.env.PATH = origPath
      for (const pid of [pid1, grandchildPid, detachedPid, scrubbedPid, orphanPid]) {
        if (pid && isProcessAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            // Already exited.
          }
        }
      }
      await disposeSession({ sessionId: kernelSessionId }).catch(() => undefined)
      rmSync(root, { recursive: true, force: true })
    }
  }
)

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'

const bunRuntime = 'Bun' in globalThis
if (!bunRuntime) {
  nodeTest('container ownership cleanup suite (via Bun runtime)', () => {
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
const { terminateOwnedBackgroundProcesses, terminateOwnedContainers } = bunRuntime
  ? await import('../src/main/agent/engine/in-process/process-cleanup')
  : ({} as typeof import('../src/main/agent/engine/in-process/process-cleanup'))
const {
  PHI_CONTAINER_AGENT_RUN_LABEL,
  PHI_CONTAINER_SESSION_LABEL,
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  ensureContainerOwnershipShimDir
} = bunRuntime
  ? await import('../src/main/agent/engine/phi-extension')
  : ({} as typeof import('../src/main/agent/engine/phi-extension'))

function createFakeDockerRuntime(rootDir: string): {
  binDir: string
  dockerBin: string
  logPath: string
  statePath: string
} {
  const binDir = join(rootDir, 'fake-bin')
  const logPath = join(rootDir, 'docker-calls.jsonl')
  const statePath = join(rootDir, 'docker-containers.json')
  writeFileSync(statePath, '[]', 'utf8')
  const dockerBin = join(binDir, 'docker')
  const script = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    `const logPath = ${JSON.stringify(logPath)};`,
    `const statePath = ${JSON.stringify(statePath)};`,
    'const args = process.argv.slice(2);',
    'fs.appendFileSync(logPath, JSON.stringify({ argv: args }) + "\\n");',
    'const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));',
    'const writeState = (items) => fs.writeFileSync(statePath, JSON.stringify(items));',
    'if (args[0] === "ps") {',
    '  const filters = [];',
    '  for (let i = 0; i < args.length; i += 1) {',
    '    if (args[i] === "--filter" && args[i + 1]?.startsWith("label=")) {',
    '      filters.push(args[i + 1].slice("label=".length));',
    '    }',
    '  }',
    '  const matched = readState().filter((c) => !c.removed && filters.every((f) => c.labels.includes(f)));',
    '  if (matched.length > 0) process.stdout.write(matched.map((c) => c.id).join("\\n") + "\\n");',
    '  process.exit(0);',
    '}',
    'if (args[0] === "stop") {',
    '  const ids = new Set(args.slice(1).filter((a) => !a.startsWith("-") && a !== "2"));',
    '  const state = readState().map((c) => (ids.has(c.id) ? { ...c, stopped: true } : c));',
    '  writeState(state);',
    '  process.exit(0);',
    '}',
    'if (args[0] === "rm") {',
    '  const ids = new Set(args.slice(1).filter((a) => !a.startsWith("-")));',
    '  const state = readState().map((c) => (ids.has(c.id) ? { ...c, removed: true } : c));',
    '  writeState(state);',
    '  process.exit(0);',
    '}',
    'const labels = [];',
    'for (let i = 0; i < args.length; i += 1) {',
    '  if (args[i] === "--label" && args[i + 1]) labels.push(args[i + 1]);',
    '}',
    'if (args.includes("run") || args.includes("create")) {',
    '  const id = "ctr" + Math.random().toString(16).slice(2, 14);',
    '  const state = readState();',
    '  state.push({ id, labels, stopped: false, removed: false, argv: args });',
    '  writeState(state);',
    '  process.stdout.write(id + "\\n");',
    '  if (args.includes("--hold-forever")) {',
    '    setInterval(() => {}, 1000);',
    '  } else {',
    '    process.exit(0);',
    '  }',
    '} else {',
    '  process.exit(0);',
    '}'
  ].join('\n')
  spawnSync('mkdir', ['-p', binDir])
  writeFileSync(dockerBin, script, { mode: 0o755 })
  chmodSync(dockerBin, 0o755)
  return { binDir, dockerBin, logPath, statePath }
}

test('container ownership shim injects session/run labels on docker run and nested scripts while passing through other commands', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX-only shim test')
    return
  }

  const root = mkdtempSync(join(tmpdir(), 'phi-docker-shim-'))
  try {
    const fake = createFakeDockerRuntime(root)
    const shimDir = ensureContainerOwnershipShimDir({ baseDir: root })
    assert.ok(shimDir)
    const dirMode = statSync(shimDir).mode & 0o777
    assert.equal(dirMode, 0o700, 'container shim dir must be user-private (0700)')
    if (typeof process.getuid === 'function') {
      assert.ok(
        shimDir.includes(`-${process.getuid()}-`),
        'container shim dir must be UID-scoped for multi-user Linux servers'
      )
    }
    const env = {
      ...process.env,
      PATH: `${shimDir}:${fake.binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      [PHI_OWNER_SESSION_ENV]: 'sess-docker-1',
      [PHI_OWNER_AGENT_RUN_ENV]: 'run-42'
    }

    // Direct docker run
    const r1 = spawnSync(
      '/bin/sh',
      ['-c', 'docker run --rm -v /a:/work alpine STAR --runThreadN 16'],
      {
        env,
        encoding: 'utf8'
      }
    )
    assert.equal(r1.status, 0, r1.stderr)

    // Global flags + `docker container run`
    const r2 = spawnSync(
      '/bin/sh',
      ['-c', 'docker --context prod container run -d alpine sleep 60'],
      { env, encoding: 'utf8' }
    )
    assert.equal(r2.status, 0, r2.stderr)

    // Nested shell script calling docker run
    const scriptPath = join(root, 'run_starsolo_sample.sh')
    writeFileSync(scriptPath, '#!/bin/sh\ndocker run --rm star:2.7.10b STAR --outSAMtype None\n', {
      mode: 0o755
    })
    const r3 = spawnSync('/bin/sh', [scriptPath], { env, encoding: 'utf8' })
    assert.equal(r3.status, 0, r3.stderr)

    // Non-run subcommand must NOT receive --label
    const r4 = spawnSync('/bin/sh', ['-c', 'docker images --format json'], {
      env,
      encoding: 'utf8'
    })
    assert.equal(r4.status, 0, r4.stderr)

    // Unset PHI_OWNER_SESSION_ID must NOT receive --label
    const unownedEnv = { ...env }
    delete unownedEnv[PHI_OWNER_SESSION_ENV]
    delete unownedEnv[PHI_OWNER_AGENT_RUN_ENV]
    const r5 = spawnSync('/bin/sh', ['-c', 'docker run --rm alpine echo hi'], {
      env: unownedEnv,
      encoding: 'utf8'
    })
    assert.equal(r5.status, 0, r5.stderr)

    const calls = readFileSync(fake.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { argv: string[] })
    assert.equal(calls.length, 5)
    assert.deepEqual(calls[0]!.argv.slice(0, 5), [
      'run',
      '--label',
      `${PHI_CONTAINER_SESSION_LABEL}=sess-docker-1`,
      '--label',
      `${PHI_CONTAINER_AGENT_RUN_LABEL}=run-42`
    ])
    assert.deepEqual(calls[1]!.argv.slice(0, 8), [
      '--context',
      'prod',
      'container',
      'run',
      '--label',
      `${PHI_CONTAINER_SESSION_LABEL}=sess-docker-1`,
      '--label',
      `${PHI_CONTAINER_AGENT_RUN_LABEL}=run-42`
    ])
    assert.ok(calls[2]!.argv.includes(`${PHI_CONTAINER_SESSION_LABEL}=sess-docker-1`))
    assert.ok(!calls[3]!.argv.includes('--label'))
    assert.ok(!calls[4]!.argv.includes('--label'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('terminateOwnedContainers stops and removes only containers owned by the aborted session/run', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX-only container cleanup test')
    return
  }

  const root = mkdtempSync(join(tmpdir(), 'phi-docker-cleanup-'))
  try {
    const fake = createFakeDockerRuntime(root)
    const shimDir = ensureContainerOwnershipShimDir({ baseDir: root })
    assert.ok(shimDir)
    const dirMode = statSync(shimDir).mode & 0o777
    assert.equal(dirMode, 0o700, 'container shim dir must be user-private (0700)')
    if (typeof process.getuid === 'function') {
      assert.ok(
        shimDir.includes(`-${process.getuid()}-`),
        'container shim dir must be UID-scoped for multi-user Linux servers'
      )
    }
    const basePath = `${shimDir}:${fake.binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`

    spawnSync('/bin/sh', ['-c', 'docker run -d alpine sleep 60'], {
      env: {
        ...process.env,
        PATH: basePath,
        [PHI_OWNER_SESSION_ENV]: 'sess-A',
        [PHI_OWNER_AGENT_RUN_ENV]: 'run-1'
      }
    })
    spawnSync('/bin/sh', ['-c', 'docker run -d alpine sleep 60'], {
      env: {
        ...process.env,
        PATH: basePath,
        [PHI_OWNER_SESSION_ENV]: 'sess-A',
        [PHI_OWNER_AGENT_RUN_ENV]: 'run-2'
      }
    })
    spawnSync('/bin/sh', ['-c', 'docker run -d alpine sleep 60'], {
      env: { ...process.env, PATH: basePath, [PHI_OWNER_SESSION_ENV]: 'sess-B' }
    })

    const scoped = await terminateOwnedContainers({
      sessionId: 'sess-A',
      agentRunId: 'run-1',
      containerRuntimeBins: [fake.dockerBin]
    })
    assert.equal(scoped.length, 1)

    const afterScoped = JSON.parse(readFileSync(fake.statePath, 'utf8')) as Array<{
      labels: string[]
      stopped: boolean
      removed: boolean
    }>
    assert.equal(afterScoped[0]!.stopped, true)
    assert.equal(afterScoped[0]!.removed, true)
    assert.equal(afterScoped[1]!.removed, false)
    assert.equal(afterScoped[2]!.removed, false)

    const sessionResult = await terminateOwnedBackgroundProcesses({
      sessionId: 'sess-A',
      containerRuntimeBins: [fake.dockerBin]
    })
    assert.equal(sessionResult.terminatedContainers?.length, 1)

    const afterSession = JSON.parse(readFileSync(fake.statePath, 'utf8')) as Array<{
      removed: boolean
    }>
    assert.equal(afterSession[0]!.removed, true)
    assert.equal(afterSession[1]!.removed, true)
    assert.equal(afterSession[2]!.removed, false, 'unrelated session container must stay alive')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('integration: createSession -> bash async nested script calling docker run -> abortSession cleans up both process and container', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX-only integration test')
    return
  }

  const root = mkdtempSync(join(tmpdir(), 'phi-docker-e2e-'))
  const sessionId = `docker-e2e-${randomUUID()}`
  const origPath = process.env.PATH
  try {
    const fake = createFakeDockerRuntime(root)
    process.env.PATH = `${fake.binDir}:${origPath ?? '/usr/bin:/bin'}`
    const scriptPath = join(root, 'run_starsolo_sample.sh')
    writeFileSync(
      scriptPath,
      '#!/bin/sh\ndocker run --rm --hold-forever star:2.7.10b STAR --runThreadN 16\n',
      { mode: 0o755 }
    )

    await createSession({
      sessionId,
      cwd: root,
      agentDir: root,
      sessionManager: { kind: 'memory', cwd: root }
    })
    const entry = sessions.get(sessionId)
    assert.ok(entry)
    const bashTool = entry.result.session.getToolByName('bash') as {
      execute: (id: string, args: Record<string, unknown>) => Promise<unknown>
    }
    await bashTool.execute('tc-docker-bg', {
      command: `sh ${scriptPath}`,
      async: true
    })

    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const state = JSON.parse(readFileSync(fake.statePath, 'utf8')) as Array<{
        id: string
        labels: string[]
      }>
      if (state.length > 0) break
      await new Promise((r) => setTimeout(r, 30))
    }

    const beforeAbort = JSON.parse(readFileSync(fake.statePath, 'utf8')) as Array<{
      id: string
      labels: string[]
      stopped: boolean
      removed: boolean
    }>
    assert.equal(beforeAbort.length, 1, 'nested script docker run must be intercepted and recorded')
    assert.ok(beforeAbort[0]!.labels.includes(`${PHI_CONTAINER_SESSION_LABEL}=${sessionId}`))

    const jobs = (await listSessionShellJobs()) as Array<{
      agentSessionId: string
      jobId: string
      command: string
      state: string
    }>
    const job = jobs.find((item) => item.agentSessionId === sessionId)
    assert.ok(job)
    assert.equal(job.state, 'running')
    assert.ok(!job.command.includes('PHI_OWNER_SESSION_ID'))
    assert.ok(!job.command.includes('phi-container-shims'))

    // Launch a SECOND concurrent async bash job calling docker run in the same session,
    // then cancel ONLY the first job -> only container #1 should stop/remove, container #2 stays alive!
    await bashTool.execute('tc-docker-bg-2', {
      command: `sh ${scriptPath}`,
      async: true
    })
    const deadline2 = Date.now() + 5000
    while (Date.now() < deadline2) {
      const state = JSON.parse(readFileSync(fake.statePath, 'utf8')) as unknown[]
      if (state.length >= 2) break
      await new Promise((r) => setTimeout(r, 30))
    }
    const twoBefore = JSON.parse(readFileSync(fake.statePath, 'utf8')) as Array<{
      labels: string[]
      stopped: boolean
      removed: boolean
    }>
    assert.equal(twoBefore.length, 2, 'second concurrent docker run must also be recorded')

    const cancelFirst = await cancelSessionShellJob({ sessionId, jobId: job.jobId })
    assert.equal(cancelFirst.ok, true)
    const afterFirstCancel = JSON.parse(readFileSync(fake.statePath, 'utf8')) as Array<{
      stopped: boolean
      removed: boolean
    }>
    assert.equal(afterFirstCancel[0]!.stopped, true, 'stopping job 1 must stop container 1')
    assert.equal(afterFirstCancel[0]!.removed, true, 'stopping job 1 must remove container 1')
    assert.equal(
      afterFirstCancel[1]!.removed,
      false,
      'stopping job 1 must not kill concurrent job 2 container'
    )

    await abortSession({ sessionId })

    const afterAbort = JSON.parse(readFileSync(fake.statePath, 'utf8')) as Array<{
      id: string
      stopped: boolean
      removed: boolean
    }>
    assert.equal(afterAbort[0]!.stopped, true, 'abortSession must stop owned docker container')
    assert.equal(afterAbort[0]!.removed, true, 'abortSession must remove owned docker container')
  } finally {
    process.env.PATH = origPath
    await disposeSession({ sessionId }).catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  'detached container surfaces while another async bash job is running, while foreground container is deduplicated by toolCallId',
  { skip: process.platform === 'win32' },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'phi-detached-ctr-'))
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    const sessionId = `sess-det-${Date.now()}`
    try {
      const { listOrphanedSessionShellJobs } =
        await import('../src/main/agent/engine/in-process/orphaned-shell-jobs')
      writeFileSync(
        join(binDir, 'docker'),
        [
          '#!/bin/sh',
          'printf "ctr1111\\tbusybox\\t\\"sleep 60\\"\\tcall-tracked\\n"',
          'printf "ctr2222\\tnginx\\t\\"nginx -g daemon off\\"\\tcall-detached\\n"'
        ].join('\n') + '\n',
        { mode: 0o755 }
      )
      const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` }
      const jobs = await listOrphanedSessionShellJobs({
        sessionId,
        isStreaming: false,
        trackedPids: [999999],
        trackedToolCallIds: new Set(['call-tracked']),
        containerRuntimeBins: ['docker'],
        env
      })
      assert.deepEqual(
        jobs.map((j) => j.jobId),
        ['container:docker:ctr2222'],
        'detached container must appear while tracked foreground container is deduplicated'
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)

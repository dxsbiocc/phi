import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import type { ToolCallRewrite } from '../src/main/agent/engine/phi-extension'

const bunRuntime = 'Bun' in globalThis
if (!bunRuntime) {
  nodeTest('background process cleanup suite (via Bun runtime)', () => {
    const result = spawnSync(
      resolveBunExecutable(),
      ['test', '--timeout', '30000', fileURLToPath(import.meta.url)],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 180_000
      }
    )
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
const {
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  createProcessOwnershipExtension,
  isReservedExecutionName,
  reduceToolCallResults,
  rewriteBashWithOwnership,
  rewriteEvalWithOwnership,
  rewritePowershellWithOwnership
} = bunRuntime
  ? await import('../src/main/agent/engine/phi-extension')
  : ({} as typeof import('../src/main/agent/engine/phi-extension'))
const {
  collectAncestorPids,
  collectDescendantPids,
  displayShellJobCommand,
  parseLinuxEnviron,
  parseLinuxStat,
  parseMacPsEwwOutput,
  selectSafeProcessGroups,
  terminateOwnedBackgroundProcesses,
  terminateTrackedProcessTrees
} = bunRuntime
  ? await import('../src/main/agent/engine/in-process/process-cleanup')
  : ({} as typeof import('../src/main/agent/engine/in-process/process-cleanup'))

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM'
  }
}

function forceCleanupChild(child: ChildProcess | undefined): void {
  const pid = child?.pid
  if (!pid) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already exited.
    }
  }
}

function spawnDetachedSleeper(
  envOverrides: Record<string, string | undefined>,
  script = 'setInterval(() => {}, 1000)'
): ChildProcess {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  const child = spawn(process.execPath, ['-e', script], {
    detached: true,
    stdio: 'ignore',
    env
  })
  child.unref()
  return child
}

test('isReservedExecutionName reserves PHI_OWNER_ prefix', () => {
  assert.equal(isReservedExecutionName(PHI_OWNER_SESSION_ENV), true)
  assert.equal(isReservedExecutionName(PHI_OWNER_AGENT_RUN_ENV), true)
  assert.equal(isReservedExecutionName('PHI_OWNER_CUSTOM'), true)
  assert.equal(isReservedExecutionName('FOO_OWNER_SESSION_ID'), false)
})

test('rewriteBashWithOwnership exports owner tags, clears stale agentRunId, and preserves shell semantics', () => {
  const withRun = rewriteBashWithOwnership(
    { command: 'printf "%s|%s\\n" "$PHI_OWNER_SESSION_ID" "$PHI_OWNER_AGENT_RUN_ID"; exit 17' },
    { sessionId: 'sess-1', agentRunId: 'run-42' }
  )
  assert.ok(withRun)
  assert.equal(
    withRun.command,
    `export PHI_OWNER_SESSION_ID='sess-1'\nexport PHI_OWNER_AGENT_RUN_ID='run-42'\nprintf "%s|%s\\n" "$PHI_OWNER_SESSION_ID" "$PHI_OWNER_AGENT_RUN_ID"; exit 17`
  )

  const ranWithRun = spawnSync('/bin/bash', ['-c', String(withRun.command)], {
    env: { PATH: '/usr/bin:/bin', PHI_OWNER_AGENT_RUN_ID: 'stale-run' },
    encoding: 'utf8'
  })
  assert.equal(ranWithRun.status, 17)
  assert.equal(ranWithRun.stdout.trim(), 'sess-1|run-42')

  const withoutRun = rewriteBashWithOwnership(
    {
      command: 'printf "%s|%s\\n" "$PHI_OWNER_SESSION_ID" "${PHI_OWNER_AGENT_RUN_ID-}"',
      env: { PHI_OWNER_SESSION_ID: 'spoofed', PHI_OWNER_AGENT_RUN_ID: 'spoofed-run', FOO: 'bar' }
    },
    { sessionId: "sess-'quoted'" }
  )
  assert.ok(withoutRun)
  assert.match(
    String(withoutRun.command),
    /^export PHI_OWNER_SESSION_ID='sess-'\\''quoted'\\'''\nunset PHI_OWNER_AGENT_RUN_ID\n/
  )
  assert.deepEqual(withoutRun.env, { FOO: 'bar', PHI_OWNER_SESSION_ID: "sess-'quoted'" })

  const ranWithoutRun = spawnSync('/bin/bash', ['-c', String(withoutRun.command)], {
    env: { PATH: '/usr/bin:/bin', PHI_OWNER_AGENT_RUN_ID: 'stale-run' },
    encoding: 'utf8'
  })
  assert.equal(ranWithoutRun.status, 0, ranWithoutRun.stderr)
  assert.equal(ranWithoutRun.stdout.trim(), "sess-'quoted'|")

  assert.throws(() => rewriteBashWithOwnership({ command: 'true' }, { sessionId: '' }))
  assert.throws(() => rewriteBashWithOwnership({ command: 'true' }, { sessionId: 'bad\nid' }))
  assert.throws(() =>
    rewriteBashWithOwnership({ command: 'true' }, { sessionId: 'ok', agentRunId: 'bad run' })
  )
})

test('rewritePowershellWithOwnership sets session/run vars and clears stale agentRunId', () => {
  const withRun = rewritePowershellWithOwnership(
    { command: 'Write-Output $env:PHI_OWNER_SESSION_ID' },
    { sessionId: "sess-'1'", agentRunId: 'run-7' }
  )
  assert.ok(withRun)
  assert.equal(
    withRun.command,
    "$env:PHI_OWNER_SESSION_ID = 'sess-''1'''\n$env:PHI_OWNER_AGENT_RUN_ID = 'run-7'\nWrite-Output $env:PHI_OWNER_SESSION_ID"
  )

  const withoutRun = rewritePowershellWithOwnership(
    { command: 'Get-Location' },
    { sessionId: 'sess-2' }
  )
  assert.ok(withoutRun)
  assert.equal(
    withoutRun.command,
    "$env:PHI_OWNER_SESSION_ID = 'sess-2'\nRemove-Item Env:PHI_OWNER_AGENT_RUN_ID -ErrorAction SilentlyContinue\nGet-Location"
  )
})

test('rewriteEvalWithOwnership handles Python future imports, docstrings, and REPL return values', () => {
  const pyWithFuture = [
    '#!/usr/bin/env python3',
    '# -*- coding: utf-8 -*-',
    '',
    '"""Module docstring',
    'spanning two lines."""',
    '',
    'from __future__ import annotations',
    'from __future__ import (',
    '    division,',
    '    print_function,',
    ')',
    '',
    'import os',
    '(os.environ.get("PHI_OWNER_SESSION_ID"), os.environ.get("PHI_OWNER_AGENT_RUN_ID"))'
  ].join('\n')

  const rewritten = rewriteEvalWithOwnership(
    { language: 'py', code: pyWithFuture },
    { sessionId: 'sess-py', agentRunId: 'run-py' }
  )
  assert.ok(rewritten)
  const code = String(rewritten.code)
  const futureEnd = code.indexOf(')\n')
  const headerStart = code.indexOf('import os as __phi_owner_os')
  const bodyStart = code.indexOf('import os\n')
  assert.ok(futureEnd > 0 && headerStart > futureEnd && bodyStart > headerStart)
  assert.match(code, /__phi_owner_os\.environ\["PHI_OWNER_SESSION_ID"\] = "sess-py"/)
  assert.match(code, /__phi_owner_os\.environ\["PHI_OWNER_AGENT_RUN_ID"\] = "run-py"/)

  // Verify default language ('py') and clearing stale agentRunId
  const cleared = rewriteEvalWithOwnership({ code: '1 + 2' }, { sessionId: 'sess-main' })
  assert.ok(cleared)
  assert.match(
    String(cleared.code),
    /__phi_owner_os\.environ\.pop\("PHI_OWNER_AGENT_RUN_ID", None\)\n1 \+ 2$/
  )

  // Non-docstring string expression is NOT skipped
  const expr = rewriteEvalWithOwnership(
    { language: 'python', code: '"""hello""" + " world"' },
    { sessionId: 'sess-expr' }
  )
  assert.ok(expr)
  assert.ok(String(expr.code).endsWith('"""hello""" + " world"'))

  // Standalone eval magics are left untouched
  assert.equal(
    rewriteEvalWithOwnership({ language: 'py', code: '%load script.py' }, { sessionId: 'sess-1' }),
    undefined
  )
  assert.equal(
    rewriteEvalWithOwnership({ language: 'py', code: '%%bash\necho hi' }, { sessionId: 'sess-1' }),
    undefined
  )
})

test('rewriteEvalWithOwnership handles JS/TS with and without use strict directive', () => {
  const jsStrict = rewriteEvalWithOwnership(
    { language: 'js', code: "'use strict';\nconst x = 1;\nx" },
    { sessionId: 'sess-js', agentRunId: 'run-js' }
  )
  assert.ok(jsStrict)
  assert.equal(
    jsStrict.code,
    '\'use strict\';\nif (typeof process !== \'undefined\' && process.env) { process.env.PHI_OWNER_SESSION_ID = "sess-js"; process.env.PHI_OWNER_AGENT_RUN_ID = "run-js"; }\nconst x = 1;\nx'
  )

  const tsClear = rewriteEvalWithOwnership(
    { language: 'ts', code: '"use strict"; const y: number = 2' },
    { sessionId: 'sess-ts' }
  )
  assert.ok(tsClear)
  assert.equal(
    tsClear.code,
    '"use strict"; \nif (typeof process !== \'undefined\' && process.env) { process.env.PHI_OWNER_SESSION_ID = "sess-ts"; delete process.env.PHI_OWNER_AGENT_RUN_ID; }\nconst y: number = 2'
  )
})

test('createProcessOwnershipExtension composes with active environmentBinding without dropping isolation', async () => {
  let handler:
    ((event: { toolName: string; input: unknown }) => ToolCallRewrite | undefined) | undefined
  createProcessOwnershipExtension(
    { sessionId: 'sess-bound', agentRunId: 'run-bound' },
    {
      environmentBinding: {
        ref: 'phi:python@1',
        variables: { PATH: '/usr/bin:/bin', BOUND_MARKER: 'yes' },
        hostEnv: {
          PATH: '/host/bin',
          PHI_TEST_SECRET: 'drop-me',
          PHI_OWNER_SESSION_ID: 'outer-stale'
        }
      }
    }
  )({
    on(event, fn) {
      if (event === 'tool_call') handler = fn as NonNullable<typeof handler>
    }
  } as never)
  assert.ok(handler)

  const rewritten = await reduceToolCallResults(
    {
      toolName: 'bash',
      input: {
        command:
          'printf "%s|%s|%s|%s\\n" "$BOUND_MARKER" "${PHI_TEST_SECRET-}" "$PHI_OWNER_SESSION_ID" "$PHI_OWNER_AGENT_RUN_ID"',
        env: { PHI_OWNER_SESSION_ID: 'spoofed' }
      }
    },
    [handler]
  )
  assert.ok(rewritten?.input)
  const command = String((rewritten.input as { command: string }).command)
  const ran = spawnSync('/bin/bash', ['-c', command], {
    env: {
      PATH: '/usr/bin:/bin',
      PHI_TEST_SECRET: 'drop-me',
      PHI_OWNER_SESSION_ID: 'outer-stale'
    },
    encoding: 'utf8'
  })
  assert.equal(ran.status, 0, ran.stderr)
  assert.equal(ran.stdout.trim(), 'yes||sess-bound|run-bound')
})

test('parseLinuxEnviron and parseLinuxStat handle NUL bytes and comm names with spaces/parens', () => {
  const env = parseLinuxEnviron(
    Buffer.from('PATH=/usr/bin\0PHI_OWNER_SESSION_ID=sess-9\0COMPLEX=a=b=c\0__proto__=bad\0NO_EQ\0')
  )
  assert.deepEqual(env, {
    PATH: '/usr/bin',
    PHI_OWNER_SESSION_ID: 'sess-9',
    COMPLEX: 'a=b=c'
  })

  const stat = parseLinuxStat('4321 (python3 (worker) job) S 1000 4321 1000 0 -1 4194304')
  assert.deepEqual(stat, {
    pid: 4321,
    comm: 'python3 (worker) job',
    state: 'S',
    ppid: 1000,
    pgid: 4321
  })
  assert.equal(parseLinuxStat('malformed'), undefined)
})

test('parseMacPsEwwOutput, collectAncestorPids, and selectSafeProcessGroups protect self and ancestors', () => {
  const output = [
    '  100   100     1 /sbin/launchd',
    '  200   200   100 /Applications/Phi.app/Contents/MacOS/Phi',
    '  300   200   200 /usr/local/bin/bun worker.ts',
    '  401   401   300 /usr/bin/python3 train.py PHI_OWNER_SESSION_ID=s1 PHI_OWNER_AGENT_RUN_ID=r1',
    '  402   200   300 /bin/sleep 60 PHI_OWNER_SESSION_ID=s1',
    '  403   401   401 /bin/sh -c work PHI_OWNER_SESSION_ID=s1 PHI_OWNER_AGENT_RUN_ID=r1'
  ].join('\n')

  const entries = parseMacPsEwwOutput(output)
  assert.equal(entries.length, 6)
  assert.deepEqual(entries[3], {
    pid: 401,
    pgid: 401,
    ppid: 300,
    command: '/usr/bin/python3 train.py PHI_OWNER_SESSION_ID=s1 PHI_OWNER_AGENT_RUN_ID=r1'
  })

  const parentByPid = new Map(entries.map((entry) => [entry.pid, entry.ppid]))
  const ancestors = collectAncestorPids(300, parentByPid)
  assert.deepEqual(
    [...ancestors].sort((a, b) => a - b),
    [100, 200, 300]
  )

  const protectedPgids = new Set([0, 1, 100, 200])
  const safeGroups = selectSafeProcessGroups(
    [
      { pid: 401, pgid: 401 },
      { pid: 402, pgid: 200 },
      { pid: 403, pgid: 401 },
      { pid: 404, pgid: 1 }
    ],
    protectedPgids
  )
  assert.deepEqual(safeGroups, [401])
})

test('terminateOwnedBackgroundProcesses rejects invalid tokens safely', async () => {
  for (const bad of ['', '   ', 'has space', 'has\nnewline', 'has\0nul']) {
    const result = await terminateOwnedBackgroundProcesses({ sessionId: bad })
    assert.deepEqual(result, { matchedPids: [], terminatedPids: [], forceKilledPids: [] })
  }
  const badRun = await terminateOwnedBackgroundProcesses({
    sessionId: 'valid-session',
    agentRunId: 'bad run'
  })
  assert.deepEqual(badRun, { matchedPids: [], terminatedPids: [], forceKilledPids: [] })
})

function macPsAllowedInEnvironment(): boolean {
  if (process.platform !== 'darwin') return true
  const probe = spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'pid='], {
    encoding: 'utf8'
  })
  return probe.status === 0 && !probe.error
}

function buildLiveMacPsSnapshot(
  children: ReadonlyArray<{ pid: number; env: Record<string, string | undefined> }>
): () => Promise<{ stdout: string }> {
  return async () => {
    const lines = [`${process.pid} ${process.pid} ${process.ppid} ${process.execPath} test-runner`]
    for (const entry of children) {
      if (!isProcessAlive(entry.pid)) continue
      const tokens = Object.entries(entry.env)
        .filter((pair): pair is [string, string] => typeof pair[1] === 'string')
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')
      lines.push(
        `${entry.pid} ${entry.pid} ${process.pid} ${process.execPath} -e sleeper ${tokens}`
      )
    }
    return { stdout: lines.join('\n') }
  }
}

test('integration: terminateOwnedBackgroundProcesses kills matching detached run and preserves unrelated processes', async (t) => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    t.skip(`unsupported platform: ${process.platform}`)
    return
  }

  const targetSession = `phi-test-sess-${randomUUID()}`
  const targetRun = `run-${randomUUID()}`
  const otherSession = `phi-test-other-${randomUUID()}`
  const otherRun = `run-${randomUUID()}`
  const useLivePsFallback = process.platform === 'darwin' && !macPsAllowedInEnvironment()

  let targetChild: ChildProcess | undefined
  let siblingRunChild: ChildProcess | undefined
  let unrelatedChild: ChildProcess | undefined
  let sessionOnlyChild: ChildProcess | undefined

  try {
    const targetEnv = {
      [PHI_OWNER_SESSION_ENV]: targetSession,
      [PHI_OWNER_AGENT_RUN_ENV]: targetRun
    }
    const siblingEnv = {
      [PHI_OWNER_SESSION_ENV]: targetSession,
      [PHI_OWNER_AGENT_RUN_ENV]: otherRun
    }
    const sessionOnlyEnv = {
      [PHI_OWNER_SESSION_ENV]: targetSession,
      [PHI_OWNER_AGENT_RUN_ENV]: undefined
    }
    const unrelatedEnv = {
      [PHI_OWNER_SESSION_ENV]: otherSession,
      [PHI_OWNER_AGENT_RUN_ENV]: targetRun
    }
    targetChild = spawnDetachedSleeper(targetEnv)
    siblingRunChild = spawnDetachedSleeper(siblingEnv)
    sessionOnlyChild = spawnDetachedSleeper(sessionOnlyEnv)
    unrelatedChild = spawnDetachedSleeper(unrelatedEnv)

    const targetPid = targetChild.pid!
    const siblingPid = siblingRunChild.pid!
    const sessionOnlyPid = sessionOnlyChild.pid!
    const unrelatedPid = unrelatedChild.pid!
    const macPsSnapshot = useLivePsFallback
      ? buildLiveMacPsSnapshot([
          { pid: targetPid, env: targetEnv },
          { pid: siblingPid, env: siblingEnv },
          { pid: sessionOnlyPid, env: sessionOnlyEnv },
          { pid: unrelatedPid, env: unrelatedEnv }
        ])
      : undefined

    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(isProcessAlive(targetPid), true)
    assert.equal(isProcessAlive(siblingPid), true)
    assert.equal(isProcessAlive(sessionOnlyPid), true)
    assert.equal(isProcessAlive(unrelatedPid), true)

    // 1. Scoped run stop kills ONLY targetRun in targetSession.
    const scopedResult = await terminateOwnedBackgroundProcesses({
      sessionId: targetSession,
      agentRunId: targetRun,
      ...(macPsSnapshot ? { macPsSnapshot } : {})
    })
    assert.ok(
      scopedResult.matchedPids.includes(targetPid),
      `expected targetPid ${targetPid} to be matched, got ${JSON.stringify(scopedResult)}`
    )
    assert.equal(isProcessAlive(targetPid), false, 'target detached run process must be terminated')
    assert.equal(isProcessAlive(siblingPid), true, 'sibling run in same session must stay alive')
    assert.equal(isProcessAlive(sessionOnlyPid), true, 'session-only process must stay alive')
    assert.equal(isProcessAlive(unrelatedPid), true, 'unrelated session process must stay alive')

    // 2. Session-wide stop kills all remaining processes in targetSession (with or without agentRunId)
    //    while keeping unrelatedSession alive.
    const sessionResult = await terminateOwnedBackgroundProcesses({
      sessionId: targetSession,
      ...(macPsSnapshot ? { macPsSnapshot } : {})
    })
    assert.ok(sessionResult.matchedPids.includes(siblingPid))
    assert.ok(sessionResult.matchedPids.includes(sessionOnlyPid))
    assert.equal(
      isProcessAlive(siblingPid),
      false,
      'sibling run process must be terminated on session stop'
    )
    assert.equal(
      isProcessAlive(sessionOnlyPid),
      false,
      'session-only process must be terminated on session stop'
    )
    assert.equal(isProcessAlive(unrelatedPid), true, 'unrelated session process must stay alive')
  } finally {
    forceCleanupChild(targetChild)
    forceCleanupChild(siblingRunChild)
    forceCleanupChild(sessionOnlyChild)
    forceCleanupChild(unrelatedChild)
  }
})

test('integration: SIGTERM-ignoring detached process is escalated to SIGKILL after graceMs', async (t) => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    t.skip(`unsupported platform: ${process.platform}`)
    return
  }

  const stubbornSession = `phi-test-stubborn-${randomUUID()}`
  const useLivePsFallback = process.platform === 'darwin' && !macPsAllowedInEnvironment()
  let stubbornChild: ChildProcess | undefined
  try {
    const stubbornEnv = {
      [PHI_OWNER_SESSION_ENV]: stubbornSession,
      [PHI_OWNER_AGENT_RUN_ENV]: undefined
    }
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const [key, value] of Object.entries(stubbornEnv)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
    stubbornChild = spawn(
      process.execPath,
      [
        '-e',
        "process.on('SIGTERM', () => {}); process.stdout.write('READY\\n'); setInterval(() => {}, 1000)"
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'], env }
    )
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('stubborn child did not signal READY')),
        5000
      )
      timeout.unref?.()
      stubbornChild!.stdout!.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('READY')) {
          clearTimeout(timeout)
          resolve()
        }
      })
      stubbornChild!.once('exit', (code) => {
        clearTimeout(timeout)
        reject(new Error(`stubborn child exited prematurely with code ${code}`))
      })
    })
    stubbornChild.stdout?.destroy()
    stubbornChild.unref()
    const stubbornPid = stubbornChild.pid!
    const macPsSnapshot = useLivePsFallback
      ? buildLiveMacPsSnapshot([{ pid: stubbornPid, env: stubbornEnv }])
      : undefined
    assert.equal(isProcessAlive(stubbornPid), true)

    const result = await terminateOwnedBackgroundProcesses({
      sessionId: stubbornSession,
      graceMs: 120,
      ...(macPsSnapshot ? { macPsSnapshot } : {})
    })
    assert.ok(result.matchedPids.includes(stubbornPid))
    assert.ok(result.forceKilledPids.includes(stubbornPid))
    assert.equal(isProcessAlive(stubbornPid), false)
  } finally {
    forceCleanupChild(stubbornChild)
  }
})

test('displayShellJobCommand strips injected ownership headers and prefers full process command', () => {
  const command = displayShellJobCommand({
    label: "export PHI_OWNER_SESSION_ID='sess-1'\nunset PHI_OWNER_AGENT_RUN_ID\necho trunc...",
    process: {
      command:
        "export PHI_OWNER_SESSION_ID='sess-1'\nunset PHI_OWNER_AGENT_RUN_ID\nSTAR --runThreadN 16 --outSAMtype None"
    }
  })
  assert.equal(command, 'STAR --runThreadN 16 --outSAMtype None')
})

test('collectDescendantPids walks multi-level process trees and ignores cycles', () => {
  const parentByPid = new Map<number, number>([
    [100, 1],
    [101, 100],
    [102, 101],
    [103, 100],
    [200, 1]
  ])
  const descendants = collectDescendantPids([100], parentByPid)
  assert.deepEqual(
    [...descendants].sort((a, b) => a - b),
    [100, 101, 102, 103]
  )
})

test('integration: terminateTrackedProcessTrees kills detached process without PHI_OWNER env', async (t) => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    t.skip(`unsupported platform: ${process.platform}`)
    return
  }

  const useLivePsFallback = process.platform === 'darwin' && !macPsAllowedInEnvironment()
  let untaggedChild: ChildProcess | undefined
  try {
    untaggedChild = spawnDetachedSleeper({
      [PHI_OWNER_SESSION_ENV]: undefined,
      [PHI_OWNER_AGENT_RUN_ENV]: undefined
    })
    const pid = untaggedChild.pid!
    assert.equal(isProcessAlive(pid), true)
    const macPsSnapshot = useLivePsFallback ? buildLiveMacPsSnapshot([{ pid, env: {} }]) : undefined

    const result = await terminateTrackedProcessTrees({
      pids: [pid],
      graceMs: 150,
      ...(macPsSnapshot ? { macPsSnapshot } : {})
    })
    assert.ok(result.matchedPids.includes(pid))
    assert.equal(isProcessAlive(pid), false)
  } finally {
    forceCleanupChild(untaggedChild)
  }
})

test('integration: createSession disables native service launch, exposes clean bash background jobs, and kills them on abort and cancel', async (t) => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    t.skip(`unsupported platform: ${process.platform}`)
    return
  }

  const dir = mkdtempSync(join(tmpdir(), 'phi-bg-bash-test-'))
  const sessionId = `bg-bash-${randomUUID()}`
  let pid1: number | undefined
  let pid2: number | undefined
  try {
    await createSession({
      sessionId,
      cwd: dir,
      agentDir: dir,
      sessionManager: { kind: 'memory', cwd: dir }
    })
    const entry = sessions.get(sessionId)
    assert.ok(entry)
    const bashTool = entry.result.session.getToolByName('bash') as
      { execute: (id: string, args: Record<string, unknown>) => Promise<unknown> } | undefined
    assert.ok(bashTool)

    // 1. Named daemon service launch must be disabled so bash cannot spawn untracked broker services.
    await assert.rejects(
      () => bashTool.execute('tc-svc', { name: 'untracked-svc', command: 'sleep 10' }),
      /Service launch is disabled/u
    )

    // 2. Background bash job (&) appears in listSessionShellJobs with clean command and is killed by abortSession.
    const pidFile1 = join(dir, 'pid1.txt')
    await bashTool.execute('tc-bg-1', {
      command: `/bin/bash -c 'echo $$ > ${pidFile1}; sleep 30' &`
    })
    const deadline1 = Date.now() + 5000
    while (Date.now() < deadline1) {
      try {
        const parsed = Number(readFileSync(pidFile1, 'utf8').trim())
        if (Number.isInteger(parsed) && parsed > 1) {
          pid1 = parsed
          break
        }
      } catch {
        // Wait for child shell to write its pid.
      }
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    assert.ok(pid1, 'async bash child pid should be recorded')
    assert.equal(isProcessAlive(pid1), true)

    const listedBefore = (await listSessionShellJobs()) as Array<{
      agentSessionId: string
      jobId: string
      command: string
      state: string
    }>
    const job1 = listedBefore.find((item) => item.agentSessionId === sessionId)
    assert.ok(job1, 'async bash job should appear in listSessionShellJobs')
    assert.equal(job1.state, 'running')
    assert.ok(
      !job1.command.includes('PHI_OWNER_SESSION_ID'),
      `expected clean command, got: ${job1.command}`
    )
    assert.ok(job1.command.includes('sleep 30'))

    await abortSession({ sessionId })
    const abortDeadline = Date.now() + 3000
    while (isProcessAlive(pid1) && Date.now() < abortDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    assert.equal(isProcessAlive(pid1), false, 'abortSession must kill running async bash process')

    // 3. Individual shellJobs.cancel also kills the tracked child process.
    const pidFile2 = join(dir, 'pid2.txt')
    await bashTool.execute('tc-bg-2', {
      command: `/bin/bash -c 'echo $$ > ${pidFile2}; sleep 30' &`
    })
    const deadline2 = Date.now() + 5000
    while (Date.now() < deadline2) {
      try {
        const parsed = Number(readFileSync(pidFile2, 'utf8').trim())
        if (Number.isInteger(parsed) && parsed > 1) {
          pid2 = parsed
          break
        }
      } catch {
        // Wait for child shell to write its pid.
      }
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    assert.ok(pid2, 'second async bash child pid should be recorded')
    assert.equal(isProcessAlive(pid2), true)

    const listedRunning = (await listSessionShellJobs()) as Array<{
      agentSessionId: string
      jobId: string
      state: string
    }>
    const job2 = listedRunning.find(
      (item) => item.agentSessionId === sessionId && item.state === 'running'
    )
    assert.ok(job2, 'second running async bash job should be listed')

    const cancelRes = await cancelSessionShellJob({ sessionId, jobId: job2.jobId })
    assert.deepEqual(cancelRes, { ok: true })
    const cancelDeadline = Date.now() + 3000
    while (isProcessAlive(pid2) && Date.now() < cancelDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    assert.equal(isProcessAlive(pid2), false, 'cancelSessionShellJob must kill the child process')
  } finally {
    if (pid1) {
      try {
        process.kill(pid1, 'SIGKILL')
      } catch {
        // Already exited.
      }
    }
    if (pid2) {
      try {
        process.kill(pid2, 'SIGKILL')
      } catch {
        // Already exited.
      }
    }
    await disposeSession({ sessionId }).catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

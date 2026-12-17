import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'

const bunRuntime = 'Bun' in globalThis
if (!bunRuntime) {
  nodeTest('background workloads E2E suite (via Bun runtime)', () => {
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
const { PHI_CONTAINER_SESSION_LABEL, PHI_OWNER_SESSION_ENV, ensureContainerOwnershipShimDir } =
  bunRuntime
    ? await import('../src/main/agent/engine/phi-extension')
    : ({} as typeof import('../src/main/agent/engine/phi-extension'))

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForPid(file: string, timeoutMs = 8000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const parsed = Number(readFileSync(file, 'utf8').trim())
      if (Number.isInteger(parsed) && parsed > 1) return parsed
    } catch {
      // Wait for process to write pid file.
    }
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error(`Timed out waiting for PID in ${file}`)
}

async function waitForExit(pids: readonly number[], timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (pids.some((pid) => isProcessAlive(pid)) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40))
  }
}

function hasBinary(name: string): boolean {
  return spawnSync('which', [name], { stdio: 'ignore' }).status === 0
}

function startSlowDownloadServer(): Promise<{ server: Server; url: string }> {
  return new Promise((resolveServer, reject) => {
    const timers = new Set<ReturnType<typeof setInterval>>()
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      const chunk = Buffer.alloc(16 * 1024, 0x41)
      res.write(chunk)
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(timer)
          timers.delete(timer)
          return
        }
        res.write(chunk)
      }, 50)
      timers.add(timer)
      res.on('close', () => {
        clearInterval(timer)
        timers.delete(timer)
      })
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const origClose = server.close.bind(server)
      server.close = ((cb?: (err?: Error) => void) => {
        for (const t of timers) clearInterval(t)
        timers.clear()
        return origClose(cb)
      }) as typeof server.close
      resolveServer({ server, url: `http://127.0.0.1:${port}/big.fastq.gz` })
    })
  })
}

test('sudo shim injects ownership labels for sudo docker run and sudo /usr/bin/docker run while passing other sudo calls through', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX-only sudo shim test')
    return
  }
  const root = mkdtempSync(join(tmpdir(), 'phi-sudo-shim-'))
  try {
    const fakeBinDir = join(root, 'fake-bin')
    const logPath = join(root, 'sudo-calls.jsonl')
    const fakeSudo = join(fakeBinDir, 'sudo')
    mkdirSync(fakeBinDir, { recursive: true })
    writeFileSync(
      fakeSudo,
      `#!/bin/sh\n${process.execPath} -e 'require("fs").appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(1))+"\\n")' -- "$@"\n`,
      { mode: 0o755 }
    )
    const shimDir = ensureContainerOwnershipShimDir({ baseDir: root })
    assert.ok(shimDir)
    const env = {
      ...process.env,
      PATH: `${shimDir}:${fakeBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      [PHI_OWNER_SESSION_ENV]: 'sess-sudo-1'
    }
    spawnSync('/bin/sh', ['-c', 'sudo docker run --rm alpine sleep 10'], { env })
    spawnSync('/bin/sh', ['-c', 'sudo -u root /usr/bin/docker run -d alpine sleep 10'], { env })
    spawnSync('/bin/sh', ['-c', 'sudo ls -la /tmp'], { env })

    const calls = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[])
    assert.equal(calls.length, 3)
    assert.ok(calls[0]!.includes(`${PHI_CONTAINER_SESSION_LABEL}=sess-sudo-1`))
    assert.ok(calls[1]!.includes(`${PHI_CONTAINER_SESSION_LABEL}=sess-sudo-1`))
    assert.ok(
      !calls[2]!.includes('--label'),
      'non-container sudo calls must pass through untouched'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  'real background workloads: Python script + child, R script, inline heredoc code, and curl download all surface cleanly and terminate completely',
  { timeout: 30_000 },
  async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX-only workload E2E test')
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'phi-workloads-e2e-'))
    const sessionId = `workloads-${randomUUID()}`
    const pidsToCleanup: number[] = []
    const downloadServer = await startSlowDownloadServer()

    try {
      await createSession({
        sessionId,
        cwd: root,
        agentDir: root,
        sessionManager: { kind: 'memory', cwd: root }
      })
      const entry = sessions.get(sessionId)!
      const bashTool = entry.result.session.getToolByName('bash') as {
        execute: (id: string, args: Record<string, unknown>) => Promise<unknown>
      }

      // 1. Background Python script spawning a child worker process
      if (hasBinary('python3')) {
        const pyParentFile = join(root, 'py_parent.pid')
        const pyChildFile = join(root, 'py_child.pid')
        const pyScript = join(root, 'run_analysis.py')
        writeFileSync(
          pyScript,
          [
            'import os, subprocess, time',
            `open(${JSON.stringify(pyParentFile)}, "w").write(str(os.getpid()))`,
            'child = subprocess.Popen(["/bin/sleep", "60"])',
            `open(${JSON.stringify(pyChildFile)}, "w").write(str(child.pid))`,
            'time.sleep(60)'
          ].join('\n')
        )
        await bashTool.execute('tc-py-script', {
          command: `python3 ${pyScript}`,
          async: true
        })
        const pyParent = await waitForPid(pyParentFile)
        const pyChild = await waitForPid(pyChildFile)
        pidsToCleanup.push(pyParent, pyChild)
        assert.ok(isProcessAlive(pyParent) && isProcessAlive(pyChild))

        const listed = (await listSessionShellJobs()) as Array<{
          agentSessionId: string
          jobId: string
          command: string
          state: string
        }>
        const pyJob = listed.find(
          (j) =>
            j.agentSessionId === sessionId &&
            j.state === 'running' &&
            j.command.includes('run_analysis.py')
        )
        assert.ok(pyJob, 'background Python script must appear in listSessionShellJobs')
        assert.ok(!pyJob.command.includes('PHI_OWNER_SESSION_ID'))
        assert.ok(!pyJob.command.includes('__phi_sb_run'))

        const cancelRes = await cancelSessionShellJob({ sessionId, jobId: pyJob.jobId })
        assert.equal(cancelRes.ok, true)
        await waitForExit([pyParent, pyChild])
        assert.equal(isProcessAlive(pyParent), false, 'Python parent must be dead')
        assert.equal(isProcessAlive(pyChild), false, 'Python subprocess child must be dead')
      }

      // 2. Background R script (Rscript)
      if (hasBinary('Rscript')) {
        const rPidFile = join(root, 'r_script.pid')
        const rScript = join(root, 'run_deseq2.R')
        writeFileSync(
          rScript,
          [
            `writeLines(as.character(Sys.getpid()), ${JSON.stringify(rPidFile)})`,
            'Sys.sleep(60)'
          ].join('\n')
        )
        await bashTool.execute('tc-r-script', {
          command: `Rscript ${rScript}`,
          async: true
        })
        const rPid = await waitForPid(rPidFile)
        pidsToCleanup.push(rPid)
        assert.ok(isProcessAlive(rPid))

        const listed = (await listSessionShellJobs()) as Array<{
          agentSessionId: string
          jobId: string
          command: string
          state: string
        }>
        const rJob = listed.find(
          (j) =>
            j.agentSessionId === sessionId &&
            j.state === 'running' &&
            j.command.includes('run_deseq2.R')
        )
        assert.ok(rJob, 'background Rscript must appear in listSessionShellJobs')
        const cancelRes = await cancelSessionShellJob({ sessionId, jobId: rJob.jobId })
        assert.equal(cancelRes.ok, true)
        await waitForExit([rPid])
        assert.equal(isProcessAlive(rPid), false, 'Rscript process must be dead')
      }

      // 3. Inline temporary code (Python heredoc) + Background curl download -> Session Abort kills BOTH
      const inlinePidFile = join(root, 'inline.pid')
      const downloadOut = join(root, 'big.fastq.gz')
      const curlPidFile = join(root, 'curl.pid')

      if (hasBinary('python3')) {
        await bashTool.execute('tc-inline-py', {
          command: [
            "python3 - <<'EOF'",
            'import os, time',
            `open(${JSON.stringify(inlinePidFile)}, "w").write(str(os.getpid()))`,
            'time.sleep(60)',
            'EOF'
          ].join('\n'),
          async: true
        })
      }
      await bashTool.execute('tc-curl-dl', {
        command: `curl -sS -o ${downloadOut} ${downloadServer.url} & echo $! > ${curlPidFile}; wait`,
        async: true
      })

      const inlinePid = hasBinary('python3') ? await waitForPid(inlinePidFile) : undefined
      const curlPid = await waitForPid(curlPidFile)
      if (inlinePid) pidsToCleanup.push(inlinePid)
      pidsToCleanup.push(curlPid)

      // Wait until download has written > 0 bytes
      const dlDeadline = Date.now() + 5000
      while (Date.now() < dlDeadline) {
        try {
          if (statSync(downloadOut).size > 0) break
        } catch {
          // Wait for first chunk.
        }
        await new Promise((r) => setTimeout(r, 30))
      }
      assert.ok(statSync(downloadOut).size > 0, 'background curl download must be actively writing')

      const listedBoth = (await listSessionShellJobs()) as Array<{
        agentSessionId: string
        command: string
        state: string
      }>
      assert.ok(
        listedBoth.some(
          (j) =>
            j.agentSessionId === sessionId && j.state === 'running' && j.command.includes('curl')
        ),
        'background curl download must appear in listSessionShellJobs'
      )

      // Abort session -> must kill BOTH inline Python heredoc AND curl download immediately!
      await abortSession({ sessionId })
      await waitForExit(inlinePid ? [inlinePid, curlPid] : [curlPid])
      if (inlinePid) {
        assert.equal(isProcessAlive(inlinePid), false, 'inline heredoc Python must be dead')
      }
      assert.equal(isProcessAlive(curlPid), false, 'background curl download must be dead')

      // Verify downloaded file stops growing after abort
      const sizeRightAfterAbort = statSync(downloadOut).size
      await new Promise((r) => setTimeout(r, 250))
      assert.equal(
        statSync(downloadOut).size,
        sizeRightAfterAbort,
        'downloaded file must stop growing after abort'
      )
    } finally {
      downloadServer.server.close()
      for (const pid of pidsToCleanup) {
        if (isProcessAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            // Already exited.
          }
        }
      }
      await disposeSession({ sessionId }).catch(() => undefined)
      rmSync(root, { recursive: true, force: true })
    }
  }
)

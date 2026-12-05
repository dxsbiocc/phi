import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'

type WorkerMessage = {
  type?: string
  event?: string
  sessionId?: string
  payload?: {
    requestId?: string
    toolCallId?: string
    toolName?: string
    agentRunId?: string
  }
  handlers?: boolean
  sideEffectsBlocked?: boolean
  remoteUrlBlocked?: boolean
  disposed?: boolean
}

test('restricted specialist sessions install real approval and URL guards on the live runner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'phi-specialist-approval-'))
  const home = join(root, 'home')
  const agentDir = join(root, 'agent')
  try {
    await mkdir(home)
    await mkdir(agentDir)
    const child = spawn(
      resolveBunExecutable(),
      [
        '--preload',
        fileURLToPath(new URL('./helpers/local-sdk-fixture-preload.ts', import.meta.url)),
        fileURLToPath(new URL('./helpers/specialistToolApprovalSmoke.ts', import.meta.url))
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          TMPDIR: root,
          XDG_CONFIG_HOME: join(home, '.config'),
          XDG_CACHE_HOME: join(home, '.cache'),
          XDG_DATA_HOME: join(home, '.local/share'),
          PI_CODING_AGENT_DIR: agentDir,
          PHI_LOCAL_SDK_FIXTURE: '1',
          OMP_AUTH_BROKER_URL: '',
          OMP_AUTH_BROKER_TOKEN: ''
        },
        stdio: ['pipe', 'pipe', 'pipe']
      }
    )
    const approvals: Array<{ toolName?: string; toolCallId?: string }> = []
    let summary: WorkerMessage | undefined
    let stdoutBuffer = ''
    let stderr = ''

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk
      const lines = stdoutBuffer.split('\n')
      stdoutBuffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line) continue
        const message = JSON.parse(line) as WorkerMessage
        if (message.type === 'event' && message.event === 'toolApproval') {
          assert.equal(message.sessionId, 'parent-session')
          assert.equal(message.payload?.agentRunId, 'specialist-run')
          assert.ok(message.payload?.requestId)
          approvals.push({
            toolName: message.payload.toolName,
            toolCallId: message.payload.toolCallId
          })
          child.stdin.write(
            `${JSON.stringify({
              id: `deny-${approvals.length}`,
              method: 'toolApproval.result',
              params: {
                requestId: message.payload.requestId,
                result: { block: true, reason: 'specialist approval denied' }
              }
            })}\n`
          )
        } else if (message.handlers === true) {
          summary = message
        }
      }
    })

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const timeout = setTimeout(() => {
          child.kill('SIGKILL')
          reject(new Error(`specialist approval smoke timed out: ${stderr}`))
        }, 30_000)
        child.once('error', (error) => {
          clearTimeout(timeout)
          reject(error)
        })
        child.once('exit', (code, signal) => {
          clearTimeout(timeout)
          resolve({ code, signal })
        })
      }
    )

    assert.deepEqual(exit, { code: 0, signal: null }, stderr)
    assert.deepEqual(approvals, [
      { toolName: 'bash', toolCallId: 'bash-call' },
      { toolName: 'write', toolCallId: 'write-call' },
      { toolName: 'edit', toolCallId: 'edit-call' }
    ])
    assert.deepEqual(summary, {
      handlers: true,
      sideEffectsBlocked: true,
      remoteUrlBlocked: true,
      disposed: true
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { CodedError } from '../src/shared/errorCodes'
import { RemoteKernelError } from '../src/main/agent/engine/kernel-client/remote'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import {
  readPendingRemoteAutoPlan,
  writePendingRemoteAutoPlan
} from '../src/main/agent/session/pending-remote-auto-plan'
import {
  createPhiSession,
  createRunId,
  getSessionDir,
  listPhiSessions,
  readSessionEvents
} from '../src/main/agent/session/session-store'

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve
    reject = innerReject
  })
  return { promise, resolve, reject }
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

async function withPhiDir<T>(callback: () => Promise<T>): Promise<T> {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-runner-registry-'))
  process.env.PI_CODING_AGENT_DIR = phiDir
  try {
    return await callback()
  } finally {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previous
    }
    rmSync(phiDir, { recursive: true, force: true })
  }
}

function createTestSession(): string {
  return createPhiSession({
    kind: 'ordinary',
    cwd: '/workspace',
    cwdRealPath: '/workspace',
    permissionMode: 'auto'
  }).sessionId
}

test('pending remote automatic plan remains until its prompt run settles', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const runId = createRunId()
    const gate = deferred()
    const run = registry.startRun({ sessionId, runId, execute: () => gate.promise })
    const directory = getSessionDir(sessionId)
    writePendingRemoteAutoPlan(directory, {
      version: 1,
      phiSessionId: sessionId,
      runId,
      sessionGeneration: 1,
      mode: 'plan_execute'
    })
    // The review can have returned while the signed result is still in flight.
    assert.equal(readPendingRemoteAutoPlan(directory).state, 'pending')
    gate.resolve()
    await run.done
    assert.equal(readPendingRemoteAutoPlan(directory).state, 'none')
    assert.equal(readSessionEvents(sessionId).at(-1)?.type, 'run_completed')
  })
})

test('runner allows independent sessions and stopping one leaves the other running', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const firstSessionId = createTestSession()
    const secondSessionId = createTestSession()
    const firstGate = deferred()
    const secondGate = deferred()

    const first = registry.startRun({
      sessionId: firstSessionId,
      runId: createRunId(),
      execute: async ({ signal }) => {
        await firstGate.promise
        if (signal.aborted) throw signal.reason
      }
    })
    const second = registry.startRun({
      sessionId: secondSessionId,
      runId: createRunId(),
      execute: async ({ signal }) => {
        await secondGate.promise
        if (signal.aborted) throw signal.reason
      }
    })

    assert.equal(registry.activeCount, 2)
    registry.stopRun(firstSessionId)
    firstGate.resolve()
    await first.done

    assert.equal(first.outcome, 'stopped')
    assert.equal(registry.getActiveRun(firstSessionId), null)
    assert.equal(registry.getActiveRun(secondSessionId)?.runId, second.runId)
    assert.equal(registry.activeCount, 1)

    secondGate.resolve()
    await second.done
    assert.equal(second.outcome, 'completed')
    assert.equal(registry.activeCount, 0)
  })
})

test('runner rejects concurrent runs in the same session', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const gate = deferred()

    const run = registry.startRun({
      sessionId,
      runId: createRunId(),
      execute: async () => {
        await gate.promise
      }
    })

    assert.throws(
      () =>
        registry.startRun({
          sessionId,
          runId: createRunId(),
          execute: async () => undefined
        }),
      /会话正在运行/
    )

    gate.resolve()
    await run.done
  })
})

test('runner records and clears the current run start time', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const gate = deferred()

    const run = registry.startRun({
      sessionId,
      runId: createRunId(),
      execute: async () => {
        await gate.promise
      }
    })

    let [manifest] = listPhiSessions()
    assert.equal(manifest.status, 'running')
    assert.equal(typeof manifest.currentRunStartedAt, 'string')

    gate.resolve()
    await run.done

    ;[manifest] = listPhiSessions()
    assert.equal(manifest.status, 'completed_unread')
    assert.equal(manifest.currentRunStartedAt, undefined)
  })
})

test('runner enforces active run limit without queueing', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry({ maxActiveRuns: 2 })
    const gates = [deferred(), deferred()]
    for (const gate of gates) {
      registry.startRun({
        sessionId: createTestSession(),
        runId: createRunId(),
        execute: async () => {
          await gate.promise
        }
      })
    }

    assert.throws(
      () =>
        registry.startRun({
          sessionId: createTestSession(),
          runId: createRunId(),
          execute: async () => undefined
        }),
      /运行中的会话已达上限/
    )

    gates.forEach((gate) => gate.resolve())
    await Promise.all(registry.getActiveRuns().map((run) => run.done))
  })
})

test('runner records lifecycle events and failed outcome', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const runId = createRunId()
    const run = registry.startRun({
      sessionId,
      runId,
      loadedSkills: ['pptx'],
      execute: async () => {
        throw new Error('boom org-930ebedfe4d54cf998034940e3c937c1<ak-fch4ix7rq6wi11c3z111>')
      }
    })

    await run.done

    assert.equal(run.outcome, 'failed')
    const events = readSessionEvents(sessionId)
    assert.deepEqual(
      events.map((event) => event.type),
      ['run_started', 'run_failed']
    )
    assert.equal(events[0].runId, runId)
    assert.deepEqual(events[0].loadedSkills, ['pptx'])
    assert.equal(events[0].createdAt, run.startedAt)
    assert.equal(typeof events[1].durationMs, 'number')
    assert.equal(events[1].errorMessage, 'boom [redacted]')
  })
})

test('runner emits persisted lifecycle events for live renderer updates', async () => {
  await withPhiDir(async () => {
    const emitted: Array<{ sessionId: string; type: string; errorMessage?: unknown }> = []
    const registry = new SessionRunnerRegistry({
      onSessionEvent: (sessionId, event) => {
        emitted.push({ sessionId, type: event.type, errorMessage: event.errorMessage })
      }
    })
    const sessionId = createTestSession()
    const run = registry.startRun({
      sessionId,
      runId: createRunId(),
      execute: async () => {
        throw new Error('404 Not found the model kimi-k2.5 or Permission denied')
      }
    })

    await run.done

    assert.deepEqual(
      emitted.map((event) => event.type),
      ['run_started', 'run_failed']
    )
    assert.equal(emitted[1].sessionId, sessionId)
    assert.equal(emitted[1].errorMessage, '404 Not found the model kimi-k2.5 or Permission denied')
  })
})

test('remote kernel deployment progress is persisted and broadcast for the waiting run', async () => {
  await withPhiDir(async () => {
    const emitted: Array<Record<string, unknown>> = []
    const registry = new SessionRunnerRegistry({
      onSessionEvent: (_sessionId, event) => emitted.push(event)
    })
    const sessionId = createTestSession()
    const gate = deferred()
    const run = registry.startRun({
      sessionId,
      runId: createRunId(),
      execute: () => gate.promise
    })

    registry.reportRemoteKernelDeployment(sessionId, {
      phase: 'uploading',
      file: 'kernel',
      bytesTransferred: 120 * 1024 * 1024,
      totalBytes: 256 * 1024 * 1024
    })

    const progress = emitted.find((event) => event.type === 'remote_kernel_deployment_progress')
    assert.equal(progress?.runId, run.runId)
    assert.equal(progress?.bytesTransferred, 120 * 1024 * 1024)
    assert.equal(progress?.totalBytes, 256 * 1024 * 1024)
    assert.equal(
      readSessionEvents(sessionId).find(
        (event) => event.type === 'remote_kernel_deployment_progress'
      )?.runId,
      run.runId
    )

    gate.resolve()
    await run.done
  })
})

test('runner notifies background approval state after the parent run settles', async () => {
  await withPhiDir(async () => {
    const settled: string[] = []
    const registry = new SessionRunnerRegistry({
      onRunSettled: (sessionId) => settled.push(sessionId)
    })
    const sessionId = createTestSession()
    const run = registry.startRun({
      sessionId,
      runId: createRunId(),
      execute: async () => undefined
    })
    await run.done
    assert.deepEqual(settled, [sessionId])
    assert.equal(registry.getActiveRun(sessionId), null)
  })
})

test('runner keeps an already recorded assistant failure from becoming completed', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const runId = createRunId()
    const run = registry.startRun({
      sessionId,
      runId,
      getRecordedFailure: () => '404 Not found the model kimi-k2.5 or Permission denied',
      execute: async () => undefined
    })

    await run.done

    assert.equal(run.outcome, 'failed')
    const events = readSessionEvents(sessionId)
    assert.deepEqual(
      events.map((event) => event.type),
      ['run_started', 'run_failed']
    )
    assert.equal(typeof events[1].durationMs, 'number')
    assert.equal(listPhiSessions()[0].status, 'failed')
    assert.equal(listPhiSessions()[0].unreadKind, 'failed')
  })
})

test('runner can mark a run as needing approval and then resume state', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const approvalGate = deferred()
    const run = registry.startRun({
      sessionId,
      runId: createRunId(),
      execute: async () => {
        registry.markNeedsApproval(sessionId, 'approval-1')
        await approvalGate.promise
        registry.markRunning(sessionId)
      }
    })

    await tick()
    assert.equal(registry.getActiveRun(sessionId)?.status, 'needs_approval')

    approvalGate.resolve()
    await run.done
    assert.equal(run.outcome, 'completed')
    assert.deepEqual(
      readSessionEvents(sessionId).map((event) => event.type),
      ['run_started', 'approval_requested', 'run_resumed', 'run_completed']
    )
    assert.equal(typeof readSessionEvents(sessionId).at(-1)?.durationMs, 'number')
  })
})

test('runner can mark a run as needing user input and then resume state', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const inputGate = deferred()
    const run = registry.startRun({
      sessionId,
      runId: createRunId(),
      execute: async () => {
        registry.markNeedsInput(sessionId, 'input-1', {
          kind: 'select',
          message: '请选择执行方式'
        })
        await inputGate.promise
        registry.markInputAnswered(sessionId, 'input-1')
      }
    })

    await tick()
    assert.equal(registry.getActiveRun(sessionId)?.status, 'needs_input')
    assert.equal(listPhiSessions()[0].status, 'needs_input')
    assert.equal(listPhiSessions()[0].unreadKind, 'input')

    inputGate.resolve()
    await run.done
    assert.equal(run.outcome, 'completed')
    assert.deepEqual(
      readSessionEvents(sessionId).map((event) => event.type),
      ['run_started', 'input_requested', 'input_answered', 'run_completed']
    )
    const requestEvent = readSessionEvents(sessionId)[1]
    assert.equal(requestEvent.interactionId, 'input-1')
    assert.equal(requestEvent.kind, 'select')
    assert.equal(requestEvent.message, '请选择执行方式')
  })
})

test('runner records approval approval and denial decisions', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const approvedSessionId = createTestSession()
    const deniedSessionId = createTestSession()
    const approvedGate = deferred()
    const deniedGate = deferred()

    const approved = registry.startRun({
      sessionId: approvedSessionId,
      runId: createRunId(),
      execute: async () => {
        registry.markNeedsApproval(approvedSessionId, 'approval-ok', {
          toolName: 'bash',
          summary: 'npm test'
        })
        registry.markApprovalApproved(approvedSessionId, 'approval-ok')
        await approvedGate.promise
      }
    })
    const denied = registry.startRun({
      sessionId: deniedSessionId,
      runId: createRunId(),
      execute: async () => {
        registry.markNeedsApproval(deniedSessionId, 'approval-no')
        registry.markApprovalDenied(deniedSessionId, 'approval-no')
        await deniedGate.promise
        throw new Error('用户拒绝了该操作')
      }
    })

    await tick()
    const deniedWhileRunning = listPhiSessions().find(
      (manifest) => manifest.sessionId === deniedSessionId
    )
    assert.equal(deniedWhileRunning?.status, 'running')
    assert.equal(deniedWhileRunning?.unreadKind, null)
    assert.notEqual(deniedWhileRunning?.lastRunOutcome, 'failed')

    approvedGate.resolve()
    deniedGate.resolve()
    await Promise.all([approved.done, denied.done])

    const approvedEvents = readSessionEvents(approvedSessionId)
    assert.deepEqual(
      approvedEvents.map((event) => event.type),
      ['run_started', 'approval_requested', 'approval_approved', 'run_completed']
    )
    assert.equal(approvedEvents[1].toolName, 'bash')
    assert.equal(approvedEvents[1].summary, 'npm test')

    assert.deepEqual(
      readSessionEvents(deniedSessionId).map((event) => event.type),
      ['run_started', 'approval_requested', 'approval_denied', 'run_failed']
    )
    assert.equal(
      listPhiSessions().find((manifest) => manifest.sessionId === deniedSessionId)?.status,
      'failed'
    )
  })
})

test('a coded failure keeps its code and retryable flag on the persisted run_failed event', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const coded = createTestSession()
    const plain = createTestSession()
    await registry.startRun({
      sessionId: coded,
      runId: createRunId(),
      execute: async () => {
        throw new CodedError('PROVIDER_ERROR', 'Remote turn failed: 429', { retryable: true })
      }
    }).done
    await registry.startRun({
      sessionId: plain,
      runId: createRunId(),
      execute: async () => {
        throw new Error('boom')
      }
    }).done

    const failed = readSessionEvents(coded).find((event) => event.type === 'run_failed')
    assert.equal(failed?.errorMessage, 'Remote turn failed: 429')
    assert.equal(failed?.errorCode, 'PROVIDER_ERROR')
    assert.equal(failed?.retryable, true)
    const legacy = readSessionEvents(plain).find((event) => event.type === 'run_failed')
    assert.equal(legacy?.errorMessage, 'boom')
    assert.equal('errorCode' in (legacy ?? {}), false)
  })
})

test('an exhausted remote kernel transfer persists a localized structured failure code', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    await registry.startRun({
      sessionId,
      runId: createRunId(),
      execute: async () => {
        throw new RemoteKernelError(
          'TRANSFER_STALLED',
          'SSH transfer stream closed while writing',
          { errorCode: 'REMOTE_KERNEL_UPLOAD_FAILED' }
        )
      }
    }).done

    const failed = readSessionEvents(sessionId).find((event) => event.type === 'run_failed')
    assert.equal(failed?.errorCode, 'REMOTE_KERNEL_UPLOAD_FAILED')
    assert.equal(failed?.retryable, true)
  })
})

test('runner records run_interrupted instead of run_completed when a run is interrupted by the system', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const runId = createRunId()
    let interrupted = false
    const run = registry.startRun({
      sessionId,
      runId,
      wasInterrupted: () => interrupted,
      getRecordedFailure: () => 'should be ignored on interrupted runs',
      execute: async () => {
        interrupted = true
      }
    })

    await run.done

    assert.equal(run.outcome, 'interrupted')
    const events = readSessionEvents(sessionId)
    assert.deepEqual(
      events.map((event) => event.type),
      ['run_started', 'run_interrupted']
    )
    const [manifest] = listPhiSessions()
    assert.equal(manifest.status, 'idle')
    assert.equal(manifest.unreadKind, null)
    assert.equal(manifest.lastRunOutcome, 'interrupted')
  })
})

test('runner records run_interrupted instead of run_failed when an interrupted run throws', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const runId = createRunId()
    const run = registry.startRun({
      sessionId,
      runId,
      wasInterrupted: () => true,
      execute: async () => {
        throw new Error('Request was aborted')
      }
    })

    await run.done

    assert.equal(run.outcome, 'interrupted')
    assert.deepEqual(
      readSessionEvents(sessionId).map((event) => event.type),
      ['run_started', 'run_interrupted']
    )
    const [manifest] = listPhiSessions()
    assert.equal(manifest.status, 'idle')
    assert.equal(manifest.lastRunOutcome, 'interrupted')
  })
})

test('runner preserves recorded providerError on run_failed when execute throws a generic error', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const runId = createRunId()
    const recordedProviderError = {
      kind: 'billing' as const,
      provider: 'deepseek',
      model: 'deepseek-chat',
      httpStatus: 402
    }
    const run = registry.startRun({
      sessionId,
      runId,
      getRecordedFailure: () => ({
        message: 'Model request failed',
        providerError: recordedProviderError
      }),
      execute: async () => {
        throw new Error('Model request failed')
      }
    })

    await run.done

    assert.equal(run.outcome, 'failed')
    const events = readSessionEvents(sessionId)
    const failed = events.find((event) => event.type === 'run_failed')
    assert.deepEqual(failed?.providerError, recordedProviderError)
  })
})

test('runner does not attach stale recorded providerError when execute throws a coded non-provider error', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const runId = createRunId()
    const run = registry.startRun({
      sessionId,
      runId,
      getRecordedFailure: () => ({
        message: '429 Too Many Requests',
        providerError: { kind: 'rate_limit', provider: 'openai' }
      }),
      execute: async () => {
        throw new RemoteKernelError(
          'TRANSFER_STALLED',
          'SSH transfer stream closed while writing',
          { errorCode: 'REMOTE_KERNEL_UPLOAD_FAILED' }
        )
      }
    })

    await run.done

    const failed = readSessionEvents(sessionId).find((event) => event.type === 'run_failed')
    assert.equal(failed?.errorCode, 'REMOTE_KERNEL_UPLOAD_FAILED')
    assert.equal(failed?.providerError, undefined)
  })
})

test('failureFields merges partial providerError with top-level provider metadata', async () => {
  const { failureFields } = await import('../src/main/agent/session/session-runner-helpers')
  const error = Object.assign(new Error('402 Insufficient balance'), {
    providerError: { kind: 'billing' },
    provider: 'deepseek',
    model: 'deepseek-chat',
    errorStatus: 402
  })
  const fields = failureFields(error)
  assert.deepEqual(fields.providerError, {
    kind: 'billing',
    provider: 'deepseek',
    model: 'deepseek-chat',
    httpStatus: 402
  })
})

test('runner keeps status=needs_input until all concurrent user interactions in the same run settle', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const firstGate = deferred()
    const secondGate = deferred()
    const run = registry.startRun({
      sessionId,
      runId: createRunId(),
      execute: async () => {
        registry.markNeedsInput(sessionId, 'a2ui-1', { kind: 'a2ui', message: 'Form 1' })
        registry.markNeedsInput(sessionId, 'a2ui-2', { kind: 'a2ui', message: 'Form 2' })
        await firstGate.promise
        registry.markInputAnswered(sessionId, 'a2ui-1')
        await secondGate.promise
        registry.markInputCancelled(sessionId, 'a2ui-2')
      }
    })

    await tick()
    assert.equal(registry.getActiveRun(sessionId)?.status, 'needs_input')
    assert.equal(listPhiSessions()[0]?.status, 'needs_input')
    assert.equal(listPhiSessions()[0]?.unreadKind, 'input')

    firstGate.resolve()
    await tick()
    assert.equal(registry.getActiveRun(sessionId)?.status, 'needs_input')
    assert.equal(listPhiSessions()[0]?.status, 'needs_input')
    assert.equal(listPhiSessions()[0]?.unreadKind, 'input')

    secondGate.resolve()
    await run.done
    assert.equal(run.outcome, 'completed')
    assert.equal(listPhiSessions()[0]?.status, 'completed_unread')
  })
})

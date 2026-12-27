import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { appCopy } from '../src/renderer/src/lib/appCopy'
import type {
  QueuedPrompt,
  SendPromptOptions
} from '../src/renderer/src/features/chat/lib/promptQueue'
import { sessionCompactionKey } from '../src/renderer/src/features/chat/hooks/useManualCompaction'
import { dispatchQueuedHead } from '../src/renderer/src/features/chat/hooks/useQueuedPromptDrain'
import { sameHistorySelection } from '../src/renderer/src/lib/app-shell/sessionHistoryPaging'
import {
  sessionRuntimeStateIsBusy,
  sessionRuntimeStatePausesQueue
} from '../src/renderer/src/lib/sessionRuntimeState'

function appCallback<T>(name: string, context: Record<string, unknown>): T {
  const path = 'src/renderer/src/App.tsx'
  const syntax = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  let initializer: ts.Expression | undefined
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name)
      initializer = node.initializer
    ts.forEachChild(node, visit)
  }
  visit(syntax)
  assert.ok(initializer)
  const code = ts.transpileModule(`(${initializer.getText(syntax)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText
  return runInNewContext(code, {
    useCallback: (callback: unknown) => callback,
    appCopy,
    sessionCompactionKey,
    isSessionTransitioning: false,
    forkInProgressRef: { current: false },
    ...context
  }) as T
}

function harness(sendResult: boolean): {
  send: (id: string) => Promise<void>
  stopped: () => number
  sentOptions: () => SendPromptOptions | undefined
  queuedIds: () => string[]
} {
  const target = {
    phiSessionId: 'phi-1',
    path: '/session.jsonl',
    cwd: '/workspace',
    sessionGeneration: 3
  }
  const prompts = [
    { id: 'queued-1', text: 'first', target },
    { id: 'queued-2', text: 'inserted', target },
    { id: 'queued-3', text: 'last', target }
  ]
  let queue = [...prompts]
  let stopped = 0
  let sentOptions: SendPromptOptions | undefined
  const activeQueuedPromptsRef = { current: queue }
  const removeQueuedPrompt = (id: string): void => {
    queue = queue.filter((item) => item.id !== id)
    activeQueuedPromptsRef.current = queue
  }
  const send = appCallback<(id: string) => Promise<void>>('onSendQueuedPrompt', {
    queuedPromptSendRef: { current: null },
    isSessionChanging: false,
    isCompactingKey: () => false,
    activeContextCompactionKey: 'phi-1',
    activeQueuedPrompts: queue,
    activeQueuedPromptsRef,
    currentSessionIsBusyRef: { current: true },
    isSendingRef: { current: true },
    onStopGeneration: async () => {
      stopped += 1
    },
    useSessionStore: {
      getState: () => ({
        activePhiSessionId: target.phiSessionId,
        activeSessionPath: target.path,
        activeCwd: target.cwd,
        activeSessionGeneration: target.sessionGeneration
      })
    },
    sessionDraftKey: () => 'draft-1',
    activeDraftKey: 'draft-1',
    sendPromptText: async (
      _text: string,
      _target: unknown,
      options: SendPromptOptions & { onSendStarted: () => void }
    ) => {
      sentOptions = options
      options.onSendStarted()
      return sendResult
    },
    removeQueuedPrompt,
    restoreQueuedPrompt: (prompt: (typeof prompts)[number], index: number) => {
      if (!queue.some((item) => item.id === prompt.id)) {
        queue = [...queue.slice(0, index), prompt, ...queue.slice(index)]
        activeQueuedPromptsRef.current = queue
      }
    },
    showSnackbarError: () => undefined
  })
  return {
    send,
    stopped: () => stopped,
    sentOptions: () => sentOptions,
    queuedIds: () => queue.map((item) => item.id)
  }
}

test('inserting a queued prompt follows up the current run without stopping it', async () => {
  const app = harness(true)

  await app.send('queued-2')

  assert.equal(app.stopped(), 0)
  assert.equal(app.sentOptions()?.followUp, true)
  assert.deepEqual(app.queuedIds(), ['queued-1', 'queued-3'])
})

test('a rejected follow-up returns the selected prompt at its original queue position', async () => {
  const app = harness(false)

  await app.send('queued-2')

  assert.equal(app.stopped(), 0)
  assert.equal(app.sentOptions()?.followUp, true)
  assert.deepEqual(app.queuedIds(), ['queued-1', 'queued-2', 'queued-3'])
})

test('automatic drain retains a refused history admission and claims only one queued id', async () => {
  const prompt: QueuedPrompt = {
    id: 'queued-1',
    text: 'hello',
    target: { path: '/a', phiSessionId: 'phi-a', cwd: '/project', sessionGeneration: 1 }
  }
  let queue = [prompt]
  let resolve!: (accepted: boolean) => void
  const pending = new Promise<boolean>((done) => {
    resolve = done
  })
  let requests = 0
  let removes = 0
  let options: SendPromptOptions | undefined
  const deps = {
    isSendingRef: { current: false },
    queuedPromptSendRef: { current: null as string | null },
    isCurrentQueuedPrompt: (candidate: QueuedPrompt) => queue[0] === candidate,
    dequeueQueuedPrompt: (id: string) => {
      removes++
      queue = queue.filter((item) => item.id !== id)
    },
    sendPromptText: async (
      _text: string,
      _target: QueuedPrompt['target'],
      sendOptions?: SendPromptOptions
    ) => {
      requests++
      options = sendOptions
      const accepted = await pending
      if (accepted && sendOptions?.shouldDispatch?.()) {
        sendOptions.onSendStarted?.()
        return true
      }
      return false
    }
  }
  const first = dispatchQueuedHead(prompt, deps)
  assert.equal(await dispatchQueuedHead(prompt, deps), false)
  assert.equal(requests, 1)
  assert.equal(removes, 0)
  assert.deepEqual(queue, [prompt])
  resolve(false)
  assert.equal(await first, false)
  assert.equal(removes, 0)
  assert.equal(deps.queuedPromptSendRef.current, null)
  assert.deepEqual(queue, [prompt])
  assert.ok(options?.shouldDispatch)
})

test('a deleted/edited queued head cannot be dispatched or revived after the full-history wait', async () => {
  const prompt: QueuedPrompt = {
    id: 'old',
    text: 'old',
    target: { path: '/a', cwd: '/project', sessionGeneration: 1 }
  }
  const replacement = { ...prompt, id: 'new', text: 'edited' }
  let queue = [prompt]
  let release!: () => void
  const pending = new Promise<void>((done) => {
    release = done
  })
  let started = 0
  const deps = {
    isSendingRef: { current: false },
    queuedPromptSendRef: { current: null as string | null },
    isCurrentQueuedPrompt: (candidate: QueuedPrompt) => queue[0] === candidate,
    dequeueQueuedPrompt: (id: string) => {
      started++
      queue = queue.filter((item) => item.id !== id)
    },
    sendPromptText: async (
      _text: string,
      _target: QueuedPrompt['target'],
      options?: SendPromptOptions
    ) => {
      await pending
      if (!options?.shouldDispatch?.()) return false
      options.onSendStarted?.()
      return true
    }
  }
  const first = dispatchQueuedHead(prompt, deps)
  queue = [replacement]
  release()
  assert.equal(await first, true, 'recheck the newer head after releasing the old claim')
  assert.equal(started, 0)
  assert.deepEqual(queue, [replacement])
  assert.equal(await dispatchQueuedHead(replacement, deps), false)
  assert.equal(started, 1)
  assert.deepEqual(queue, [])
})

test('automatic queue admission rechecks busy, paused, approval and selection at dispatch time', () => {
  const target = { path: '/a', phiSessionId: 'phi-a', cwd: '/project', sessionGeneration: 1 }
  const prompt: QueuedPrompt = { id: 'head', text: 'hello', target }
  let selected = target
  let runtime: import('../src/renderer/src/types').SessionRuntimeState = {
    status: 'idle',
    unreadKind: null
  }
  let approval = false
  const matches = appCallback<(candidate: QueuedPrompt) => boolean>('isCurrentQueuedPrompt', {
    activeQueuedPromptsRef: { current: [prompt] },
    activeHistorySelection: () => selected,
    sameHistorySelection,
    isSendingRef: { current: false },
    sessionRuntimeStateIsBusy,
    sessionRuntimeStatePausesQueue,
    isCompactingKey: () => false,
    useSessionStore: {
      getState: () => ({
        activeSessionRuntimeState: runtime,
        pendingApproval: approval,
        pendingUserInteraction: false,
        isSessionChanging: false
      })
    }
  })
  assert.equal(matches(prompt), true)
  runtime = { status: 'running', unreadKind: null }
  assert.equal(matches(prompt), false)
  runtime = { status: 'idle', unreadKind: null, lastRunOutcome: 'failed' }
  assert.equal(matches(prompt), false)
  runtime = { status: 'idle', unreadKind: null }
  approval = true
  assert.equal(matches(prompt), false)
  approval = false
  selected = { ...target, sessionGeneration: 2 }
  assert.equal(matches(prompt), false)
})

test('onSendQueuedPrompt refuses to send a queued retry prompt as a mid-run follow-up', async () => {
  const target = {
    phiSessionId: 'phi-1',
    path: '/session.jsonl',
    cwd: '/workspace',
    sessionGeneration: 3
  }
  const retryPrompt: QueuedPrompt = {
    id: 'queued-retry',
    text: 'edited past message',
    target,
    sendOptions: {
      appendUserMessage: false,
      retryUserMessageId: 'user-msg-1',
      suppressUserMessageEvent: true
    }
  }
  const queue = [retryPrompt]
  let sendCalls = 0
  const send = appCallback<(id: string) => Promise<void>>('onSendQueuedPrompt', {
    queuedPromptSendRef: { current: null },
    isSessionChanging: false,
    isCompactingKey: () => false,
    activeContextCompactionKey: 'phi-1',
    activeQueuedPrompts: queue,
    activeQueuedPromptsRef: { current: queue },
    currentSessionIsBusyRef: { current: true },
    isSendingRef: { current: true },
    useSessionStore: {
      getState: () => ({
        activePhiSessionId: target.phiSessionId,
        activeSessionPath: target.path,
        activeCwd: target.cwd,
        activeSessionGeneration: target.sessionGeneration
      })
    },
    sessionDraftKey: () => 'draft-1',
    activeDraftKey: 'draft-1',
    sendPromptText: async () => {
      sendCalls += 1
      return true
    },
    removeQueuedPrompt: () => {
      throw new Error('must not remove queued retry prompt while busy')
    },
    restoreQueuedPrompt: () => undefined,
    showSnackbarError: () => undefined
  })

  await send('queued-retry')
  assert.equal(sendCalls, 0)
  assert.equal(queue.length, 1)
})

test('isCurrentQueuedPrompt blocks automatic head drain while a queue drag-reorder is in progress', () => {
  const target = { path: '/a', phiSessionId: 'phi-a', cwd: '/project', sessionGeneration: 1 }
  const prompt: QueuedPrompt = { id: 'head', text: 'hello', target }
  const isQueueDraggingRef = { current: true }
  const matches = appCallback<(candidate: QueuedPrompt) => boolean>('isCurrentQueuedPrompt', {
    activeQueuedPromptsRef: { current: [prompt] },
    isQueueDraggingRef,
    activeHistorySelection: () => target,
    sameHistorySelection,
    isSendingRef: { current: false },
    sessionRuntimeStateIsBusy,
    sessionRuntimeStatePausesQueue,
    isCompactingKey: () => false,
    useSessionStore: {
      getState: () => ({
        activeSessionRuntimeState: { status: 'idle', unreadKind: null },
        pendingApproval: false,
        pendingUserInteraction: false,
        isSessionChanging: false
      })
    }
  })

  assert.equal(matches(prompt), false)
  isQueueDraggingRef.current = false
  assert.equal(matches(prompt), true)
})

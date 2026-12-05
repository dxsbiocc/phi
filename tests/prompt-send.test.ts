import assert from 'node:assert/strict'
import test from 'node:test'

import { sendPrompt, type PromptSendDeps } from '../src/renderer/src/features/chat/lib/promptSend'
import { sessionDraftKey } from '../src/renderer/src/lib/sessionDrafts'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { LEGACY_REMOTE_SESSION_PROMPT_ERROR_CODE } from '../src/shared/errorCodes'
import type {
  ChatItem,
  ModelOption,
  PromptResult,
  ProviderAuthStatus
} from '../src/renderer/src/types'

const model: ModelOption = {
  providerId: 'provider',
  modelId: 'model',
  name: 'Model',
  thinkingLevels: []
}
const provider: ProviderAuthStatus = {
  providerId: 'provider',
  name: 'Provider',
  configured: true,
  hasApiKey: true,
  hasOAuth: false,
  hasConfigError: false,
  statusText: ''
}
const target = {
  path: '/a.jsonl',
  phiSessionId: 'phi-a',
  cwd: '/project',
  sessionGeneration: 3
}

type Harness = {
  deps: PromptSendDeps
  events: string[]
  errors: () => unknown[]
  messages: () => ChatItem[]
  drafts: () => Record<string, string>
  draftImages: () => Record<string, unknown>
  sent: Array<{ text: string; target: unknown }>
  settingsOpened: () => number
  applyReceipt: (receipt: Partial<PromptResult> | null) => void
  failWith: (error: Error) => void
  bumpSendRequest: () => void
  switchPhiSession: (id: string) => void
}

function harness(
  options: {
    selectedModel?: ModelOption | null
    supportsImages?: boolean
    modelStateReady?: boolean
    configured?: boolean
    availableModels?: ModelOption[]
    activeSessionPath?: string | null
    activeDraftKey?: string
    generation?: number
    activePhiSessionId?: string | null
    initialMessages?: ChatItem[]
  } = {}
): Harness {
  const events: string[] = []
  const errors: unknown[] = []
  const sent: Array<{ text: string; target: unknown }> = []
  let messages: ChatItem[] = options.initialMessages ?? []
  let drafts: Record<string, string> = {}
  let draftImages: Record<string, unknown> = {}
  let closedKeys = new Set(['session:phi-a:3'])
  let tabKey: string | null = null
  let selectedModel: ModelOption | null =
    options.selectedModel === undefined ? model : options.selectedModel
  let settings = 0
  let pending: {
    resolve: (value: PromptResult | null) => void
    reject: (error: Error) => void
  } | null = null

  const deps: PromptSendDeps = {
    rendererApi: {
      sendPrompt: (text, sendTarget) => {
        sent.push({ text, target: sendTarget })
        return new Promise((resolve, reject) => {
          pending = { resolve, reject }
        })
      },
      getSelectedModel: async () => ({
        providerId: 'provider',
        modelId: 'model',
        thinkingLevel: 'off'
      })
    },
    readiness: {
      modelStateReady: options.modelStateReady ?? true,
      providers: options.configured === false ? [{ ...provider, configured: false }] : [provider],
      availableModels: options.availableModels ?? [model],
      models: [model],
      selectedModel,
      openSettings: () => {
        settings += 1
        events.push('openSettings')
      }
    },
    actions: {
      updateMessages: (updater) => {
        messages = updater(messages)
        events.push('updateMessages')
      },
      setIsSendingMessage: (value) => events.push(`sending:${value}`),
      setDraftImagesBySession: (updater) => {
        draftImages = updater(
          draftImages as unknown as Parameters<typeof updater>[0] extends (
            previous: infer T
          ) => unknown
            ? T
            : never
        )
        events.push('restoreImages')
      },
      setDraftInputs: (updater) => {
        drafts = updater(drafts)
        events.push('restoreDraft')
      },
      setActiveSessionPath: (path) => events.push(`activePath:${path}`),
      setActivePhiSessionId: (id) => events.push(`activePhi:${id}`),
      setClosedWorkspaceSessionTabKeys: (updater) => {
        closedKeys = updater(closedKeys)
        events.push('closedTabs')
      },
      setActiveWorkspaceTabKey: (updater) => {
        tabKey = updater(tabKey)
        events.push(`tabKey:${tabKey}`)
      },
      setSelectedModel: (updater) => {
        selectedModel = updater(selectedModel)
        events.push('selectedModel')
      },
      moveQueuedPromptsToSession: (key) => events.push(`move:${key}`),
      refreshSessions: () => {
        events.push('refreshSessions')
      },
      showSnackbarError: (error) => {
        errors.push(error)
        events.push('error')
      }
    },
    activeDraftKey: options.activeDraftKey ?? 'draft-a',
    activeSessionPath: options.activeSessionPath ?? '/a.jsonl',
    isSendingRef: { current: false },
    sendRequestRef: { current: 0 },
    getSession: () => ({
      activeSessionGeneration: options.generation ?? 3,
      activePhiSessionId: options.activePhiSessionId ?? 'phi-a'
    })
  }

  return {
    deps,
    events,
    errors: () => errors,
    messages: () => messages,
    drafts: () => drafts,
    draftImages: () => draftImages,
    sent,
    settingsOpened: () => settings,
    applyReceipt: (receipt) =>
      pending?.resolve(
        receipt === null
          ? null
          : ({
              ok: true,
              path: '/a.jsonl',
              phiSessionId: 'phi-a',
              sessionGeneration: 3,
              ...receipt
            } as PromptResult)
      ),
    failWith: (error) => pending?.reject(error),
    bumpSendRequest: () => {
      deps.sendRequestRef.current += 1
    },
    switchPhiSession: (id) => {
      options.activePhiSessionId = id
    }
  }
}

test('a blank prompt with no images never dispatches', async () => {
  const h = harness()
  assert.equal(await sendPrompt(h.deps, '   ', target), false)
  assert.equal(h.sent.length, 0)
  assert.deepEqual(h.events, [])
})

test('a prompt is refused while another send is in flight', async () => {
  const h = harness()
  h.deps.isSendingRef.current = true
  assert.equal(await sendPrompt(h.deps, 'hello', target), false)
  assert.equal(h.sent.length, 0)
})

test('a follow-up shares the active send token without settling the original send', async () => {
  const h = harness()
  h.deps.isSendingRef.current = true
  h.deps.sendRequestRef.current = 7

  const sending = sendPrompt(h.deps, 'inserted', target, { followUp: true })
  h.applyReceipt({ userMessageEventId: 'user-follow-up' })

  assert.equal(await sending, true)
  assert.deepEqual(h.sent[0]?.target, { ...target, followUp: true })
  assert.equal(h.deps.sendRequestRef.current, 7)
  assert.equal(h.deps.isSendingRef.current, true)
  assert.ok(!h.events.includes('sending:false'))
  assert.ok(h.messages().some((message) => message.id === 'user-follow-up'))
})

test('a late follow-up failure stays a failure and removes its optimistic bubble', async () => {
  const h = harness()
  h.deps.isSendingRef.current = true
  h.deps.sendRequestRef.current = 7
  const sending = sendPrompt(h.deps, 'inserted', target, { followUp: true })

  h.bumpSendRequest()
  h.failWith(new Error('original run already settled'))

  assert.equal(await sending, false)
  assert.equal(h.errors().length, 1)
  assert.deepEqual(h.messages(), [])
  assert.equal(h.deps.isSendingRef.current, true)
})

test('a late follow-up receipt still replaces its optimistic bubble', async () => {
  const h = harness()
  h.deps.isSendingRef.current = true
  h.deps.sendRequestRef.current = 7
  const sending = sendPrompt(h.deps, 'inserted', target, { followUp: true })

  h.bumpSendRequest()
  h.applyReceipt({ userMessageEventId: 'user-follow-up' })

  assert.equal(await sending, true)
  assert.deepEqual(
    h.messages().map((message) => message.id),
    ['user-follow-up']
  )
  assert.equal(h.deps.isSendingRef.current, true)
})

test('a late follow-up receipt cannot mutate another session with the same generation', async () => {
  const h = harness()
  h.deps.isSendingRef.current = true
  h.deps.sendRequestRef.current = 7
  const sending = sendPrompt(h.deps, 'inserted', target, { followUp: true })

  h.switchPhiSession('phi-b')
  h.applyReceipt({ userMessageEventId: 'user-follow-up' })

  assert.equal(await sending, true)
  assert.ok(!h.events.includes('activePhi:phi-a'))
  assert.ok(!h.events.some((event) => event.startsWith('tabKey:')))
  assert.ok(!h.events.includes('closedTabs'))
  assert.ok(!h.events.includes('refreshSessions'))
})

test('unsupported images and provider readiness block the send before dispatch', async () => {
  const images = harness({ selectedModel: { ...model, supportsImages: false } })
  assert.equal(
    await sendPrompt(images.deps, 'hello', target, {
      images: [{ dataUrl: 'data:', name: 'a' } as never]
    }),
    false
  )
  assert.ok(images.events.includes('error'))
  assert.equal(images.sent.length, 0)

  const notReady = harness({ configured: false })
  assert.equal(await sendPrompt(notReady.deps, 'hello', target), false)
  assert.equal(notReady.settingsOpened(), 1)

  const loading = harness({ modelStateReady: false })
  assert.equal(await sendPrompt(loading.deps, 'hello', target), false)
  assert.equal(loading.settingsOpened(), 0)
})

test('a dispatch records the user message optimistically and settles to idle', async () => {
  const h = harness()
  const sending = sendPrompt(h.deps, 'hello', target)
  assert.equal(h.sent.length, 1)
  const [message] = h.messages()
  assert.ok(message?.role === 'user')
  assert.deepEqual([message.content], ['hello'])
  const optimisticId = message.id
  assert.ok(h.events.includes('sending:true'))

  h.applyReceipt({ userMessageEventId: 'event-user-1' })
  assert.equal(await sending, true)
  assert.notEqual(optimisticId, 'event-user-1')
  assert.equal(h.messages()[0]?.id, 'event-user-1')
  assert.ok(h.events.includes('sending:false'))
  assert.equal(h.deps.isSendingRef.current, false)
  assert.ok(h.events.includes('refreshSessions'))
})

test('a durable user event received before the send receipt replaces its optimistic duplicate', async () => {
  const h = harness()
  const sending = sendPrompt(h.deps, 'hello', target)
  h.deps.actions.updateMessages((previous) => [
    ...previous,
    { id: 'event-user-1', role: 'user', content: 'hello' }
  ])

  h.applyReceipt({ userMessageEventId: 'event-user-1' })
  assert.equal(await sending, true)
  assert.deepEqual(
    h.messages().map((message) => message.id),
    ['event-user-1']
  )
})

test('a durable user event received before a failed send removes its optimistic duplicate', async () => {
  const h = harness()
  const sending = sendPrompt(h.deps, 'hello', target)
  const optimisticId = h.messages()[0]?.id
  h.deps.actions.updateMessages((previous) => [
    ...previous,
    { id: 'event-user-1', role: 'user', content: 'hello' }
  ])

  h.failWith(new Error('run failed before receipt'))
  assert.equal(await sending, false)
  assert.ok(optimisticId)
  assert.deepEqual(
    h.messages().map((message) => message.id),
    ['event-user-1']
  )
})

test('a fresh session receipt moves the queue and selects the materialized tab', async () => {
  const h = harness({
    activeSessionPath: null,
    activePhiSessionId: null,
    activeDraftKey: 'draft-fresh',
    generation: 4
  })
  const sending = sendPrompt(h.deps, 'first', {
    ...target,
    path: null,
    phiSessionId: undefined,
    sessionGeneration: 4
  })
  h.applyReceipt({
    path: '/new.jsonl',
    phiSessionId: 'phi-new',
    sessionGeneration: 4
  })
  assert.equal(await sending, true)
  const materializedKey = sessionDraftKey({
    phiSessionId: 'phi-new',
    path: '/new.jsonl',
    cwd: '/project',
    sessionGeneration: 4
  })
  assert.ok(h.events.includes(`move:${materializedKey}`))
  assert.ok(h.events.includes('activePath:/new.jsonl'))
  assert.ok(h.events.includes('activePhi:phi-new'))
  assert.ok(h.events.includes('tabKey:session:/new.jsonl'))
})

test('a reply from a superseded request or generation applies no receipt', async () => {
  const superseded = harness()
  const sending = sendPrompt(superseded.deps, 'hello', target)
  superseded.bumpSendRequest()
  superseded.applyReceipt({})
  assert.equal(await sending, true)
  assert.ok(!superseded.events.some((event) => event.startsWith('activePath:')))
  assert.equal(superseded.deps.isSendingRef.current, true)

  const wrongGeneration = harness()
  const waiting = sendPrompt(wrongGeneration.deps, 'hello', target)
  wrongGeneration.applyReceipt({ sessionGeneration: 7 })
  assert.equal(await waiting, true)
  assert.ok(!wrongGeneration.events.some((event) => event.startsWith('activePath:')))
})

test('a current failure reports the error and gives the draft and images back', async () => {
  const h = harness()
  const sending = sendPrompt(h.deps, 'draft text', target, {
    images: [{ dataUrl: 'data:', name: 'a' } as never]
  })
  h.failWith(new Error('boom'))
  assert.equal(await sending, false)
  assert.ok(h.events.includes('error'))
  assert.equal(h.drafts()['draft-a'], 'draft text')
  assert.deepEqual(h.draftImages()['draft-a'], [{ dataUrl: 'data:', name: 'a' }])
  assert.deepEqual(h.messages(), [])
  assert.ok(h.events.includes('sending:false'))
})

test('a queued manual dispatch failure does not write the composer draft or images', async () => {
  const h = harness()
  const sending = sendPrompt(h.deps, 'queued text', target, {
    images: [{ dataUrl: 'data:', name: 'a' } as never],
    restoreDraftOnFailure: false
  })
  h.failWith(new Error('boom'))
  assert.equal(await sending, false)
  assert.deepEqual(h.drafts(), {})
  assert.deepEqual(h.draftImages(), {})
  assert.equal(h.events.includes('restoreDraft'), false)
  assert.equal(h.events.includes('restoreImages'), false)
})

test('a queued manual null receipt does not write the composer draft or images', async () => {
  const h = harness()
  let cancelled = 0
  const sending = sendPrompt(h.deps, 'queued text', target, {
    images: [{ dataUrl: 'data:', name: 'a' } as never],
    restoreDraftOnFailure: false,
    onRunCancelled: () => {
      cancelled += 1
    }
  })
  h.applyReceipt(null)
  assert.equal(await sending, false)
  assert.equal(cancelled, 1)
  assert.deepEqual(h.drafts(), {})
  assert.deepEqual(h.draftImages(), {})
  assert.equal(h.events.includes('restoreDraft'), false)
  assert.equal(h.events.includes('restoreImages'), false)
})

test('a current null receipt leaves the composer empty and reports cancellation', async () => {
  const h = harness()
  let cancelled = 0
  const sending = sendPrompt(h.deps, 'draft text', target, {
    images: [{ dataUrl: 'data:', name: 'a' } as never],
    onRunCancelled: () => {
      cancelled += 1
    }
  })
  h.applyReceipt(null)
  assert.equal(await sending, false)
  assert.equal(cancelled, 1)
  assert.deepEqual(h.drafts(), {})
  assert.deepEqual(h.draftImages(), {})
  assert.equal(h.events.includes('restoreDraft'), false)
  assert.equal(h.events.includes('restoreImages'), false)
})

test('a text-only failure restores an empty composer and starts removal only after admission', async () => {
  let sendStarted = 0
  const blocked = harness({ configured: false })
  assert.equal(
    await sendPrompt(blocked.deps, 'keep queued', target, {
      onSendStarted: () => {
        sendStarted += 1
      }
    }),
    false
  )
  assert.equal(sendStarted, 0)

  const h = harness()
  const sending = sendPrompt(h.deps, 'draft text', target, {
    onSendStarted: () => {
      sendStarted += 1
    }
  })
  assert.equal(sendStarted, 1)
  h.failWith(new Error('boom'))
  assert.equal(await sending, false)
  assert.equal(h.drafts()['draft-a'], 'draft text')
})

test('a current null receipt reports that the prompt was not accepted', async () => {
  const h = harness()
  const sending = sendPrompt(h.deps, 'replan', target, {
    appendUserMessage: false,
    suppressUserMessageEvent: true
  })
  h.applyReceipt(null)
  assert.equal(await sending, false)
})

test('a current null receipt notifies that the run was cancelled', async () => {
  const h = harness()
  let cancelled = 0
  const sending = sendPrompt(h.deps, 'replan', target, {
    appendUserMessage: false,
    suppressUserMessageEvent: true,
    onRunCancelled: () => {
      cancelled += 1
    }
  })
  h.applyReceipt(null)
  assert.equal(await sending, false)
  assert.equal(cancelled, 1)
})

test('a receipt-side UI failure does not roll back a prompt accepted by the runtime', async () => {
  const h = harness()
  h.deps.actions.refreshSessions = () => {
    throw new Error('sidebar refresh failed')
  }
  const sending = sendPrompt(h.deps, 'replan', target, {
    appendUserMessage: false,
    suppressUserMessageEvent: true
  })
  h.applyReceipt({})
  assert.equal(await sending, true)
  assert.equal(h.errors().length, 1)
})

test('legacy remote prompt failures render in the live interface language', async () => {
  for (const [language, expected] of [
    ['en', 'This session was created by the legacy remote runtime and cannot continue.'],
    ['zh-CN', '此会话由旧版远程运行时创建，无法继续。']
  ] as const) {
    setUiLanguage(language)
    const h = harness()
    const sending = sendPrompt(h.deps, 'late send', target)
    h.failWith(
      new Error(
        `Error invoking remote method 'agent:prompt': CodedError: ${LEGACY_REMOTE_SESSION_PROMPT_ERROR_CODE}`
      )
    )
    await sending
    assert.equal((h.errors()[0] as Error).message, expected)
  }
  setUiLanguage('en')
})

test('a failure from a superseded request stays silent and keeps the newer send live', async () => {
  const h = harness()
  const sending = sendPrompt(h.deps, 'hello', target)
  h.bumpSendRequest()
  h.failWith(new Error('late'))
  assert.equal(await sending, true)
  assert.ok(!h.events.includes('error'))
  assert.equal(h.events.includes('restoreDraft'), false)
  assert.equal(h.deps.isSendingRef.current, true)
})

test('retry and suppressed-user-message sends keep their shapes', async () => {
  const retry = harness()
  const retrying = sendPrompt(retry.deps, 'again', target, { retryUserMessageId: 'user-1' })
  assert.equal(retry.messages().length, 0)
  retry.applyReceipt({})
  await retrying

  const suppressed = harness()
  const sending = sendPrompt(suppressed.deps, 'again', target, {
    suppressUserMessageEvent: true,
    appendUserMessage: false
  })
  assert.deepEqual(suppressed.messages(), [])
  assert.deepEqual(suppressed.sent[0].target, {
    ...target,
    suppressUserMessageEvent: true
  })
  suppressed.applyReceipt({})
  await sending
})

test('retry optimistically replaces the edited user message and removes later output', async () => {
  const h = harness({
    initialMessages: [
      { id: 'user-1', role: 'user', content: 'before' },
      { id: 'assistant-1', role: 'assistant', content: 'old answer' }
    ]
  })

  const sending = sendPrompt(h.deps, 'after', target, { retryUserMessageId: 'user-1' })

  assert.deepEqual(h.messages(), [{ id: 'user-1', role: 'user', content: 'after' }])
  assert.equal(h.sent[0]?.text, 'after')
  h.applyReceipt({})
  await sending
})

test('a refused send leaves the in-flight flag and request token untouched', async () => {
  const h = harness({ configured: false })
  await sendPrompt(h.deps, 'hello', target)
  assert.equal(h.deps.isSendingRef.current, false)
  assert.equal(h.deps.sendRequestRef.current, 0)
})

test('a queued admission guard rejects a removed action before optimistic state or IPC', async () => {
  const h = harness()
  let started = 0
  assert.equal(
    await sendPrompt(h.deps, 'deleted queued prompt', target, {
      shouldDispatch: () => false,
      onSendStarted: () => {
        started++
      }
    }),
    false
  )
  assert.equal(started, 0)
  assert.equal(h.sent.length, 0)
  assert.deepEqual(h.messages(), [])
  assert.equal(h.deps.isSendingRef.current, false)
})

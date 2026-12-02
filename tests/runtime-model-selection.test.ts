import assert from 'node:assert/strict'
import test from 'node:test'

import type { ModelSelection } from '../src/main/agent/projects'
import type { ModelRuntime, RuntimeModel } from '../src/main/agent/runtime/runtime-adapter'
import {
  resolveAutomaticInitialModel,
  resolveRuntimeModelSelection,
  selectableRuntimeModels
} from '../src/main/agent/runtime/runtime-model-selection'

function model(provider: string, id: string): RuntimeModel {
  return { provider, id, name: id, reasoning: false }
}

function runtime(models: RuntimeModel[]): ModelRuntime {
  return {
    getProviders: () => [],
    getModels: () => models,
    getModel: (providerId, modelId) =>
      models.find((candidate) => candidate.provider === providerId && candidate.id === modelId),
    getProviderAuthStatus: () => ({ configured: false }),
    listCredentials: () => Promise.resolve([]),
    login: () => Promise.resolve(),
    logout: () => Promise.resolve()
  }
}

test('resolves an exact selectable runtime model without changing the selection', () => {
  const exact = model('openai', 'gpt-5.4')
  const selection: ModelSelection = { providerId: exact.provider, modelId: exact.id }

  const resolved = resolveRuntimeModelSelection(runtime([exact]), selection)

  assert.deepEqual(resolved, { model: exact, selection })
  assert.equal(resolved?.selection, selection)
})

test('migrates a retired Kimi Code model to the first available replacement', () => {
  const replacement = model('kimi-code', 'k3')
  const laterReplacement = model('kimi-code', 'k3-256k')
  const selection: ModelSelection = { providerId: 'kimi-code', modelId: 'kimi-k2.5' }

  const resolved = resolveRuntimeModelSelection(
    runtime([model('kimi-code', 'kimi-k2.5'), replacement, laterReplacement]),
    selection
  )

  assert.deepEqual(resolved, {
    model: replacement,
    selection: { providerId: 'kimi-code', modelId: 'k3' },
    migratedFrom: selection
  })
  assert.deepEqual(selectableRuntimeModels(runtime([model('kimi-code', 'kimi-k2'), replacement])), [
    replacement
  ])
})

test('returns null when neither an exact model nor a migration target is available', () => {
  assert.equal(
    resolveRuntimeModelSelection(runtime([]), { providerId: 'openai', modelId: 'missing' }),
    null
  )
  assert.equal(
    resolveRuntimeModelSelection(runtime([]), { providerId: 'kimi-code', modelId: 'kimi-k2' }),
    null
  )
})

test('resolveAutomaticInitialModel selects an enabled configured model for local and remote kernel launches', async () => {
  const unconfigured = model('anthropic', 'claude-sonnet-4-5')
  const cursorRich: RuntimeModel = {
    ...model('cursor', 'cursor-rich-only'),
    cursorRichRoutes: true
  }
  const cursorStandard = model('cursor', 'grok-4.7-fast')
  const codexModel = model('openai-codex', 'gpt-5.3-codex')

  const cursorOnlyRuntime: ModelRuntime = {
    ...runtime([unconfigured, cursorRich, cursorStandard]),
    getProviders: () => [
      { id: 'anthropic', name: 'Anthropic' },
      { id: 'cursor', name: 'Cursor' }
    ],
    getProviderAuthStatus: (id) => ({ configured: id === 'cursor' })
  }

  assert.deepEqual(
    await resolveAutomaticInitialModel(cursorOnlyRuntime, { remote: false }),
    cursorRich
  )
  assert.deepEqual(
    await resolveAutomaticInitialModel(cursorOnlyRuntime, { remote: true }),
    cursorStandard
  )

  const multiProviderRuntime: ModelRuntime = {
    ...runtime([cursorStandard, model('openai-codex', 'aaa-experimental'), codexModel]),
    getProviders: () => [
      { id: 'cursor', name: 'Cursor' },
      { id: 'openai-codex', name: 'ChatGPT Codex' }
    ],
    getProviderAuthStatus: () => ({ configured: false }),
    listCredentials: async () => [
      { id: '1', providerId: 'cursor', type: 'oauth' },
      { id: '2', providerId: 'openai-codex', type: 'oauth' }
    ]
  }
  codexModel.isRecommended = true
  assert.deepEqual(await resolveAutomaticInitialModel(multiProviderRuntime), codexModel)
  assert.equal(
    await resolveAutomaticInitialModel(
      {
        ...runtime([cursorRich]),
        getProviders: () => [{ id: 'cursor', name: 'Cursor' }],
        getProviderAuthStatus: () => ({ configured: true })
      },
      { remote: true }
    ),
    undefined
  )
  assert.equal(await resolveAutomaticInitialModel(runtime([unconfigured])), undefined)
})

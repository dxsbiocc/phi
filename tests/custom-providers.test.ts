import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { afterEach, beforeEach } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import YAML from 'yaml'
import {
  DEFAULT_CUSTOM_CONTEXT_WINDOW,
  DEFAULT_CUSTOM_MAX_TOKENS,
  defaultDiscoveryTypeForProvider,
  normalizeCustomProviderInput
} from '../src/shared/customProviderTypes'
import {
  getCustomProviderMetaPath,
  getModelsConfigPath,
  listRemovedLocalProviders,
  listSavedCustomProviderConfigs,
  removeCustomProviderConfig,
  saveCustomProviderConfig
} from '../src/main/agent/custom-providers'
import { probeRunningLocalModelServers } from '../src/main/agent/local-model-probe'
import AddProviderDialog from '../src/renderer/src/components/AddProviderDialog'
import { ProviderCard } from '../src/renderer/src/features/settings/components/ProviderCard'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

let tempDir: string

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phi-custom-providers-'))
  setUiLanguage('zh-CN')
})

afterEach(() => {
  setUiLanguage('en')
  fs.rmSync(tempDir, { recursive: true, force: true })
})

test('defaultDiscoveryTypeForProvider infers local server types', () => {
  assert.equal(defaultDiscoveryTypeForProvider('llama.cpp'), 'llama.cpp')
  assert.equal(defaultDiscoveryTypeForProvider('ollama'), 'ollama')
  assert.equal(defaultDiscoveryTypeForProvider('lm-studio'), 'lm-studio')
  assert.equal(defaultDiscoveryTypeForProvider('my-vllm'), 'openai-models-list')
})

test('normalizeCustomProviderInput trims fields, strips trailing slashes, and validates URLs', () => {
  const normalized = normalizeCustomProviderInput({
    providerId: ' llama.cpp ',
    baseUrl: ' http://localhost:8080/v1/// ',
    api: 'openai-completions'
  })
  assert.equal(normalized.providerId, 'llama.cpp')
  assert.equal(normalized.baseUrl, 'http://localhost:8080/v1')
  assert.equal(normalized.discoveryType, 'llama.cpp')
  assert.equal(normalized.apiKey, undefined)
  assert.equal(normalized.modelId, undefined)

  assert.throws(
    () =>
      normalizeCustomProviderInput({
        providerId: 'bad id with spaces',
        baseUrl: 'http://localhost:8080/v1',
        api: 'openai-completions'
      }),
    /Invalid provider ID/
  )

  assert.throws(
    () =>
      normalizeCustomProviderInput({
        providerId: 'llama.cpp',
        baseUrl: 'ftp://localhost:8080',
        api: 'openai-completions'
      }),
    /http:\/\/ or https:\/\//
  )
})

test('saveCustomProviderConfig writes keyless discovery provider and removeCustomProviderConfig cleans it up', () => {
  const result = saveCustomProviderConfig(
    {
      providerId: 'llama.cpp',
      baseUrl: 'http://localhost:8080/v1',
      api: 'openai-completions'
    },
    tempDir
  )

  assert.equal(result.providerId, 'llama.cpp')
  const configPath = getModelsConfigPath(tempDir)
  const parsed = YAML.parse(fs.readFileSync(configPath, 'utf8')) as {
    providers: Record<string, Record<string, unknown>>
  }
  const entry = parsed.providers['llama.cpp']
  assert.ok(entry)
  assert.equal(entry.baseUrl, 'http://localhost:8080/v1')
  assert.equal(entry.api, 'openai-completions')
  assert.equal(entry.auth, 'none')
  assert.deepEqual(entry.discovery, { type: 'llama.cpp' })
  assert.equal(entry.models, undefined)

  // Save a second provider with explicit modelId and apiKey
  saveCustomProviderConfig(
    {
      providerId: 'vllm-local',
      baseUrl: 'http://localhost:8000',
      api: 'openai-completions',
      modelId: 'Qwen/Qwen2.5-Coder-32B-Instruct',
      apiKey: 'secret-token'
    },
    tempDir
  )

  const parsedBoth = YAML.parse(fs.readFileSync(configPath, 'utf8')) as {
    providers: Record<string, Record<string, unknown>>
  }
  assert.ok(parsedBoth.providers['llama.cpp'])
  assert.equal(parsedBoth.providers['vllm-local']?.baseUrl, 'http://localhost:8000/v1')
  assert.equal(parsedBoth.providers['vllm-local']?.auth, 'apiKey')
  assert.equal(parsedBoth.providers['vllm-local']?.apiKey, 'secret-token')
  assert.ok(Array.isArray(parsedBoth.providers['vllm-local']?.models))

  // Removing llama.cpp preserves vllm-local and suppresses built-in auto-discovery until re-added
  assert.equal(removeCustomProviderConfig('llama.cpp', tempDir), true)
  assert.equal(listRemovedLocalProviders(tempDir).has('llama.cpp'), true)
  assert.equal(removeCustomProviderConfig('llama.cpp', tempDir), false)

  // Re-adding llama.cpp clears the removed-local suppression marker
  saveCustomProviderConfig(
    {
      providerId: 'llama.cpp',
      baseUrl: 'http://localhost:8080/v1',
      api: 'openai-completions'
    },
    tempDir
  )
  assert.equal(listRemovedLocalProviders(tempDir).has('llama.cpp'), false)
  assert.equal(removeCustomProviderConfig('llama.cpp', tempDir), true)

  const parsedAfterRemove = YAML.parse(fs.readFileSync(configPath, 'utf8')) as {
    providers: Record<string, Record<string, unknown>>
  }
  assert.equal(parsedAfterRemove.providers['llama.cpp'], undefined)
  assert.ok(parsedAfterRemove.providers['vllm-local'])
})

test('AddProviderDialog renders custom local provider button when handler is provided', () => {
  const theme = createTheme({
    components: { MuiDialog: { defaultProps: { disablePortal: true } } }
  })
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(AddProviderDialog, {
        open: true,
        providers: [],
        initialProviderId: null,
        activePrompts: [],
        providerHint: '',
        isProcessing: false,
        onClose: () => undefined,
        onSelectProvider: () => undefined,
        onBackToList: () => undefined,
        onSubmitApiKey: async () => undefined,
        onSaveCustomProvider: async () => undefined,
        onStartOAuth: async () => undefined,
        onSubmitPrompt: async () => undefined,
        onUpdatePromptValue: () => undefined
      })
    )
  )
  assert.match(markup, />本地\/自定义</)
})

test('listSavedCustomProviderConfigs reads safe metadata and editing supports rename + keepExistingApiKey', () => {
  saveCustomProviderConfig(
    {
      providerId: 'vllm-old',
      baseUrl: 'http://localhost:8000',
      api: 'openai-completions',
      modelId: 'Qwen/Qwen3-32B',
      apiKey: 'secret-token'
    },
    tempDir
  )

  const listed = listSavedCustomProviderConfigs(tempDir)
  const saved = listed.get('vllm-old')
  assert.ok(saved)
  assert.equal(saved.providerId, 'vllm-old')
  assert.equal(saved.baseUrl, 'http://localhost:8000/v1')
  assert.equal(saved.modelId, 'Qwen/Qwen3-32B')
  assert.equal(saved.hasApiKey, true)
  assert.equal('apiKey' in saved, false)

  saveCustomProviderConfig(
    {
      providerId: 'vllm-new',
      previousProviderId: 'vllm-old',
      baseUrl: 'http://localhost:8001',
      api: 'openai-completions',
      modelId: 'Qwen/Qwen3-32B',
      keepExistingApiKey: true
    },
    tempDir
  )

  const afterEdit = YAML.parse(fs.readFileSync(getModelsConfigPath(tempDir), 'utf8')) as {
    providers: Record<string, Record<string, unknown>>
  }
  assert.equal(afterEdit.providers['vllm-old'], undefined)
  assert.equal(afterEdit.providers['vllm-new']?.baseUrl, 'http://localhost:8001/v1')
  assert.equal(afterEdit.providers['vllm-new']?.apiKey, 'secret-token')
  assert.equal(afterEdit.providers['vllm-new']?.auth, 'apiKey')
})

test('ProviderCard shows Edit and Remove for custom providers and Edit dialog pre-fills values', () => {
  const theme = createTheme({
    components: { MuiDialog: { defaultProps: { disablePortal: true } } }
  })
  const customConfig = {
    providerId: 'llama.cpp',
    baseUrl: 'http://localhost:8080/v1',
    api: 'openai-completions' as const,
    hasApiKey: false,
    models: [],
    discoveryType: 'llama.cpp' as const,
    contextWindow: 32_768,
    maxTokens: 8_192
  }
  const cardMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(ProviderCard, {
        provider: {
          providerId: 'llama.cpp',
          name: 'llama.cpp (Local OpenAI-compatible)',
          configured: true,
          hasApiKey: false,
          hasOAuth: false,
          customConfig,
          hasConfigError: false,
          statusText: '已配置'
        },
        state: {
          snapshot: {
            disabledProviders: [],
            disabledModels: [],
            models: []
          },
          loading: false,
          loadError: null,
          pending: [],
          errors: {}
        },
        onEditCustomProvider: () => undefined,
        onLogout: () => undefined,
        onChange: () => undefined
      })
    )
  )
  assert.match(cardMarkup, /aria-label="修改"/)
  assert.match(cardMarkup, /aria-label="删除"/)
  assert.doesNotMatch(cardMarkup, />修改</)
  assert.doesNotMatch(cardMarkup, />删除</)
  assert.doesNotMatch(cardMarkup, /退出登录/)

  const editDialogMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(AddProviderDialog, {
        open: true,
        providers: [],
        initialProviderId: null,
        editingCustomProvider: customConfig,
        activePrompts: [],
        providerHint: '',
        isProcessing: false,
        onClose: () => undefined,
        onSelectProvider: () => undefined,
        onBackToList: () => undefined,
        onSubmitApiKey: async () => undefined,
        onSaveCustomProvider: async () => undefined,
        onStartOAuth: async () => undefined,
        onSubmitPrompt: async () => undefined,
        onUpdatePromptValue: () => undefined
      })
    )
  )
  assert.match(editDialogMarkup, /修改本地 \/ 自定义模型服务/)
  assert.match(editDialogMarkup, /保存修改/)
  assert.match(editDialogMarkup, /http:\/\/localhost:8080\/v1/)
})

test('probeRunningLocalModelServers detects active loopback servers while respecting saved and removed entries', async () => {
  // User customized ollama to a non-default port and explicitly removed lm-studio
  saveCustomProviderConfig(
    {
      providerId: 'ollama',
      baseUrl: 'http://127.0.0.1:22434/v1',
      api: 'openai-completions'
    },
    tempDir
  )
  removeCustomProviderConfig('lm-studio', tempDir)

  const probedUrls: string[] = []
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    probedUrls.push(url)
    if (url === 'http://127.0.0.1:8080/v1/models') {
      return new Response(JSON.stringify({ data: [{ id: 'Qwen3.8-27B.gguf' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }
    throw new Error('ECONNREFUSED')
  }) as typeof globalThis.fetch

  const added = await probeRunningLocalModelServers({
    agentDir: tempDir,
    fetch: mockFetch,
    timeoutMs: 200
  })

  assert.deepEqual(added, ['llama.cpp'])
  assert.ok(probedUrls.includes('http://127.0.0.1:8080/v1/models'))
  assert.equal(
    probedUrls.some((url) => url.includes('11434')),
    false
  )
  assert.equal(
    probedUrls.some((url) => url.includes('1234')),
    false
  )
  const saved = listSavedCustomProviderConfigs(tempDir)
  assert.equal(saved.get('llama.cpp')?.baseUrl, 'http://127.0.0.1:8080/v1')
  assert.equal(saved.get('ollama')?.baseUrl, 'http://127.0.0.1:22434/v1')
  assert.equal(saved.get('lm-studio'), undefined)

  // Explicit user Refresh (includeRemoved: true) re-detects previously removed lm-studio when running
  const addedOnRefresh = await probeRunningLocalModelServers({
    agentDir: tempDir,
    includeRemoved: true,
    timeoutMs: 200,
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input) === 'http://127.0.0.1:1234/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'qwen3-14b' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      throw new Error('ECONNREFUSED')
    }) as typeof globalThis.fetch
  })
  assert.deepEqual(addedOnRefresh, ['lm-studio'])
  assert.equal(listRemovedLocalProviders(tempDir).has('lm-studio'), false)
})

test('saveCustomProviderConfig supports multiple models, display names, reasoning, custom contextWindow, and anthropic-messages', () => {
  const saved = saveCustomProviderConfig(
    {
      providerId: 'company-claude',
      displayName: '公司 Claude 中转',
      baseUrl: 'https://relay.example.com',
      api: 'anthropic-messages',
      apiKey: 'sk-ant-test',
      models: [
        {
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          reasoning: true,
          supportsImage: true,
          contextWindow: 200_000,
          maxTokens: 32_000
        },
        {
          id: 'deepseek-v4.1-flash',
          reasoning: true
        }
      ]
    },
    tempDir
  )

  assert.equal(saved.displayName, '公司 Claude 中转')
  assert.equal(saved.api, 'anthropic-messages')
  assert.equal(saved.models.length, 2)
  assert.equal(saved.models[1]?.contextWindow, DEFAULT_CUSTOM_CONTEXT_WINDOW)
  assert.equal(saved.models[1]?.maxTokens, DEFAULT_CUSTOM_MAX_TOKENS)

  // models.yml keeps anthropic baseUrl without injecting /v1 and stores full model list cleanly
  const parsed = YAML.parse(fs.readFileSync(getModelsConfigPath(tempDir), 'utf8')) as {
    providers: Record<string, Record<string, unknown>>
  }
  const entry = parsed.providers['company-claude']
  assert.ok(entry)
  assert.equal(entry.baseUrl, 'https://relay.example.com')
  assert.equal(entry.api, 'anthropic-messages')
  assert.equal('displayName' in entry, false)
  const models = entry.models as Array<Record<string, unknown>>
  assert.equal(models.length, 2)
  assert.equal(models[0]?.id, 'claude-sonnet-4-6')
  assert.equal(models[0]?.name, 'Claude Sonnet 4.6')
  assert.equal(models[0]?.reasoning, true)
  assert.deepEqual(models[0]?.input, ['text', 'image'])
  assert.equal(models[0]?.contextWindow, 200_000)
  assert.equal(models[0]?.maxTokens, 32_000)
  assert.equal(models[1]?.reasoning, true)
  assert.deepEqual(models[1]?.input, ['text'])

  // listSavedCustomProviderConfigs restores displayName and all models
  const loaded = listSavedCustomProviderConfigs(tempDir).get('company-claude')
  assert.ok(loaded)
  assert.equal(loaded.displayName, '公司 Claude 中转')
  assert.equal(loaded.api, 'anthropic-messages')
  assert.equal(loaded.models.length, 2)
  assert.equal(loaded.models[0]?.name, 'Claude Sonnet 4.6')
  assert.equal(loaded.models[0]?.reasoning, true)
  assert.equal(loaded.models[0]?.supportsImage, true)
  assert.equal(loaded.models[1]?.id, 'deepseek-v4.1-flash')
  assert.equal(loaded.models[1]?.reasoning, true)

  // Edit dialog pre-fills display name, anthropic protocol, and multiple models
  const theme = createTheme({
    components: { MuiDialog: { defaultProps: { disablePortal: true } } }
  })
  const editMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(AddProviderDialog, {
        open: true,
        providers: [],
        initialProviderId: null,
        editingCustomProvider: loaded,
        activePrompts: [],
        providerHint: '',
        isProcessing: false,
        onClose: () => undefined,
        onSelectProvider: () => undefined,
        onBackToList: () => undefined,
        onSubmitApiKey: async () => undefined,
        onSaveCustomProvider: async () => undefined,
        onStartOAuth: async () => undefined,
        onSubmitPrompt: async () => undefined,
        onUpdatePromptValue: () => undefined
      })
    )
  )
  assert.match(editMarkup, /公司 Claude 中转/)
  assert.match(editMarkup, /claude-sonnet-4-6/)
  assert.match(editMarkup, /deepseek-v4\.1-flash/)
  assert.match(editMarkup, /anthropic-messages/)
  assert.match(editMarkup, /200000/)

  // Removing cleans up custom-provider-meta.json too
  assert.equal(fs.existsSync(getCustomProviderMetaPath(tempDir)), true)
  assert.equal(removeCustomProviderConfig('company-claude', tempDir), true)
  assert.equal(fs.existsSync(getCustomProviderMetaPath(tempDir)), false)
})

test('renaming a built-in local provider tombstones the old ID and prevents probe duplication', async () => {
  saveCustomProviderConfig(
    {
      providerId: 'llama.cpp',
      baseUrl: 'http://127.0.0.1:8080/v1',
      api: 'openai-completions',
      discoveryType: 'llama.cpp'
    },
    tempDir
  )

  // Rename llama.cpp -> Qwen4-35B on localhost:8080 (different loopback spelling, same port).
  saveCustomProviderConfig(
    {
      providerId: 'Qwen4-35B',
      previousProviderId: 'llama.cpp',
      baseUrl: 'http://localhost:8080/v1',
      api: 'openai-completions',
      modelId: 'qwen4-35b-a3b-iq3_xxs'
    },
    tempDir
  )

  assert.equal(listSavedCustomProviderConfigs(tempDir).has('llama.cpp'), false)
  assert.equal(listSavedCustomProviderConfigs(tempDir).has('Qwen4-35B'), true)
  assert.equal(listRemovedLocalProviders(tempDir).has('llama.cpp'), true)

  const mockFetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes(':8080/')) {
      return new Response(JSON.stringify({ data: [{ id: 'qwen4-35b-a3b-iq3_xxs' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }
    throw new Error('ECONNREFUSED')
  }) as typeof globalThis.fetch

  // Neither startup probe nor explicit refresh (includeRemoved: true) may recreate llama.cpp.
  const addedDefault = await probeRunningLocalModelServers({
    agentDir: tempDir,
    fetch: mockFetch,
    timeoutMs: 200
  })
  const addedOnRefresh = await probeRunningLocalModelServers({
    agentDir: tempDir,
    includeRemoved: true,
    fetch: mockFetch,
    timeoutMs: 200
  })
  assert.deepEqual(addedDefault, [])
  assert.deepEqual(addedOnRefresh, [])
  assert.equal(listSavedCustomProviderConfigs(tempDir).has('llama.cpp'), false)

  // Renaming back to llama.cpp clears the tombstone cleanly.
  saveCustomProviderConfig(
    {
      providerId: 'llama.cpp',
      previousProviderId: 'Qwen4-35B',
      baseUrl: 'http://localhost:8080/v1',
      api: 'openai-completions',
      modelId: 'qwen4-35b-a3b-iq3_xxs'
    },
    tempDir
  )
  assert.equal(listSavedCustomProviderConfigs(tempDir).has('Qwen4-35B'), false)
  assert.equal(listSavedCustomProviderConfigs(tempDir).has('llama.cpp'), true)
  assert.equal(listRemovedLocalProviders(tempDir).has('llama.cpp'), false)
})

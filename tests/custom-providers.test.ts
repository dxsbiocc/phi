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
  defaultDiscoveryTypeForProvider,
  normalizeCustomProviderInput
} from '../src/shared/customProviderTypes'
import {
  getModelsConfigPath,
  removeCustomProviderConfig,
  saveCustomProviderConfig
} from '../src/main/agent/custom-providers'
import AddProviderDialog from '../src/renderer/src/components/AddProviderDialog'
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

  // Removing llama.cpp preserves vllm-local
  assert.equal(removeCustomProviderConfig('llama.cpp', tempDir), true)
  assert.equal(removeCustomProviderConfig('llama.cpp', tempDir), false)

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
  assert.match(markup, /本地 \/ 自定义端点/)
  assert.match(markup, /llama\.cpp/)
})

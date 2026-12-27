import { beforeEach, afterEach } from 'node:test'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

// Keep these legacy behavioral assertions explicit about their presentation language.
beforeEach(() => setUiLanguage('zh-CN'))
afterEach(() => setUiLanguage('en'))

import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import AddProviderDialog from '../src/renderer/src/components/AddProviderDialog'
import type { ProviderAuthStatus } from '../src/renderer/src/types'

const provider: ProviderAuthStatus = {
  providerId: 'direct-provider',
  name: 'Direct Provider',
  configured: false,
  hasApiKey: true,
  hasOAuth: true,
  hasConfigError: false,
  statusText: '未配置'
}

function renderDialog(
  initialProviderId: string | null,
  isProcessing = false,
  onCancelOAuth?: () => void
): string {
  const theme = createTheme({
    components: { MuiDialog: { defaultProps: { disablePortal: true } } }
  })
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(AddProviderDialog, {
        open: true,
        providers: [provider],
        initialProviderId,
        activePrompts: [],
        providerHint: '',
        isProcessing,
        onClose: () => undefined,
        onSelectProvider: () => undefined,
        onBackToList: () => undefined,
        onSubmitApiKey: async () => undefined,
        onStartOAuth: async () => undefined,
        onCancelOAuth,
        onSubmitPrompt: async () => undefined,
        onUpdatePromptValue: () => undefined
      })
    )
  )
}

test('provider dialog renders the requested provider configuration immediately', () => {
  const markup = renderDialog(provider.providerId)
  assert.match(markup, /Direct Provider/)
  assert.match(markup, /OAuth/)
  assert.match(markup, /API Key/)
})

test('provider dialog renders provider selection when no provider was requested', () => {
  const markup = renderDialog(null)
  assert.match(markup, /搜索 Provider/)
  assert.match(markup, /aria-label="Provider 列表"/)
  assert.match(markup, /Direct Provider/)
  assert.ok(markup.indexOf('Provider 列表') < markup.indexOf('关闭'))
  assert.doesNotMatch(markup, /OAuth 登录/)
})

test('authenticating state replaces the OAuth button text with a spinner instead of placing one after Close', () => {
  const markup = renderDialog(provider.providerId, true)
  assert.match(markup, /aria-label="OAuth 登录"[^>]*>[\s\S]*?role="progressbar"[\s\S]*?<\/button>/)
  assert.doesNotMatch(markup, />OAuth 登录<\/button>/)
  assert.ok(markup.indexOf('role="progressbar"') < markup.indexOf('关闭'))
})

test('authenticating state renders in-place cancel button and remaining-time countdown in both languages', () => {
  setUiLanguage('zh-CN')
  const zhMarkup = renderDialog(provider.providerId, true, () => undefined)
  assert.match(zhMarkup, /aria-label="取消授权"/)
  assert.match(zhMarkup, /正在等待浏览器完成授权（剩余 2:00）/)

  setUiLanguage('en')
  const enMarkup = renderDialog(provider.providerId, true, () => undefined)
  assert.match(enMarkup, /aria-label="Cancel sign-in"/)
  assert.match(enMarkup, /Waiting for authorization in your browser \(2:00 remaining\)/)
})

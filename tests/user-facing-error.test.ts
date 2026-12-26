import assert from 'node:assert/strict'
import test, { afterEach, beforeEach } from 'node:test'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { formatUserFacingError } from '../src/renderer/src/lib/userFacingError'
import { readableErrorMessage } from '../src/renderer/src/lib/sessionNotifications'

beforeEach(() => setUiLanguage('zh-CN'))
afterEach(() => setUiLanguage('en'))

test('formatUserFacingError strips Electron IPC wrappers and keeps domain messages', () => {
  const err = new Error(
    "Error invoking remote method 'mcp:setFeaturedApiKey': McpApiKeyValidationError: API Key 不能为空"
  )
  assert.equal(formatUserFacingError(err), 'API Key 不能为空')
})

test('formatUserFacingError translates provider billing when domain is provider and always translates structured or generic gateway failures', () => {
  const billing = formatUserFacingError(
    new Error('402 Insufficient Balance sk-secret-1234567890'),
    undefined,
    { domain: 'provider' }
  )
  assert.match(billing, /余额不足|充值/)
  assert.doesNotMatch(billing, /sk-secret/)

  const structured = Object.assign(new Error('Model request failed'), {
    providerError: {
      kind: 'billing',
      provider: 'deepseek',
      model: 'deepseek-chat',
      httpStatus: 402
    }
  })
  const zhStructured = formatUserFacingError(structured)
  assert.match(zhStructured, /deepseek 账户余额不足：/)
  assert.doesNotMatch(zhStructured, /Model request failed/)

  setUiLanguage('en')
  const enStructured = formatUserFacingError(structured)
  assert.match(enStructured, /Insufficient balance for deepseek: /)
  assert.doesNotMatch(enStructured, /Model request failed/)

  const generic = formatUserFacingError(new Error('Model request failed'))
  assert.match(generic, /did not complete/)
  assert.doesNotMatch(generic, /^Model request failed$/)
})

test('formatUserFacingError does not hijack non-provider app errors with provider classification', () => {
  assert.equal(
    formatUserFacingError(new Error('Failed to read /data/billing/report.csv')),
    'Failed to read /data/billing/report.csv'
  )
  assert.equal(
    formatUserFacingError(new Error('Port 500 already in use')),
    'Port 500 already in use'
  )
  assert.equal(
    formatUserFacingError(new Error('GitHub API returned 401 Unauthorized')),
    'GitHub API returned 401 Unauthorized'
  )
})

test('formatUserFacingError translates low-level network and OS errors in zh-CN and en', () => {
  assert.match(formatUserFacingError(new Error('connect ECONNREFUSED 127.0.0.1:8080')), /无法连接/)
  assert.match(
    formatUserFacingError(new Error('getaddrinfo ENOTFOUND api.example.com')),
    /无法解析/
  )
  assert.match(formatUserFacingError(new Error('request timed out (ETIMEDOUT)')), /超时/)
  assert.match(formatUserFacingError(new Error('TypeError: fetch failed')), /网络/)
  assert.match(formatUserFacingError(new Error('EACCES: permission denied')), /权限/)
  assert.match(formatUserFacingError(new Error('ENOENT: no such file or directory')), /找不到/)
  assert.match(formatUserFacingError(new Error('ENOSPC: no space left on device')), /磁盘空间不足/)
  assert.match(formatUserFacingError(new Error('Unexpected token < in JSON')), /格式异常/)
  const sqliteSchema = formatUserFacingError(
    new Error(
      `Error invoking remote method 'models:availability': Error: Database "/Users/dengxsh/.phi-dev/agent.db": no such table: main.cache`
    )
  )
  assert.match(sqliteSchema, /本地数据缓存异常/)
  assert.doesNotMatch(sqliteSchema, /Error invoking remote method|agent\.db|main\.cache/)
  assert.match(formatUserFacingError(new Error('SQLITE_BUSY: database is locked')), /正忙/)

  setUiLanguage('en')
  assert.match(
    formatUserFacingError(new Error('connect ECONNREFUSED 127.0.0.1:8080')),
    /Could not connect/
  )
  assert.match(
    formatUserFacingError(new Error('ENOENT: no such file or directory')),
    /could not be found/
  )
  assert.match(
    formatUserFacingError(
      new Error(
        `Error invoking remote method 'models:availability': Error: Database "/Users/dengxsh/.phi-dev/agent.db": no such table: main.cache`
      )
    ),
    /Local data cache encountered an error/
  )
  assert.match(
    formatUserFacingError(new Error('SQLITE_BUSY: database is locked')),
    /storage is busy/
  )
  assert.match(
    formatUserFacingError(
      new Error('SQLITE_READONLY: attempt to write a readonly database (permission denied)'),
      undefined,
      { domain: 'provider' }
    ),
    /Local data cache encountered an error/
  )
})

test('formatUserFacingError redacts inline secrets from unmatched errors and uses fallback for empty inputs', () => {
  const redacted = formatUserFacingError(new Error('Rejected Bearer token_abcdefgh12345'))
  assert.doesNotMatch(redacted, /token_abcdefgh12345/)
  assert.match(redacted, /\[redacted\]/)

  assert.equal(formatUserFacingError('', '自定义兜底'), '自定义兜底')
  assert.equal(formatUserFacingError(undefined), '操作失败，请稍后重试。')
})

test('formatUserFacingError strips stack traces, catches internal runtime crashes, and translates configuration/network in provider domain', () => {
  const stackCrash = new Error(
    "TypeError: Cannot read properties of undefined (reading 'foo')\n    at load (/Users/dengxsh/app/index.js:42:10)"
  )
  assert.equal(formatUserFacingError(stackCrash, '加载失败'), '加载失败')

  const strippedStack = new Error(
    'Custom domain error\n    at handler (/Users/dengxsh/app/handler.js:10:5)'
  )
  assert.equal(formatUserFacingError(strippedStack), 'Custom domain error')

  const ipcClosed = new Error('Object has been destroyed')
  assert.equal(formatUserFacingError(ipcClosed, '窗口已关闭'), '窗口已关闭')

  const modelNotFound = formatUserFacingError(new Error('404 Model not found'), undefined, {
    domain: 'provider'
  })
  assert.match(modelNotFound, /Provider 需要处理：/)
  assert.doesNotMatch(modelNotFound, /404 Model not found/)

  const streamTimeout = formatUserFacingError(new Error('Model stream idle timeout'), undefined, {
    domain: 'provider'
  })
  assert.match(streamTimeout, /模型服务连接失败：/)
  assert.doesNotMatch(streamTimeout, /Model stream idle timeout/)

  const redactedLegacy = readableErrorMessage(
    new Error('Auth failed with sk-secret-1234567890'),
    'fallback'
  )
  assert.doesNotMatch(redactedLegacy, /sk-secret-1234567890/)
  assert.match(redactedLegacy, /\[redacted\]/)
})

test('formatUserFacingError matches SQLiteError, AbortError, and Unexpected end of JSON input before stripping class prefixes', async () => {
  assert.match(
    formatUserFacingError(
      new Error(
        "Error invoking remote method 'models:availability': SQLiteError: unable to open database file"
      )
    ),
    /本地数据缓存异常/
  )
  assert.match(
    formatUserFacingError(new Error('AbortError: This operation was aborted')),
    /请求超时/
  )
  assert.match(
    formatUserFacingError(new Error('SyntaxError: Unexpected end of JSON input')),
    /返回数据格式异常/
  )

  const { classifyMcpAuthError } =
    await import('../src/renderer/src/features/chat/lib/mcpAuthPrompt')
  const authErr = classifyMcpAuthError(
    new Error(
      'OAuth callback failed: access_token=ghp_supersecret12345\n    at callback (/app/auth.js:12:3)'
    )
  )
  assert.equal(authErr.kind, 'message')
  if (authErr.kind === 'message') {
    assert.doesNotMatch(authErr.message, /ghp_supersecret12345/)
    assert.doesNotMatch(authErr.message, /at callback/)
    assert.match(authErr.message, /access_token=\[redacted\]/)
  }
})

test('formatUserFacingError unwraps failed research handoff JSON and redacts inline secrets inside answer', () => {
  const handoffJson = JSON.stringify({
    originalQuestion: 'Read ./instruction.md\n\n### Standardized Execution Rules',
    status: 'failed',
    missingInputs: [],
    answer: 'Environment binding failed: remote host rejected Bearer secret_token_1234567890'
  })

  const formatted = formatUserFacingError(new Error(handoffJson))
  assert.doesNotMatch(formatted, /"originalQuestion"/)
  assert.doesNotMatch(formatted, /secret_token_1234567890/)
  assert.match(formatted, /Environment binding failed:/)
  assert.match(formatted, /Bearer \[redacted\]/)

  const ipcWrapped = formatUserFacingError(
    new Error(`Error invoking remote method 'agent:run': Error: ${handoffJson}`)
  )
  assert.doesNotMatch(ipcWrapped, /"originalQuestion"/)
  assert.doesNotMatch(ipcWrapped, /secret_token_1234567890/)
  assert.match(ipcWrapped, /Environment binding failed:/)
  assert.match(ipcWrapped, /Bearer \[redacted\]/)
})

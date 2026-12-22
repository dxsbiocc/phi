import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getProviderErrorDisplay,
  isProviderBillingError,
  redactProviderErrorMessage
} from '../src/renderer/src/lib/providerErrors'

test.beforeEach(() => setUiLanguage('zh-CN'))
test.afterEach(() => setUiLanguage('en'))

test('provider errors recognize insufficient balance responses as billing failures', () => {
  const message =
    '402 Insufficient Balance\nInsufficient Balance (type=unknown_error param=invalid_request_error)'
  const display = getProviderErrorDisplay(message)

  assert.equal(isProviderBillingError(message), true)
  assert.equal(display.title, '账户余额不足')
  assert.match(display.description, /充值/)
  assert.equal(display.showRawMessage, false)
  assert.equal(display.action, null)
})

test('provider errors keep missing provider failures actionable as configuration issues', () => {
  const display = getProviderErrorDisplay('没有配置 Provider 或可用模型')

  assert.equal(display.title, 'Provider 需要处理')
  assert.equal(display.showRawMessage, true)
  assert.equal(display.action, 'providerSettings')
  assert.equal(display.actionLabel, '去配置 Provider')
})

test('provider errors keep notebook empty-generation diagnostics visible', () => {
  const display = getProviderErrorDisplay('AI 没有生成可插入内容。返回片段: 下面是替换后的代码')

  assert.equal(display.title, '没有可插入的 notebook cell')
  assert.match(display.description, /原始返回片段/)
  assert.equal(display.showRawMessage, true)
  assert.match(display.rawMessage, /返回片段/)
})

test('provider errors classify missing Kimi models as configuration issues', () => {
  const display = getProviderErrorDisplay(
    '404 Not found the model kimi-k2.5 or Permission denied (type=resource_not_found_error)'
  )

  assert.equal(display.title, 'Provider 需要处理')
  assert.equal(display.showRawMessage, true)
  assert.equal(display.action, 'providerSettings')
})

test('provider errors classify invalid authentication as configuration issue', () => {
  const display = getProviderErrorDisplay(
    '401 Invalid Authentication\nInvalid Authentication (type=invalid_authentication_error)'
  )

  assert.equal(display.title, 'API Key 无效或认证失败')
  assert.match(display.description, /重新配置/)
  assert.equal(display.showRawMessage, true)
  assert.equal(display.action, 'providerSettings')
  assert.equal(display.actionLabel, '去配置 Provider')
})

test('Cursor HTTP/2 transport failure is not presented as missing login credentials', () => {
  const display = getProviderErrorDisplay(
    'Cursor run transport could not negotiate HTTP/2 with https://api2.cursor.sh: "h2 is not supported". Front the provider with a local HTTP/2 bridge.'
  )
  assert.equal(display.title, 'Cursor HTTP/2 连接失败')
  assert.equal(display.action, null)
  assert.doesNotMatch(display.description, /凭据|API Key/)
})

test('provider errors classify rate limits without leaking account identifiers', () => {
  const display = getProviderErrorDisplay(
    '429 Your account org-930ebedfe4d54cf998034940e3c937c1<ak-fch4ix7rq6wi11c3z111> request reached organization max RPM: 3, please try again after 1 seconds retry-after-ms=1000 (type=rate_limit_reached_error)'
  )

  assert.equal(display.title, '请求太频繁')
  assert.match(display.description, /稍等/)
  assert.equal(display.showRawMessage, true)
  assert.doesNotMatch(display.rawMessage, /org-930/)
  assert.doesNotMatch(display.rawMessage, /ak-fch/)
  assert.match(display.rawMessage, /\[redacted\]/)
})

test('Cursor non-retryable usage cap is not described as a transient rate limit', () => {
  const display = getProviderErrorDisplay(
    'Connect error resource_exhausted: Error [details: aiserver.v1.ErrorDetails: {"error":"ERROR_RATE_LIMITED_CHANGEABLE","details":{"title":"You\'ve hit your usage limit","detail":"Switch to a different model or set a Spend Limit to continue with this model.","isRetryable":false}}]'
  )
  assert.equal(display.title, 'Cursor 用量上限已用尽')
  assert.match(display.description, /切换模型/)
  assert.match(display.description, /不可重试/)
  assert.equal(display.action, null)
  assert.equal(display.showRawMessage, false)
})

test('Cursor retryable rate limits retain the temporary limit guidance', () => {
  const display = getProviderErrorDisplay(
    'Connect error resource_exhausted: {"error":"ERROR_RATE_LIMITED_CHANGEABLE","isRetryable":true}'
  )
  assert.equal(display.title, '请求太频繁')
})

test('provider error redaction removes common inline secrets', () => {
  assert.equal(
    redactProviderErrorMessage('failed api_key=abc123456789 Bearer tokenabc123456 sk-live123456'),
    'failed api_key=[redacted] Bearer [redacted] [redacted]'
  )
})

test('kernel instance change surfaces clear restart guidance in zh-CN and en while keeping raw details', () => {
  const raw =
    '[PHI_KERNEL:INTERNAL] Kernel instance changed from c5090c46-02b6-4ebc-963c-c89954968299 to 7441b97b-444a-4549-ac62-ad1bb6f122c1; in-flight run outcome is unconfirmed.'

  const zh = getProviderErrorDisplay(raw)
  assert.equal(zh.title, '执行内核已重启')
  assert.match(zh.description, /OOM/)
  assert.equal(zh.showRawMessage, true)
  assert.equal(zh.rawMessage, raw)
  assert.equal(zh.action, null)

  setUiLanguage('en')
  const en = getProviderErrorDisplay(raw)
  assert.equal(en.title, 'Execution kernel restarted')
  assert.match(en.description, /OOM/)
  assert.equal(en.showRawMessage, true)
  assert.equal(en.rawMessage, raw)
})

test('remote SSH and kernel recovery failures are classified as remote connection loss rather than model request failures', () => {
  const raw =
    'Kernel recovery failed: SSH connection failed. Use the same host alias in a terminal to check ~/.ssh/config and the connection status.'

  const zh = getProviderErrorDisplay(raw)
  assert.equal(zh.title, '远程服务器连接中断')
  assert.match(zh.description, /SSH 连接中断/)
  assert.equal(zh.showRawMessage, true)
  assert.equal(zh.rawMessage, raw)
  assert.equal(zh.action, null)

  setUiLanguage('en')
  const en = getProviderErrorDisplay(raw)
  assert.equal(en.title, 'Remote server connection lost')
  assert.match(en.description, /SSH connection/)
  assert.equal(en.showRawMessage, true)
  assert.equal(en.rawMessage, raw)
})

test('failed research handoff JSON is unwrapped and environment binding failures are classified cleanly', () => {
  const handoffJson = JSON.stringify({
    originalQuestion: 'Read ./instruction.md\n\n### Standardized Execution & Blinding Rules',
    status: 'failed',
    missingInputs: [],
    answer:
      'Runtime failure before a scientific answer could be returned: Environment binding failed: 用户取消了远程环境 plugin:bulk-rna-seq 的构建。'
  })

  const zh = getProviderErrorDisplay(handoffJson)
  assert.equal(zh.title, '子智能体运行环境未就绪')
  assert.match(zh.description, /托管环境/)
  assert.doesNotMatch(zh.rawMessage, /"originalQuestion"/)
  assert.match(zh.rawMessage, /Environment binding failed:/)
  assert.equal(zh.action, null)

  setUiLanguage('en')
  const en = getProviderErrorDisplay(handoffJson)
  assert.equal(en.title, 'Specialist environment not ready')
  assert.match(en.description, /managed environment/)
  assert.doesNotMatch(en.rawMessage, /"originalQuestion"/)
})

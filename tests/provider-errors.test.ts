import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyProviderError } from '../src/shared/providerErrors'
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
  assert.equal(display.action, 'providerSettings')
  assert.equal(display.actionLabel, '去配置 Provider')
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
  assert.match(zh.technicalDetails ?? '', /Environment binding failed:/)
  assert.equal(zh.action, null)

  setUiLanguage('en')
  const en = getProviderErrorDisplay(handoffJson)
  assert.equal(en.title, 'Specialist environment not ready')
  assert.match(en.description, /managed environment/)
  assert.doesNotMatch(en.rawMessage, /"originalQuestion"/)
  assert.match(en.technicalDetails ?? '', /Environment binding failed:/)
})

test('structured gateway providerError classifies generic Model request failed cleanly in zh-CN and en', () => {
  const billingDetail = {
    kind: 'billing' as const,
    provider: 'deepseek',
    model: 'deepseek-chat',
    httpStatus: 402
  }
  const zh = getProviderErrorDisplay('Model request failed', billingDetail)
  assert.equal(zh.title, 'deepseek 账户余额不足')
  assert.match(zh.description, /充值/)
  assert.equal(zh.showRawMessage, false)
  assert.equal(zh.action, 'providerSettings')
  assert.ok(zh.technicalDetails)
  assert.doesNotMatch(zh.technicalDetails, /Model request failed/)
  assert.match(zh.technicalDetails, /HTTP 402/)

  setUiLanguage('en')
  const en = getProviderErrorDisplay('Model request failed', billingDetail)
  assert.equal(en.title, 'Insufficient balance for deepseek')
  assert.match(en.description, /insufficient balance/i)
  assert.equal(en.action, 'providerSettings')
})

test('generic Model request failed without structured detail does not surface redundant raw error text', () => {
  const display = getProviderErrorDisplay('Model request failed')
  assert.equal(display.title, '请求失败')
  assert.equal(display.showRawMessage, false)
  assert.equal(display.technicalDetails, undefined)
  assert.doesNotMatch(display.description, /原始错误信息/)
})

test('context length, service unavailable, and network failures get clear localized guidance', () => {
  const ctx = getProviderErrorDisplay('maximum context length exceeded')
  assert.equal(ctx.title, '上下文长度超出限制')
  assert.match(ctx.description, /压缩上下文/)

  const outage = getProviderErrorDisplay('503 Service Unavailable')
  assert.equal(outage.title, '模型服务暂时不可用')

  const net = getProviderErrorDisplay('fetch failed: ECONNRESET')
  assert.equal(net.title, '模型服务连接失败')
})

test('classifyProviderError requires HTTP context for numeric status codes and ignores bare prose numbers', () => {
  assert.equal(classifyProviderError({ message: 'Loaded 500 tools' })?.kind, 'unknown')
  assert.equal(classifyProviderError({ message: 'Port 401 already in use' })?.kind, 'unknown')
  assert.equal(classifyProviderError({ message: 'Line 402 syntax issue' })?.kind, 'unknown')
  assert.equal(classifyProviderError({ message: 'Item 429 skipped' })?.kind, 'unknown')

  assert.equal(classifyProviderError({ message: 'HTTP 402 from gateway' })?.kind, 'billing')
  assert.equal(
    classifyProviderError({ message: 'Request failed with status code 429' })?.kind,
    'rate_limit'
  )
  assert.equal(
    classifyProviderError({ message: 'Upstream failure (503)' })?.kind,
    'service_unavailable'
  )
  assert.equal(classifyProviderError({ message: '401 Invalid token' })?.kind, 'authentication')
})

test('classifyProviderError avoids false positives on generic billing, provider, and api_key mentions', () => {
  assert.equal(
    classifyProviderError({ message: 'Failed to read /data/billing/report.csv' })?.kind,
    'unknown'
  )
  assert.equal(
    classifyProviderError({ message: "Invalid schema for tool 'provider_info'" })?.kind,
    'unknown'
  )
  assert.equal(
    classifyProviderError({ message: 'api_key rotation job scheduled' })?.kind,
    'unknown'
  )

  assert.equal(classifyProviderError({ message: 'Check your billing settings' })?.kind, 'billing')
  assert.equal(classifyProviderError({ message: 'Provider not configured' })?.kind, 'configuration')
  assert.equal(classifyProviderError({ message: 'Missing API key' })?.kind, 'configuration')
})

test('redactProviderErrorMessage redacts underscore-prefixed credential keys and Basic auth headers', async () => {
  const { redactProviderErrorMessage } = await import('../src/renderer/src/lib/providerErrors')
  const redacted = redactProviderErrorMessage(
    'Failed: access_token=ghp_abc123456 client_secret="sec_987654321" openai_api_key=xyz_12345678 Authorization: Basic dXNlcjpwYXNzMTIz'
  )
  assert.doesNotMatch(redacted, /ghp_abc123456|sec_987654321|xyz_12345678|dXNlcjpwYXNzMTIz/)
  assert.match(redacted, /access_token=\[redacted\]/)
  assert.match(redacted, /client_secret="\[redacted\]"/)
  assert.match(redacted, /openai_api_key=\[redacted\]/)
  assert.match(redacted, /Basic \[redacted\]/)
})

test('getProviderErrorDisplay preserves provider metadata when upgrading unknown structured detail from text', () => {
  setUiLanguage('zh-CN')
  const display = getProviderErrorDisplay('HTTP 429 Too Many Requests', {
    kind: 'unknown',
    provider: 'deepseek',
    model: 'deepseek-chat'
  })
  assert.match(display.title, /deepseek/)
  assert.match(display.title, /触发限流/)
  assert.match(display.technicalDetails ?? '', /Provider: deepseek · Model: deepseek-chat/)
})

test('classifyProviderError recognizes gateway 413 payload message without explicit status', () => {
  const detail = classifyProviderError({
    message: 'Model request exceeds its input limit'
  })
  assert.equal(detail?.kind, 'context_length')
})

test('classifyProviderError classifies regional availability restrictions as configuration', () => {
  const detail = classifyProviderError({
    message: 'This model is not available in your region',
    status: 400
  })
  assert.equal(detail?.kind, 'configuration')
})

test('getProviderErrorDisplay classifies local SQLite database errors separately from provider failures', () => {
  const raw = 'Database "/Users/dengxsh/.phi-dev/agent.db": no such table: schema_version'
  const lockedRaw = 'SQLITE_BUSY: database is locked'

  setUiLanguage('zh-CN')
  const zh = getProviderErrorDisplay(raw)
  assert.equal(zh.title, '本地数据库错误')
  assert.match(zh.description, /并非模型或 Provider 连接问题/)
  assert.equal(zh.action, null)
  assert.equal(zh.showRawMessage, true)
  assert.equal(zh.technicalDetails, raw)

  const zhLocked = getProviderErrorDisplay(lockedRaw)
  assert.equal(zhLocked.title, '本地数据库正忙')
  assert.equal(zhLocked.action, null)
  assert.equal(zhLocked.technicalDetails, lockedRaw)

  setUiLanguage('en')
  const en = getProviderErrorDisplay(raw)
  assert.equal(en.title, 'Local database error')
  assert.match(en.description, /not a model or provider issue/i)
  assert.equal(en.action, null)
  assert.equal(en.showRawMessage, true)
  assert.equal(en.technicalDetails, raw)

  const enLocked = getProviderErrorDisplay(lockedRaw)
  assert.equal(enLocked.title, 'Local database is busy')
  assert.equal(enLocked.action, null)
  assert.equal(enLocked.technicalDetails, lockedRaw)
})

test('runtime termination errors surface truthful titles/descriptions without misblaming Provider settings, and ChatBubble surfaces distinct rawMessage on unknown errors', async () => {
  const thinkingLoopRaw = '模型陷入重复或超长思考循环，已中断当前轮次；请继续或调整提示后重试。'
  const lengthRaw = '模型输出达到长度上限被截断，未完成当前任务；请继续或重试。'
  const abortRaw = '模型响应意外中断，未完成当前任务；请继续或重试。'

  setUiLanguage('zh-CN')
  const zhLoop = getProviderErrorDisplay(thinkingLoopRaw, {
    kind: 'unknown',
    provider: 'local-mlx',
    model: 'Qwen4-35B-A3B-MLX'
  })
  assert.equal(zhLoop.title, '思考循环已中断')
  assert.match(zhLoop.description, /并非 Provider 连接异常/)
  assert.equal(zhLoop.action, null)
  assert.equal(zhLoop.showRawMessage, false)
  assert.match(zhLoop.technicalDetails ?? '', /Qwen4-35B-A3B-MLX/)

  const zhLen = getProviderErrorDisplay(lengthRaw)
  assert.equal(zhLen.title, '输出达到长度上限')
  assert.equal(zhLen.action, null)

  const zhAbort = getProviderErrorDisplay(abortRaw)
  assert.equal(zhAbort.title, '响应意外中断')
  assert.equal(zhAbort.action, null)

  setUiLanguage('en')
  const enLoop = getProviderErrorDisplay(thinkingLoopRaw)
  assert.equal(enLoop.title, 'Reasoning loop interrupted')
  assert.match(enLoop.description, /rolled back to protect context/i)
  assert.equal(enLoop.action, null)

  const enLen = getProviderErrorDisplay(lengthRaw)
  assert.equal(enLen.title, 'Output length limit reached')
  assert.equal(enLen.action, null)

  const enAbort = getProviderErrorDisplay(abortRaw)
  assert.equal(enAbort.title, 'Response interrupted')
  assert.equal(enAbort.action, null)

  setUiLanguage('zh-CN')
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { ThemeProvider, createTheme } = await import('@mui/material')
  const { ChatBubble } = await import('../src/renderer/src/components/chat/ChatBubble')
  const { ExpandedStateContext, TabViewStateStore } =
    await import('../src/renderer/src/lib/tabViewState')

  const loopBubbleHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(ChatBubble, {
        message: { id: 'err-loop', role: 'error', content: thinkingLoopRaw },
        onGoSettings: () => undefined,
        onOpenBackgroundJobs: () => undefined
      })
    )
  )
  assert.match(loopBubbleHtml, /思考循环已中断/)
  assert.doesNotMatch(loopBubbleHtml, /去配置 Provider/)

  const customUnknownRaw = 'Upstream MLX worker crashed while decoding KV cache block #42'
  const collapsedUnknownHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(ChatBubble, {
        message: { id: 'err-unk', role: 'error', content: customUnknownRaw },
        onGoSettings: () => undefined,
        onOpenBackgroundJobs: () => undefined
      })
    )
  )
  assert.match(collapsedUnknownHtml, /请求失败/)
  assert.doesNotMatch(collapsedUnknownHtml, /Upstream MLX worker crashed/)

  const store = new TabViewStateStore()
  store.setExpanded('s1', 'notice:err-unk', true)
  const expandedUnknownHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(
        ExpandedStateContext.Provider,
        { value: { scopeKey: 's1', store } },
        createElement(ChatBubble, {
          message: { id: 'err-unk', role: 'error', content: customUnknownRaw },
          onGoSettings: () => undefined,
          onOpenBackgroundJobs: () => undefined
        })
      )
    )
  )
  assert.match(expandedUnknownHtml, /Upstream MLX worker crashed while decoding KV cache block #42/)
  const fallbackDescMatches = expandedUnknownHtml.match(/模型请求未能完成。请稍后重试/g) ?? []
  assert.equal(
    fallbackDescMatches.length,
    1,
    'expanded error row must not repeat the single-line fallback description twice'
  )

  store.setExpanded('s1', 'notice:err-loop-open', true)
  const expandedLoopHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(
        ExpandedStateContext.Provider,
        { value: { scopeKey: 's1', store } },
        createElement(ChatBubble, {
          message: {
            id: 'err-loop-open',
            role: 'error',
            content: thinkingLoopRaw,
            providerError: {
              kind: 'unknown',
              provider: 'mlx-local',
              model: 'Qwen4-35B-A3B-MLX'
            }
          },
          onGoSettings: () => undefined,
          onOpenBackgroundJobs: () => undefined
        })
      )
    )
  )
  assert.match(expandedLoopHtml, /data-phi-technical-details="true"/)
  assert.match(expandedLoopHtml, /Provider: mlx-local · Model: Qwen4-35B-A3B-MLX/)

  store.setExpanded('s1', 'notice:err-notice-kind', true)
  const expandedNoticeKindHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(
        ExpandedStateContext.Provider,
        { value: { scopeKey: 's1', store } },
        createElement(ChatBubble, {
          message: {
            id: 'err-notice-kind',
            role: 'error',
            noticeKind: 'runtime_failure',
            content: 'Remote kernel upload failed\nDigest mismatch on chunk 3'
          },
          onGoSettings: () => undefined,
          onOpenBackgroundJobs: () => undefined
        })
      )
    )
  )
  assert.match(expandedNoticeKindHtml, /Digest mismatch on chunk 3/)
})

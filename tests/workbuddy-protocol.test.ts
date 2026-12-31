import assert from 'node:assert/strict'
import test from 'node:test'

import {
  WORKBUDDY_CN_PRODUCT_UA,
  WORKBUDDY_GLOBAL_DESKTOP_UA,
  buildWorkBuddyChatHeaders,
  classifyWorkBuddyError,
  decodeWorkBuddyApiKey,
  encodeWorkBuddyApiKey,
  fetchWorkBuddyCredits,
  fetchWorkBuddyModels,
  formatWorkBuddyUpstreamError,
  normalizeWorkBuddyChatPayload,
  pollWorkBuddyOAuthOnce,
  refreshWorkBuddyToken,
  resolveWorkBuddyCnGateway,
  selectWorkBuddyCliModels,
  startWorkBuddyOAuth
} from '../src/main/agent/engine/providers/adapters/workbuddy-protocol'

function makeJwt(payload: Record<string, unknown>): string {
  const head = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${head}.${body}.sig`
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

test('startWorkBuddyOAuth and pollWorkBuddyOAuthOnce handle pending, profile, and JWT fallback', async () => {
  const calls: string[] = []
  const jwtToken = makeJwt({ sub: 'uid-jwt-1', nickname: 'JwtUser', uin: '10001' })
  let pollCount = 0

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('/v2/plugin/auth/state')) {
      return jsonResponse({
        code: 0,
        data: { state: 'st-123', authUrl: 'https://www.codebuddy.cn/login?state=st-123' }
      })
    }
    if (url.includes('/v2/plugin/auth/token')) {
      pollCount += 1
      if (pollCount === 1) return jsonResponse({ code: 10001, msg: 'pending' })
      return jsonResponse({
        code: 0,
        data: {
          accessToken: jwtToken,
          refreshToken: 'ref-abc',
          expiresIn: 3600,
          domain: 'www.codebuddy.cn'
        }
      })
    }
    if (url.includes('/v2/plugin/account') || url.includes('/v2/plugin/login/account')) {
      return jsonResponse({ code: 12151, msg: 'not choose login account', data: {} })
    }
    return jsonResponse({}, 404)
  }

  const started = await startWorkBuddyOAuth('cn', mockFetch)
  assert.equal(started.state, 'st-123')
  assert.equal(started.authUrl, 'https://www.codebuddy.cn/login?state=st-123')

  const pending = await pollWorkBuddyOAuthOnce(started, mockFetch)
  assert.equal(pending, null)

  const finished = await pollWorkBuddyOAuthOnce(started, mockFetch)
  assert.ok(finished)
  assert.equal(finished.accessToken, jwtToken)
  assert.equal(finished.refreshToken, 'ref-abc')
  assert.equal(finished.uid, 'uid-jwt-1')
  assert.equal(finished.nickname, 'JwtUser')
  assert.equal(finished.domain, 'www.codebuddy.cn')
  assert.ok(calls.some((url) => url.includes('/v2/plugin/account')))
})

test('refreshWorkBuddyToken sends X-Refresh-Token only on refresh endpoint', async () => {
  let capturedHeaders: Headers | undefined
  let capturedUrl = ''
  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input)
    capturedHeaders = new Headers(init?.headers)
    return jsonResponse({
      code: 0,
      data: {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresIn: 7200,
        domain: 'www.codebuddy.cn'
      }
    })
  }

  const outcome = await refreshWorkBuddyToken(
    {
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      uid: 'u1',
      enterpriseId: 'ent-9',
      domain: 'www.codebuddy.cn'
    },
    mockFetch
  )

  assert.equal(capturedUrl, 'https://copilot.tencent.com/v2/plugin/auth/token/refresh')
  assert.equal(capturedHeaders?.get('x-refresh-token'), 'old-refresh')
  assert.equal(capturedHeaders?.get('x-auth-refresh-source'), 'workbuddy')
  assert.equal(capturedHeaders?.get('x-enterprise-id'), 'ent-9')
  assert.equal(outcome.accessToken, 'new-access')
  assert.equal(outcome.refreshToken, 'new-refresh')
  assert.equal(outcome.expiresInSec, 7200)
})

test('fetchWorkBuddyModels uses App UA on CN, parses promos/multipliers, filters routers, and falls back to /v2', async () => {
  const seenUAs: string[] = []
  const seenUrls: string[] = []

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    seenUrls.push(url)
    seenUAs.push(new Headers(init?.headers).get('user-agent') ?? '')
    if (url.endsWith('/v3/config')) {
      return jsonResponse({
        code: 0,
        data: {
          models: [
            { id: 'auto', name: 'Auto', maxInputTokens: 200_000, maxOutputTokens: 32_000 },
            {
              id: 'hy4flash-free',
              name: 'Hy4 flash',
              credits: '0',
              maxInputTokens: 960_000,
              maxOutputTokens: 64_000,
              supportsImages: true,
              reasoning: { supportedEfforts: ['low', 'high'] }
            },
            {
              id: 'hy4flash-paid',
              name: 'Hy4 flash',
              credits: '0.5',
              maxInputTokens: 960_000,
              maxOutputTokens: 64_000
            },
            {
              id: 'deepseek-v4',
              name: 'DeepSeek-V4',
              credits: '0.79',
              maxInputTokens: 1_000_000,
              maxOutputTokens: 128_000
            }
          ],
          agents: [
            { name: 'cli', models: ['auto', 'hy4flash-paid', 'hy4flash-free', 'deepseek-v4'] }
          ],
          modelPromotions: [{ badgeText: '限时免费', modelIds: ['hy4flash-free'] }]
        }
      })
    }
    return jsonResponse({}, 404)
  }

  const models = await fetchWorkBuddyModels(
    { accessToken: 'tok', uid: 'u1', domain: 'www.codebuddy.cn' },
    mockFetch
  )
  assert.equal(seenUrls[0], 'https://copilot.tencent.com/v3/config')
  assert.equal(seenUAs[0], WORKBUDDY_CN_PRODUCT_UA)
  assert.equal(models.length, 2)
  assert.equal(models[0]?.id, 'hy4flash-free')
  assert.equal(models[0]?.name, 'Hy4 flash [免费 · 限时免费]')
  assert.deepEqual(models[0]?.input, ['text', 'image'])
  assert.equal(models[1]?.id, 'deepseek-v4')
  assert.equal(models[1]?.name, 'DeepSeek-V4 [x0.79]')

  // Global channel uses desktop UA
  let globalUa = ''
  const globalModels = await fetchWorkBuddyModels(
    { accessToken: 'tok-g', uid: 'u2', domain: 'www.workbuddy.ai' },
    async (_input, init) => {
      globalUa = new Headers(init?.headers).get('user-agent') ?? ''
      return jsonResponse({
        code: 0,
        data: {
          models: [
            {
              id: 'gpt-6-astra',
              name: 'GPT-6-Astra',
              credits: '1',
              maxInputTokens: 500_000,
              maxOutputTokens: 64_000
            }
          ],
          agents: [{ name: 'cli', models: ['gpt-6-astra'] }]
        }
      })
    }
  )
  assert.equal(globalUa, WORKBUDDY_GLOBAL_DESKTOP_UA)
  assert.equal(globalModels[0]?.id, 'gpt-6-astra')

  // Verify selectWorkBuddyCliModels drops routers
  assert.equal(
    selectWorkBuddyCliModels({
      models: [{ id: 'auto', name: 'Auto' }],
      agents: [{ name: 'cli', models: ['auto'] }]
    }).length,
    0
  )
})

test('fetchWorkBuddyCredits filters out cloud resource points and supports enterprise endpoint', async () => {
  const futureDate = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString()
  const pastDate = new Date(Date.now() - 24 * 3600 * 1000).toISOString()

  const personal = await fetchWorkBuddyCredits(
    { accessToken: 'tok', uid: 'u1', domain: 'www.codebuddy.cn' },
    async (input) => {
      assert.equal(String(input), 'https://www.codebuddy.cn/v2/billing/meter/get-user-resource')
      return jsonResponse({
        code: 0,
        data: {
          Response: {
            Data: {
              Accounts: [
                {
                  PackageName: '云资源点',
                  CapacityUnit: 'point',
                  CapacityType: 4,
                  CycleCapacityRemainPrecise: '15000.00',
                  CycleCapacitySizePrecise: '15000.00'
                },
                {
                  PackageName: '套餐基础积分',
                  CapacityUnit: 'credits',
                  CapacityType: 4,
                  CycleCapacityRemainPrecise: '500.00',
                  CycleCapacitySizePrecise: '500.00'
                },
                {
                  PackageName: '平台奖励积分',
                  CapacityUnit: 'credit',
                  CapacityType: 1,
                  CycleCapacityRemainPrecise: '96.61',
                  CycleCapacitySizePrecise: '100.00',
                  ExpiredTime: futureDate
                },
                {
                  PackageName: '已过期赠包',
                  CapacityUnit: 'credits',
                  CapacityType: 1,
                  CycleCapacityRemainPrecise: '50.00',
                  CycleCapacitySizePrecise: '50.00',
                  ExpiredTime: pastDate
                }
              ]
            }
          }
        }
      })
    }
  )

  assert.equal(Number(personal.total.toFixed(2)), 596.61)
  assert.equal(personal.packages.length, 2)

  const enterprise = await fetchWorkBuddyCredits(
    { accessToken: 'tok', uid: 'u1', enterpriseId: 'ent-1', domain: 'www.codebuddy.cn' },
    async (input) => {
      assert.equal(
        String(input),
        'https://www.codebuddy.cn/billing/meter/get-enterprise-user-usage'
      )
      return jsonResponse({
        code: 0,
        data: { Data: { limitNum: 1000, credit: 250 } }
      })
    }
  )
  assert.equal(enterprise.total, 750)
})

test('chat headers, payload normalization, error classification, and CN gateway allowlist work', () => {
  const body = JSON.stringify({ model: 'deepseek-v4', messages: [{ role: 'user', content: 'hi' }] })
  const h1 = buildWorkBuddyChatHeaders(
    { accessToken: 'tok-1', refreshToken: 'secret-ref', uid: 'u1', domain: 'www.codebuddy.cn' },
    { deviceSalt: 'a'.repeat(64), bodyJson: body }
  )
  const h2 = buildWorkBuddyChatHeaders(
    { accessToken: 'tok-1', refreshToken: 'secret-ref', uid: 'u1', domain: 'www.codebuddy.cn' },
    { deviceSalt: 'a'.repeat(64), bodyJson: body }
  )
  assert.equal(h1['X-Refresh-Token'], undefined)
  assert.equal(h1['X-Conversation-ID'], h2['X-Conversation-ID'])
  assert.notEqual(h1['X-Conversation-Request-ID'], h2['X-Conversation-Request-ID'])
  assert.equal(h1['X-Root-Request-ID'], h1['X-Conversation-Request-ID'])
  assert.equal(h1['X-Request-ID'], h1['X-Conversation-Message-ID'])
  assert.match(h1['X-Conversation-Request-ID'] ?? '', /^[0-9a-f]{32}$/)
  assert.match(h1['X-Conversation-Message-ID'] ?? '', /^[0-9a-f]{32}$/)
  assert.equal(h1['X-Private-Data'], 'false')
  assert.equal(h1['X-Product'], 'WorkBuddy')
  assert.ok(h1['X-Machine-ID'])
  assert.ok(h1['X-Session-ID'])

  const normalized = normalizeWorkBuddyChatPayload({
    model: 'deepseek-v4',
    stream: false,
    messages: [{ role: 'user', content: 'hello' }],
    tool_choice: { type: 'function', function: { name: 'bash' } }
  }) as Record<string, unknown>
  assert.equal(normalized.stream, true)
  assert.equal((normalized.messages as Array<{ role: string }>)[0]?.role, 'system')
  assert.equal(normalized.tool_choice, 'bash')

  const noneChoice = normalizeWorkBuddyChatPayload({
    model: 'hy4.1-flash',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'assistant', content: 'ok', reasoning_content: 'chain of thought' }
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'search',
          parameters: {
            type: 'object',
            properties: {
              limit: { type: 'number', minimum: 1, exclusiveMinimum: true },
              pair: { type: 'array', items: [{ type: 'string' }, { type: 'number' }] }
            },
            required: 'invalid'
          }
        }
      }
    ],
    tool_choice: 'auto'
  }) as Record<string, unknown>
  assert.equal(
    (noneChoice.messages as Array<Record<string, unknown>>)[1]?.reasoning,
    'chain of thought'
  )
  const toolParams = (
    (noneChoice.tools as Array<{ function: { parameters: Record<string, unknown> } }>)[0]?.function
      .parameters ?? {}
  ) as Record<string, unknown>
  const props = toolParams.properties as Record<string, Record<string, unknown>>
  assert.equal(props.limit?.exclusiveMinimum, 1)
  assert.equal(props.limit?.minimum, undefined)
  assert.ok(Array.isArray(props.pair?.prefixItems))
  assert.equal(props.pair?.items, undefined)
  assert.equal(toolParams.required, undefined)

  const suppressed = normalizeWorkBuddyChatPayload({
    model: 'hy4.1-flash',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'bash' } }],
    tool_choice: 'none'
  }) as Record<string, unknown>
  assert.equal(suppressed.tools, undefined)
  assert.equal(suppressed.tool_choice, undefined)

  assert.equal(
    classifyWorkBuddyError(429, '{"code":14018,"msg":"Credits exhausted"}'),
    'hard_credit'
  )
  assert.equal(classifyWorkBuddyError(429, '{"code":14003,"msg":"busy"}'), 'model_busy')
  assert.equal(classifyWorkBuddyError(400, '{"code":11128,"msg":"illegal"}'), 'channel_reject')
  assert.equal(
    classifyWorkBuddyError(401, '{"code":12153,"msg":"Offline user session not found"}'),
    'session_dead'
  )
  assert.match(formatWorkBuddyUpstreamError(429, '{"code":14018}'), /积分已耗尽/)

  assert.equal(
    resolveWorkBuddyCnGateway('https://wb.tencentbuddy.com/'),
    'https://wb.tencentbuddy.com'
  )
  assert.equal(resolveWorkBuddyCnGateway('https://evil.example.com'), '')
  assert.equal(resolveWorkBuddyCnGateway('http://wb.tencentbuddy.com'), '')

  const encoded = encodeWorkBuddyApiKey({
    access: 'acc',
    refresh: 'ref',
    expires: Date.now() + 60_000,
    accountId: 'uid-9',
    orgId: 'org-2',
    enterpriseUrl: 'www.workbuddy.ai'
  })
  const decoded = decodeWorkBuddyApiKey(encoded, 'www.codebuddy.cn')
  assert.deepEqual(decoded, {
    accessToken: 'acc',
    uid: 'uid-9',
    enterpriseId: 'org-2',
    domain: 'www.workbuddy.ai'
  })
})

test('billing credits headers match chat attribution/device identity and Global catalog omits SaaS', async () => {
  const { fetchWorkBuddyCredits, fetchWorkBuddyModels } = await import(
    '../src/main/agent/engine/providers/adapters/workbuddy-catalog'
  )
  const capturedBillingHeaders: Record<string, string> = {}
  await fetchWorkBuddyCredits(
    { accessToken: 'tok-1', uid: 'u-1', domain: 'www.codebuddy.cn' },
    (async (_url, init) => {
      Object.assign(capturedBillingHeaders, init?.headers as Record<string, string>)
      return new Response(JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [] } } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch,
    undefined,
    { deviceSalt: 'b'.repeat(64) }
  )
  assert.equal(capturedBillingHeaders['X-Product'], 'WorkBuddy')
  assert.equal(capturedBillingHeaders['X-IDE-Name'], 'WorkBuddy')
  assert.equal(capturedBillingHeaders['X-IDE-Type'], 'WorkBuddy')
  assert.equal(capturedBillingHeaders['X-Agent-Purpose'], 'conversation')
  assert.ok(capturedBillingHeaders['X-Machine-ID'])
  assert.ok(capturedBillingHeaders['X-Session-ID'])

  const capturedCatalogHeaders: Record<string, string> = {}
  await fetchWorkBuddyModels(
    { accessToken: 'tok-1', uid: 'u-1', domain: 'www.workbuddy.ai' },
    (async (_url, init) => {
      Object.assign(capturedCatalogHeaders, init?.headers as Record<string, string>)
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }],
            agents: [{ name: 'cli', models: ['deepseek-v4.1-flash'] }]
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch,
    undefined,
    { deviceSalt: 'b'.repeat(64) }
  )
  assert.equal(capturedCatalogHeaders['X-Product'], 'WorkBuddy')
  assert.notEqual(capturedCatalogHeaders['X-Product'], 'SaaS')
  assert.equal(capturedCatalogHeaders['X-Machine-ID'], capturedBillingHeaders['X-Machine-ID'])
  assert.equal(capturedCatalogHeaders['X-Session-ID'], capturedBillingHeaders['X-Session-ID'])
})

test('refreshWorkBuddyToken distinguishes definitive 12153 revocation from transient APISIX HTML 401', async () => {
  const { WorkBuddyRefreshError, refreshWorkBuddyToken } = await import(
    '../src/main/agent/engine/providers/adapters/workbuddy-protocol'
  )

  await assert.rejects(
    () =>
      refreshWorkBuddyToken(
        { accessToken: 'tok', refreshToken: 'ref', uid: 'u1', domain: 'www.codebuddy.cn' },
        (async () =>
          new Response('<html><title>401 Authorization Required</title>APISIX</html>', {
            status: 401,
            headers: { 'content-type': 'text/html' }
          })) as typeof fetch
      ),
    (error: unknown) => {
      assert.ok(error instanceof WorkBuddyRefreshError)
      assert.equal(
        error.definitive,
        false,
        'bare APISIX HTML 401 must NOT be treated as definitive revocation'
      )
      return true
    }
  )

  await assert.rejects(
    () =>
      refreshWorkBuddyToken(
        { accessToken: 'tok', refreshToken: 'ref', uid: 'u1', domain: 'www.codebuddy.cn' },
        (async () =>
          new Response(JSON.stringify({ code: 12153, msg: 'Offline user session not found' }), {
            status: 401,
            headers: { 'content-type': 'application/json' }
          })) as typeof fetch
      ),
    (error: unknown) => {
      assert.ok(error instanceof WorkBuddyRefreshError)
      assert.equal(
        error.definitive,
        true,
        'business JSON 12153 must be treated as definitive session revocation'
      )
      assert.match(error.message, /12153/)
      return true
    }
  )
})

test('conversation id fallback uses dashed UUID format and disabledCause preserves inline slashes while redacting paths', async () => {
  const { deriveWorkBuddyStableConversationId } = await import(
    '../src/main/agent/engine/providers/adapters/workbuddy-protocol'
  )
  const { normalizeHandlerError } = await import('../src/kernel/protocol/errors')

  const dashedUuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  assert.match(deriveWorkBuddyStableConversationId('not-json'), dashedUuidRe)
  assert.match(deriveWorkBuddyStableConversationId(JSON.stringify({ messages: [] })), dashedUuidRe)
  assert.match(
    deriveWorkBuddyStableConversationId(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })),
    dashedUuidRe
  )

  const normalized = normalizeHandlerError({
    code: 'MODEL_UNAUTHENTICATED',
    message: 'ignored',
    detail: {
      disabledCause:
        'WorkBuddy 账号积分/额度异常 (HTTP 401/403)，详情见 /Users/alice/.phi/agent.db'
    }
  })
  assert.equal(
    normalized?.message,
    'WorkBuddy 账号积分/额度异常 (HTTP 401/403)，详情见 <path>'
  )
})

test('applyWorkBuddyNeutralHead prepends in-place on system and perturbWorkBuddyChannelFingerprints inserts zero-width breaks', async () => {
  const { applyWorkBuddyNeutralHead, perturbWorkBuddyChannelFingerprints } = await import(
    '../src/main/agent/engine/providers/adapters/workbuddy-protocol'
  )
  const raw = JSON.stringify({
    messages: [
      { role: 'system', content: 'You are Phi. Follow instructions carefully.' },
      { role: 'user', content: 'hello' }
    ]
  })
  const headed = applyWorkBuddyNeutralHead(raw)
  assert.ok(headed)
  const parsed = JSON.parse(headed) as { messages: Array<{ role: string; content: string }> }
  assert.equal(parsed.messages.length, 2, 'must not insert a synthetic user message')
  assert.equal(parsed.messages[0]?.role, 'system')
  assert.ok(parsed.messages[0]?.content.startsWith('You are a helpful assistant.\n\n'))
  assert.equal(applyWorkBuddyNeutralHead(headed), undefined, 'must be idempotent')

  const perturbed = perturbWorkBuddyChannelFingerprints(raw)
  assert.ok(perturbed)
  assert.ok(perturbed.includes('\u200B'))
})

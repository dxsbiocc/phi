import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

const execFileAsync = promisify(execFile)
const testFile = fileURLToPath(import.meta.url)
const childScenario = process.env.PHI_WB_BUN_SCENARIO

async function runBunScenario(scenario: string): Promise<void> {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'phi-wb-wiring-'))
  try {
    const result = await execFileAsync('bun', [testFile], {
      cwd: fixtureRoot,
      env: {
        PATH: process.env.PATH,
        HOME: fixtureRoot,
        USERPROFILE: fixtureRoot,
        XDG_CONFIG_HOME: join(fixtureRoot, '.config'),
        XDG_CACHE_HOME: join(fixtureRoot, '.cache'),
        XDG_DATA_HOME: join(fixtureRoot, '.local/share'),
        PI_CODING_AGENT_DIR: fixtureRoot,
        PHI_WB_BUN_SCENARIO: scenario,
        PHI_WB_AGENT_DIR: fixtureRoot,
        OMP_AUTH_BROKER_URL: '',
        OMP_AUTH_BROKER_TOKEN: ''
      },
      maxBuffer: 1024 * 1024
    })
    assert.match(result.stdout, new RegExp(`phi-wb:${scenario}:ok`))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
}

function sseResponse(text: string): Response {
  const chunks = [
    `data: ${JSON.stringify({
      id: 'chatcmpl-wb-1',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]
    })}\n\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-wb-1',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
    })}\n\n`,
    'data: [DONE]\n\n'
  ].join('')
  return new Response(chunks, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  })
}

async function executeChildScenario(scenario: string): Promise<void> {
  const agentDir = process.env.PHI_WB_AGENT_DIR!
  const { AuthStorage, ModelRegistry } = await import('../src/kernel/omp/model-access')
  const { getContext, logoutModelRuntime, modelRuntimeSnapshot } =
    await import('../src/main/agent/engine/in-process/runtime-context')
  const { contexts } = await import('../src/main/agent/engine/in-process/state')
  const { createModelAccessBroker } =
    await import('../src/main/agent/engine/kernel-host/model-access-broker')
  const { WORKBUDDY_CN_PROVIDER_ID, WORKBUDDY_GLOBAL_PROVIDER_ID, createWorkBuddyAdapter } =
    await import('../src/main/agent/engine/providers/adapters/workbuddy')
  const { encodeWorkBuddyApiKey, WORKBUDDY_CLIENT_UA } =
    await import('../src/main/agent/engine/providers/adapters/workbuddy-protocol')
  const { registerSubscriptionProviders } =
    await import('../src/main/agent/engine/providers/subscription-registry')

  if (scenario === 'snapshot-broker-logout') {
    const snapshot = (await modelRuntimeSnapshot({ agentDir })) as {
      providers: Array<{
        id: string
        name: string
        auth: {
          oauth: boolean
          apiKey: boolean
          oauthTimeoutSeconds?: number
          riskWarning?: string
        }
      }>
      models: Array<{ provider: string; id: string }>
    }

    const cn = snapshot.providers.find((p) => p.id === WORKBUDDY_CN_PROVIDER_ID)
    const global = snapshot.providers.find((p) => p.id === WORKBUDDY_GLOBAL_PROVIDER_ID)
    assert.ok(cn, 'workbuddy CN provider should be present by default')
    assert.ok(global, 'workbuddy-global provider should be present by default')
    assert.equal(cn.name, 'WorkBuddy (国内版)')
    assert.equal(global.name, 'WorkBuddy (国际版)')
    assert.equal(cn.auth.oauth, true)
    assert.equal(global.auth.oauth, true)
    assert.equal(cn.auth.oauthTimeoutSeconds, 300)
    assert.equal(global.auth.oauthTimeoutSeconds, 300)
    assert.ok(cn.auth.riskWarning && cn.auth.riskWarning.includes('WorkBuddy'))
    assert.ok(global.auth.riskWarning && global.auth.riskWarning.includes('WorkBuddy'))
    assert.ok(snapshot.models.some((m) => m.provider === WORKBUDDY_CN_PROVIDER_ID))
    assert.ok(snapshot.models.some((m) => m.provider === WORKBUDDY_GLOBAL_PROVIDER_ID))

    // Store a WorkBuddy OAuth credential and verify ModelAccessBroker schema allows it through.
    const ctx = await getContext(agentDir)
    await ctx.authStorage.credentials.set(WORKBUDDY_CN_PROVIDER_ID, {
      type: 'oauth',
      access: 'wb-access-1',
      refresh: 'wb-refresh-1',
      expires: Date.now() + 3_600_000,
      accountId: 'uid-42',
      orgId: 'ent-7',
      enterpriseUrl: 'www.codebuddy.cn',
      email: 'TestUser'
    })
    const broker = createModelAccessBroker(ctx.authStorage)
    const exported = broker.credentials({ provider: WORKBUDDY_CN_PROVIDER_ID })
    assert.equal(exported.credentials.length, 1)
    assert.equal(exported.credentials[0]?.provider, WORKBUDDY_CN_PROVIDER_ID)

    // Logout clears credentials but keeps the built-in subscription provider registered.
    const afterLogout = (await logoutModelRuntime({
      agentDir,
      providerId: WORKBUDDY_CN_PROVIDER_ID
    })) as {
      providers: Array<{ id: string; auth: { oauth: boolean }; status: { configured: boolean } }>
    }
    const cnAfterLogout = afterLogout.providers.find((p) => p.id === WORKBUDDY_CN_PROVIDER_ID)
    assert.ok(cnAfterLogout, 'workbuddy provider must remain registered after logout')
    assert.equal(cnAfterLogout.auth.oauth, true)
    assert.equal(cnAfterLogout.status.configured, false)
    contexts.delete(agentDir)
    console.log(`phi-wb:${scenario}:ok`)
    return
  }

  if (scenario === 'stream-simple-e2e') {
    let capturedUrl = ''
    let capturedHeaders: Headers | undefined
    let capturedBody: Record<string, unknown> | undefined

    const mockFetch = async (
      input: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      capturedUrl = String(input)
      capturedHeaders = new Headers(init?.headers)
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return sseResponse('Hello from WorkBuddy')
    }

    const authStorage = await AuthStorage.create(join(agentDir, 'agent.db'))
    const modelRegistry = new ModelRegistry(authStorage)
    const adapter = createWorkBuddyAdapter('cn', { agentDir, fetchImpl: mockFetch })
    registerSubscriptionProviders(modelRegistry, {
      agentDir,
      adapters: [adapter]
    })

    const model = modelRegistry.find(WORKBUDDY_CN_PROVIDER_ID, 'deepseek-v4.1-flash')
    assert.ok(model, 'workbuddy fallback model must be discoverable via ModelRegistry')

    const structuredKey = encodeWorkBuddyApiKey({
      access: 'wb-live-token',
      refresh: 'wb-secret-refresh',
      expires: Date.now() + 3_600_000,
      accountId: 'uid-99',
      enterpriseUrl: 'www.codebuddy.cn'
    })

    const stream = adapter.streamSimple(
      model,
      {
        messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }]
      },
      {
        apiKey: async () => structuredKey
      }
    )

    const result = await stream.result()
    assert.equal(result.stopReason, 'stop')
    const textBlock = result.content.find((block) => block.type === 'text')
    assert.equal(textBlock?.type, 'text')
    assert.equal(textBlock.text, 'Hello from WorkBuddy')

    assert.equal(capturedUrl, 'https://copilot.tencent.com/v2/chat/completions')
    assert.equal(capturedHeaders?.get('authorization'), 'Bearer wb-live-token')
    assert.equal(capturedHeaders?.get('user-agent'), WORKBUDDY_CLIENT_UA)
    assert.equal(capturedHeaders?.get('x-product'), 'WorkBuddy')
    assert.equal(capturedHeaders?.get('x-user-id'), 'uid-99')
    assert.equal(capturedHeaders?.get('x-domain'), 'www.codebuddy.cn')
    assert.ok(capturedHeaders?.get('x-conversation-id'))
    assert.ok(capturedHeaders?.get('x-conversation-request-id'))
    assert.equal(
      capturedHeaders?.get('x-root-request-id'),
      capturedHeaders?.get('x-conversation-request-id')
    )
    assert.ok(capturedHeaders?.get('x-conversation-message-id'))
    assert.ok(capturedHeaders?.get('x-machine-id'))
    assert.ok(capturedHeaders?.get('x-session-id'))
    assert.equal(capturedHeaders?.get('x-refresh-token'), null)

    assert.equal(capturedBody?.stream, true)
    assert.equal((capturedBody?.messages as Array<{ role: string }>)[0]?.role, 'system')
    assert.equal(capturedHeaders?.get('x-session-affinity'), null)
    assert.equal(capturedHeaders?.get('x-client-request-id'), null)

    // Verify transient APISIX HTML 401 on chat retries once cleanly and succeeds.
    let gatewayAuthAttempts = 0
    const retryAdapter = createWorkBuddyAdapter('cn', {
      agentDir,
      fetchImpl: async () => {
        gatewayAuthAttempts += 1
        if (gatewayAuthAttempts === 1) {
          return new Response('<html><title>401 Authorization Required</title>APISIX</html>', {
            status: 401,
            headers: { 'content-type': 'text/html' }
          })
        }
        return sseResponse('Recovered after APISIX 401')
      }
    })
    const retryStream = retryAdapter.streamSimple(
      model,
      { messages: [{ role: 'user', content: 'retry test', timestamp: Date.now() }] },
      { apiKey: async () => structuredKey }
    )
    const retryResult = await retryStream.result()
    assert.equal(gatewayAuthAttempts, 2)
    assert.equal(retryResult.stopReason, 'stop')

    // Verify refreshToken keeps still-valid credential on transient APISIX 401 and preserves expires.
    const futureExpires = Date.now() + 24 * 3_600_000
    const validCred = {
      access: 'wb-live-token',
      refresh: 'wb-secret-refresh',
      expires: futureExpires,
      accountId: 'uid-99',
      enterpriseUrl: 'www.codebuddy.cn'
    }
    const transientRefreshAdapter = createWorkBuddyAdapter('cn', {
      agentDir,
      fetchImpl: async () =>
        new Response('<html><title>401 Authorization Required</title>APISIX</html>', {
          status: 401,
          headers: { 'content-type': 'text/html' }
        })
    })
    const keptCred = await transientRefreshAdapter.refreshToken(validCred)
    assert.deepEqual(keptCred, validCred)

    const preserveExpiryAdapter = createWorkBuddyAdapter('cn', {
      agentDir,
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 0, data: { accessToken: 'wb-fresh-token' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    })
    const refreshedCred = await preserveExpiryAdapter.refreshToken(validCred)
    assert.equal(refreshedCred.access, 'wb-fresh-token')
    assert.equal(refreshedCred.expires, futureExpires)

    console.log(`phi-wb:${scenario}:ok`)
    return
  }

  if (scenario === 'usage-snapshot-e2e') {
    let billingCalls = 0
    let remainingCredits = 1234.5
    const expiryIso = '2027-01-31T00:00:00.000Z'
    const originalFetch = globalThis.fetch

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/v2/billing/meter/get-user-resource')) {
        billingCalls += 1
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              Response: {
                Data: {
                  Accounts: [
                    {
                      PackageCode: 'PKG_PRO',
                      PackageName: 'Pro 积分包',
                      CycleCapacitySize: 2000,
                      CycleCapacityRemainPrecise: String(remainingCredits),
                      CapacityUnit: 'credits',
                      ExpiredTime: expiryIso
                    },
                    {
                      PackageCode: 'PKG_PROMO_1',
                      PackageName: '运营裂变包',
                      CycleCapacitySize: 100,
                      CycleCapacityRemainPrecise: '100',
                      CapacityUnit: 'credits',
                      ExpiredTime: expiryIso
                    },
                    {
                      PackageCode: 'PKG_PROMO_2',
                      PackageName: '运营裂变包',
                      CycleCapacitySize: 100,
                      CycleCapacityRemainPrecise: '100',
                      CapacityUnit: 'credits',
                      ExpiredTime: expiryIso
                    }
                  ]
                }
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch

    try {
      const ctx = await getContext(agentDir)
      await ctx.authStorage.credentials.set(WORKBUDDY_CN_PROVIDER_ID, {
        type: 'oauth',
        access: 'wb-usage-token',
        refresh: 'wb-usage-refresh',
        expires: Date.now() + 3_600_000,
        accountId: 'uid-usage-1',
        enterpriseUrl: 'www.codebuddy.cn',
        email: 'Alice'
      })

      type SnapshotWithUsage = {
        providers: Array<{
          id: string
          status: {
            configured: boolean
            usage?: {
              status: string
              remaining?: number
              limit?: number
              used?: number
              unit: string
              resetsAt?: number
              accountLabel?: string
              notes?: string[]
            }
          }
        }>
      }

      // 1. Default production snapshot fetches and attaches credits usage.
      const first = (await modelRuntimeSnapshot({ agentDir })) as SnapshotWithUsage
      const cnFirst = first.providers.find((p) => p.id === WORKBUDDY_CN_PROVIDER_ID)
      assert.equal(cnFirst?.status.configured, true)
      assert.equal(cnFirst?.status.usage?.status, 'ok')
      assert.equal(cnFirst?.status.usage?.remaining, 1434.5)
      assert.equal(cnFirst?.status.usage?.limit, 2200)
      assert.equal(cnFirst?.status.usage?.used, 765.5)
      assert.equal(cnFirst?.status.usage?.unit, 'credits')
      assert.equal(cnFirst?.status.usage?.resetsAt, Date.parse(expiryIso))
      assert.equal(cnFirst?.status.usage?.accountLabel, 'Alice')
      assert.deepEqual(cnFirst?.status.usage?.notes, [
        'Pro 积分包: 1,234.5 / 2,000',
        '运营裂变包 ×2: 200 / 200'
      ])
      assert.equal(billingCalls, 1)

      // 2. Subsequent default snapshot hits TTL cache (zero extra billing calls).
      const second = (await modelRuntimeSnapshot({ agentDir })) as SnapshotWithUsage
      const cnSecond = second.providers.find((p) => p.id === WORKBUDDY_CN_PROVIDER_ID)
      assert.equal(cnSecond?.status.usage?.remaining, 1434.5)
      assert.equal(billingCalls, 1)

      // 3. Explicit refresh bypasses cache and reflects updated credit balance.
      remainingCredits = 980.25
      const refreshed = (await modelRuntimeSnapshot({
        agentDir,
        refresh: true
      })) as SnapshotWithUsage
      const cnRefreshed = refreshed.providers.find((p) => p.id === WORKBUDDY_CN_PROVIDER_ID)
      assert.equal(cnRefreshed?.status.usage?.remaining, 1180.25)
      assert.equal(billingCalls, 2)

      // 4. Logout clears credentials and invalidates cached usage.
      const afterLogout = (await logoutModelRuntime({
        agentDir,
        providerId: WORKBUDDY_CN_PROVIDER_ID
      })) as SnapshotWithUsage
      const cnAfterLogout = afterLogout.providers.find((p) => p.id === WORKBUDDY_CN_PROVIDER_ID)
      assert.equal(cnAfterLogout?.status.configured, false)
      assert.equal(cnAfterLogout?.status.usage, undefined)
    } finally {
      globalThis.fetch = originalFetch
      contexts.delete(agentDir)
    }

    console.log(`phi-wb:${scenario}:ok`)
    return
  }

  if (scenario === 'desktop-broker-kernel-e2e') {
    const { createDesktopBrokerModelAccess } =
      await import('../src/kernel/model-access/desktop-broker')
    const { requireAvailableModel } = await import('../src/kernel/worker/model-access-handlers')
    const { createModelAccessBroker } =
      await import('../src/main/agent/engine/kernel-host/model-access-broker')
    const { WORKBUDDY_CN_PROVIDER_ID } =
      await import('../src/main/agent/engine/providers/adapters/workbuddy')
    const { classifyProviderError } = await import('../src/shared/providerErrors')

    const ctx = await getContext(agentDir)
    await ctx.authStorage.credentials.set(WORKBUDDY_CN_PROVIDER_ID, {
      type: 'oauth',
      access: 'wb-kernel-token',
      refresh: 'wb-kernel-refresh',
      expires: Date.now() + 3_600_000,
      refreshExpires: Date.now() + 30 * 86_400_000,
      accountId: 'uid-kernel-1',
      enterpriseUrl: 'www.codebuddy.cn'
    } as never)
    const broker = createModelAccessBroker(ctx.authStorage)

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/v3/config')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              models: [
                {
                  id: 'hy4.1-flash',
                  name: 'Hy4.1 flash',
                  supportsReasoning: true,
                  contextWindow: 128000,
                  maxOutputTokens: 16384,
                  cost: { input: 0, output: 0 }
                }
              ]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch

    const modelAccess = await createDesktopBrokerModelAccess({
      hydrate: false,
      agentDir,
      cacheDbPath: ':memory:',
      requestCredentials: (params) => broker.credentials(params),
      requestRefresh: (params) => broker.refresh(params)
    })

    try {
      await requireAvailableModel(modelAccess, {
        provider: WORKBUDDY_CN_PROVIDER_ID,
        id: 'hy4.1-flash'
      })
      const found = modelAccess.modelRegistry.find(WORKBUDDY_CN_PROVIDER_ID, 'hy4.1-flash')
      assert.ok(found, 'local kernel ModelRegistry must discover live WorkBuddy models')
      const status = modelAccess
        .status()
        .find((entry) => entry.provider === WORKBUDDY_CN_PROVIDER_ID)
      assert.equal(status?.status, 'available')
      const resolvedKey = await modelAccess.authStorage.keys.get(WORKBUDDY_CN_PROVIDER_ID)
      assert.ok(
        resolvedKey?.startsWith('wbcred:v1:'),
        'local kernel authStorage must preserve structured wbcred:v1: identity key'
      )

      // Simulate `createAgentSession()` calling `syncExtensionSources([])` on session start:
      // built-in subscription providers must survive extension source synchronization intact.
      modelAccess.modelRegistry.syncExtensionSources([])
      await requireAvailableModel(modelAccess, {
        provider: WORKBUDDY_CN_PROVIDER_ID,
        id: 'hy4.1-flash'
      })
      const foundAfterSync = modelAccess.modelRegistry.find(WORKBUDDY_CN_PROVIDER_ID, 'hy4.1-flash')
      assert.ok(
        foundAfterSync,
        'WorkBuddy models must remain registered after syncExtensionSources([])'
      )

      const classified = classifyProviderError({ message: 'The requested model is unavailable.' })
      assert.equal(classified?.kind, 'configuration')

      // Simulate disabled OAuth credential propagation through DesktopBrokerModelAccess -> requireAvailableModel:
      const disabledModelAccess = await createDesktopBrokerModelAccess({
        agentDir,
        cacheDbPath: ':memory:',
        requestCredentials: () => ({
          credentials: [],
          disabledProviders: [
            {
              provider: WORKBUDDY_CN_PROVIDER_ID,
              cause: 'WorkBuddy 登录会话已失效 (code 12153)，请重新登录。'
            }
          ]
        }),
        requestRefresh: (params) => broker.refresh(params)
      })
      try {
        const disabledStatus = disabledModelAccess
          .status()
          .find((entry) => entry.provider === WORKBUDDY_CN_PROVIDER_ID)
        assert.equal(disabledStatus?.status, 'unauthenticated')
        assert.equal(
          disabledStatus?.disabledCause,
          'WorkBuddy 登录会话已失效 (code 12153)，请重新登录。'
        )
        await assert.rejects(
          () =>
            requireAvailableModel(disabledModelAccess, {
              provider: WORKBUDDY_CN_PROVIDER_ID,
              id: 'hy4.1-flash'
            }),
          (error: unknown) => {
            assert.equal((error as { code?: string }).code, 'MODEL_UNAUTHENTICATED')
            assert.match(
              (error as { message?: string }).message ?? String(error),
              /WorkBuddy 登录会话已失效 \(code 12153\)/
            )
            return true
          }
        )
        const authClassified = classifyProviderError({
          message:
            '[PHI_KERNEL:MODEL_UNAUTHENTICATED] WorkBuddy 登录会话已失效 (code 12153)，请重新登录。'
        })
        assert.equal(authClassified?.kind, 'authentication')

        // Verify adapter.refreshToken maps WorkBuddyRefreshError -> OMP OAuthError with exact definitive verdict:
        const { isDefinitiveOAuthFailure } = await import('@oh-my-pi/pi-ai/error')
        const { createWorkBuddyAdapter } =
          await import('../src/main/agent/engine/providers/adapters/workbuddy')
        const transientAdapter = createWorkBuddyAdapter('cn', {
          agentDir,
          fetchImpl: (async () =>
            new Response('<html><title>401 Authorization Required</title>APISIX</html>', {
              status: 401,
              headers: { 'content-type': 'text/html' }
            })) as typeof fetch
        })
        await assert.rejects(
          () =>
            transientAdapter.refreshToken({
              access: 'tok',
              refresh: 'ref',
              expires: 0,
              accountId: 'u1',
              enterpriseUrl: 'www.codebuddy.cn'
            }),
          (error: unknown) => {
            assert.equal(isDefinitiveOAuthFailure(error), false)
            return true
          }
        )
        const deadAdapter = createWorkBuddyAdapter('cn', {
          agentDir,
          fetchImpl: (async () =>
            new Response(JSON.stringify({ code: 12153, msg: 'Offline user session not found' }), {
              status: 401,
              headers: { 'content-type': 'application/json' }
            })) as typeof fetch
        })
        await assert.rejects(
          () =>
            deadAdapter.refreshToken({
              access: 'tok',
              refresh: 'ref',
              expires: 0,
              accountId: 'u1',
              enterpriseUrl: 'www.codebuddy.cn'
            }),
          (error: unknown) => {
            assert.equal(isDefinitiveOAuthFailure(error), true)
            return true
          }
        )
      } finally {
        disabledModelAccess.close()
      }
    } finally {
      modelAccess.close()
      contexts.delete(agentDir)
      globalThis.fetch = originalFetch
    }

    console.log(`phi-wb:${scenario}:ok`)
    return
  }

  throw new Error(`Unknown scenario: ${scenario}`)
}

if (childScenario) {
  await executeChildScenario(childScenario)
} else {
  test('production modelRuntimeSnapshot exposes WorkBuddy CN & Global with OAuth, passes Broker schema, and preserves provider on logout', async () => {
    await runBunScenario('snapshot-broker-logout')
  })

  test('WorkBuddy streamSimple injects required headers, normalizes payload, and streams assistant output end-to-end', async () => {
    await runBunScenario('stream-simple-e2e')
  })

  test('production modelRuntimeSnapshot fetches WorkBuddy credits with TTL cache, refresh override, and logout invalidation', async () => {
    await runBunScenario('usage-snapshot-e2e')
  })

  test('local kernel DesktopBrokerModelAccess registers WorkBuddy, discovers live models, and passes requireAvailableModel', async () => {
    await runBunScenario('desktop-broker-kernel-e2e')
  })
}

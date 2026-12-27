import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { McpFeaturedConnectorDetails } from '../src/renderer/src/features/mcp/components/McpFeaturedConnectorDetails'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

import {
  createPhiOAuthCallbackResponse,
  languageFromAcceptLanguage,
  renderPhiOAuthCallbackHtml,
  resolvePhiOAuthCallbackOptions
} from '../src/main/agent/oauth-callback-page'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'

test('keeps the @oh-my-pi/pi-ai patch that exposes setOAuthCallbackRenderer on OAuthCallbackFlow', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
    patchedDependencies?: Record<string, string>
    dependencies: Record<string, string>
  }
  const version = pkg.dependencies['@oh-my-pi/pi-coding-agent']
  assert.ok(pkg.patchedDependencies?.[`@oh-my-pi/pi-ai@${version}`])

  const callbackServerSource = readFileSync(
    'node_modules/@oh-my-pi/pi-ai/src/registry/oauth/callback-server.ts',
    'utf8'
  )
  assert.match(callbackServerSource, /getOAuthCallbackRenderer\(\)/)
})

test('renders Phi-branded bilingual HTML for success, canceled, and error states without leaking omp branding', () => {
  const zhSuccess = renderPhiOAuthCallbackHtml(
    { ok: true, code: 'abc', state: 'xyz' },
    { language: 'zh-CN', palette: 'minimal', mode: 'light' }
  )
  assert.match(zhSuccess, /<html lang="zh-CN" data-phi-oauth-state="success"/)
  assert.match(zhSuccess, />Phi<\/span>/)
  assert.match(zhSuccess, /登录授权成功/)
  assert.match(zhSuccess, /已连接/)
  assert.doesNotMatch(zhSuccess, /wordmark">omp</i)

  const enCanceled = renderPhiOAuthCallbackHtml(
    { ok: false, canceled: true, error: 'Sign-in canceled. You can close this window.' },
    { language: 'en', palette: 'asana', mode: 'dark' }
  )
  assert.match(
    enCanceled,
    /<html lang="en" data-phi-oauth-state="canceled" data-phi-palette="asana" data-phi-theme-mode="dark"/
  )
  assert.match(enCanceled, /Sign-in canceled/)
  assert.match(enCanceled, /no credentials were saved/)

  const xssPayload = '<img src=x onerror="alert(1)"> & "bad"'
  const zhError = renderPhiOAuthCallbackHtml(
    { ok: false, error: `Authorization failed: ${xssPayload}` },
    { language: 'zh-CN' }
  )
  assert.match(zhError, /登录授权未完成/)
  assert.match(
    zhError,
    /授权服务返回错误：&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; &amp; &quot;bad&quot;/
  )
  assert.doesNotMatch(zhError, /<img src=x/)
})

test('resolves language from saved settings.json first, falling back to Accept-Language quality weights', () => {
  assert.equal(languageFromAcceptLanguage('en-US,en;q=0.9,zh-CN;q=0.8'), 'en')
  assert.equal(languageFromAcceptLanguage('en;q=0.5, zh-Hans-CN;q=0.9'), 'zh-CN')
  assert.equal(languageFromAcceptLanguage(''), undefined)

  const dir = mkdtempSync(join(tmpdir(), 'phi-oauth-page-test-'))
  try {
    const zhReq = new Request('http://127.0.0.1:4321/callback', {
      headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' }
    })
    const enReq = new Request('http://127.0.0.1:4321/callback', {
      headers: { 'Accept-Language': 'en-US,en;q=0.9' }
    })

    // No settings.json yet -> honors browser Accept-Language
    assert.equal(resolvePhiOAuthCallbackOptions(zhReq, dir).language, 'zh-CN')
    assert.equal(resolvePhiOAuthCallbackOptions(enReq, dir).language, 'en')

    // Saved manual uiLanguage in settings.json wins over browser Accept-Language
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({ uiLanguage: 'zh-CN', themePalette: 'your-name', themeMode: 'dark' }),
      'utf8'
    )
    const resolved = resolvePhiOAuthCallbackOptions(enReq, dir)
    assert.equal(resolved.language, 'zh-CN')
    assert.equal(resolved.palette, 'your-name')
    assert.equal(resolved.mode, 'dark')

    const okRes = createPhiOAuthCallbackResponse({ ok: true }, enReq, dir)
    assert.equal(okRes.status, 200)
    assert.equal(okRes.headers.get('cache-control'), 'no-store, no-cache, must-revalidate')
    assert.match(okRes.headers.get('content-security-policy') ?? '', /script-src 'sha256-/)

    const errRes = createPhiOAuthCallbackResponse(
      { ok: false, error: 'Missing authorization code' },
      enReq,
      dir
    )
    assert.equal(errRes.status, 500)
    assert.equal(
      errRes.headers.get('content-security-policy'),
      "default-src 'none'; style-src 'unsafe-inline'"
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('production runtime-context wires OAuthCallbackFlow and MCPOAuthFlow loopback responses by default', () => {
  const bun = resolveBunExecutable() ?? 'bun'
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-oauth-e2e-'))
  try {
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({ uiLanguage: 'zh-CN', themePalette: 'minimal', themeMode: 'light' }),
      'utf8'
    )
    const script = `
      import assert from 'node:assert/strict'
      import { getContext } from './src/main/agent/engine/in-process/runtime-context.ts'
      import { OAuthCallbackFlow } from './node_modules/@oh-my-pi/pi-ai/src/registry/oauth/callback-server.ts'
      import { MCPOAuthFlow } from './node_modules/@oh-my-pi/pi-coding-agent/src/mcp/oauth-flow.ts'

      // Capture the live Bun.serve fetch handler only as a fallback when running inside
      // an OS sandbox that blocks loopback TCP listen() or connect().
      const activeHandlers = new Map()
      let nextSandboxPort = 45000
      const origServe = Bun.serve.bind(Bun)
      Bun.serve = (options) => {
        let server
        try {
          server = origServe(options)
        } catch (err) {
          if (err && typeof err === 'object' && err.syscall === 'listen') {
            const port = Number(options.port) > 0 ? Number(options.port) : ++nextSandboxPort
            server = {
              port,
              hostname: options.hostname || '127.0.0.1',
              stop() {
                activeHandlers.delete(port)
              },
              unref() {}
            }
          } else {
            throw err
          }
        }
        if (typeof server.port === 'number' && typeof options.fetch === 'function') {
          activeHandlers.set(server.port, { server, fetch: options.fetch })
        }
        return server
      }

      async function requestCallback(url) {
        try {
          return await fetch(url)
        } catch (err) {
          const parsed = new URL(url)
          const entry = activeHandlers.get(Number(parsed.port))
          if (!entry) throw err
          return await entry.fetch.call(entry.server, new Request(url))
        }
      }

      await getContext(process.env.TEST_PHI_AGENT_DIR)

      class TestModelFlow extends OAuthCallbackFlow {
        constructor(ctrl) {
          super(ctrl, { preferredPort: 0, timeoutMs: 5_000 })
        }
        async generateAuthUrl(state, redirectUri) {
          return { url: \`https://idp.example.test/authorize?redirect_uri=\${encodeURIComponent(redirectUri)}&state=\${state}\` }
        }
        async exchangeToken(code) {
          return { access: \`tok-\${code}\`, refresh: 'ref', expires: Date.now() + 60_000 }
        }
      }

      // 1. Model OAuth surface via production default wiring
      let modelErrorChecked = false
      let modelOkHtml = ''
      let modelCallbackDone = Promise.resolve()
      const modelFlow = new TestModelFlow({
        onAuth: ({ url }) => {
          const parsed = new URL(url)
          const redirect = parsed.searchParams.get('redirect_uri') ?? ''
          const st = parsed.searchParams.get('state') ?? ''
          modelCallbackDone = (async () => {
            const badRes = await requestCallback(\`\${redirect}?error=invalid_scope&error_description=bad%20%3Ctag%3E\`)
            const badHtml = await badRes.text()
            assert.equal(badRes.status, 500)
            assert.match(badHtml, /登录授权未完成/)
            assert.match(badHtml, /bad &lt;tag&gt;/)
            modelErrorChecked = true

            const okRes = await requestCallback(\`\${redirect}?code=model-ok&state=\${encodeURIComponent(st)}\`)
            modelOkHtml = await okRes.text()
            assert.equal(okRes.status, 200)
          })()
        }
      })
      const creds = await modelFlow.login()
      await modelCallbackDone
      assert.equal(creds.access, 'tok-model-ok')
      assert.equal(modelErrorChecked, true)
      assert.match(modelOkHtml, /登录授权成功/)
      assert.match(modelOkHtml, />Phi<\\/span>/)
      assert.doesNotMatch(modelOkHtml, /wordmark">omp</i)

      // 2. MCP OAuth surface (MCPOAuthFlow subclass) via production default wiring
      let mcpCallbackStatus = 0
      let mcpCallbackHtml = ''
      let mcpCallbackDone = Promise.resolve()
      const mcpFlow = new MCPOAuthFlow(
        {
          authorizationUrl: 'https://mcp-auth.example.test/authorize',
          tokenUrl: 'https://mcp-auth.example.test/token',
          clientId: 'phi-mcp-client'
        },
        {
          onAuth: ({ url }) => {
            const parsed = new URL(url)
            const redirect = parsed.searchParams.get('redirect_uri') ?? ''
            const st = parsed.searchParams.get('state') ?? ''
            mcpCallbackDone = (async () => {
              const res = await requestCallback(\`\${redirect}?error=access_denied&state=\${encodeURIComponent(st)}\`)
              mcpCallbackStatus = res.status
              mcpCallbackHtml = await res.text()
            })()
          }
        }
      )
      await assert.rejects(() => mcpFlow.login(), /access_denied|Authorization failed/)
      await mcpCallbackDone
      assert.equal(mcpCallbackStatus, 200)
      assert.match(mcpCallbackHtml, /已取消登录授权/)
      assert.doesNotMatch(mcpCallbackHtml, /wordmark">omp</i)

      // 3. loginModelRuntime enforces unified timeout even if a pre-auth prompt or browser flow stalls
      const { setWorkerOutbound } = await import('./src/main/agent/engine/in-process/ipc.ts')
      const { pendingAuthPrompts } = await import('./src/main/agent/engine/in-process/state.ts')
      setWorkerOutbound({
        event: () => undefined,
        response: () => undefined,
        hostRequest: () => undefined
      })
      const {
        loginModelRuntime,
        MODEL_OAUTH_TIMEOUT_MS,
        MODEL_DEVICE_CODE_TIMEOUT_MS
      } = await import('./src/main/agent/engine/in-process/runtime-context.ts')
      const { registerOAuthProvider, unregisterOAuthProvider } = await import('./node_modules/@oh-my-pi/pi-ai/src/index.ts')
      assert.equal(MODEL_OAUTH_TIMEOUT_MS, 120_000)
      assert.equal(MODEL_DEVICE_CODE_TIMEOUT_MS, 300_000)

      registerOAuthProvider({
        id: 'stalled-test-provider',
        name: 'Stalled Test Provider',
        async login(callbacks) {
          await callbacks.onPrompt({ message: 'Confirm risk?' })
          return 'never'
        }
      })
      try {
        await assert.rejects(
          () =>
            loginModelRuntime({
              providerId: 'stalled-test-provider',
              type: 'oauth',
              attemptId: 'stalled-attempt-1',
              agentDir: process.env.TEST_PHI_AGENT_DIR,
              timeoutMs: 80
            }),
          /Authorization timed out/
        )
        assert.equal(pendingAuthPrompts.size, 0)
      } finally {
        unregisterOAuthProvider('stalled-test-provider')
      }

      console.log('E2E_OAUTH_CALLBACK_OK')
    `
    const output = execFileSync(bun, ['--eval', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        TEST_PHI_AGENT_DIR: agentDir
      }
    })
    assert.match(output, /E2E_OAUTH_CALLBACK_OK/)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('McpDetailPanel wires authorizing and onCancelAuthorize into McpFeaturedConnectorDetails with bilingual countdown', () => {
  const detailPanelSource = readFileSync(
    'src/renderer/src/features/mcp/components/McpDetailPanel.tsx',
    'utf8'
  )
  assert.match(detailPanelSource, /authorizing=\{authorizingId === connector\.id\}/)
  assert.match(detailPanelSource, /onCancelAuthorize=\{\(\) => cancelAuthorize\(connector\.id\)\}/)
  assert.match(detailPanelSource, /cancelFeaturedMcpAuth/)

  const connector = {
    id: 'notion',
    name: 'Notion',
    publisher: 'Notion Labs',
    category: 'productivity' as const,
    description: 'Notion workspace connector',
    signIn: '需要登录' as const,
    transport: 'http' as const,
    url: 'https://mcp.notion.com/mcp',
    oauthAuthorizationOrigin: 'https://api.notion.com',
    added: true
  }

  try {
    setUiLanguage('zh-CN')
    const zhHtml = renderToStaticMarkup(
      createElement(McpFeaturedConnectorDetails, {
        connector,
        authStatus: 'unauthenticated',
        busy: false,
        authorizing: true,
        toolNames: null,
        toolsLoading: false,
        toolsError: null,
        onAdd: () => undefined,
        onAuthorize: () => undefined,
        onCancelAuthorize: () => undefined,
        onApiKey: () => undefined,
        onRetry: () => undefined
      })
    )
    assert.match(zhHtml, />取消授权<\/button>/)
    assert.match(zhHtml, /正在等待浏览器完成授权（剩余 2:00）/)

    setUiLanguage('en')
    const enHtml = renderToStaticMarkup(
      createElement(McpFeaturedConnectorDetails, {
        connector,
        authStatus: 'unauthenticated',
        busy: false,
        authorizing: true,
        toolNames: null,
        toolsLoading: false,
        toolsError: null,
        onAdd: () => undefined,
        onAuthorize: () => undefined,
        onCancelAuthorize: () => undefined,
        onApiKey: () => undefined,
        onRetry: () => undefined
      })
    )
    assert.match(enHtml, />Cancel authorization<\/button>/)
    assert.match(enHtml, /Waiting for authorization in your browser \(2:00 remaining\)/)
  } finally {
    setUiLanguage('en')
  }
})

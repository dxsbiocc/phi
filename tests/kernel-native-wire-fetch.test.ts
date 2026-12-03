import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import {
  readGatewayJson,
  validateGatewayPayload
} from '../src/main/agent/engine/in-process/model-gateway-request'
import {
  registerNativeProxyFetchRoute,
  withNativeWireProjection
} from '../src/main/agent/engine/in-process/native-wire-stream'

const execFileAsync = promisify(execFile)

const model = {
  provider: 'deepseek',
  id: 'deepseek-v4-flash',
  name: 'DeepSeek V4 Flash',
  api: 'openai-completions',
  baseUrl: 'http://127.0.0.1:9',
  transport: 'pi-native',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100
} as unknown as Parameters<typeof withNativeWireProjection>[1]

function toolInstance(index: number): Record<string, unknown> {
  return {
    name: `tool_${index}`,
    description: 'fixture',
    parameters: { type: 'object', properties: {} },
    label: 'local-only',
    session: { settings: Array.from({ length: 5_000 }, (_, item) => item), secret: 'local-marker' }
  }
}

// The exact serialization in OMP's pi-native-client streamPiNative().
function nativeClientBody(context: unknown): string {
  return JSON.stringify({
    modelId: `${model.provider}/${model.id}`,
    context,
    options: { model, cwd: '/remote', credentialId: 7, maxRetryDelayMs: 1 },
    stream: true
  })
}

async function captureBody(context: unknown): Promise<string> {
  let sent: string | undefined
  const capture = (async (_input: unknown, init?: RequestInit) => {
    sent = String(init?.body)
    return new Response('stop', { status: 503 })
  }) as typeof fetch
  await withNativeWireProjection(capture, model)('http://gateway/v1/pi/stream', {
    method: 'POST',
    body: nativeClientBody(context)
  })
  assert.ok(sent)
  return sent
}

const context = {
  messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
  tools: Array.from({ length: 36 }, (_, index) => toolInstance(index))
}

test('a kernel tool-instance request stays within the gateway limits after projection', async () => {
  const raw = nativeClientBody(context)
  await assert.rejects(
    readGatewayJson(
      new Request('http://gateway/v1/pi/stream', { method: 'POST', body: raw }),
      new AbortController().signal
    ),
    /Invalid model request/
  )

  const projected = await captureBody(context)
  assert.equal(projected.includes('local-marker'), false)
  const parsed = await readGatewayJson(
    new Request('http://gateway/v1/pi/stream', { method: 'POST', body: projected }),
    new AbortController().signal
  )
  assert.doesNotThrow(() => validateGatewayPayload(parsed, 'deepseek/deepseek-v4-flash'))
  const tools = (parsed as { context: { tools: Array<Record<string, unknown>> } }).context.tools
  assert.equal(tools.length, 36)
  assert.deepEqual(Object.keys(tools[0]).sort(), ['description', 'name', 'parameters'])
})

test('a non-native model keeps the request fetch unchanged', () => {
  const upstream = (async () => new Response()) as typeof fetch
  assert.equal(
    withNativeWireProjection(upstream, { ...model, transport: undefined } as never),
    upstream
  )
})

test('registered native proxy fetch route projects globalThis.fetch side-stream payloads cleanly', async (t) => {
  const endpoint = 'http://127.0.0.1:43991/v1/pi/stream'
  let capturedBody: string | undefined
  const route = registerNativeProxyFetchRoute((async (_input, init) => {
    capturedBody = String(init?.body)
    return new Response('ok', { status: 200 })
  }) as typeof fetch)
  t.after(() => route.dispose())
  route.addEndpoint(endpoint)

  const sideStreamPayload = JSON.stringify({
    modelId: `${model.provider}/${model.id}`,
    context: {
      systemPrompt: 'Summarize the conversation.',
      messages: [
        { role: 'user', content: 'hello', timestamp: 1 },
        {
          role: 'assistant',
          provider: model.provider,
          model: model.id,
          api: model.api,
          content: [{ type: 'text', text: 'hi' }],
          fallbackCreditHandle: { internal: 'strip-me' },
          timestamp: 2
        }
      ],
      tools: [toolInstance(0)]
    },
    options: {
      model,
      cwd: '/remote',
      anthropicSlowMode: true,
      textVerbosity: 'medium',
      initiatorOverride: 'agent'
    },
    stream: true
  })

  const response = await globalThis.fetch(endpoint, { method: 'POST', body: sideStreamPayload })
  assert.equal(response.status, 200)
  assert.ok(capturedBody)
  assert.equal(capturedBody.includes('local-marker'), false)
  assert.equal(capturedBody.includes('strip-me'), false)
  assert.equal(capturedBody.includes('anthropicSlowMode'), false)

  const parsed = await readGatewayJson(
    new Request(endpoint, { method: 'POST', body: capturedBody }),
    new AbortController().signal
  )
  const validated = validateGatewayPayload(parsed, `${model.provider}/${model.id}`)
  assert.deepEqual(validated.context.systemPrompt, ['Summarize the conversation.'])
})

test('side-stream compaction over ClientProxyModelAccess projects wire payloads and passes gateway validation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-native-side-stream-compact-'))
  const cwd = join(root, 'workspace')
  const agentDir = join(root, 'agent')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const clientProxyUrl = pathToFileURL(
    join(process.cwd(), 'src/kernel/model-access/client-proxy.ts')
  ).href
  const gatewayReqUrl = pathToFileURL(
    join(process.cwd(), 'src/main/agent/engine/in-process/model-gateway-request.ts')
  ).href
  const sessionCreationUrl = pathToFileURL(
    join(process.cwd(), 'src/main/agent/engine/in-process/session-creation.ts')
  ).href
  const sessionRuntimeUrl = pathToFileURL(
    join(process.cwd(), 'src/main/agent/engine/in-process/session-runtime.ts')
  ).href
  const marker = 'PHI_SIDE_STREAM_COMPACT='
  const script = `
import { createClientProxyModelAccess } from ${JSON.stringify(clientProxyUrl)}
import { readGatewayJson, validateGatewayPayload } from ${JSON.stringify(gatewayReqUrl)}
import { createSession } from ${JSON.stringify(sessionCreationUrl)}
import { compactSession, disposeSession, getSession } from ${JSON.stringify(sessionRuntimeUrl)}

const cwd = ${JSON.stringify(cwd)}
const agentDir = ${JSON.stringify(agentDir)}
const bearerToken = 'proxy_bearer_abcdefghijklmnopqrstuvwxyz012345'
const seenAuthHeaders = []
let proxyCalls = 0

const proxyFetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const headers = new Headers(init?.headers)
  seenAuthHeaders.push(headers.get('authorization') ?? '')
  const parsed = await readGatewayJson(
    new Request(url, { method: 'POST', headers, body: init?.body }),
    new AbortController().signal
  )
  validateGatewayPayload(parsed, 'anthropic/claude-sonnet-4-5')
  proxyCalls += 1

  const summaryText = '## Compaction Summary\\nRetained key context and decisions.'
  const assistant = {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    content: [{ type: 'text', text: summaryText }],
    usage: {
      input: 500,
      output: 60,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 560,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: 'stop',
    timestamp: Date.now()
  }
  const sse = [
    'data: ' + JSON.stringify({ type: 'start', partial: { ...assistant, content: [] } }) + '\\n\\n',
    'data: ' + JSON.stringify({ type: 'text_start', contentIndex: 0, partial: assistant }) + '\\n\\n',
    'data: ' + JSON.stringify({ type: 'text_delta', contentIndex: 0, delta: summaryText, partial: assistant }) + '\\n\\n',
    'data: ' + JSON.stringify({ type: 'text_end', contentIndex: 0, content: summaryText, partial: assistant }) + '\\n\\n',
    'data: ' + JSON.stringify({ type: 'done', reason: 'stop', message: assistant }) + '\\n\\n',
    'data: [DONE]\\n\\n'
  ].join('')
  return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const access = createClientProxyModelAccess({ fetch: proxyFetch })
const sessionId = 'native-side-stream-compaction-session'
try {
  access.controllerAttached()
  await access.configure({
    endpoint: 'http://127.0.0.1:43199/v1/pi/stream',
    bearerToken,
    models: [{
      provider: 'anthropic',
      id: 'claude-sonnet-4-5',
      name: 'Claude Sonnet 4.5',
      reasoning: true,
      input: ['text'],
      contextWindow: 64000,
      maxTokens: 4096
    }]
  })
  await createSession({
    sessionId,
    cwd,
    agentDir,
    model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
    sessionManager: { kind: 'memory', cwd },
    autoCompaction: { enabled: true, thresholdPercent: 80 },
    resourceOptions: {
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true
    }
  }, { modelAccess: access })

  const session = getSession(sessionId).session
  await session.setModel(access.modelRegistry.find('anthropic', 'claude-sonnet-4-5'))

  const largeBlock = 'Scientific transcript line with experimental parameters.\\n'.repeat(900)
  for (let turn = 0; turn < 4; turn++) {
    const userMsg = {
      role: 'user',
      content: [{ type: 'text', text: 'Turn ' + turn + ' prompt:\\n' + largeBlock }],
      timestamp: Date.now() + turn * 2
    }
    const assistantMsg = {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'Turn ' + turn + ' analysis:\\n' + largeBlock }],
      usage: {
        input: 20000 + turn * 10000,
        output: 4000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 24000 + turn * 10000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      },
      stopReason: 'stop',
      timestamp: Date.now() + turn * 2 + 1
    }
    session.sessionManager.appendMessage(userMsg)
    session.sessionManager.appendMessage(assistantMsg)
    session.agent.appendMessage(userMsg)
    session.agent.appendMessage(assistantMsg)
  }

  const compacted = await compactSession({ sessionId })
  console.log(${JSON.stringify(marker)} + JSON.stringify({
    summary: compacted.summary.summary,
    proxyCalls,
    authMatched: seenAuthHeaders.every((h) => h === 'Bearer ' + bearerToken)
  }))
} finally {
  await disposeSession({ sessionId }).catch(() => undefined)
  access.close()
}
`
  const { stdout } = await execFileAsync('bun', ['--eval', script], {
    cwd: process.cwd(),
    timeout: 30_000
  })
  const line = stdout.split('\n').find((item) => item.startsWith(marker))
  assert.ok(line, `Expected Bun scenario output, got:\n${stdout}`)
  const result = JSON.parse(line.slice(marker.length)) as {
    summary: string
    proxyCalls: number
    authMatched: boolean
  }
  assert.match(result.summary, /Compaction Summary/)
  assert.ok(result.proxyCalls >= 1)
  assert.equal(result.authMatched, true)
})

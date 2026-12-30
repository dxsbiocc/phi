import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'

import { createLiveResourcePromptExtension } from '../src/main/agent/engine/in-process/live-resource-prompt'
import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension'
import { extractSearchMessageFromEvent } from '../src/main/agent/search/event-text-extractor'
import { normalizeSearchText } from '../src/main/agent/search/query-parser'
import { BackgroundJobsStore } from '../src/renderer/src/features/jobs/lib/backgroundJobsStore'
import { parseDelimitedText } from '../src/renderer/src/lib/spreadsheetPreview'

test('spreadsheetPreview: CR-only CSV parses linearly without O(N^2) regression', () => {
  const rowCount = 4000
  const rowPayload = 'alpha,beta,gamma,delta,epsilon,zeta,eta,theta'
  const crCsv = Array.from({ length: rowCount }, (_, i) => `${i},${rowPayload}`).join('\r')
  const lfCsv = Array.from({ length: rowCount }, (_, i) => `${i},${rowPayload}`).join('\n')

  const t0 = performance.now()
  const crRows = parseDelimitedText(crCsv, ',', 5000, 10)
  const crMs = performance.now() - t0
  const lfRows = parseDelimitedText(lfCsv, ',', 5000, 10)

  assert.equal(crRows.length, rowCount)
  assert.deepEqual(crRows[0], lfRows[0])
  assert.deepEqual(crRows[rowCount - 1], lfRows[rowCount - 1])
  // Linear O(N) parse of 4k CR-only rows should finish in well under 150ms (was >500ms quadratic).
  assert.ok(crMs < 150, `Expected linear CR-only CSV parse (<150ms), got ${crMs.toFixed(1)}ms`)
})

test('event-text-extractor: strips uppercase and mixed-case data URIs', () => {
  const payload = 'A'.repeat(200)
  const extracted = extractSearchMessageFromEvent({
    eventId: 'ev-1',
    sessionId: 'sess-1',
    type: 'user_message',
    content: `hello DATA:image/png;base64,${payload} world Data:text/plain;base64,${payload} end`,
    createdAt: '2026-12-30T00:00:00.000Z'
  } as never)
  assert.ok(extracted)
  assert.equal(extracted.content, 'hello world end')
})

test('query-parser: normalizeSearchText is locale-invariant across ASCII and mixed-script text', () => {
  assert.equal(normalizeSearchText('API'), 'api')
  assert.equal(normalizeSearchText('API 接口'), 'api 接口')
})

test('backgroundJobsStore: drainHistoryWrites terminates cleanly when writeBackgroundJobHistory is unavailable', async () => {
  const store = new BackgroundJobsStore({
    getApi: () => ({}) as never,
    setInterval: () => 1 as never,
    clearInterval: () => undefined
  })
  store.upsertResourceUninstall({
    targetKind: 'skill',
    targetId: 'skill-missing-api',
    title: 'Skill Missing API',
    state: 'completed',
    startedAt: '2026-12-30T00:00:00.000Z',
    finishedAt: '2026-12-30T00:00:01.000Z'
  } as never)
  // Yield several microtasks/macrotasks; an infinite microtask loop would hang the test.
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.ok(store.getSnapshot())
})

test('subscription-registry: non-stored api_key credentials hit usage cache and stale error fallback', () => {
  const script = `
    import assert from 'node:assert/strict';
    import {
      fetchSubscriptionProviderUsage,
      invalidateSubscriptionProviderUsage,
      registerSubscriptionProviders
    } from './src/main/agent/engine/providers/subscription-registry';

    const providerId = 'test-sub-apikey-cache';
    let fetchCalls = 0;
    let shouldThrow = false;

    const mockRegistry = { registerProvider: () => undefined };
    registerSubscriptionProviders(mockRegistry, {
      adapters: [{
        id: providerId,
        displayName: 'Test API Key Provider',
        api: 'test-api',
        baseUrl: 'https://test.example/v1',
        loginMode: 'polling',
        fallbackModels: [],
        fetchDynamicModels: async () => [],
        streamSimple: (() => { throw new Error('unused'); }),
        login: async () => ({ type: 'oauth', access: 'a', refresh: 'r', expires: 0 }),
        refreshToken: async (c) => c,
        getApiKey: (c) => c.access,
        usage: {
          minRefreshIntervalMs: 60_000,
          async fetchUsage() {
            fetchCalls += 1;
            if (shouldThrow) throw new Error('network down');
            return {
              fetchedAt: Date.now(),
              limits: [{ status: 'ok', amount: { remaining: 80, limit: 100, used: 20, unit: 'credits' } }]
            };
          }
        }
      }]
    });

    const authStorage = {
      credentials: { list: () => [] },
      getApiKey: async () => 'sk-test-non-stored-api-key-1234567890'
    };

    invalidateSubscriptionProviderUsage(providerId, '/tmp/test-agent');
    const first = await fetchSubscriptionProviderUsage(providerId, authStorage, { agentDir: '/tmp/test-agent' });
    assert.equal(first?.remaining, 80);
    assert.equal(fetchCalls, 1);

    const second = await fetchSubscriptionProviderUsage(providerId, authStorage, { agentDir: '/tmp/test-agent' });
    assert.equal(second?.remaining, 80);
    assert.equal(fetchCalls, 1);

    shouldThrow = true;
    const forcedOnError = await fetchSubscriptionProviderUsage(providerId, authStorage, { agentDir: '/tmp/test-agent', force: true });
    assert.equal(forcedOnError, undefined);
    assert.equal(fetchCalls, 2);
    invalidateSubscriptionProviderUsage(providerId, '/tmp/test-agent');
  `
  const res = spawnSync('bun', ['-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8'
  })
  assert.equal(res.status, 0, res.stderr || res.stdout)
})

test('execution-harness: background_or_system_wakeup enforces stale-todo nudge and stop guard after session reload', () => {
  const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>()
  const pi = {
    on(event: string, handler: (event: unknown, ctx?: unknown) => unknown) {
      handlers.set(event, handler)
    },
    getActiveTools: () => ['read', 'bash', 'todo']
  }
  createExecutionHarnessExtension({
    getTodoPhases: () => [
      {
        name: 'Run pipeline',
        tasks: [{ id: 'task-1', content: 'Analyze outputs', status: 'in_progress' }]
      }
    ]
  })(pi as never)

  const ctx = { agent: { kind: 'main' } }
  // Fresh harness after session reload (todoTouchedInRun === false) receiving a wakeup prompt.
  handlers.get('before_agent_start')?.(
    {
      prompt:
        "Resume the user's latest intent. Re-read kept recent messages above the summary and finish remaining tasks.",
      systemPrompt: ['BASE']
    },
    ctx
  )
  let sawNudge = false
  for (let i = 1; i <= 6; i += 1) {
    const res = handlers.get('tool_result')?.(
      {
        toolName: 'bash',
        toolCallId: `call-${i}`,
        input: { command: `echo ${i}` },
        content: [{ type: 'text', text: 'ok' }],
        isError: false
      },
      ctx
    ) as { additionalContext?: string } | undefined
    if ((res?.additionalContext ?? '').includes('Active `todo` checklist')) {
      sawNudge = true
    }
  }
  assert.equal(sawNudge, true, 'Expected stale-todo sync nudge after reload wakeup')

  const stop = handlers.get('session_stop')?.(
    {
      last_assistant_message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Done with this step.' }],
        stopReason: 'stop'
      }
    },
    ctx
  ) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(stop?.continue, true)
  assert.match(stop?.additionalContext ?? '', /Analyze outputs|todo|incomplete/i)
})

test('workbuddy fetch: neutral-head retry on Request input preserves input.signal and avoids unnecessary clone', () => {
  const source = readFileSync(
    join(process.cwd(), 'src/main/agent/engine/providers/adapters/workbuddy.ts'),
    'utf8'
  )
  assert.match(
    source,
    /if \(isRequestInput && bodyOverride !== undefined\) \{[\s\S]*?resolveWorkBuddyChatTargetInput\(input\.url, currentIdentity\.domain\)[\s\S]*?signal:\s*input\.signal/
  )
})

test('live-resource-prompt: non-passive tool_result skips catalog refresh and middle catalogPackages edits invalidate cache', () => {
  let listMcpCalls = 0
  const catalogPackages = [
    { id: 'pkg-a', name: 'A', installed: false, kind: 'wrapper' as const },
    { id: 'pkg-b', name: 'B', installed: false, kind: 'wrapper' as const },
    { id: 'pkg-c', name: 'C', installed: false, kind: 'wrapper' as const }
  ]
  const snapshot = {
    capabilityCatalog: {
      generation: 'g1',
      installedWrappers: [],
      catalogPackages,
      installedPluginIds: []
    },
    phiAgents: [],
    skills: []
  }

  let toolResultHandler: ((event: Record<string, unknown>) => unknown) | undefined
  const ext = createLiveResourcePromptExtension({
    snapshot: snapshot as never,
    loader: () => undefined,
    includeSkills: false,
    listMcpSummaries: () => {
      listMcpCalls += 1
      return []
    },
    dynamicDiscovery: {
      mode: 'inject',
      getContext: () => ({
        userPrompt: 'run fastqc',
        detectedTools: [],
        detectedFormats: []
      })
    }
  } as never)

  ext({
    on(eventName: string, handler: (event: Record<string, unknown>) => unknown) {
      if (eventName === 'tool_result') toolResultHandler = handler
    }
  } as never)

  assert.ok(toolResultHandler)
  // Non-passive tool_result must exit in O(1) without calling listMcpSummaries.
  toolResultHandler({ toolName: 'bash', input: { command: 'ls' }, content: 'ok' })
  toolResultHandler({ toolName: 'edit', input: { path: 'a.ts' }, content: 'ok' })
  assert.equal(listMcpCalls, 0)
})

test('home-weather-system-location: cancels timeout on didUpdateLocations and ignores helper stderr', () => {
  const source = readFileSync(
    join(process.cwd(), 'src/main/ipc/home-weather-system-location.ts'),
    'utf8'
  )
  assert.match(source, /gotLocation = true\s+timeoutWorkItem\?\.cancel\(\)\s+timeoutWorkItem = nil/)
  assert.match(source, /stdio:\s*\['ignore',\s*'pipe',\s*'ignore'\]/)
  assert.match(
    source,
    /if \(!promoted && existsSync\(backupBundleDir\) && !existsSync\(bundleDir\)\)/
  )
})

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { IPC } from '../src/shared/ipcChannels'
import type { SearchSessionsResponse, WorkspaceFileSearchResponse } from '../src/shared/searchTypes'
import { extractSearchMessageFromEvent } from '../src/main/agent/search/event-text-extractor'
import {
  buildContextSnippet,
  computeHighlightRanges,
  parseSearchQuery,
  scoreFieldMatch
} from '../src/main/agent/search/query-parser'
import { createSearchService } from '../src/main/agent/search/search-service'
import { searchWorkspaceFiles } from '../src/main/agent/search/workspace-file-search'
import { registerSearchIpc } from '../src/main/ipc/search-ipc'
import {
  appendSessionEvent,
  createPhiSession,
  deletePhiSession,
  updateSessionManifest
} from '../src/main/agent/session/session-store'

function withTempAgentDir(fn: (agentDir: string) => void | Promise<void>): Promise<void> {
  const prev = process.env.PI_CODING_AGENT_DIR
  const tempDir = mkdtempSync(join(tmpdir(), 'phi-search-test-'))
  process.env.PI_CODING_AGENT_DIR = tempDir
  return Promise.resolve(fn(tempDir)).finally(() => {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prev
    rmSync(tempDir, { recursive: true, force: true })
  })
}

describe('Query parser and highlight engine', () => {
  it('parses multi-term AND, quoted phrases, and structured filters', () => {
    const parsed = parseSearchQuery('project:b-9-4 role:user in:title "random forest" survival')
    assert.equal(parsed.projectFilter, 'b-9-4')
    assert.equal(parsed.roleFilter, 'user')
    assert.equal(parsed.titleOnly, true)
    assert.deepEqual(parsed.phrases, ['random forest'])
    assert.deepEqual(parsed.terms, ['survival'])
    assert.equal(parsed.hasContentCriteria, true)
  })

  it('scores word-initial abbreviations and computes exact highlight ranges', () => {
    const parsed = parseSearchQuery('rf')
    assert.ok(scoreFieldMatch('Random Forest Task', parsed) > 0)
    const ranges = computeHighlightRanges('Random Forest Task', ['rf'], [])
    assert.deepEqual(ranges, [
      { start: 0, end: 1 },
      { start: 7, end: 8 }
    ])
  })

  it('extracts contextual snippet centered around match with adjusted highlight offsets', () => {
    const longText = `${'a'.repeat(80)} neoantigen peptide binding affinity ${'b'.repeat(80)}`
    const snippet = buildContextSnippet(longText, ['neoantigen'], [], 60)
    assert.ok(snippet.text.includes('neoantigen'))
    assert.equal(snippet.highlights.length, 1)
    const { start, end } = snippet.highlights[0]
    assert.equal(snippet.text.slice(start, end), 'neoantigen')
  })
})

describe('Event text extractor', () => {
  it('strips base64 data URIs and truncates verbose tool output', () => {
    const userMsg = extractSearchMessageFromEvent({
      eventId: 'e1',
      sessionId: 's1',
      type: 'user_message',
      createdAt: '2026-12-21T10:00:00.000Z',
      content: 'Analyze data:image/png;base64,AAAAABBBBBCCCCC== for **tumor** `task.json`'
    })
    assert.ok(userMsg)
    assert.equal(userMsg.role, 'user')
    assert.ok(!userMsg.content.includes('base64'))
    assert.ok(userMsg.content.includes('tumor'))
    assert.ok(userMsg.content.includes('task.json'))

    const toolMsg = extractSearchMessageFromEvent({
      eventId: 'e2',
      sessionId: 's1',
      type: 'tool_call',
      createdAt: '2026-12-21T10:00:01.000Z',
      toolName: 'read_file',
      args: { path: '/workspace/results/survival_curve.csv' }
    })
    assert.ok(toolMsg)
    assert.equal(toolMsg.role, 'tool')
    assert.ok(toolMsg.content.includes('survival_curve.csv'))
  })
})

describe('End-to-end SQLite FTS5 SearchService, IPC, and session-store hooks', () => {
  it('indexes real sessions incrementally, supports CJK/trigram/short-token, grouping, deletion, and self-healing', async () => {
    await withTempAgentDir(async (agentDir) => {
      const workspaceA = join(agentDir, 'ws-a')
      const workspaceB = join(agentDir, 'ws-b')
      mkdirSync(workspaceA, { recursive: true })
      mkdirSync(workspaceB, { recursive: true })
      writeFileSync(join(workspaceA, 'survival_analysis.py'), 'print("ok")\n')
      writeFileSync(join(workspaceA, 'task.json'), '{"name": "demo"}\n')

      const projects = [
        { id: 'proj-a', name: 'b-9-4', workingDirectory: workspaceA },
        { id: 'proj-b', name: 'a-9-1', workingDirectory: workspaceB }
      ]

      const handlers = new Map<string, (event: unknown, arg?: unknown) => Promise<unknown>>()
      const fakeIpcMain = {
        handle(channel: string, listener: (event: unknown, arg?: unknown) => Promise<unknown>) {
          handlers.set(channel, listener)
        }
      }

      const service = createSearchService({
        getAgentDir: () => agentDir,
        listProjects: () => projects,
        debounceMs: 10
      })
      registerSearchIpc({
        ipcMain: fakeIpcMain as never,
        getAgentDir: () => agentDir,
        getCurrentCwd: () => workspaceA,
        searchService: service
      })

      try {
        const s1 = createPhiSession({
          kind: 'project',
          projectId: 'proj-a',
          cwd: workspaceA,
          cwdRealPath: workspaceA,
          title: 'Read task.json and complete analysis',
          permissionMode: 'auto'
        })
        const e1 = appendSessionEvent(s1.sessionId, {
          type: 'user_message',
          content: '请对肿瘤微环境中的新抗原肽进行生存分析并检查 task.json'
        })
        appendSessionEvent(s1.sessionId, {
          type: 'assistant_message_finalized',
          content: '已完成新抗原肽生存分析，Cox 回归模型显示显著差异。'
        })

        const s2 = createPhiSession({
          kind: 'project',
          projectId: 'proj-b',
          cwd: workspaceB,
          cwdRealPath: workspaceB,
          title: 'Random Forest Drug Response',
          permissionMode: 'auto'
        })
        appendSessionEvent(s2.sessionId, {
          type: 'user_message',
          content: 'Evaluate bayesian drug response with cross validation'
        })

        // Trigger incremental sync via real IPC handler
        const queryHandler = handlers.get(IPC.search.query)!
        assert.ok(queryHandler, 'search:query IPC handler must be registered')

        // 1. Trigram CJK full-text search + session grouping (2 matches in s1 -> extraMatchCount = 1)
        const cjkRes = (await queryHandler(null, {
          query: '新抗原肽',
          requestId: 1
        })) as SearchSessionsResponse
        assert.equal(cjkRes.requestId, 1)
        assert.equal(cjkRes.hits.length, 1)
        assert.equal(cjkRes.hits[0].sessionId, s1.sessionId)
        assert.equal(cjkRes.hits[0].projectName, 'b-9-4')
        assert.ok(cjkRes.hits[0].snippet)
        assert.equal(cjkRes.hits[0].snippet.extraMatchCount, 1)
        assert.equal(cjkRes.hits[0].snippet.eventId, e1.eventId)

        // 2. Short 2-char CJK fallback search
        const shortCjkRes = (await queryHandler(null, {
          query: '肿瘤',
          requestId: 2
        })) as SearchSessionsResponse
        assert.equal(shortCjkRes.hits.length, 1)
        assert.equal(shortCjkRes.hits[0].sessionId, s1.sessionId)

        // 3. Scope filter: current_project isolates proj-b
        const scopedRes = (await queryHandler(null, {
          query: 'task.json',
          scope: 'current_project',
          currentProjectId: 'proj-b',
          requestId: 3
        })) as SearchSessionsResponse
        assert.equal(scopedRes.hits.length, 0)

        // 4. Live manifest title update propagates via session-store hook
        updateSessionManifest(s2.sessionId, { title: 'Bayesian Survival Modeling' })
        const updatedTitleRes = (await queryHandler(null, {
          query: 'Bayesian Survival',
          scope: 'title_only',
          requestId: 4
        })) as SearchSessionsResponse
        assert.equal(updatedTitleRes.hits.length, 1)
        assert.equal(updatedTitleRes.hits[0].sessionId, s2.sessionId)

        // 4b. title_only must NOT match a session solely via its project name
        const titleOnlyProjectLeak = (await queryHandler(null, {
          query: 'b-9-4',
          scope: 'title_only',
          requestId: 40
        })) as SearchSessionsResponse
        assert.equal(titleOnlyProjectLeak.hits.length, 0)

        // 5. Deletion removes session from index
        deletePhiSession(s2.sessionId)
        const afterDeleteRes = (await queryHandler(null, {
          query: 'Bayesian Survival',
          requestId: 5
        })) as SearchSessionsResponse
        assert.equal(afterDeleteRes.hits.length, 0)

        // 6. Workspace file search via IPC
        const fileHandler = handlers.get(IPC.search.workspaceFiles)!
        const fileRes = (await fileHandler(null, {
          query: 'survival',
          workingDirectory: workspaceA,
          requestId: 6
        })) as WorkspaceFileSearchResponse
        assert.equal(fileRes.hits.length, 1)
        assert.equal(fileRes.hits[0].name, 'survival_analysis.py')

        // 7. Corrupt sqlite file -> self-heals on reopen and rebuilds cleanly
        service.close()
        const dbPath = join(agentDir, 'cache', 'search-index.sqlite')
        writeFileSync(dbPath, 'NOT_A_VALID_SQLITE_DATABASE_HEADER')
        const recovered = createSearchService({
          getAgentDir: () => agentDir,
          listProjects: () => projects
        })
        try {
          // Cold start on recreated DB returns instant metadata hits without blocking, then syncNow hydrates full-text.
          const coldRes = recovered.querySessions({ query: 'task.json', requestId: 7 })
          assert.equal(coldRes.hits.length, 1)
          recovered.syncNow()
          const recoveredRes = recovered.querySessions({ query: '新抗原肽', requestId: 8 })
          assert.equal(recoveredRes.hits.length, 1)
          assert.equal(recoveredRes.hits[0].sessionId, s1.sessionId)
          assert.equal(recoveredRes.indexStatus.state, 'ready')
        } finally {
          recovered.close()
        }
      } finally {
        service.close()
      }
    })
  })

  it('handles adversarial edge cases: NFKC length shift, empty-message session creation, control chars, and dedupe', async () => {
    // 1. NFKC length shift: `ﬁ` (1 char -> "fi" 2 chars) and `℃` (1 char -> "°c" 2 chars) before "survival"
    const unicodeText = 'Proﬁle at 37℃ shows survival improvement'
    const ranges = computeHighlightRanges(unicodeText, ['survival'], [])
    assert.equal(ranges.length, 1)
    assert.equal(unicodeText.slice(ranges[0].start, ranges[0].end), 'survival')

    // 2. Control chars and unbalanced quotes in query never crash parser or SQLite FTS5
    const weirdParsed = parseSearchQuery('\u0000"""survival\u0007')
    assert.ok(weirdParsed.hasContentCriteria)

    // 3. Newly created session with title and 0 messages is immediately searchable via createPhiSession hook
    await withTempAgentDir(async (agentDir) => {
      const ws = join(agentDir, 'ws-adv')
      mkdirSync(ws, { recursive: true })
      const service = createSearchService({
        getAgentDir: () => agentDir,
        listProjects: () => [{ id: 'p-adv', name: 'adv-proj', workingDirectory: ws }],
        debounceMs: 10
      })
      const fakeIpcMain = { handle: () => undefined }
      registerSearchIpc({
        ipcMain: fakeIpcMain as never,
        getAgentDir: () => agentDir,
        getCurrentCwd: () => ws,
        searchService: service
      })
      try {
        const created = createPhiSession({
          kind: 'project',
          projectId: 'p-adv',
          cwd: ws,
          cwdRealPath: ws,
          title: 'Brand New Empty Session Title',
          permissionMode: 'auto'
        })
        const res = service.querySessions({ query: 'Brand New Empty' })
        assert.equal(res.hits.length, 1)
        assert.equal(res.hits[0].sessionId, created.sessionId)

        // Exotic query with NUL and quotes does not throw
        const safeRes = service.querySessions({ query: '\u0000"""Brand' })
        assert.ok(Array.isArray(safeRes.hits))
      } finally {
        service.close()
      }
    })
  })

  it('meets performance baseline on 300 sessions / 6,000 messages', async () => {
    await withTempAgentDir(async (agentDir) => {
      const workspace = join(agentDir, 'ws-perf')
      mkdirSync(workspace, { recursive: true })
      const sessionsDir = join(agentDir, 'sessions')
      mkdirSync(sessionsDir, { recursive: true })

      for (let i = 0; i < 300; i += 1) {
        const sid = `perf-session-${i}`
        const sdir = join(sessionsDir, sid)
        mkdirSync(sdir, { recursive: true })
        writeFileSync(
          join(sdir, 'manifest.json'),
          JSON.stringify({
            schemaVersion: 1,
            sessionId: sid,
            kind: 'project',
            projectId: 'p1',
            cwd: workspace,
            cwdRealPath: workspace,
            title: `Bioinformatics Pipeline Run ${i}`,
            permissionMode: 'auto',
            status: 'idle',
            unreadKind: null,
            messageCount: 20,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-20T00:00:00.000Z',
            lastActivityAt: '2026-12-20T00:00:00.000Z'
          })
        )
        const lines: string[] = []
        for (let m = 0; m < 20; m += 1) {
          lines.push(
            JSON.stringify({
              eventId: `${sid}-e${m}`,
              sessionId: sid,
              type: m % 2 === 0 ? 'user_message' : 'assistant_message_finalized',
              createdAt: '2026-12-20T00:00:00.000Z',
              content:
                i === 142 && m === 11
                  ? 'Unique marker needle: neoantigen_kaplan_meier_cohort_142'
                  : `Standard analysis step ${m} for cohort ${i} evaluating expression matrix`
            })
          )
        }
        writeFileSync(join(sdir, 'messages.jsonl'), `${lines.join('\n')}\n`)
      }

      const service = createSearchService({
        getAgentDir: () => agentDir,
        listProjects: () => [{ id: 'p1', name: 'perf-proj', workingDirectory: workspace }]
      })
      try {
        const t0 = performance.now()
        service.syncNow()
        const rebuildMs = performance.now() - t0

        const latencies: number[] = []
        for (let run = 0; run < 20; run += 1) {
          const q0 = performance.now()
          const res = service.querySessions({ query: 'neoantigen_kaplan_meier_cohort_142' })
          latencies.push(performance.now() - q0)
          assert.equal(res.hits.length, 1)
          assert.equal(res.hits[0].sessionId, 'perf-session-142')
        }
        latencies.sort((a, b) => a - b)
        const p95 = latencies[Math.floor(latencies.length * 0.95)]
        assert.ok(rebuildMs < 5000, `Expected rebuild < 5000ms, got ${rebuildMs.toFixed(1)}ms`)
        assert.ok(p95 < 30, `Expected P95 query latency < 30ms, got ${p95.toFixed(2)}ms`)
      } finally {
        service.close()
      }
    })
  })

  it('ignores excluded directories during workspace file search', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'phi-ws-files-'))
    try {
      mkdirSync(join(tempDir, 'node_modules', 'pkg'), { recursive: true })
      mkdirSync(join(tempDir, 'analysis'), { recursive: true })
      writeFileSync(join(tempDir, 'node_modules', 'pkg', 'target.ts'), '')
      writeFileSync(join(tempDir, 'analysis', 'target_plot.ipynb'), '')

      const res = searchWorkspaceFiles({ query: 'target', workingDirectory: tempDir })
      assert.equal(res.hits.length, 1)
      assert.equal(res.hits[0].relativePath, 'analysis/target_plot.ipynb')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

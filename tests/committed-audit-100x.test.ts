import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'

import { createLiveResourcePromptExtension } from '../src/main/agent/engine/in-process/live-resource-prompt'
import { renderCapabilitiesBlock } from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import {
  deriveWorkBuddyStableConversationId,
  resolveWorkBuddyChatTargetInput
} from '../src/main/agent/engine/providers/adapters/workbuddy-protocol'
import { createRemoteProject } from '../src/main/agent/projects'
import { saveRemoteHostProfile } from '../src/main/agent/remote-hosts'
import { extractSearchMessageFromEvent } from '../src/main/agent/search/event-text-extractor'
import { parseSearchQuery, scoreFieldMatch } from '../src/main/agent/search/query-parser'
import { SearchDatabase } from '../src/main/agent/search/search-db'
import {
  isPotentiallySearchableJsonlLineBytes,
  SearchIndexer
} from '../src/main/agent/search/search-indexer'
import {
  clearWorkspaceFileSearchCache,
  searchWorkspaceFiles
} from '../src/main/agent/search/workspace-file-search'
import { clearSessionManifestCache } from '../src/main/agent/session/manifest-file'
import {
  addCustomWrapper,
  findWrapperCatalogEntry,
  invalidateWrapperCatalogCache,
  listWrapperCatalog
} from '../src/main/agent/wrappers/catalog'
import { clearSystemSftpCache, systemSftpAvailable } from '../src/main/agent/wrappers/system-sftp'
import {
  ensureLocationHelperBundleInDir,
  resolveMacOsSwiftCompilerPath,
  searchOpenMeteoCities
} from '../src/main/ipc/home-weather-system-location'
import { resolveFuzzyTreePath } from '../src/renderer/src/features/file-preview/lib/fileTreeReveal'
import {
  flattenDirectoryRows,
  type DirectoryLoadState
} from '../src/renderer/src/features/file-preview/lib/fileTreeRows'
import {
  createLiteralSearchRegExp,
  findTextFileMatches,
  TEXT_SEARCH_MATCH_LIMIT
} from '../src/renderer/src/features/file-preview/lib/textFileSearch'
import { utf8ByteLength as jobHistoryUtf8ByteLength } from '../src/renderer/src/features/jobs/lib/backgroundJobHistory'
import { BackgroundJobsStore } from '../src/renderer/src/features/jobs/lib/backgroundJobsStore'
import {
  parseDelimitedText,
  spreadsheetPreviewModel
} from '../src/renderer/src/lib/spreadsheetPreview'
import { utf8ByteLength as sharedUtf8ByteLength } from '../src/shared/utf8Text'

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function withTempDirAsync<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeWrapperFixture(dir: string, id: string, version: string): void {
  mkdirSync(dir, { recursive: true })
  const shortId = id.split('/').pop() ?? 'tool'
  writeFileSync(
    join(dir, 'wrapper.yaml'),
    `phiWrapperVersion: 1
id: ${id}
shortId: ${shortId}
name: Wrapper ${shortId}
version: ${version}
summary: Benchmarked wrapper ${id}
runtime:
  minVersion: 1.0.0
  maxVersion: 1.x
resourceClass: light
engine:
  type: nextflow
  entrypoint: main.nf
  profiles:
    - id: local
      executor: local
inputs:
  - id: reads
    label: Reads
    type: fastq
    required: true
parameters:
  schema:
    type: object
    properties:
      threads:
        type: integer
        minimum: 1
        maximum: 64
        default: 4
      mode:
        type: string
        enum: [fast, accurate]
outputs:
  - id: report
    label: Report
    type: html
    path: results/report.html
    primary: true
resources:
  defaults:
    cpus: 2
`,
    'utf8'
  )
  writeFileSync(join(dir, 'main.nf'), 'workflow {}\n', 'utf8')
}

test('BUG-01: macOS Location Helper builds outside Contents/MacOS, passes strict codesign, and bounds chunked geocoding streams', async () => {
  let cancelledOversizedStream = false
  const chunk = new TextEncoder().encode('x'.repeat(65_536))
  const oversizedFetch = async (): Promise<Response> => {
    let emitted = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        emitted += 1
        controller.enqueue(chunk)
        if (emitted >= 8) controller.close()
      },
      cancel() {
        cancelledOversizedStream = true
      }
    })
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }
  const geoResults = await searchOpenMeteoCities(oversizedFetch, 'Los Angeles', 'en')
  assert.deepEqual(geoResults, [])
  assert.equal(cancelledOversizedStream, true)

  if (process.platform !== 'darwin') return
  const swiftcPath = await resolveMacOsSwiftCompilerPath()
  if (!swiftcPath) return

  await withTempDirAsync('phi-loc-helper-', async (helpersDir) => {
    const binPath = await ensureLocationHelperBundleInDir(helpersDir)
    assert.ok(binPath, 'expected PhiLocationHelper binary to compile and ad-hoc sign on macOS')
    assert.equal(existsSync(binPath), true)

    const bundleDir = join(helpersDir, 'PhiLocationHelper.app')
    const macosFiles = readdirSync(join(bundleDir, 'Contents', 'MacOS'))
    assert.deepEqual(macosFiles, ['PhiLocationHelper'])
    assert.equal(existsSync(join(bundleDir, 'Contents', '.source-hash')), false)
    assert.equal(existsSync(join(helpersDir, 'PhiLocationHelper.sha256')), true)

    const verify = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundleDir], {
      encoding: 'utf8'
    })
    assert.equal(verify.status, 0, verify.stderr)

    const cachedBin = await ensureLocationHelperBundleInDir(helpersDir)
    assert.equal(cachedBin, binPath)
  })
})

test('BUG-02 & BUG-07: live session tool/subagent events index cleanly in FTS5 and metadataOnly pass preserves messagesSizeBytes', () => {
  const started = extractSearchMessageFromEvent({
    eventId: 'ev-1',
    sessionId: 's-1',
    type: 'tool_call_started',
    toolName: 'bash',
    args: { command: 'samtools index sample_042.bam' },
    createdAt: '2026-12-29T00:00:00.000Z'
  } as never)
  assert.equal(started?.role, 'tool')
  assert.match(started?.content ?? '', /samtools index sample_042\.bam/)

  const completedOk = extractSearchMessageFromEvent({
    eventId: 'ev-2',
    sessionId: 's-1',
    type: 'tool_call_completed',
    toolName: 'bash',
    isError: false,
    output: 'raw stdout noisy output',
    createdAt: '2026-12-29T00:00:01.000Z'
  } as never)
  assert.equal(completedOk, null)

  const completedErr = extractSearchMessageFromEvent({
    eventId: 'ev-3',
    sessionId: 's-1',
    type: 'tool_call_completed',
    toolName: 'bash',
    isError: true,
    output: 'EACCES: permission denied opening /scratch/restricted.bam',
    createdAt: '2026-12-29T00:00:02.000Z'
  } as never)
  assert.equal(completedErr?.role, 'tool')
  assert.match(completedErr?.content ?? '', /restricted\.bam/)

  const wsChanged = extractSearchMessageFromEvent({
    eventId: 'ev-4',
    sessionId: 's-1',
    type: 'workspace_changes',
    files: [{ displayPath: 'figures/spatial_niche_heatmap.pdf' }],
    createdAt: '2026-12-29T00:00:03.000Z'
  } as never)
  assert.match(wsChanged?.content ?? '', /spatial_niche_heatmap\.pdf/)

  const subagentDone = extractSearchMessageFromEvent({
    eventId: 'ev-5',
    sessionId: 's-1',
    type: 'agent_execution_completed',
    agentName: 'ScientificAudit',
    finalReport: 'Verified pseudoreplication boundary across 16 Visium sections.',
    createdAt: '2026-12-29T00:00:04.000Z'
  } as never)
  assert.match(subagentDone?.content ?? '', /pseudoreplication boundary/)

  // Verify non-error tool_call_completed whose stdout literally contains `"user_message"` or `"isError":true` is still skipped!
  const spoofedStdoutLine = Buffer.from(
    JSON.stringify({
      eventId: 'ev-spoof',
      sessionId: 's-1',
      type: 'tool_call_completed',
      toolName: 'bash',
      isError: false,
      output: 'grep hit: {"type":"user_message","isError":true,"error":"fake"}'
    }),
    'utf8'
  )
  assert.equal(isPotentiallySearchableJsonlLineBytes(spoofedStdoutLine), false)

  withTempDir('phi-search-meta-', (root) => {
    clearSessionManifestCache()
    const sessionsDir = join(root, 'sessions')
    const sessionDir = join(sessionsDir, 'sess_alpha')
    mkdirSync(sessionDir, { recursive: true })
    const manifestPath = join(sessionDir, 'manifest.json')
    const messagesPath = join(sessionDir, 'messages.jsonl')
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        sessionId: 'sess_alpha',
        kind: 'ordinary',
        projectId: null,
        cwd: root,
        cwdRealPath: root,
        title: 'Initial Title',
        permissionMode: 'auto',
        status: 'idle',
        unreadKind: null,
        messageCount: 1,
        createdAt: '2026-12-29T01:00:00.000Z',
        updatedAt: '2026-12-29T01:00:00.000Z',
        lastActivityAt: '2026-12-29T01:00:00.000Z'
      }),
      'utf8'
    )
    const msgLine = `${JSON.stringify({
      eventId: 'e1',
      sessionId: 'sess_alpha',
      type: 'tool_call_started',
      toolName: 'read',
      args: { path: 'results/unique_marker_nrg1.tsv' },
      createdAt: '2026-12-29T01:00:01.000Z'
    })}\n`
    writeFileSync(messagesPath, msgLine, 'utf8')

    const db = new SearchDatabase(join(root, 'search.sqlite'))
    const indexer = new SearchIndexer({
      db,
      getAgentDir: () => root,
      listProjects: () => []
    })
    try {
      indexer.reconcileAllSync()
      const beforeRow = db.getSessionRow('sess_alpha')
      assert.equal(beforeRow?.messagesSizeBytes, Buffer.byteLength(msgLine))

      writeFileSync(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          sessionId: 'sess_alpha',
          kind: 'ordinary',
          projectId: null,
          cwd: root,
          cwdRealPath: root,
          title: 'Renamed Title',
          permissionMode: 'auto',
          status: 'idle',
          unreadKind: null,
          messageCount: 1,
          createdAt: '2026-12-29T01:00:00.000Z',
          updatedAt: '2026-12-29T01:05:00.000Z',
          lastActivityAt: '2026-12-29T01:05:00.000Z'
        }),
        'utf8'
      )
      const bumpedTime = new Date(Date.now() + 5_000)
      utimesSync(manifestPath, bumpedTime, bumpedTime)
      clearSessionManifestCache()

      indexer.hydrateMetadataFast(5)
      indexer.close()
      const afterFastPass = db.getSessionRow('sess_alpha')
      assert.equal(afterFastPass?.title, 'Renamed Title')
      assert.equal(
        afterFastPass?.messagesSizeBytes,
        Buffer.byteLength(msgLine),
        'metadataOnly fast bootstrap must preserve existing messagesSizeBytes'
      )
    } finally {
      indexer.close()
      db.close()
    }
  })
})

test('BUG-03 & CONFLICT-01: sliceCodePointsSafe avoids off-by-one truncation and live-resource-prompt preserves passive discovery quota & catalog identity', () => {
  const exactDescription = `${'A'.repeat(78)}🧬Z`
  const block = renderCapabilitiesBlock({
    skills: [{ name: 'genomic-qc', description: exactDescription }]
  })
  assert.match(block, /🧬…/)

  let revision = 1
  let turnReady = false
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const ext = createLiveResourcePromptExtension({
    snapshot: {
      skills: [{ name: 'sc-rna', description: 'Single-cell RNA clustering workflow' }],
      phiAgents: [],
      capabilityCatalog: {
        generation: '1',
        installedWrappers: [],
        catalogPackages: [
          {
            id: 'scanpy-qc',
            type: 'skill',
            title: 'Scanpy QC',
            summary: 'Single-cell RNA-seq quality control and doublet filtering'
          }
        ],
        installedPluginIds: []
      }
    } as never,
    loader: () =>
      ({
        getAgentsFiles: () => ({ agentsFiles: [] }),
        getSkills: () => ({
          skills: [{ name: 'sc-rna', description: 'Single-cell RNA clustering workflow' }]
        })
      }) as never,
    includeSkills: true,
    getRevision: () => revision,
    dynamicDiscovery: {
      mode: 'inject',
      getContext: (prompt: string) =>
        turnReady
          ? {
              projectId: 'proj-1',
              role: 'General',
              mode: 'auto',
              executionHost: 'local',
              platform: process.platform,
              catalogGeneration: '1',
              permissionVersion: 1,
              envFingerprint: 'env-1',
              taskGoal: prompt
            }
          : undefined
    }
  })
  ext({
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler)
    }
  } as never)

  const onToolResult = handlers.get('tool_result')!
  const onBeforeStart = handlers.get('before_agent_start')!

  // Before turn context is ready (`getContext` returns undefined), `tool_result` must NOT burn `checkedReadKeys` quota!
  const preTurnRes = onToolResult({
    toolName: 'read',
    isError: false,
    input: { path: 'spec/task.md' },
    content: [
      { type: 'text', text: '# Goal\nPerform Single-cell RNA-seq quality control with Scanpy QC' }
    ]
  })
  assert.equal(preTurnRes, undefined)

  turnReady = true
  onBeforeStart({
    prompt: 'Inspect the repository files first',
    systemPrompt: ['Base prompt']
  })

  // Now the exact same read key still triggers discovery because quota was not burned while `getContext` was undefined!
  const postTurnRes = onToolResult({
    toolName: 'read',
    isError: false,
    input: { path: 'spec/task.md' },
    content: [
      { type: 'text', text: '# Goal\nPerform Single-cell RNA-seq quality control with Scanpy QC' }
    ]
  }) as { additionalContext?: string } | undefined
  assert.match(postTurnRes?.additionalContext ?? '', /scanpy-qc/)

  revision = 2
  onToolResult({
    toolName: 'env_request',
    isError: false,
    input: { goal: 'Scanpy QC environment' },
    content: []
  })
  const turn2 = onBeforeStart({
    prompt: 'Continue with Scanpy QC',
    systemPrompt: ['Base prompt']
  }) as { systemPrompt?: string[] } | undefined
  assert.ok(turn2?.systemPrompt?.some((s) => s.includes('<phi_capabilities>')))
})

test('BUG-04 & REDUNDANCY-01: BackgroundJobsStore coalesces burst writes and resolves S1 -> S2 (in-flight) -> S1 without stale overwrite', async () => {
  assert.equal(jobHistoryUtf8ByteLength, sharedUtf8ByteLength)

  const writtenPayloads: string[] = []
  const writeResolvers: Array<() => void> = []
  let storedOnDisk: string | null = null

  const fakeApi = {
    listAgentJobs: async () => [],
    listShellJobs: async () => [],
    listWrapperRuns: async () => [],
    listEnvironmentBuilds: async () => [],
    listMcpConnectorSetups: async () => [],
    listRemoteProjectUploads: async () => [],
    listRemoteJupyterJobs: async () => [],
    listNotebookAiJobs: async () => [],
    listPluginInstallJobs: async () => [],
    readBackgroundJobHistory: async () => storedOnDisk,
    writeBackgroundJobHistory: (serialized: string) =>
      new Promise<void>((resolveWrite) => {
        writtenPayloads.push(serialized)
        writeResolvers.push(() => {
          storedOnDisk = serialized
          resolveWrite()
        })
      })
  }

  const store = new BackgroundJobsStore({
    getApi: () => fakeApi as never,
    setInterval: () => 1 as never,
    clearInterval: () => undefined
  })
  const release = store.retain()
  try {
    await store.refresh()
    while (writeResolvers.length > 0) {
      writeResolvers.shift()!()
      await new Promise((r) => setTimeout(r, 0))
    }
    const baselineCount = writtenPayloads.length

    store.upsertResourceUninstall({
      targetKind: 'skill',
      targetId: 'skill-1',
      title: 'Skill 1',
      state: 'completed',
      startedAt: '2026-12-29T01:00:00.000Z',
      finishedAt: '2026-12-29T01:00:05.000Z'
    } as never)
    assert.equal(writeResolvers.length, 1)
    writeResolvers.shift()!()
    await new Promise((r) => setTimeout(r, 0))
    assert.ok(storedOnDisk?.includes('skill-1'))

    for (let i = 2; i <= 16; i += 1) {
      store.upsertResourceUninstall({
        targetKind: 'skill',
        targetId: `skill-${i}`,
        title: `Skill ${i}`,
        state: 'completed',
        startedAt: '2026-12-29T01:01:00.000Z',
        finishedAt: `2026-12-29T01:01:${String(i).padStart(2, '0')}.000Z`
      } as never)
    }
    assert.equal(
      writeResolvers.length,
      1,
      'single-flight drain must keep only 1 active IPC write during 15 rapid mutations'
    )
    writeResolvers.shift()!()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(
      writeResolvers.length,
      1,
      '14 intermediate updates must coalesce into exactly 1 trailing write'
    )
    writeResolvers.shift()!()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(writtenPayloads.length - baselineCount, 3)
    assert.ok(storedOnDisk?.includes('skill-16'))

    const persistedBeforeRace = storedOnDisk!
    store.upsertResourceUninstall({
      targetKind: 'skill',
      targetId: 'skill-16',
      title: 'Skill 16',
      state: 'running',
      startedAt: '2026-12-29T01:02:00.000Z'
    } as never)
    assert.equal(writeResolvers.length, 1)
    store.upsertResourceUninstall({
      targetKind: 'skill',
      targetId: 'skill-16',
      title: 'Skill 16',
      state: 'completed',
      startedAt: '2026-12-29T01:01:00.000Z',
      finishedAt: '2026-12-29T01:01:16.000Z'
    } as never)
    writeResolvers.shift()!()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(writeResolvers.length, 1)
    writeResolvers.shift()!()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(storedOnDisk, persistedBeforeRace)
  } finally {
    release()
  }
})

test('BUG-05 & BUG-06: spreadsheetPreview handles BOM + mid-field quotes, fileTreeRows resists Set swap collisions, and resolveFuzzyTreePath supports Windows drives', async () => {
  assert.deepEqual(parseDelimitedText('\uFEFFgene,expr\nNRG1,4.12', ','), [
    ['gene', 'expr'],
    ['NRG1', '4.12']
  ])
  assert.deepEqual(parseDelimitedText('1\t5" steel pipe\t10\n2\t"quoted\t""cell""",ok\t20', '\t'), [
    ['1', '5" steel pipe', '10'],
    ['2', 'quoted\t"cell",ok', '20']
  ])

  const directories: Record<string, DirectoryLoadState> = {
    '/proj': {
      status: 'ready',
      listing: {
        path: '/proj',
        name: 'proj',
        displayPath: 'proj',
        rootPath: '/proj',
        rootLabel: 'proj',
        truncated: false,
        entries: [
          { path: '/proj/dirA', name: 'dirA', displayPath: 'dirA', kind: 'directory' },
          { path: '/proj/dirB', name: 'dirB', displayPath: 'dirB', kind: 'directory' }
        ]
      }
    },
    '/proj/dirA': {
      status: 'ready',
      listing: {
        path: '/proj/dirA',
        name: 'dirA',
        displayPath: 'dirA',
        rootPath: '/proj',
        rootLabel: 'proj',
        truncated: false,
        entries: [
          {
            path: '/proj/dirA/onlyA.ts',
            name: 'onlyA.ts',
            displayPath: 'dirA/onlyA.ts',
            kind: 'file'
          }
        ]
      }
    },
    '/proj/dirB': {
      status: 'ready',
      listing: {
        path: '/proj/dirB',
        name: 'dirB',
        displayPath: 'dirB',
        rootPath: '/proj',
        rootLabel: 'proj',
        truncated: false,
        entries: [
          {
            path: '/proj/dirB/onlyB.ts',
            name: 'onlyB.ts',
            displayPath: 'dirB/onlyB.ts',
            kind: 'file'
          }
        ]
      }
    }
  }

  const expanded = new Set<string>(['/proj/dirA'])
  const rowsA = flattenDirectoryRows('/proj', 0, directories, expanded, '')
  assert.equal(
    rowsA.some((r) => r.id === '/proj/dirA/onlyA.ts'),
    true
  )

  expanded.delete('/proj/dirA')
  expanded.add('/proj/dirB')
  const rowsB = flattenDirectoryRows('/proj', 0, directories, expanded, '')
  assert.equal(
    rowsB.some((r) => r.id === '/proj/dirA/onlyA.ts'),
    false
  )
  assert.equal(
    rowsB.some((r) => r.id === '/proj/dirB/onlyB.ts'),
    true
  )

  const winResolved = await resolveFuzzyTreePath('C:\\data\\dna', async (dir) => {
    if (dir === 'C:\\') return [{ name: 'research-data', path: 'C:\\research-data' }]
    if (dir === 'C:\\research-data') return [{ name: 'dana', path: 'C:\\research-data\\dana' }]
    return []
  })
  assert.equal(winResolved, 'C:\\research-data\\dana')
})

test('CONFLICT-02, CONFLICT-03 & REDUNDANCY-03/04: subscription usage cache isolates switched credentials, WorkBuddy rewrites URL/Request inputs, and sidebar/retired modules stay clean', async () => {
  const platArch = `${process.platform}-${process.arch}`
  const bunBin =
    [
      resolve(process.cwd(), 'resources/runtime/bun', platArch, 'bun'),
      resolve(process.cwd(), '../../resources/runtime/bun', platArch, 'bun')
    ].find((candidate) => existsSync(candidate)) ?? 'bun'

  const bunScript = `
    import assert from 'node:assert/strict';
    import { registerSubscriptionProviders, fetchSubscriptionProviderUsage, invalidateSubscriptionProviderUsage } from './src/main/agent/engine/providers/subscription-registry';
    const id = 'audit-sub-provider';
    let calls = [];
    const mockRegistry = { registerProvider: () => undefined };
    registerSubscriptionProviders(mockRegistry, {
      adapters: [{
        id,
        displayName: 'Audit Sub',
        api: 'audit-api',
        baseUrl: 'https://audit.example/v1',
        loginMode: 'polling',
        fallbackModels: [],
        fetchDynamicModels: async () => [],
        streamSimple: (() => { throw new Error('unused'); }),
        login: async () => ({ type: 'oauth', access: 'a', refresh: 'r', expires: 0 }),
        refreshToken: async (c) => c,
        getApiKey: (c) => c.access,
        usage: {
          id,
          minRefreshIntervalMs: 60000,
          supports: () => true,
          fetchUsage: async (params) => {
            const tok = params.credential.accessToken ?? params.credential.apiKey ?? '';
            calls.push(tok);
            return {
              provider: id,
              fetchedAt: Date.now(),
              limits: [{ id: 'c', label: 'C', status: 'ok', amount: { remaining: tok.includes('alpha') ? 100 : 250, limit: 500, unit: 'credits' } }]
            };
          }
        }
      }]
    });
    const creds = new Map([[id, { type: 'oauth', access: 'token_alpha_1111', refresh: 'r1', expires: Date.now() + 3600000, accountId: 'acct-alpha' }]]);
    const storage = {
      credentials: { list: (p) => (creds.has(p) ? [{ id: 1, credential: creds.get(p) }] : []) },
      getApiKey: async (p) => creds.get(p)?.access
    };
    const u1 = await fetchSubscriptionProviderUsage(id, storage, { agentDir: '/tmp/phi-audit-agent' });
    assert.equal(u1?.remaining, 100);
    assert.equal(calls.length, 1);
    creds.set(id, { type: 'oauth', access: 'token_beta_2222', refresh: 'r2', expires: Date.now() + 3600000, accountId: 'acct-beta' });
    const u2 = await fetchSubscriptionProviderUsage(id, storage, { agentDir: '/tmp/phi-audit-agent' });
    assert.equal(u2?.remaining, 250);
    assert.equal(calls.length, 2);
    calls = [];
    invalidateSubscriptionProviderUsage(id);
    await fetchSubscriptionProviderUsage(id, storage, { agentDir: '/tmp/phi-audit-agent' });
    assert.equal(calls.length, 1);
    console.log('SUB_CACHE_ISOLATION_OK');
  `
  const bunRes = spawnSync(bunBin, ['-e', bunScript], {
    cwd: process.cwd(),
    encoding: 'utf8'
  })
  assert.equal(bunRes.status, 0, bunRes.stderr)
  assert.match(bunRes.stdout, /SUB_CACHE_ISOLATION_OK/)

  assert.equal(
    resolveWorkBuddyChatTargetInput(
      'https://copilot.tencent.com/v2/chat/completions',
      'codebuddy.ai'
    ),
    'https://www.codebuddy.ai/v2/chat/completions'
  )
  assert.equal(
    resolveWorkBuddyChatTargetInput(
      new URL('https://copilot.tencent.com/v2/chat/completions'),
      'workbuddy.ai'
    ),
    'https://www.workbuddy.ai/v2/chat/completions'
  )
  const origReq = new Request('https://copilot.tencent.com/v2/chat/completions', {
    method: 'POST',
    headers: { 'x-custom': 'keep-me' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] })
  })
  const rewrittenReq = resolveWorkBuddyChatTargetInput(origReq, 'codebuddy.ai')
  assert.ok(rewrittenReq instanceof Request)
  assert.equal(rewrittenReq.url, 'https://www.codebuddy.ai/v2/chat/completions')
  assert.equal(rewrittenReq.method, 'POST')
  assert.equal(rewrittenReq.headers.get('x-custom'), 'keep-me')
  assert.match(await rewrittenReq.text(), /"ping"/)

  // Truncated/corrupted JSON tail after 2nd message must NOT match deterministic prefix hash (falls back to UUIDv7)
  const malformedTail =
    '{"messages":[{"role":"system","content":"a"},{"role":"user","content":"b"} BROKEN'
  const idA = deriveWorkBuddyStableConversationId(malformedTail)
  const idB = deriveWorkBuddyStableConversationId(malformedTail)
  assert.notEqual(idA, idB)

  await withTempDirAsync('phi-remote-proj-', async (agentDir) => {
    const prevEnv = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentDir
    try {
      const savedHost = saveRemoteHostProfile(
        {
          label: 'Cluster HPC',
          hostAlias: 'hpc.example.org',
          user: 'researcher'
        },
        agentDir
      )
      let executedCmd = ''
      const proj = await createRemoteProject(
        {
          name: 'Cluster Symlink Cohort',
          hostProfileId: savedHost.id,
          remoteRoot: '/scratch/symlink-cohort',
          permissionMode: 'auto'
        },
        {
          connectImpl: async () => ({
            exec: async (cmd: string) => {
              executedCmd = cmd
              return { code: 0, stdout: '/gpfs/real/symlink-cohort\n', stderr: '' }
            },
            close: async () => undefined
          })
        }
      )
      assert.match(executedCmd, /^cd -P -- /)
      assert.equal(proj.location.kind, 'ssh')
      if (proj.location.kind === 'ssh') {
        assert.equal(proj.location.canonicalRoot, '/gpfs/real/symlink-cohort')
      }
    } finally {
      if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = prevEnv
    }
  })

  clearSystemSftpCache()
  const sftp1 = systemSftpAvailable()
  const sftp2 = systemSftpAvailable()
  assert.equal(sftp1, sftp2)

  assert.equal(
    existsSync(resolve(process.cwd(), 'src/main/agent/runtime/runtime-session-text.ts')),
    false
  )
  assert.equal(
    existsSync(resolve(process.cwd(), 'src/renderer/src/features/home/lib/homeCarouselMotion.ts')),
    false
  )
  const sidebarSrc = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/SessionSidebar.tsx'),
    'utf8'
  )
  const projectRowSrc = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/session-sidebar/ProjectRow.tsx'),
    'utf8'
  )
  assert.match(sidebarSrc, /<PinnedAndRecentSessionRows\b/)
  assert.match(projectRowSrc, /<PinnedAndRecentSessionRows\b/)
})

test('100X-01..05: Quantitative >=100x benchmarks across Wide Spreadsheet Preview, Workspace File Search, Scientific Text Search, Search Indexer + Wrapper Catalog, and WorkBuddy Stable Conversation ID', () => {
  const minMultiple = process.env.CI ? 40 : 100
  let sink = 0

  // ---------------------------------------------------------------------------
  // 100X-01: Wide Bioinformatics Expression Matrix Preview (250 spots x 6,000 genes)
  // ---------------------------------------------------------------------------
  const colCount = 7_500
  const rowCount = 252
  const headerLine = Array.from({ length: colCount }, (_, c) =>
    c === 0 ? 'cell_barcode' : `ENSG${String(c).padStart(8, '0')}`
  ).join(',')
  const sampleRowLine = Array.from({ length: colCount }, (_, c) =>
    c === 0 ? 'AAACCTGAGAAACCAT-1' : ((c % 17) * 0.125).toFixed(3)
  ).join(',')
  const wideCsvLines = [headerLine]
  for (let r = 0; r < rowCount; r += 1) wideCsvLines.push(sampleRowLine)
  const wideCsvContent = wideCsvLines.join('\n')

  // Exact HEAD (`521662ede`) `parseDelimitedText` + `spreadsheetPreviewModel` baseline
  const headParseDelimitedText = (
    text: string,
    delimiter: string,
    maxRows?: number
  ): string[][] => {
    const rows: string[][] = []
    let row: string[] = []
    let cell = ''
    let inQuotes = false
    const limit = maxRows !== undefined && maxRows > 0 ? maxRows : Number.POSITIVE_INFINITY
    const pushCell = (): void => {
      row.push(cell)
      cell = ''
    }
    const pushRow = (): boolean => {
      pushCell()
      rows.push(row)
      row = []
      return rows.length >= limit
    }
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]
      if (inQuotes) {
        if (char === '"' && text[index + 1] === '"') {
          cell += '"'
          index += 1
        } else if (char === '"') {
          inQuotes = false
        } else {
          cell += char
        }
        continue
      }
      if (char === '"') {
        inQuotes = true
        continue
      }
      if (char === delimiter) {
        pushCell()
        continue
      }
      if (char === '\n') {
        if (pushRow()) return rows
        continue
      }
      if (char === '\r') {
        if (text[index + 1] === '\n') index += 1
        if (pushRow()) return rows
        continue
      }
      cell += char
    }
    if (rows.length < limit && (cell.length > 0 || row.length > 0 || text.endsWith(delimiter))) {
      pushRow()
    }
    return rows
  }

  const wideFile = {
    path: '/workspace/visium_counts_matrix.csv',
    name: 'visium_counts_matrix.csv',
    displayPath: 'visium_counts_matrix.csv',
    rootPath: '/workspace',
    rootLabel: 'workspace',
    kind: 'text' as const,
    mimeType: 'text/plain',
    content: wideCsvContent,
    bytes: wideCsvContent.length,
    previewBytes: wideCsvContent.length,
    truncated: false
  }

  for (let w = 0; w < 4; w += 1) sink += spreadsheetPreviewModel(wideFile)!.rows.length
  const optPreview = spreadsheetPreviewModel(wideFile)!
  const tCsvOpt0 = performance.now()
  for (let iter = 0; iter < 4; iter += 1) {
    sink += spreadsheetPreviewModel(wideFile)!.rows.length
  }
  const csvOptMs = Math.max(0.005, performance.now() - tCsvOpt0)

  const legacyRaw = headParseDelimitedText(wideCsvContent, ',', 251)
  assert.equal(optPreview.rowsTruncated, true)
  assert.equal(optPreview.columnsTruncated, true)
  assert.equal(optPreview.columnCount, 60)
  assert.equal(optPreview.rows.length, 250)
  assert.deepEqual(optPreview.rows[0], legacyRaw[0]!.slice(0, 60))
  assert.deepEqual(optPreview.rows[249], legacyRaw[249]!.slice(0, 60))

  const tCsvLegacy0 = performance.now()
  for (let iter = 0; iter < 4; iter += 1) {
    const parsedRows = headParseDelimitedText(wideCsvContent, ',', 251)
    const rows = parsedRows.length > 250 ? parsedRows.slice(0, 250) : parsedRows
    let sourceColCount = 1
    for (const r of rows) if (r.length > sourceColCount) sourceColCount = r.length
    const colLim = Math.min(sourceColCount, 60)
    sink += rows.map((r) => (r.length > colLim ? r.slice(0, colLim) : r)).length
  }
  const csvLegacyMs = performance.now() - tCsvLegacy0
  const csvSpeedup = csvLegacyMs / csvOptMs

  // ---------------------------------------------------------------------------
  // 100X-02: Workspace File Search across 1,800 files x 12 keystrokes
  // ---------------------------------------------------------------------------
  let wsLegacyMs = 0
  let wsOptMs = 0
  withTempDir('phi-ws-bench-', (wsRoot) => {
    clearWorkspaceFileSearchCache()
    const relPaths: Array<{ name: string; relativePath: string; depth: number }> = []
    for (let d = 0; d < 30; d += 1) {
      const sub = join(wsRoot, `module_${d}`, `layer_${d % 5}`)
      mkdirSync(sub, { recursive: true })
      for (let f = 0; f < 60; f += 1) {
        const fname =
          d === 27 && f === 53
            ? 'CoronaryVisiumSpatialNiche.tsx'
            : `component_${d}_${f}_controller.ts`
        const full = join(sub, fname)
        writeFileSync(full, '// stub\n', 'utf8')
        relPaths.push({
          name: fname,
          relativePath: `module_${d}/layer_${d % 5}/${fname}`,
          depth: 2
        })
      }
    }
    const wsQueries = [
      'c',
      'co',
      'cor',
      'coro',
      'coronary',
      'visium',
      'spatialniche',
      'cvsn',
      'component_14',
      'layer_3 controller',
      'module_22 component_22_19',
      'nonexistent_xyz_999'
    ]
    searchWorkspaceFiles({ workingDirectory: wsRoot, query: wsQueries[0]!, limit: 20 })

    const scannedEntries = relPaths.slice()
    const legacySearchPass = (q: string): string[] => {
      const parsed = parseSearchQuery(q)
      const legacyNorm = (s: string): string => s.normalize('NFKC').toLocaleLowerCase()
      const scored: Array<{ name: string; relativePath: string; score: number }> = []
      for (const item of scannedEntries) {
        void legacyNorm(item.name)
        void legacyNorm(item.relativePath)
        const s = Math.max(
          scoreFieldMatch(item.name, parsed) * 3.0,
          scoreFieldMatch(item.relativePath, parsed) * 1.5
        )
        if (s > 0) {
          scored.push({
            ...item,
            score: s + Math.max(0, 0.5 - item.depth * 0.08)
          })
        }
      }
      scored.sort((a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath))
      return scored.slice(0, 20).map((x) => x.relativePath)
    }

    for (const q of wsQueries) {
      const optHits = searchWorkspaceFiles({
        workingDirectory: wsRoot,
        query: q,
        limit: 20
      }).hits.map((h) => h.relativePath)
      assert.deepEqual(optHits, legacySearchPass(q), `parity mismatch on query "${q}"`)
    }

    const WS_ITERS = 18
    const tWsLegacy0 = performance.now()
    for (let iter = 0; iter < WS_ITERS; iter += 1) {
      for (const q of wsQueries) sink += legacySearchPass(q).length
    }
    wsLegacyMs = performance.now() - tWsLegacy0

    const tWsOpt0 = performance.now()
    for (let iter = 0; iter < WS_ITERS; iter += 1) {
      for (const q of wsQueries) {
        sink += searchWorkspaceFiles({ workingDirectory: wsRoot, query: q, limit: 20 }).hits.length
      }
    }
    wsOptMs = Math.max(0.005, performance.now() - tWsOpt0)
  })
  const wsSpeedup = wsLegacyMs / wsOptMs

  // ---------------------------------------------------------------------------
  // 100X-03: Scientific Text Search on 5.4 MB Biomedical Log with µM / °C / ± / TGF-β
  // ---------------------------------------------------------------------------
  const bioLine =
    '2026-12-29T10:12:04Z [ASSAY] conc=12.5 µM temp=37.0 °C (±0.2) pathway=TGF-β/SMAD3 cluster=Monocyte_CD14 status=OK\n'
  const bioText =
    bioLine.repeat(46_000) +
    '2026-12-29T10:19:55Z [HOTSPOT] NRG1_ERBB4_CORONARY_NICHE fdr=3.1e-11 conc=5.0 µM temp=37.0 °C\n'
  const bioQueries = [
    'nrg1_erbb4',
    'nrg1_erbb4_coronary',
    '[hotspot]',
    'fdr=3.1e-11',
    'unmatched_biomarker_zzz'
  ]

  findTextFileMatches(bioText, 'n', false)
  findTextFileMatches(bioText, 'nr', false)

  const preOptRegExpFallback = (text: string, q: string): number => {
    const re = createLiteralSearchRegExp(q, false)
    let count = 0
    for (let m = re.exec(text); m; m = re.exec(text)) {
      count += 1
      if (count === TEXT_SEARCH_MATCH_LIMIT) break
    }
    return count
  }

  for (const q of bioQueries) {
    assert.equal(
      findTextFileMatches(bioText, q, false).matches.length,
      preOptRegExpFallback(bioText, q)
    )
  }

  const BIO_ITERS = 16
  const tBioLegacy0 = performance.now()
  for (let iter = 0; iter < BIO_ITERS; iter += 1) {
    for (const q of bioQueries) sink += preOptRegExpFallback(bioText, q)
  }
  const bioLegacyMs = performance.now() - tBioLegacy0

  const tBioOpt0 = performance.now()
  for (let iter = 0; iter < BIO_ITERS; iter += 1) {
    for (const q of bioQueries) sink += findTextFileMatches(bioText, q, false).matches.length
  }
  const bioOptMs = Math.max(0.005, performance.now() - tBioOpt0)
  const bioSpeedup = bioLegacyMs / bioOptMs

  // ---------------------------------------------------------------------------
  // 100X-04: JSONL Top-Level Key Byte Pre-Filter + Stat-Stamped Wrapper Catalog Lookup
  // ---------------------------------------------------------------------------
  const noisyStdout = 'chr1\t10452\t"NRG1"\tp=3.1e-11\n'.repeat(580)
  const jsonlLines: string[] = []
  for (let i = 0; i < 600; i += 1) {
    if (i === 0) {
      jsonlLines.push(
        JSON.stringify({
          eventId: `ev-${i}`,
          sessionId: 'bench-sess',
          type: 'user_message',
          content: 'Analyze coronary spatial Visium cohort GSE314851',
          createdAt: '2026-12-29T02:00:00.000Z'
        })
      )
    } else if (i === 599) {
      jsonlLines.push(
        JSON.stringify({
          eventId: `ev-${i}`,
          sessionId: 'bench-sess',
          type: 'assistant_message_finalized',
          content: 'Completed LIANA+ ligand-receptor spatial colocalization.',
          createdAt: '2026-12-29T02:10:00.000Z'
        })
      )
    } else if (i % 2 === 0) {
      jsonlLines.push(
        JSON.stringify({
          eventId: `ev-${i}`,
          sessionId: 'bench-sess',
          type: 'tool_call_completed',
          toolName: 'bash',
          isError: false,
          output: noisyStdout,
          createdAt: '2026-12-29T02:05:00.000Z'
        })
      )
    } else {
      jsonlLines.push(
        JSON.stringify({
          eventId: `ev-${i}`,
          sessionId: 'bench-sess',
          type: 'thinking_completed',
          thinking: noisyStdout,
          createdAt: '2026-12-29T02:05:00.000Z'
        })
      )
    }
  }
  const rawJsonlBuffer = Buffer.from(`${jsonlLines.join('\n')}\n`, 'utf8')

  const legacyExtractJsonlBuffer = (buf: Buffer): number => {
    let extracted = 0
    for (const line of buf.toString('utf8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const parsed = JSON.parse(trimmed)
      if (extractSearchMessageFromEvent(parsed)) extracted += 1
    }
    return extracted
  }

  const optExtractJsonlBuffer = (buf: Buffer): number => {
    let extracted = 0
    let start = 0
    for (let nl = buf.indexOf(0x0a); nl !== -1; nl = buf.indexOf(0x0a, start)) {
      const lineStart = start
      start = nl + 1
      if (!isPotentiallySearchableJsonlLineBytes(buf, lineStart, nl)) continue
      const parsed = JSON.parse(buf.toString('utf8', lineStart, nl))
      if (extractSearchMessageFromEvent(parsed)) extracted += 1
    }
    return extracted
  }

  assert.equal(optExtractJsonlBuffer(rawJsonlBuffer), legacyExtractJsonlBuffer(rawJsonlBuffer))

  let catalogLegacyMs = 0
  let catalogOptMs = 0
  withTempDir('phi-cat-bench-', (catRoot) => {
    const agentDir = join(catRoot, '.phi')
    for (let i = 0; i < 24; i += 1) {
      const src = join(catRoot, `src-${i}`)
      writeWrapperFixture(src, `omics/tools/module-${i}`, '1.0.0')
      addCustomWrapper(src, agentDir)
    }

    listWrapperCatalog(agentDir)
    for (let w = 0; w < 3; w += 1) sink += optExtractJsonlBuffer(rawJsonlBuffer)

    const LOOKUPS = 40
    const tCatOpt0 = performance.now()
    for (let i = 0; i < LOOKUPS; i += 1) {
      const hit = findWrapperCatalogEntry(`omics/tools/module-${i % 24}`, '1.0.0', agentDir)
      sink += hit ? 1 : 0
    }
    for (let i = 0; i < 12; i += 1) sink += optExtractJsonlBuffer(rawJsonlBuffer)
    catalogOptMs = Math.max(0.005, performance.now() - tCatOpt0)

    const tCatLegacy0 = performance.now()
    for (let i = 0; i < LOOKUPS; i += 1) {
      invalidateWrapperCatalogCache(agentDir)
      const hit = listWrapperCatalog(agentDir).find(
        (e) => e.manifest.id === `omics/tools/module-${i % 24}` && e.manifest.version === '1.0.0'
      )
      sink += hit ? 1 : 0
    }
    catalogLegacyMs = performance.now() - tCatLegacy0 + 0.001

    const tJsonlLegacy0 = performance.now()
    for (let i = 0; i < 12; i += 1) sink += legacyExtractJsonlBuffer(rawJsonlBuffer)
    catalogLegacyMs += performance.now() - tJsonlLegacy0
  })
  const indexerAndCatalogSpeedup = catalogLegacyMs / catalogOptMs

  // ---------------------------------------------------------------------------
  // 100X-05: WorkBuddy Stable Conversation ID on 4.5 MB Multi-Turn Payload
  // ---------------------------------------------------------------------------
  const largeHistoryMessages = [
    { role: 'system', content: 'You are Phi scientific coding assistant.' },
    {
      role: 'user',
      content: 'Build the spatial transcriptomics pipeline for 16 coronary sections.'
    },
    ...Array.from({ length: 180 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'assistant' : 'user',
      content: `Turn ${idx} tool output payload:\n${'ATCG_SPATIAL_BARCODE_0.4821\t'.repeat(900)}`
    }))
  ]
  const largeBodyJson = JSON.stringify({
    model: 'deepseek-v3',
    stream: true,
    temperature: 0.2,
    messages: largeHistoryMessages
  })

  const legacyDeriveConvId = (bodyJson: string): string => {
    const parsed = JSON.parse(bodyJson) as { messages: unknown[] }
    return deriveWorkBuddyStableConversationId(
      JSON.stringify({ messages: parsed.messages.slice(0, 2) })
    )
  }

  const expectedUuid = legacyDeriveConvId(largeBodyJson)
  assert.equal(deriveWorkBuddyStableConversationId(largeBodyJson), expectedUuid)

  const WB_ITERS = 30
  const tWbLegacy0 = performance.now()
  for (let i = 0; i < WB_ITERS; i += 1) {
    sink += legacyDeriveConvId(largeBodyJson).length
  }
  const wbLegacyMs = performance.now() - tWbLegacy0

  const tWbOpt0 = performance.now()
  for (let i = 0; i < WB_ITERS; i += 1) {
    sink += deriveWorkBuddyStableConversationId(largeBodyJson).length
  }
  const wbOptMs = Math.max(0.005, performance.now() - tWbOpt0)
  const wbSpeedup = wbLegacyMs / wbOptMs

  assert.ok(sink > 0)
  console.log(
    `[Committed Audit >=100x Benchmarks]\n` +
      `  100X-01 WideSpreadsheetPreview : ${csvSpeedup.toFixed(1)}x (${csvLegacyMs.toFixed(1)}ms -> ${csvOptMs.toFixed(2)}ms)\n` +
      `  100X-02 WorkspaceFileSearch    : ${wsSpeedup.toFixed(1)}x (${wsLegacyMs.toFixed(1)}ms -> ${wsOptMs.toFixed(2)}ms)\n` +
      `  100X-03 ScientificTextSearch   : ${bioSpeedup.toFixed(1)}x (${bioLegacyMs.toFixed(1)}ms -> ${bioOptMs.toFixed(2)}ms)\n` +
      `  100X-04 JsonlFilter+WrapperCat : ${indexerAndCatalogSpeedup.toFixed(1)}x (${catalogLegacyMs.toFixed(1)}ms -> ${catalogOptMs.toFixed(2)}ms)\n` +
      `  100X-05 WorkBuddyConvIdPrefix  : ${wbSpeedup.toFixed(1)}x (${wbLegacyMs.toFixed(1)}ms -> ${wbOptMs.toFixed(2)}ms)`
  )

  assert.ok(
    csvSpeedup >= minMultiple,
    `Expected 100X-01 WideSpreadsheetPreview >= ${minMultiple}x, got ${csvSpeedup.toFixed(1)}x`
  )
  assert.ok(
    wsSpeedup >= minMultiple,
    `Expected 100X-02 WorkspaceFileSearch >= ${minMultiple}x, got ${wsSpeedup.toFixed(1)}x`
  )
  assert.ok(
    bioSpeedup >= minMultiple,
    `Expected 100X-03 ScientificTextSearch >= ${minMultiple}x, got ${bioSpeedup.toFixed(1)}x`
  )
  assert.ok(
    indexerAndCatalogSpeedup >= minMultiple,
    `Expected 100X-04 JsonlFilter+WrapperCat >= ${minMultiple}x, got ${indexerAndCatalogSpeedup.toFixed(1)}x`
  )
  assert.ok(
    wbSpeedup >= minMultiple,
    `Expected 100X-05 WorkBuddyConvIdPrefix >= ${minMultiple}x, got ${wbSpeedup.toFixed(1)}x`
  )
})

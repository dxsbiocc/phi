import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { extractUnpinnedPyprojectDependencies } from '../src/main/agent/envs/uv'
import {
  clearForegroundShellJobs,
  listLongRunningForegroundShellJobs,
  trackForegroundShellEvent
} from '../src/main/agent/engine/in-process/foreground-shell-jobs'
import { listShellJobsForSession } from '../src/main/agent/engine/in-process/orphaned-shell-jobs'
import {
  collectRemoteSkillBundleFiles,
  collectRemoteSkillPackageLayout
} from '../src/main/agent/remote-runtime/skill-bundle'
import { buildRemoteLaunchScript } from '../src/main/agent/wrappers/composition/remote-config'
import { decideToolPolicy } from '../src/shared/tool-policy/decide'
import type { ToolPolicySnapshot } from '../src/shared/tool-policy/types'
import { shouldPrefetchProjectSessions } from '../src/renderer/src/components/session-sidebar/projectSessionLoading'
import {
  sharesTranscriptTailRevision,
  transcriptStructureKey
} from '../src/renderer/src/features/chat/lib/agentEventContentRevision'
import {
  createAgentEventReducerState,
  reduceAgentEventBatch
} from '../src/renderer/src/lib/agentEventReducer'
import { SessionNotebookMemory } from '../src/renderer/src/lib/app-shell/sessionNotebookMemory'
import {
  dismissAppSnackbarNotice,
  getAppSnackbarNotice,
  publishAppSnackbarNotice,
  subscribeAppSnackbarNotice
} from '../src/renderer/src/lib/appSnackbarStore'
import {
  collectCachedBlockLocalPaths,
  resolveStreamingMarkdownPathReferences
} from '../src/renderer/src/lib/markdownBlockPathCache'
import type { WorkspaceFileTab } from '../src/renderer/src/useWorkspaceFileTabs'

test('extractUnpinnedPyprojectDependencies parses PEP 508 extras brackets without truncating array', () => {
  const pyproject = [
    '[project]',
    'name = "demo-plugin"',
    'version = "1.0.0"',
    'dependencies = [',
    '  "pandas[parquet,excel]>=2.2", # inline comment with ] bracket',
    '  "scanpy[leiden]>=1.10",',
    '  "lifelines>=0.29",',
    ']'
  ].join('\n')
  const lock = [
    'version = 1',
    'requires-python = ">=3.12"',
    '',
    '[[package]]',
    'name = "pandas"',
    'version = "2.2.3"'
  ].join('\n')
  const unpinned = extractUnpinnedPyprojectDependencies(pyproject, lock)
  assert.deepEqual(unpinned, ['lifelines>=0.29', 'scanpy[leiden]>=1.10'])
})

test('decideToolPolicy allows propose in markdown plan mode but withholds early-allow in plan_execute mode', () => {
  const snapshot: ToolPolicySnapshot = {
    version: 1,
    permissionMode: 'ask',
    toolClassifications: {}
  }
  const markdownPlan = decideToolPolicy(snapshot, {
    toolName: 'propose',
    input: { title: 'My Plan' },
    planModeActive: true,
    planExecuteModeActive: false
  })
  assert.equal(markdownPlan.action, 'allow')
  assert.equal(markdownPlan.reason, 'plan_mode_allowed')

  const structuredPlan = decideToolPolicy(snapshot, {
    toolName: 'propose',
    input: { title: 'My Plan' },
    planModeActive: true,
    planExecuteModeActive: true
  })
  assert.notEqual(structuredPlan.action, 'allow')
})

test('buildRemoteLaunchScript reconciles sibling JAVA_CMD after setupCommands', () => {
  const script = buildRemoteLaunchScript({
    layout: {
      runDir: '/work/run1',
      bundleDir: '/work/run1/bundle',
      componentDir: '/work/run1/bundle/fastqc',
      paramsFile: '/work/run1/params.json',
      configFile: '/work/run1/nextflow.config',
      workDir: '/work/run1/work',
      outDir: '/work/run1/out',
      logFile: '/work/run1/nextflow.log',
      pidFile: '/work/run1/nextflow.pid',
      exitFile: '/work/run1/nextflow.exit',
      launchScript: '/work/run1/launch.sh'
    },
    profile: 'docker',
    hpc: {
      setupCommands: ['module load nextflow-env']
    }
  })
  const moduleIdx = script.indexOf('module load nextflow-env')
  const javaIdx = script.indexOf('phi_nf_bin=$(command -v -- nextflow')
  assert.ok(moduleIdx >= 0, 'setupCommands must be present')
  assert.ok(javaIdx > moduleIdx, 'dynamic JAVA_CMD reconciliation must run after setupCommands')
})

test('foreground-shell-jobs marks interrupted active calls at agent_end as cancelled/failed and deduplicates finished managed jobs', async () => {
  const sid = 'test-fg-audit-session'
  clearForegroundShellJobs(sid)
  try {
    trackForegroundShellEvent(
      sid,
      {
        type: 'tool_execution_start',
        toolName: 'bash',
        toolCallId: 'call-interrupted',
        args: { command: 'sleep 20 && echo secret=sk-1234567890abcdef1234567890' }
      },
      1_000
    )
    trackForegroundShellEvent(
      sid,
      {
        type: 'tool_execution_update',
        toolCallId: 'call-interrupted',
        partialResult: 'running step 1'
      },
      2_000
    )
    trackForegroundShellEvent(sid, { type: 'agent_end' }, 6_000)
    const { jobs } = listLongRunningForegroundShellJobs({ sessionId: sid, now: 6_500 })
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0]?.state, 'cancelled')
    assert.equal(jobs[0]?.output, 'running step 1')

    const combined = await listShellJobsForSession({
      sessionId: sid,
      isStreaming: false,
      manager: {
        getAllJobs: () => [
          {
            id: `call-interrupted`,
            type: 'bash',
            status: 'cancelled',
            command: 'sleep 20',
            startTime: 1_000,
            endTime: 6_000
          }
        ],
        getRunningJobs: () => [],
        cancel: () => false
      }
    })
    assert.equal(
      combined.length,
      1,
      'finished managed job must not be duplicated as fg:call-interrupted'
    )
  } finally {
    clearForegroundShellJobs(sid)
  }
})

test('collectRemoteSkillPackageLayout reuses sharedRootMemo across multi-skill plugins and caches unchanged file hashes', () => {
  const tempPlugin = mkdtempSync(join(tmpdir(), 'phi-audit-plugin-'))
  try {
    const libDir = join(tempPlugin, 'lib')
    const skillA = join(tempPlugin, 'skills', 'alpha')
    const skillB = join(tempPlugin, 'skills', 'beta')
    rmSync(tempPlugin, { recursive: true, force: true })
    // Re-create nested structure cleanly
    mkdirSync(libDir, { recursive: true })
    mkdirSync(skillA, { recursive: true })
    mkdirSync(skillB, { recursive: true })
    writeFileSync(join(libDir, '_common.py'), 'SHARED = 42\n')
    writeFileSync(join(skillA, 'SKILL.md'), '---\nname: alpha\ndescription: a\n---\n')
    writeFileSync(join(skillB, 'SKILL.md'), '---\nname: beta\ndescription: b\n---\n')

    const memo = new Map()
    const layoutA = collectRemoteSkillPackageLayout(skillA, { allowedRoot: tempPlugin }, memo)
    const layoutB = collectRemoteSkillPackageLayout(skillB, { allowedRoot: tempPlugin }, memo)
    assert.ok(layoutA && layoutB)
    assert.equal(layoutA.skillSubdir, 'skills/alpha')
    assert.equal(layoutB.skillSubdir, 'skills/beta')
    assert.equal(
      layoutA.sharedFiles,
      layoutB.sharedFiles,
      'shared plugin files reference must be shared across skills via memo'
    )

    const filesA1 = collectRemoteSkillBundleFiles(skillA, { allowedRoot: tempPlugin })
    const filesA2 = collectRemoteSkillBundleFiles(skillA, { allowedRoot: tempPlugin })
    assert.equal(
      filesA1[0]?.content,
      filesA2[0]?.content,
      'stat-cached file Buffer must be reused without re-reading disk'
    )
  } finally {
    rmSync(tempPlugin, { recursive: true, force: true })
  }
})

test('SessionNotebookMemory isolates per-session notebook focus, multi-notebook fallback, and session deletion', () => {
  const memory = new SessionNotebookMemory()
  const tab1: WorkspaceFileTab = {
    id: 'nb:p1:/proj/a.ipynb',
    path: '/proj/a.ipynb',
    name: 'a.ipynb',
    status: 'a.ipynb',
    kind: 'notebook'
  }
  const tab2: WorkspaceFileTab = {
    id: 'nb:p1:/proj/b.ipynb',
    path: '/proj/b.ipynb',
    name: 'b.ipynb',
    status: 'b.ipynb',
    kind: 'notebook'
  }
  memory.remember('phi-session:s1', tab1.id)
  memory.remember('phi-session:s1', tab2.id)
  memory.remember('phi-session:s2', tab1.id)

  assert.equal(memory.resolveForSession('phi-session:s1', [tab1, tab2])?.id, tab2.id)
  assert.equal(memory.resolveForSession('phi-session:s2', [tab1, tab2])?.id, tab1.id)

  // Closing tab2 in s1 falls back to tab1 instead of forgetting s1's open notebook!
  memory.forgetTab(tab2.id, [tab1])
  assert.equal(memory.resolveForSession('phi-session:s1', [tab1])?.id, tab1.id)

  // Explicitly focusing conversation tab clears active notebook view for s1 without affecting s2
  memory.focusConversation('phi-session:s1')
  assert.equal(memory.resolveForSession('phi-session:s1', [tab1]), undefined)
  assert.equal(memory.resolveForSession('phi-session:s2', [tab1])?.id, tab1.id)

  memory.deleteSession('phi-session:s2')
  assert.equal(memory.resolveForSession('phi-session:s2', [tab1]), undefined)
})

test('shouldPrefetchProjectSessions skips collapsed SSH projects while prefetching local or expanded SSH projects', () => {
  assert.equal(shouldPrefetchProjectSessions(false, false, true), false)
  assert.equal(shouldPrefetchProjectSessions(true, false, true), true)
  assert.equal(shouldPrefetchProjectSessions(false, false, false), true)
  assert.equal(shouldPrefetchProjectSessions(true, true, false), false)
})

test('reduceAgentEventBatch records O(1) content revision for tool_execution_update and tail revision for active-turn tool starts', () => {
  const initial = createAgentEventReducerState([
    { id: 'u1', role: 'user', content: 'run analysis' }
  ])
  const afterStart = reduceAgentEventBatch(initial, [
    {
      type: 'tool_execution_start',
      toolCallId: 'tool-1',
      toolName: 'bash',
      args: { command: 'echo hi' }
    }
  ])
  assert.equal(
    sharesTranscriptTailRevision(initial.messages, afterStart.messages, 0),
    true,
    'active-turn tool_execution_start (< 16384 items) must certify O(tail) projection'
  )

  const afterUpdate = reduceAgentEventBatch(afterStart, [
    {
      type: 'tool_execution_update',
      toolCallId: 'tool-1',
      toolName: 'bash',
      partialResult: 'chunk 1'
    }
  ])
  assert.equal(
    transcriptStructureKey(afterStart.messages),
    transcriptStructureKey(afterUpdate.messages),
    'tool_execution_update must preserve transcriptStructureKey for O(1) projection'
  )
})

test('resolveStreamingMarkdownPathReferences does not pollute LRU block cache with streaming tail snapshots', () => {
  // Warm one real cached entry
  const settledBlock = 'See `src/settled.ts` for details.'
  const settledPaths = collectCachedBlockLocalPaths(settledBlock, '/repo')
  assert.ok(settledPaths.length > 0)

  // Stream 600 intermediate tail tokens (> 512 LRU limit)
  let prev = null
  for (let i = 0; i < 600; i += 1) {
    prev = resolveStreamingMarkdownPathReferences({
      blocks: [settledBlock, `Streaming token ${i} \`src/part_${i}.ts\``],
      frozenBlocks: [settledBlock],
      cwd: '/repo',
      remoteProject: null,
      previousState: prev,
      isStreaming: true
    })
  }

  // The settled block's exact cached array reference must still be intact in the 512-entry LRU!
  const afterStreaming = collectCachedBlockLocalPaths(settledBlock, '/repo')
  assert.equal(
    afterStreaming,
    settledPaths,
    '600 streaming tail tokens must not evict settled blocks from the 512-entry LRU cache'
  )
})

test('appSnackbarStore publishes and dismisses notices to subscribers outside App root state', () => {
  let notifications = 0
  const unsubscribe = subscribeAppSnackbarNotice(() => {
    notifications += 1
  })
  try {
    dismissAppSnackbarNotice()
    notifications = 0
    publishAppSnackbarNotice('Saved changes', 'success')
    assert.equal(notifications, 1)
    assert.equal(getAppSnackbarNotice()?.message, 'Saved changes')
    assert.equal(getAppSnackbarNotice()?.severity, 'success')
    dismissAppSnackbarNotice()
    assert.equal(notifications, 2)
    assert.equal(getAppSnackbarNotice(), null)
  } finally {
    unsubscribe()
  }
})

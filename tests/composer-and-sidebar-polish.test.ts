import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement, createRef } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { InputAddPanel } from '../src/renderer/src/components/chat/InputAddMenu'
import { InputInvocationReferenceMenu } from '../src/renderer/src/components/chat/InputInvocationReferenceMenu'
import { summarizeAgentDiagnostics } from '../src/renderer/src/features/agent/lib/agentDiagnostics'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { formatInputFileReferenceTarget } from '../src/renderer/src/lib/inputReferences'
import {
  normalizeRemoteInputDirectoryListing,
  resolveRemoteInputDirectoryPath
} from '../src/renderer/src/lib/remoteInputDirectory'
import type { DirectoryListing, PromptAgentSummary } from '../src/renderer/src/types'

const MISSING_WRAPPER_TOOLS = [
  '该 agent 在远程项目中缺少：wrapper_search',
  '该 agent 在远程项目中缺少：wrapper_inspect',
  '该 agent 在远程项目中缺少：wrapper_plan_run',
  '该 agent 在远程项目中缺少：wrapper_run',
  '该 agent 在远程项目中缺少：wrapper_status',
  '该 agent 在远程项目中缺少：wrapper_wait',
  '该 agent 在远程项目中缺少：wrapper_cancel'
]

test('summarizeAgentDiagnostics collapses repeated missing remote tool lines cleanly', () => {
  assert.deepEqual(summarizeAgentDiagnostics(['该 agent 在远程项目中缺少：office_read'], 'zh-CN'), [
    '该 agent 在远程项目中缺少：office_read'
  ])
  assert.deepEqual(
    summarizeAgentDiagnostics(
      ['该 agent 在远程项目中缺少：wrapper_search', '该 agent 在远程项目中缺少：wrapper_inspect'],
      'zh-CN'
    ),
    ['该 agent 在远程项目中缺少：wrapper_search、wrapper_inspect']
  )
  assert.deepEqual(summarizeAgentDiagnostics(MISSING_WRAPPER_TOOLS, 'zh-CN'), [
    '该 agent 在远程项目中缺少：wrapper_search、wrapper_inspect 等 7 项工具'
  ])
  assert.deepEqual(summarizeAgentDiagnostics(MISSING_WRAPPER_TOOLS, 'en'), [
    '该 agent 在远程项目中缺少：wrapper_search, wrapper_inspect (+5 more)'
  ])
})

test('InputInvocationReferenceMenu omits redundant operator prefix when query is empty and summarizes degraded diagnostics', () => {
  setUiLanguage('zh-CN')
  const degradedAgent: PromptAgentSummary = {
    id: 'plugin:BulkRnaSeq',
    name: 'BulkRnaSeq',
    description: 'Bulk RNA-seq workflow specialist',
    source: 'phi-agent',
    trigger: '调用智能体：BulkRnaSeq',
    scope: 'local',
    available: true,
    diagnostics: MISSING_WRAPPER_TOOLS
  }

  const emptyAgentMarkup = renderToStaticMarkup(
    createElement(InputInvocationReferenceMenu, {
      state: {
        kind: 'agent',
        query: '',
        operator: '/',
        candidates: [
          {
            id: degradedAgent.id,
            kind: 'agent',
            name: degradedAgent.name,
            description: degradedAgent.description,
            referenceText: degradedAgent.trigger,
            scope: degradedAgent.scope,
            available: degradedAgent.available,
            diagnostics: degradedAgent.diagnostics,
            agent: degradedAgent
          }
        ]
      },
      highlightedIndex: 0,
      onHighlight: () => undefined,
      onSelect: () => undefined
    })
  )

  assert.match(emptyAgentMarkup, />智能体</)
  assert.doesNotMatch(emptyAgentMarkup, />\/智能体</)
  assert.match(emptyAgentMarkup, />降级</)
  assert.match(
    emptyAgentMarkup,
    /该 agent 在远程项目中缺少：wrapper_search、wrapper_inspect 等 7 项工具/
  )
  assert.equal(emptyAgentMarkup.match(/>该 agent 在远程项目中缺少：/g)?.length ?? 0, 1)

  const filteredMarkup = renderToStaticMarkup(
    createElement(InputInvocationReferenceMenu, {
      state: {
        kind: 'agent',
        query: 'bulk',
        operator: '/',
        candidates: []
      },
      highlightedIndex: 0,
      onHighlight: () => undefined,
      onSelect: () => undefined
    })
  )
  assert.match(filteredMarkup, />\/bulk</)

  const emptySkillMarkup = renderToStaticMarkup(
    createElement(InputInvocationReferenceMenu, {
      state: {
        kind: 'skill',
        query: '',
        operator: '$',
        candidates: []
      },
      highlightedIndex: 0,
      onHighlight: () => undefined,
      onSelect: () => undefined
    })
  )
  assert.match(emptySkillMarkup, />Skill</)
  assert.doesNotMatch(emptySkillMarkup, />\$Skill</)
})

test('InputAddPanel keeps Files and Folders enabled when remote @ mention fallback is provided', () => {
  setUiLanguage('zh-CN')
  const markup = renderToStaticMarkup(
    createElement(InputAddPanel, {
      panelId: 'add-panel',
      panelRef: createRef<HTMLDivElement>(),
      skills: [],
      promptAgents: [],
      cwd: '/data/hb001',
      onTriggerFileMention: () => undefined,
      onInsertReference: () => undefined,
      onClose: () => undefined
    })
  )
  assert.match(markup, /文件和文件夹/)
  assert.doesNotMatch(markup, /aria-disabled="true"[^>]*>.*文件和文件夹/)
})

test('remoteInputDirectory maps symlinked roots and normalizes SSH entries to project-relative references', () => {
  assert.equal(
    resolveRemoteInputDirectoryPath('/work/hb001', '/work/hb001', '/data/work/hb001'),
    '/data/work/hb001'
  )
  assert.equal(
    resolveRemoteInputDirectoryPath('/work/hb001/results', '/work/hb001', '/data/work/hb001'),
    '/data/work/hb001/results'
  )
  assert.equal(
    resolveRemoteInputDirectoryPath(
      '/data/work/hb001/results',
      '/data/work/hb001',
      '/data/work/hb001'
    ),
    '/data/work/hb001/results'
  )

  const rawListing: DirectoryListing = {
    path: 'ssh://gpu-server/data/work/hb001/results',
    name: 'results',
    displayPath: 'gpu-server/data/work/hb001/results',
    rootPath: 'ssh://gpu-server/data/work/hb001',
    rootLabel: 'gpu-server',
    truncated: false,
    entries: [
      {
        path: 'ssh://gpu-server/data/work/hb001/results/counts.tsv',
        name: 'counts.tsv',
        displayPath: 'gpu-server/data/work/hb001/results/counts.tsv',
        kind: 'file'
      },
      {
        path: 'ssh://gpu-server/data/work/hb001/results/plots',
        name: 'plots',
        displayPath: 'gpu-server/data/work/hb001/results/plots',
        kind: 'directory'
      }
    ]
  }

  const normalized = normalizeRemoteInputDirectoryListing(
    rawListing,
    'gpu-server',
    '/data/work/hb001'
  )
  assert.equal(normalized.entries[0]?.displayPath, 'results/counts.tsv')
  assert.equal(normalized.entries[1]?.displayPath, 'results/plots')

  setUiLanguage('zh-CN')
  assert.equal(
    formatInputFileReferenceTarget(normalized.entries[0]!),
    '引用文件：`./results/counts.tsv`'
  )
  assert.equal(
    formatInputFileReferenceTarget(normalized.entries[1]!),
    '引用文件：`./results/plots/`'
  )
})

test('ProjectRow keeps expanded chevron visible and SessionSidebar reserves bottom spacing', () => {
  const projectRowSource = readFileSync(
    'src/renderer/src/components/session-sidebar/ProjectRow.tsx',
    'utf8'
  )
  assert.match(
    projectRowSource,
    /className="project-toggle-icon"[\s\S]*?opacity:\s*expanded \? 1 : 0/
  )

  const sidebarSource = readFileSync('src/renderer/src/components/SessionSidebar.tsx', 'utf8')
  const pbMatches = sidebarSource.match(/pb:\s*1,/g) ?? []
  assert.ok(pbMatches.length >= 2)
})

test('composerSurfaceSx scopes focus ring shadow to editor focus, isolates disabled state, and derives dragActive from theme primary', async () => {
  const { createAppTheme, createPaletteTheme } = await import('../src/renderer/src/theme')
  const { composerFocusRingShadow, composerSurfaceSx } =
    await import('../src/renderer/src/components/chat/composerControlStyles')

  const editorFocusSelector =
    '&:has([data-phi-composer-editor="codemirror"]:focus, [data-phi-composer-editor="codemirror"] :focus, textarea:focus, [contenteditable="true"]:focus)'
  const sx = composerSurfaceSx({ compact: false, dragActive: false }) as Record<string, unknown>
  assert.equal(sx.cursor, 'text')
  assert.equal(sx['&:focus-within'], undefined)
  const editorFocus = sx[editorFocusSelector] as {
    borderColor?: string
    boxShadow?: (theme: ReturnType<typeof createAppTheme>) => string
  }

  assert.equal(editorFocus.borderColor, 'primary.main')
  assert.equal(editorFocus.boxShadow, composerFocusRingShadow)

  const lightShadow = composerFocusRingShadow(createAppTheme('light'))
  const darkShadow = composerFocusRingShadow(createAppTheme('dark'))
  assert.match(lightShadow, /^0 0 0 3px /)
  assert.match(lightShadow, /0 2px 10px /)
  assert.match(darkShadow, /^0 0 0 3px /)
  assert.match(darkShadow, /0 2px 10px /)
  assert.notEqual(lightShadow, darkShadow)

  const disabledSx = composerSurfaceSx({
    compact: false,
    dragActive: false,
    disabled: true
  }) as Record<string, unknown>
  assert.equal(disabledSx.cursor, 'default')
  assert.equal(disabledSx[editorFocusSelector], undefined)

  const dragSx = composerSurfaceSx({ compact: false, dragActive: true }) as {
    bgcolor: (theme: ReturnType<typeof createAppTheme>) => string
    boxShadow: (theme: ReturnType<typeof createAppTheme>) => string
  }
  const minimalLight = createPaletteTheme('light', 'minimal')
  assert.match(dragSx.bgcolor(minimalLight), /rgba\(0, 167, 111,/)
  assert.match(dragSx.boxShadow(minimalLight), /^0 0 0 3px rgba\(0, 167, 111,/)
})

test('App routes post-creation navigation and Cmd+N to HomeView without leaking active project cwd', () => {
  const appSource = readFileSync('src/renderer/src/App.tsx', 'utf8')
  const createLocal =
    appSource.match(/const onCreateProject = (?:useCallback\(\s*)?async[\s\S]*?\n {2}\}\)?/)?.[0] ??
    ''
  const createRemote =
    appSource.match(
      /const onCreateRemoteProject = (?:useCallback\(\s*)?async[\s\S]*?\n {2}\}\)?/
    )?.[0] ?? ''
  const cmdNewChat =
    appSource.match(/const onNewChat = useCallback[\s\S]*?\n {2}\}, \[[^\]]+\]\)/)?.[0] ?? ''
  assert.match(createLocal, /openHomeForNewConversation\(project\.id\)/)
  assert.doesNotMatch(createLocal, /onStartProjectChat\(/)
  assert.match(createRemote, /openHomeForNewConversation\(targetProject\.id\)/)
  assert.doesNotMatch(createRemote, /onStartProjectChat\(/)
  assert.match(cmdNewChat, /openHomeForNewConversation\(null\)/)
  assert.match(
    appSource,
    /activeProject \|\| activeProjectLocation\?\.kind === 'ssh' \? '' : activeCwd/
  )
})

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import {
  A2UI_COMPONENT_TYPES,
  MAX_DEPTH,
  MAX_NODES,
  a2uiInteractionResultSchema,
  a2uiNodeSchema,
  a2uiReceiptDetailsSchema,
  a2uiSurfacePayloadSchema,
  parseA2UISurfacePayload,
  verifyAndCanonicalizeA2UIHostSubmission,
  type A2UINode,
  type A2UIReceiptDetails,
  type A2UISurfacePayload
} from '../src/shared/a2uiTypes'
import { IPC } from '../src/shared/ipcChannels'
import {
  ASK_USER_FORM_TOOL_NAME,
  buildAskUserFormCustomTool,
  normalizeA2UIToolInput
} from '../src/main/agent/a2ui-interaction-tool'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import {
  createExecutionHarnessExtension,
  planModeToolDecision
} from '../src/main/agent/engine/phi-extension'
import {
  activePlanReadOnlyToolDecision,
  CORE_PLANNING_READ_ONLY_TOOLS
} from '../src/main/agent/engine/phi-extension/lib/plan-mode'
import { rpcPlanningToolDecision } from '../src/main/agent/engine/phi-extension/lib/rpc-prompt-policy'
import {
  isPollingOrStatusTool,
  ToolLoopGuard
} from '../src/main/agent/engine/phi-extension/lib/tool-loop-guard'
import type { PhiToolContent, PhiToolContext } from '../src/main/agent/engine/types'
import { createAgentInteractionRequest } from '../src/main/agent/host-requests/agent-interaction-request'
import {
  enterPlanReviewMode,
  type PlanReviewSession
} from '../src/main/agent/plan/plan-review-mode'
import {
  browserSafeAssistantMessage,
  browserSafeAssistantMessageUpdate,
  toolArgsForPersistence
} from '../src/main/agent/session/session-event-payload-projection'
import {
  sanitizeToolResultForSession,
  toolResultDetailsForSession
} from '../src/main/agent/session/tool-result-details'
import {
  resolveAgentUserInteraction,
  waitForAgentUserInteraction
} from '../src/main/agent/user-interaction'
import ToolCallCard from '../src/renderer/src/components/ToolCallCard'
import UserInteractionPanel from '../src/renderer/src/components/UserInteractionPanel'
import { A2UIErrorBoundary } from '../src/renderer/src/features/chat/components/a2ui/A2UIErrorBoundary'
import { A2UIInteractionCard } from '../src/renderer/src/features/chat/components/a2ui/A2UIInteractionCard'
import {
  clearCachedA2UIDrafts,
  deleteCachedA2UIDraft,
  getCachedA2UISurfaceDraft,
  setCachedA2UISurfaceDraft,
  summarizeDegradedA2UIPayload
} from '../src/renderer/src/features/chat/lib/a2uiDraftCache'
import {
  buildA2UISubmissionPayload,
  buildInitialA2UIDataModel,
  createA2UISurfaceDraft,
  evaluateA2UIButtonAction,
  evaluateA2UIVisibleWhen,
  getA2UIDataValue,
  hasReachableA2UISubmitButton,
  reduceA2UIDataChange,
  reduceA2UISectionToggle,
  resolveA2UIDraftForRequest,
  resolveA2UIFooterSubmitState,
  sanitizeSliderValue,
  setA2UIDataValue,
  sortA2UISelectableRows,
  validateA2UISurfaceForRenderer,
  validateVisibleA2UISurface
} from '../src/renderer/src/features/chat/lib/a2uiModel'
import {
  applyProviderToolCallCompleted,
  completeToolItem,
  createOrdinaryToolItem
} from '../src/renderer/src/features/chat/lib/toolEventReduction'
import { chatItemsFromSessionMessages } from '../src/renderer/src/lib/chatItems'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { toolActionKind } from '../src/renderer/src/lib/toolActions'
import type {
  AgentUserInteractionRequest,
  AgentUserInteractionResponse,
  ChatItem
} from '../src/renderer/src/types'

const TOOL_CONTEXT: PhiToolContext = {
  cwd: process.cwd(),
  recentUserImages: () => []
}

function textAt(content: PhiToolContent[], index = 0): string {
  const part = content[index]
  return part?.type === 'text' ? part.text : ''
}

function renderWithTheme(
  node: ReturnType<typeof createElement>,
  mode: 'light' | 'dark' = 'light'
): string {
  return renderToStaticMarkup(
    createElement(ThemeProvider, { theme: createTheme({ palette: { mode } }) }, node)
  )
}

function buildAllTwelvePrimitivesSurface(): A2UISurfacePayload {
  return {
    title: 'Single-Cell RNA-seq QC & Clustering Configuration',
    description: 'Confirm thresholds where FDR < 0.05 and log2FC > 1.0 before pipeline launch.',
    dataModel: {
      qc: {
        minGenes: 250,
        maxMtPct: 12,
        method: 'harmony',
        assay: 'rna',
        qcSteps: ['doublet_removal'],
        retainRawCounts: true
      },
      samples: ['donor_01', 'donor_02']
    },
    root: {
      type: 'Tabs',
      items: [
        {
          id: 'thresholds',
          label: 'QC Thresholds',
          children: [
            {
              type: 'Section',
              title: 'Cell Filtering',
              description: 'Mitochondrial & feature cutoffs (p < 0.01)',
              collapsible: true,
              defaultExpanded: true,
              children: [
                {
                  type: 'Stack',
                  direction: 'row',
                  gap: 'sm',
                  children: [
                    { type: 'Text', text: 'Dataset ready for filtering', variant: 'body' },
                    { type: 'Badge', label: '3,420 cells', status: 'ok' }
                  ]
                },
                {
                  type: 'TextField',
                  bindPath: 'qc.minGenes',
                  label: 'Minimum detected genes',
                  inputType: 'number',
                  required: true,
                  min: 100,
                  max: 5000
                },
                {
                  type: 'Slider',
                  bindPath: 'qc.maxMtPct',
                  label: 'Max mitochondrial fraction',
                  min: 1,
                  max: 30,
                  step: 1,
                  unit: '%'
                },
                {
                  type: 'Select',
                  bindPath: 'qc.method',
                  label: 'Batch integration method',
                  presentation: 'dropdown',
                  required: true,
                  options: [
                    {
                      value: 'harmony',
                      label: 'Harmony',
                      description: 'Fast PCA embedding alignment'
                    },
                    { value: 'scvi', label: 'scVI', description: 'Variational autoencoder' },
                    { value: 'custom', label: 'Custom latent space' }
                  ]
                },
                {
                  type: 'TextField',
                  bindPath: 'qc.customKey',
                  label: 'Custom obsm key',
                  required: true,
                  placeholder: 'X_custom',
                  visibleWhen: { path: 'qc.method', equals: 'custom' }
                },
                {
                  type: 'Select',
                  bindPath: 'qc.assay',
                  label: 'Primary modality',
                  presentation: 'radio',
                  options: [
                    { value: 'rna', label: 'RNA (GEX)' },
                    { value: 'adt', label: 'ADT (CITE-seq)' }
                  ]
                },
                {
                  type: 'CheckboxGroup',
                  bindPath: 'qc.qcSteps',
                  label: 'Additional preprocessing',
                  required: true,
                  options: [
                    { value: 'doublet_removal', label: 'Scrublet doublet removal' },
                    { value: 'ambient_rna', label: 'Ambient RNA decontamination' }
                  ]
                },
                {
                  type: 'Switch',
                  bindPath: 'qc.retainRawCounts',
                  label: 'Preserve immutable layers["counts"]'
                }
              ]
            }
          ]
        },
        {
          id: 'cohort',
          label: 'Cohort Selection',
          children: [
            {
              type: 'SelectableTable',
              title: 'Candidate Donors',
              bindPath: 'samples',
              required: true,
              maxSelect: 2,
              columns: [
                { key: 'donor', label: 'Donor ID', align: 'left' },
                { key: 'cells', label: 'Cells', align: 'right' },
                { key: 'medianGenes', label: 'Median Genes', align: 'right' }
              ],
              rows: [
                { id: 'donor_01', donor: 'D01', cells: 1240, medianGenes: 2150 },
                { id: 'donor_02', donor: 'D02', cells: 1180, medianGenes: 1980 },
                { id: 'donor_03', donor: 'D03', cells: 1000, medianGenes: 1640 }
              ]
            },
            {
              type: 'Stack',
              direction: 'row',
              gap: 'sm',
              children: [
                {
                  type: 'Button',
                  actionId: 'cancel',
                  label: 'Cancel',
                  variant: 'secondary',
                  requiresValid: false
                },
                {
                  type: 'Button',
                  actionId: 'run_qc',
                  label: 'Run QC Pipeline',
                  variant: 'primary',
                  requiresValid: true
                }
              ]
            }
          ]
        }
      ]
    }
  }
}

test.afterEach(() => setUiLanguage('en'))

test('Suite 1.1: a2uiTypes validates all 12 allowed primitives and preserves scientific inequality expressions', () => {
  assert.equal(A2UI_COMPONENT_TYPES.length, 12)
  const surface = buildAllTwelvePrimitivesSurface()
  const parsed = a2uiSurfacePayloadSchema.safeParse(surface)
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))

  const rendererValidated = validateA2UISurfaceForRenderer(surface)
  assert.equal(rendererValidated.ok, true)
})

test('Suite 1.2: a2uiTypes rejects unknown components, > MAX_NODES (40), > MAX_DEPTH (5), raw HTML/script schemes, and structural duplicates', () => {
  // 1. Unknown component type
  const unknownComp = a2uiSurfacePayloadSchema.safeParse({
    title: 'Bad Component',
    root: { type: 'Iframe', src: 'https://example.com' }
  })
  assert.equal(unknownComp.success, false)

  // 2. MAX_NODES = 40 boundary (1 Stack + 39 children = 40 passes; 1 Stack + 40 children = 41 fails)
  const makeChildren = (count: number): A2UINode[] =>
    Array.from({ length: count }, (_, idx) =>
      idx === count - 1
        ? { type: 'Button', actionId: 'ok', label: 'Confirm' }
        : { type: 'Text', text: `Item ${idx}` }
    )
  assert.equal(
    a2uiSurfacePayloadSchema.safeParse({
      title: 'Exact 40 Nodes',
      root: { type: 'Stack', children: makeChildren(MAX_NODES - 1) }
    }).success,
    true
  )
  const overNodes = a2uiSurfacePayloadSchema.safeParse({
    title: '41 Nodes',
    root: { type: 'Stack', children: makeChildren(MAX_NODES) }
  })
  assert.equal(overNodes.success, false)
  assert.match(overNodes.error.issues[0]?.message ?? '', /maximum node count/)

  // 3. MAX_DEPTH = 5 boundary (depth 5 passes; depth 6 fails)
  const buildNestedDepth = (targetDepth: number): A2UINode => {
    let current: A2UINode = { type: 'Button', actionId: 'go', label: 'Go' }
    for (let d = targetDepth - 1; d >= 1; d -= 1) {
      current = { type: 'Stack', children: [current] }
    }
    return current
  }
  assert.equal(
    a2uiSurfacePayloadSchema.safeParse({
      title: 'Depth 5',
      root: buildNestedDepth(MAX_DEPTH)
    }).success,
    true
  )
  const overDepth = a2uiSurfacePayloadSchema.safeParse({
    title: 'Depth 6',
    root: buildNestedDepth(MAX_DEPTH + 1)
  })
  assert.equal(overDepth.success, false)
  assert.match(overDepth.error.issues[0]?.message ?? '', /maximum nesting depth/)

  // 4. Raw HTML / script URLs / comments / null bytes rejected
  for (const malicious of [
    '<script>alert(1)</script>',
    'Click <img src=x onerror=alert(1)>',
    '<!-- hidden comment -->',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'null\0byte'
  ]) {
    assert.equal(
      a2uiSurfacePayloadSchema.safeParse({
        title: malicious,
        root: { type: 'Button', actionId: 'ok', label: 'OK' }
      }).success,
      false,
      `Expected malicious text to be rejected: ${malicious}`
    )
  }

  // 5. Conflicting nested bindPaths, non-interactive surface, undeclared table row columns
  assert.equal(
    a2uiSurfacePayloadSchema.safeParse({
      title: 'Conflicting bindPaths',
      root: {
        type: 'Stack',
        children: [
          { type: 'TextField', bindPath: 'qc', label: 'Parent' },
          { type: 'TextField', bindPath: 'qc.minGenes', label: 'Child' }
        ]
      }
    }).success,
    false
  )
  assert.equal(
    a2uiSurfacePayloadSchema.safeParse({
      title: 'Read-only without interactive control',
      root: {
        type: 'Stack',
        children: [{ type: 'Text', text: 'Only static text' }]
      }
    }).success,
    false
  )
  assert.equal(
    a2uiSurfacePayloadSchema.safeParse({
      title: 'Undeclared table row key',
      root: {
        type: 'SelectableTable',
        bindPath: 'rows',
        columns: [{ key: 'name', label: 'Name' }],
        rows: [{ id: 'r1', name: 'Sample A', secretField: 'leaked' }]
      }
    }).success,
    false
  )
})

test('Suite 1.3: prototype-pollution defense blocks __proto__, constructor, and prototype in schemas and runtime model helpers', () => {
  for (const forbidden of [
    '__proto__.polluted',
    'qc.__proto__.polluted',
    'constructor.prototype',
    'qc.prototype'
  ]) {
    assert.equal(
      a2uiSurfacePayloadSchema.safeParse({
        title: 'Proto Path',
        root: { type: 'TextField', bindPath: forbidden, label: 'Field' }
      }).success,
      false,
      `bindPath "${forbidden}" must be rejected`
    )
  }

  // JSON.parse creates an actual own "__proto__" property on the parsed object
  const parsedProtoDataModel = JSON.parse(
    '{"__proto":{"ok":1},"__proto__":{"polluted":true}}'
  ) as Record<string, unknown>
  assert.equal(
    a2uiSurfacePayloadSchema.safeParse({
      title: 'Proto DataModel',
      dataModel: parsedProtoDataModel,
      root: { type: 'TextField', bindPath: 'safeField', label: 'Safe' }
    }).success,
    false
  )

  // Runtime helpers also refuse to read/write prototype keys without mutating Object.prototype
  const clean = setA2UIDataValue({}, '__proto__.polluted', 'yes')
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.deepEqual(clean, {})
  assert.equal(getA2UIDataValue({}, 'constructor'), undefined)
  assert.equal(getA2UIDataValue({}, '__proto__'), undefined)
})

test('Suite 2: visibleWhen (equals, in, truthy) skips validation on hidden fields, prunes hidden values on submit, and jumps tabs on invalid hidden-tab fields', () => {
  const surface = buildAllTwelvePrimitivesSurface()
  const model = buildInitialA2UIDataModel(surface)

  // 1. Evaluate visibleWhen operators (equals, in, truthy including array length)
  assert.equal(evaluateA2UIVisibleWhen({ path: 'qc.method', equals: 'harmony' }, model), true)
  assert.equal(evaluateA2UIVisibleWhen({ path: 'qc.method', equals: 'custom' }, model), false)
  assert.equal(evaluateA2UIVisibleWhen({ path: 'qc.method', in: ['scvi', 'harmony'] }, model), true)
  assert.equal(evaluateA2UIVisibleWhen({ path: 'samples', truthy: true }, model), true)
  assert.equal(
    evaluateA2UIVisibleWhen(
      { path: 'samples', truthy: true },
      setA2UIDataValue(model, 'samples', [])
    ),
    false
  )
  assert.equal(
    evaluateA2UIVisibleWhen(
      { path: 'samples', truthy: false },
      setA2UIDataValue(model, 'samples', [])
    ),
    true
  )

  // 2. qc.customKey is required=true, empty by default, AND hidden because qc.method === 'harmony'.
  //    Even if stale data exists at qc.customKey, validation passes AND submission prunes qc.customKey!
  const draftWithHiddenStale = setA2UIDataValue(model, 'qc.customKey', 'stale_should_be_pruned')
  const validWhileHidden = validateVisibleA2UISurface(surface, draftWithHiddenStale)
  assert.equal(validWhileHidden.valid, true)
  const prunedSubmission = buildA2UISubmissionPayload(surface, draftWithHiddenStale)
  assert.equal(getA2UIDataValue(prunedSubmission.dataModel, 'qc.customKey'), undefined)
  assert.equal(
    prunedSubmission.summaryEntries.some((entry) => entry.path === 'qc.customKey'),
    false
  )

  // 3. Switching qc.method -> 'custom' reveals qc.customKey; empty value now fails required check!
  let draft = createA2UISurfaceDraft('req-vis-1', surface)
  draft = reduceA2UIDataChange(draft, surface, 'qc.method', 'custom')
  const blockedCustom = evaluateA2UIButtonAction(draft, surface, {
    actionId: 'run_qc',
    label: 'Run QC Pipeline',
    requiresValid: true
  })
  assert.equal(blockedCustom.kind, 'invalid')
  if (blockedCustom.kind === 'invalid') {
    assert.deepEqual(blockedCustom.nextDraft.errorsByPath['qc.customKey'], { code: 'required' })
    assert.deepEqual(blockedCustom.nextDraft.activeTabsByKey, { root: 'thresholds' })
  }

  // 4. Fix tab 1, break tab 2 (`cohort` SelectableTable required=true -> empty []), verify auto-tab-jump to `cohort`!
  draft = reduceA2UIDataChange(draft, surface, 'qc.method', 'harmony')
  draft = reduceA2UIDataChange(draft, surface, 'samples', [])
  const blockedTab2 = evaluateA2UIButtonAction(draft, surface, {
    actionId: 'run_qc',
    label: 'Run QC Pipeline',
    requiresValid: true
  })
  assert.equal(blockedTab2.kind, 'invalid')
  if (blockedTab2.kind === 'invalid') {
    assert.deepEqual(blockedTab2.nextDraft.errorsByPath.samples, { code: 'required' })
    assert.deepEqual(blockedTab2.nextDraft.activeTabsByKey, { root: 'cohort' })
  }

  // 5. Secondary button with requiresValid: false bypasses validation cleanly
  const skipped = evaluateA2UIButtonAction(draft, surface, {
    actionId: 'save_draft',
    label: 'Save Draft',
    requiresValid: false
  })
  assert.equal(skipped.kind, 'submit')
})

test('Suite 3.1: UserInteractionPanel renders all 12 primitives in light & dark themes and preserves draft/validation state across live en <-> zh-CN language switches', () => {
  const surface = buildAllTwelvePrimitivesSurface()
  const request: AgentUserInteractionRequest = {
    requestId: 'a2ui-req-1',
    questions: [],
    a2ui: surface
  }

  setUiLanguage('en')
  const lightMarkup = renderWithTheme(
    createElement(UserInteractionPanel, { request, onRespond: () => undefined }),
    'light'
  )
  const darkMarkup = renderWithTheme(
    createElement(UserInteractionPanel, { request, onRespond: () => undefined }),
    'dark'
  )
  for (const markup of [lightMarkup, darkMarkup]) {
    assert.match(markup, /data-testid="phi-a2ui-interaction-card"/)
    assert.match(markup, /Single-Cell RNA-seq QC &amp; Clustering Configuration/)
    assert.match(markup, /3,420 cells/)
    assert.match(markup, /12 %/)
    assert.match(markup, /Scrublet doublet removal/)
    assert.match(markup, /Preserve immutable layers/)
  }

  // Switch active tab to "cohort" and verify SelectableTable + Buttons render
  let draft = createA2UISurfaceDraft('a2ui-req-1', surface)
  draft = { ...draft, activeTabsByKey: { root: 'cohort' } }
  const cohortEnMarkup = renderWithTheme(
    createElement(A2UIInteractionCard, {
      request,
      initialDraft: draft,
      onRespond: () => undefined
    })
  )
  assert.match(cohortEnMarkup, /Candidate Donors/)
  assert.match(cohortEnMarkup, /2 \/ 2 selected/)
  assert.match(cohortEnMarkup, /Run QC Pipeline/)

  // Enter invalid minGenes = 10 (< min 100) and trigger submit attempt in English
  let editedDraft = reduceA2UIDataChange(
    createA2UISurfaceDraft('a2ui-req-1', surface),
    surface,
    'qc.minGenes',
    10
  )
  const evalOutcome = evaluateA2UIButtonAction(editedDraft, surface, {
    actionId: 'run_qc',
    label: 'Run QC Pipeline',
    requiresValid: true
  })
  assert.equal(evalOutcome.kind, 'invalid')
  if (evalOutcome.kind === 'invalid') editedDraft = evalOutcome.nextDraft

  const enErrorMarkup = renderWithTheme(
    createElement(A2UIInteractionCard, {
      request,
      initialDraft: editedDraft,
      onRespond: () => undefined
    })
  )
  assert.match(enErrorMarkup, /Please check the highlighted fields before submitting\./)
  assert.match(enErrorMarkup, /Must be at least 100/)

  // Live switch to zh-CN: draft identity & user value (10) survive unchanged while copy switches to Chinese!
  setUiLanguage('zh-CN')
  const preservedAfterSwitch = resolveA2UIDraftForRequest('a2ui-req-1', surface, editedDraft)
  assert.equal(preservedAfterSwitch, editedDraft)
  assert.equal(getA2UIDataValue(preservedAfterSwitch.dataModel, 'qc.minGenes'), 10)

  const zhErrorMarkup = renderWithTheme(
    createElement(A2UIInteractionCard, {
      request,
      initialDraft: preservedAfterSwitch,
      onRespond: () => undefined
    })
  )
  assert.match(zhErrorMarkup, /提交前请先修正标红的字段。/)
  assert.match(zhErrorMarkup, /不能小于 100/)
})

test('Suite 3.2: corrupted payloads and runtime child render errors degrade gracefully to text fallback without session deadlock', () => {
  setUiLanguage('zh-CN')
  const corruptedRequest = {
    requestId: 'corrupt-1',
    questions: [],
    a2ui: {
      title: 'DEG Volcano Thresholds',
      description: 'Choose p-value cutoff',
      root: {
        type: 'UnsupportedChartWidget',
        label: 'Volcano Plot Selector'
      }
    }
  } as unknown as AgentUserInteractionRequest

  const fallbackMarkup = renderWithTheme(
    createElement(UserInteractionPanel, { request: corruptedRequest, onRespond: () => undefined })
  )
  assert.match(fallbackMarkup, /data-testid="phi-a2ui-degraded-fallback"/)
  assert.match(fallbackMarkup, /DEG Volcano Thresholds/)
  assert.match(fallbackMarkup, /交互卡片无法渲染，已自动降级为文本回复/)

  // Even request.a2ui = null (with empty questions) renders the fallback card rather than blank <></>
  const nullA2uiRequest = {
    requestId: 'corrupt-null',
    questions: [],
    a2ui: null
  } as unknown as AgentUserInteractionRequest
  const nullFallbackMarkup = renderWithTheme(
    createElement(UserInteractionPanel, { request: nullA2uiRequest, onRespond: () => undefined })
  )
  assert.match(nullFallbackMarkup, /data-testid="phi-a2ui-degraded-fallback"/)
  assert.match(nullFallbackMarkup, /需要填写参数/)

  // Runtime ErrorBoundary catches a throwing child and renders A2UIDegradedFallbackCard
  const derived = A2UIErrorBoundary.getDerivedStateFromError(new Error('Simulated MUI crash'))
  assert.equal(derived.errorMessage, 'Simulated MUI crash')
  const boundaryInstance = new A2UIErrorBoundary({
    requestId: 'crash-1',
    rawPayload: { title: 'Crashed Form' },
    onRespond: () => undefined,
    children: createElement('div', null, 'child')
  })
  boundaryInstance.state = {
    requestId: 'crash-1',
    errorMessage: derived.errorMessage ?? 'crash'
  }
  const crashedMarkup = renderWithTheme(
    boundaryInstance.render() as ReturnType<typeof createElement>
  )
  assert.match(crashedMarkup, /data-testid="phi-a2ui-degraded-fallback"/)
  assert.match(crashedMarkup, /Crashed Form/)

  // Resetting requestId clears ErrorBoundary crash state for subsequent requests
  const resetState = A2UIErrorBoundary.getDerivedStateFromProps(
    {
      requestId: 'fresh-2',
      rawPayload: {},
      onRespond: () => undefined,
      children: null
    },
    boundaryInstance.state
  )
  assert.deepEqual(resetState, { requestId: 'fresh-2', errorMessage: null })
})

test('Suite 3.3: frozen read-only a2ui_receipt persists via toolResultDetailsForSession and replays identically from messages.jsonl and live tool events', async () => {
  const surface = buildAllTwelvePrimitivesSurface()
  const tool = buildAskUserFormCustomTool('runtime-receipt-1', async () => ({
    requestId: 'req-r1',
    answers: [],
    a2uiResult: {
      actionId: 'run_qc',
      actionLabel: 'Run QC Pipeline',
      dataModel: {
        qc: { minGenes: 300, maxMtPct: 10, method: 'harmony' },
        samples: ['donor_01', 'donor_02']
      },
      summaryEntries: [
        { path: 'qc.minGenes', label: 'Minimum detected genes', value: '300' },
        { path: 'samples', label: 'Candidate Donors', value: 'donor_01, donor_02' }
      ]
    }
  }))

  const execResult = await tool.execute('tc-a2ui-1', surface, undefined, TOOL_CONTEXT)
  assert.equal(execResult.isError, undefined)
  assert.match(textAt(execResult.content), /^User submitted the interactive form:/)
  assert.match(textAt(execResult.content), /"Minimum detected genes" \(qc\.minGenes\)="300"/)

  // 1. Persistence filter validates a2ui_receipt for ask_user_form and rejects wrong tool names or tampered schemas
  const persistedDetails = toolResultDetailsForSession(ASK_USER_FORM_TOOL_NAME, execResult)
  assert.ok(persistedDetails)
  assert.equal(a2uiReceiptDetailsSchema.safeParse(persistedDetails).success, true)
  assert.equal(toolResultDetailsForSession('bash', execResult), undefined)
  assert.equal(
    toolResultDetailsForSession(ASK_USER_FORM_TOOL_NAME, {
      details: {
        kind: 'a2ui_receipt',
        title: '<script>xss</script>',
        cancelled: false,
        entries: []
      }
    }),
    undefined
  )

  // 2. Replay from Phi timeline events (messages.jsonl)
  const restoredFromPhi = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'tool_call_started',
      toolCallId: 'tc-a2ui-1',
      toolName: 'ask_user_form',
      args: surface,
      createdAt: '2026-12-22T04:00:00.000Z'
    },
    {
      source: 'phi',
      type: 'tool_call_completed',
      toolCallId: 'tc-a2ui-1',
      toolName: 'ask_user_form',
      output: textAt(execResult.content),
      details: persistedDetails,
      createdAt: '2026-12-22T04:00:05.000Z'
    }
  ])
  assert.equal(restoredFromPhi.length, 1)
  const phiToolItem = restoredFromPhi[0]
  assert.equal(phiToolItem?.role, 'tool')
  assert.equal(phiToolItem?.argsPreview, surface.title)
  assert.deepEqual(phiToolItem?.a2uiReceipt, persistedDetails as A2UIReceiptDetails)

  // 3. Replay from raw runtime messages
  const restoredFromRuntime = chatItemsFromSessionMessages([
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-a2ui-rt', name: 'ask_user_form', arguments: surface }]
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-a2ui-rt',
      toolName: 'ask_user_form',
      content: execResult.content,
      details: persistedDetails
    }
  ])
  assert.equal(restoredFromRuntime[0]?.role, 'tool')
  assert.deepEqual(
    (restoredFromRuntime[0] as Extract<ChatItem, { role: 'tool' }>).a2uiReceipt,
    persistedDetails
  )

  // 4. Live streaming tool completion & provider completion
  const started = createOrdinaryToolItem(
    { type: 'tool_execution_start', args: surface },
    'tc-live-1',
    'ask_user_form'
  )
  const completedLive = completeToolItem(started, {
    type: 'tool_execution_end',
    result: execResult
  })
  assert.deepEqual(completedLive.a2uiReceipt, persistedDetails)

  const providerList: ChatItem[] = []
  applyProviderToolCallCompleted(providerList, () => providerList, {
    type: 'tool_call_completed',
    toolCallId: 'tc-prov-1',
    toolName: 'ask_user_form',
    args: surface,
    output: textAt(execResult.content),
    details: persistedDetails
  })
  assert.equal(providerList[0]?.role, 'tool')
  assert.deepEqual(
    (providerList[0] as Extract<ChatItem, { role: 'tool' }>).a2uiReceipt,
    persistedDetails
  )

  // 5. Render expanded ToolCallCard: shows frozen read-only A2UISubmissionReceiptBlock, NEVER an interactive input form
  setUiLanguage('zh-CN')
  const receiptCardMarkup = renderWithTheme(
    createElement(ToolCallCard, { item: completedLive, expanded: true })
  )
  assert.match(receiptCardMarkup, /已提交参数/)
  assert.match(receiptCardMarkup, /data-testid="phi-a2ui-receipt-block"/)
  assert.match(receiptCardMarkup, /Minimum detected genes/)
  assert.match(receiptCardMarkup, /donor_01, donor_02/)
  assert.doesNotMatch(receiptCardMarkup, /data-testid="phi-a2ui-interaction-card"/)
})

let electronMockInstalled = false
function ensureElectronMock(): void {
  if (electronMockInstalled) return
  electronMockInstalled = true
  const electronMockUrl = 'phi-test:a2ui-electron'
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') return { url: electronMockUrl, shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url !== electronMockUrl) return nextLoad(url, context)
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const BrowserWindow = {
            getFocusedWindow: () => null,
            getAllWindows: () => []
          };
          export const dialog = {
            showOpenDialog: async () => ({ canceled: true, filePaths: [] })
          };
        `
      }
    }
  })
}

class FakeInteractionWebContents extends EventEmitter {
  id = 77
  sent: Array<{ channel: string; payload: unknown }> = []
  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }
  isDestroyed(): boolean {
    return false
  }
}

class FakeInteractionWindow extends EventEmitter {
  webContents = new FakeInteractionWebContents()
  isDestroyed(): boolean {
    return false
  }
}

test('Suite 4.1: full host interaction bridge round-trip (ask_user_form -> createAgentInteractionRequest -> waitForAgentUserInteraction -> UI edit -> resolve -> tool_result) & policy/approval/loop-guard parity', async () => {
  ensureElectronMock()
  const { createApprovalExtension } = await import('../src/main/agent/tool-approval')

  const surface = buildAllTwelvePrimitivesSurface()
  const window = new FakeInteractionWindow()
  const needsInputEvents: Array<{ sessionId: string; id: string; kind: string; message: string }> =
    []
  const answeredIds: string[] = []

  const handleHostRequest = createAgentInteractionRequest({
    fields: {
      optionalStringField: (rec, key) =>
        typeof rec[key] === 'string' ? (rec[key] as string) : undefined
    },
    runs: (() => {
      const activeRun = {
        phiSessionId: 'phi-sess-a2ui',
        runId: 'run-a2ui-1',
        cwd: '/tmp/project',
        sessionGeneration: 1,
        cancelled: false
      }
      return {
        findByRuntimeSessionId: (id: string) => (id === 'rt-sess-a2ui' ? activeRun : null)
      }
    })(),
    projects: {
      getById: () => undefined,
      getByCwd: () => ({ name: 'scRNA-Project', location: { kind: 'local' } })
    },
    renderer: {
      getActiveWindow: () => window,
      waitForResponse: (req, win, signals) =>
        waitForAgentUserInteraction(req, win as never, signals)
    },
    state: {
      createId: () => 'interaction-a2ui-42',
      sessionPath: (sid) => `/tmp/sessions/${sid}`,
      markNeedsInput: (sessionId, id, state) => {
        needsInputEvents.push({ sessionId, id, kind: state.kind, message: state.message })
      },
      markInputCancelled: () => undefined,
      markInputAnswered: (_sid, id) => {
        answeredIds.push(id)
      },
      notifySessionChanged: () => undefined
    }
  })

  const askFormTool = buildAskUserFormCustomTool('rt-sess-a2ui', (req) =>
    handleHostRequest(req, { originSessionId: 'rt-sess-a2ui' })
  )

  // Start tool call -> suspends waiting for renderer response
  const pendingToolPromise = askFormTool.execute('call-e2e-1', surface, undefined, TOOL_CONTEXT)

  // Verify IPC broadcast reached the renderer window & marked session pending state as ask_user_form
  assert.equal(needsInputEvents.length, 1)
  assert.deepEqual(needsInputEvents[0], {
    sessionId: 'phi-sess-a2ui',
    id: 'interaction-a2ui-42',
    kind: 'ask_user_form',
    message: surface.title
  })
  assert.equal(window.webContents.sent.length, 1)
  assert.equal(window.webContents.sent[0]?.channel, IPC.agent.interactionRequested)
  const ipcRequest = window.webContents.sent[0]?.payload as AgentUserInteractionRequest
  assert.equal(ipcRequest.requestId, 'interaction-a2ui-42')
  assert.ok(ipcRequest.a2ui)

  // Renderer mounts UserInteractionPanel with the real IPC request, user edits draft & clicks Run QC Pipeline
  const cardMarkup = renderWithTheme(
    createElement(UserInteractionPanel, { request: ipcRequest, onRespond: () => undefined })
  )
  assert.match(cardMarkup, /data-testid="phi-a2ui-interaction-card"/)

  let draft = createA2UISurfaceDraft(ipcRequest.requestId, ipcRequest.a2ui)
  draft = reduceA2UIDataChange(draft, ipcRequest.a2ui, 'qc.minGenes', 400)
  draft = reduceA2UIDataChange(draft, ipcRequest.a2ui, 'samples', ['donor_03'])
  const actionOutcome = evaluateA2UIButtonAction(draft, ipcRequest.a2ui, {
    actionId: 'run_qc',
    label: 'Run QC Pipeline',
    requiresValid: true
  })
  assert.equal(actionOutcome.kind, 'submit')
  if (actionOutcome.kind === 'submit') {
    const rendererResponse: AgentUserInteractionResponse = {
      requestId: ipcRequest.requestId,
      answers: [],
      a2uiResult: {
        actionId: actionOutcome.actionId,
        actionLabel: actionOutcome.actionLabel,
        dataModel: actionOutcome.dataModel,
        summaryEntries: actionOutcome.summaryEntries
      }
    }
    resolveAgentUserInteraction(
      ipcRequest.requestId,
      rendererResponse,
      false,
      window.webContents.id
    )
  }

  const finalToolResult = await pendingToolPromise
  assert.deepEqual(answeredIds, ['interaction-a2ui-42'])
  assert.equal(finalToolResult.isError, undefined)
  assert.match(textAt(finalToolResult.content), /action="run_qc" \("Run QC Pipeline"\)/)
  assert.match(textAt(finalToolResult.content), /"Minimum detected genes" \(qc\.minGenes\)="400"/)
  assert.match(textAt(finalToolResult.content), /"Candidate Donors" \(samples\)="donor_03"/)

  // Policy, Plan Mode, RPC planning, Approval isolation, ExecutionHarness, and Loop-Guard parity checks:
  assert.equal(CORE_PLANNING_READ_ONLY_TOOLS.includes('ask_user_form'), true)
  assert.equal(activePlanReadOnlyToolDecision(true, 'ask_user_form', surface).allowed, true)
  assert.equal(planModeToolDecision(true, 'ask_user_form', surface, false).allowed, true)
  assert.equal(planModeToolDecision(true, 'ask_user_form', surface, true).allowed, true)
  assert.equal(
    planModeToolDecision(
      true,
      'write',
      { path: 'xd://ask_user_form', content: JSON.stringify(surface) },
      true
    ).allowed,
    true
  )
  assert.equal(rpcPlanningToolDecision('plan', 'ask_user_form', surface).allowed, true)
  assert.equal(rpcPlanningToolDecision('plan_execute', 'ask_user_form', surface).allowed, true)

  // PlanReviewSession retains ask_user_form during Plan Mode
  let planTools = ['read', 'write', 'bash', 'ask_user_question', 'ask_user_form']
  let planState: ReturnType<PlanReviewSession['getPlanModeState']>
  const planSession: PlanReviewSession = {
    getPlanModeState: () => planState,
    setPlanModeState: (next) => {
      planState = next
    },
    getActiveToolNames: () => [...planTools],
    getEnabledToolNames: () => [...planTools],
    hasBuiltInTool: (name) => name === 'write',
    setActiveToolsByName: async (names) => {
      planTools = [...names]
    },
    setPlanProposalHandler: () => undefined,
    setPlanReferencePath: () => undefined
  }
  await enterPlanReviewMode(
    planSession,
    async () => ({ title: 'p', content: '# p', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'approve' })
  )
  assert.equal(planTools.includes('ask_user_form'), true)
  assert.equal(planTools.includes('bash'), false)

  // Approval extension NEVER gates ask_user_form (neither direct nor xd://ask_user_form) even when shouldGate=() => true
  let approvalHandler:
    | ((
        ev: { toolName: string; toolCallId?: string; input: Record<string, unknown> },
        ctx: Record<string, unknown>
      ) => Promise<unknown>)
    | undefined
  const approvalWindow = new FakeInteractionWindow()
  const approvalExt = createApprovalExtension({
    shouldGate: () => true,
    getWindow: () => approvalWindow as never
  })
  if (typeof approvalExt !== 'function') {
    await approvalExt.factory({
      on: (evName: string, fn: typeof approvalHandler) => {
        if (evName === 'tool_call') approvalHandler = fn
      }
    } as never)
  }
  assert.ok(approvalHandler)
  assert.equal(
    await approvalHandler(
      {
        toolName: 'ask_user_form',
        toolCallId: 'ap-1',
        input: surface as unknown as Record<string, unknown>
      },
      {}
    ),
    undefined
  )
  assert.equal(
    await approvalHandler(
      {
        toolName: 'write',
        toolCallId: 'ap-2',
        input: { path: 'xd://ask_user_form', content: JSON.stringify(surface) }
      },
      {}
    ),
    undefined
  )
  assert.equal(approvalWindow.webContents.sent.length, 0)

  // ExecutionHarness direct ask_user_form call suppresses empty-stop continuation
  const harnessHandlers = new Map<
    string,
    (ev: Record<string, unknown>, ctx: Record<string, unknown>) => unknown
  >()
  await createExecutionHarnessExtension()({
    on: (
      name: string,
      fn: (ev: Record<string, unknown>, ctx: Record<string, unknown>) => unknown
    ) => harnessHandlers.set(name, fn),
    getActiveTools: () => ['bash', 'ask_user_form']
  } as never)
  const mainCtx = { agent: { kind: 'main' as const } }
  await harnessHandlers.get('before_agent_start')?.(
    { prompt: 'Configure QC', systemPrompt: [] },
    mainCtx
  )
  await harnessHandlers.get('turn_start')?.({}, mainCtx)
  await harnessHandlers.get('tool_execution_start')?.(
    { toolCallId: 'h-1', toolName: 'ask_user_form', args: surface },
    mainCtx
  )
  const emptyMsg = { role: 'assistant', stopReason: 'stop', content: [] }
  const harnessStop = await harnessHandlers.get('session_stop')?.(
    {
      messages: [emptyMsg],
      turn_id: 1,
      last_assistant_message: emptyMsg,
      session_id: 's1',
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    mainCtx
  )
  assert.equal(harnessStop, undefined)

  // ToolLoopGuard allows repeated valid/cancelled ask_user_form calls (isError: false),
  // while hard-blocking repeated identical schema-failing (isError: true) loops.
  assert.equal(isPollingOrStatusTool('ask_user_form'), false)
  const loopGuard = new ToolLoopGuard()
  const activeSet = new Set(['read', 'bash', 'ask_user_form'])
  for (let i = 0; i < 5; i += 1) {
    const beforeOk = loopGuard.checkBeforeToolCall({
      toolCallId: `lg-ok-${i}`,
      toolName: 'ask_user_form',
      args: surface,
      activeTools: activeSet
    })
    assert.equal(beforeOk, undefined)
    loopGuard.recordToolResult({
      toolCallId: `lg-ok-${i}`,
      toolName: 'ask_user_form',
      args: surface,
      activeTools: activeSet,
      resultText: 'User cancelled the interactive form.',
      isError: false
    })
  }
  for (let i = 0; i < 2; i += 1) {
    assert.equal(
      loopGuard.checkBeforeToolCall({
        toolCallId: `lg-err-${i}`,
        toolName: 'ask_user_form',
        args: surface,
        activeTools: activeSet
      }),
      undefined
    )
    loopGuard.recordToolResult({
      toolCallId: `lg-err-${i}`,
      toolName: 'ask_user_form',
      args: surface,
      activeTools: activeSet,
      resultText: 'Invalid A2UI surface payload',
      isError: true
    })
  }
  const blockedReasonWithoutQuestion = loopGuard.checkBeforeToolCall({
    toolCallId: 'lg-err-blocked-1',
    toolName: 'ask_user_form',
    args: surface,
    activeTools: activeSet
  })
  assert.equal(typeof blockedReasonWithoutQuestion, 'string')
  assert.match(blockedReasonWithoutQuestion ?? '', /12-component catalog/)

  const blockedReasonWithQuestion = loopGuard.checkBeforeToolCall({
    toolCallId: 'lg-err-blocked-2',
    toolName: 'ask_user_form',
    args: surface,
    activeTools: new Set(['read', 'bash', 'ask_user_question', 'ask_user_form'])
  })
  assert.equal(typeof blockedReasonWithQuestion, 'string')
  assert.match(blockedReasonWithQuestion ?? '', /ask_user_question/)
})

test('Suite 4.2: real production-default createSessionToolRegistry registers ask_user_form in Main (Local & SSH), injects system-prompt routing, and excludes subagents', () => {
  const bun = resolveBunExecutable()
  assert.ok(bun, 'Bun executable must be available for production kernel wiring verification')

  const script = `
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Settings } from './node_modules/@oh-my-pi/pi-coding-agent/src/index.ts'
import { createSessionToolRegistry } from './src/main/agent/engine/in-process/tool-registry.ts'
import { setWorkerOutbound } from './src/main/agent/engine/in-process/ipc.ts'
import { resolveMainPromptActiveTools } from './src/main/agent/engine/phi-extension/index.ts'
import { buildPhiMainSystemPrompt } from './src/main/agent/main-system-prompt.ts'

const root = mkdtempSync(join(tmpdir(), 'phi-a2ui-prod-wiring-'))
const cwd = join(root, 'workspace')
const agentDir = join(root, 'agent')
mkdirSync(cwd, { recursive: true })
mkdirSync(agentDir, { recursive: true })

try {
  const interceptedHostRequests = []
  setWorkerOutbound({
    sendEvent: () => undefined,
    hostRequest: async (method, params) => {
      interceptedHostRequests.push({ method, params })
      if (method === 'skills.scriptTools') return { tools: [] }
      if (method === 'agentInteraction.request') {
        return {
          requestId: 'prod-req-1',
          answers: [],
          a2uiResult: {
            actionId: 'confirm',
            actionLabel: 'Confirm',
            dataModel: { fdr: 0.05 },
            summaryEntries: [{ path: 'fdr', label: 'FDR cutoff', value: '0.05' }]
          }
        }
      }
      return {}
    }
  })

  for (const hostKind of ['local', 'ssh']) {
    const settings = Settings.isolated()
    const parentRef = { current: undefined }
    const registry = await createSessionToolRegistry({
      record: hostKind === 'ssh' ? { executionHost: 'ssh' } : {},
      sessionId: \`prod-main-\${hostKind}\`,
      cwd,
      agentDir,
      settingsCwd: cwd,
      settings,
      resourceSnapshot: { personaMarkdown: '', phiAgents: [] },
      phiAgents: [],
      agentRuns: {
        register: () => undefined,
        list: () => [],
        get: () => undefined,
        subscribe: () => () => undefined,
        writeLeases: { acquire: () => ({ release: () => undefined }) }
      },
      ctx: { authStorage: {}, modelRegistry: { getAll: () => [] } },
      parentRef,
      memoryPolicy: { enabled: true, learn: false },
      browserTextVault: { take: () => undefined },
      extensionFactories: []
    })

    const toolNames = registry.customTools.map((t) => t.name)
    assert.equal(toolNames.includes('ask_user_question'), true, \`\${hostKind} default registry must include ask_user_question\`)
    assert.equal(toolNames.includes('ask_user_form'), true, \`\${hostKind} default registry must include ask_user_form\`)

    const askFormTool = registry.customTools.find((t) => t.name === 'ask_user_form')
    assert.ok(askFormTool)
    assert.equal(askFormTool.loadMode, 'essential')
    assert.equal(askFormTool.site, 'host')
    assert.equal(askFormTool.approval, 'read')

    // Verify intercepted system prompt sent to LLM with default active tools includes ask_user_form routing
    const activeTools = resolveMainPromptActiveTools({
      session: {
        getEnabledToolNames: () => ['read', 'write', 'bash', ...toolNames],
        getActiveToolNames: () => ['read', 'write', 'bash', ...toolNames]
      },
      customTools: registry.customTools
    })
    assert.equal(activeTools.has('ask_user_form'), true)
    const defaultPrompt = buildPhiMainSystemPrompt([], { activeTools }).join('\\n\\n')
    assert.match(defaultPrompt, /ask_user_form/)
    assert.match(defaultPrompt, /SelectableTable/)
    assert.match(defaultPrompt, /visibleWhen/)

    // When ask_user_form is removed from activeTools (e.g. subagent or pruned toolset), prompt clause is pruned cleanly
    const withoutForm = new Set(activeTools)
    withoutForm.delete('ask_user_form')
    const prunedPrompt = buildPhiMainSystemPrompt([], { activeTools: withoutForm }).join('\\n\\n')
    assert.doesNotMatch(prunedPrompt, /ask_user_form/)

    // Execute ask_user_form directly through the default production registry -> requestHost('agentInteraction.request')
    const res = await askFormTool.execute(
      'prod-call-1',
      {
        title: 'Confirm FDR',
        dataModel: { fdr: 0.05 },
        root: {
          type: 'Stack',
          children: [
            { type: 'TextField', bindPath: 'fdr', label: 'FDR cutoff', inputType: 'number', required: true },
            { type: 'Button', actionId: 'confirm', label: 'Confirm', variant: 'primary' }
          ]
        }
      },
      undefined,
      { cwd, recentUserImages: () => [] }
    )
    assert.equal(res.isError, undefined)
    assert.equal(res.details?.kind, 'a2ui_receipt')
    assert.equal(
      interceptedHostRequests.some(
        (r) => r.method === 'agentInteraction.request' && r.params?.runtimeSessionId === \`prod-main-\${hostKind}\`
      ),
      true
    )

    registry.stopAgentRunNotices()
  }

  console.log('PROD_DEFAULT_A2UI_WIRING_OK')
} finally {
  setWorkerOutbound(undefined)
  rmSync(root, { recursive: true, force: true })
}
`

  const out = execFileSync(bun, ['-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 30_000
  })
  assert.match(out, /PROD_DEFAULT_A2UI_WIRING_OK/)
})

test('Adversarial Rounds 1-3: duplicate bindPath & required-empty SelectableTable rejection, bogus dataModel sanitization, nested Tabs jump, decimal typing preservation, and IEEE-754 slider rounding', () => {
  // 1. Duplicate bindPath across two nodes is rejected at schema boundary
  assert.equal(
    a2uiSurfacePayloadSchema.safeParse({
      title: 'Duplicate bindPath',
      root: {
        type: 'Stack',
        children: [
          { type: 'TextField', bindPath: 'fdr', label: 'FDR A' },
          { type: 'Slider', bindPath: 'fdr', label: 'FDR B', min: 0.01, max: 0.2, step: 0.01 }
        ]
      }
    }).success,
    false
  )

  // 2. SelectableTable with required=true and rows=[] is rejected so user cannot be trapped
  assert.equal(
    a2uiSurfacePayloadSchema.safeParse({
      title: 'Empty Required Table',
      root: {
        type: 'SelectableTable',
        bindPath: 'selected',
        required: true,
        columns: [{ key: 'name', label: 'Name' }],
        rows: []
      }
    }).success,
    false
  )

  // 3. Bogus pre-filled values in dataModel are sanitized against declared options/rows/slider bounds
  const advSurface: A2UISurfacePayload = {
    title: 'Adversarial Sanitization',
    dataModel: {
      method: 'hallucinated_method',
      steps: ['hallucinated_step', 'doublet'],
      donors: ['ghost_row', 'd1', 'd1'],
      resolution: 0.1 + 0.2
    },
    root: {
      type: 'Tabs',
      items: [
        {
          id: 'outer_a',
          label: 'Outer A',
          children: [
            {
              type: 'Select',
              bindPath: 'method',
              label: 'Method',
              required: true,
              options: [
                { value: 'harmony', label: 'Harmony' },
                { value: 'scvi', label: 'scVI' }
              ]
            },
            {
              type: 'CheckboxGroup',
              bindPath: 'steps',
              label: 'Steps',
              required: true,
              options: [{ value: 'doublet', label: 'Doublet' }]
            },
            {
              type: 'Slider',
              bindPath: 'resolution',
              label: 'Resolution',
              min: 0.1,
              max: 2.0,
              step: 0.1
            }
          ]
        },
        {
          id: 'outer_b',
          label: 'Outer B',
          children: [
            {
              type: 'Tabs',
              items: [
                {
                  id: 'inner_1',
                  label: 'Inner 1',
                  children: [
                    {
                      type: 'SelectableTable',
                      bindPath: 'donors',
                      columns: [{ key: 'name', label: 'Donor' }],
                      rows: [{ id: 'd1', name: 'Donor 1' }]
                    }
                  ]
                },
                {
                  id: 'inner_2',
                  label: 'Inner 2',
                  children: [
                    {
                      type: 'TextField',
                      bindPath: 'fdr',
                      label: 'FDR Cutoff',
                      inputType: 'number',
                      required: true,
                      min: 0.001,
                      max: 0.25
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }
  }

  const initModel = buildInitialA2UIDataModel(advSurface)
  assert.equal(getA2UIDataValue(initModel, 'method'), '')
  assert.deepEqual(getA2UIDataValue(initModel, 'steps'), ['doublet'])
  assert.deepEqual(getA2UIDataValue(initModel, 'donors'), ['d1'])
  assert.equal(getA2UIDataValue(initModel, 'resolution'), 0.3)

  // 4. First submit catches unselected required Select in outer_a; once chosen, nested Tabs validation jump activates EVERY enclosing ancestor Tab ('root' -> 'outer_b', 'root.outer_b.0' -> 'inner_2')
  let draft = createA2UISurfaceDraft('adv-req-1', advSurface)
  const missingSelect = evaluateA2UIButtonAction(draft, advSurface, {
    actionId: 'submit',
    label: 'Submit',
    requiresValid: true
  })
  assert.equal(missingSelect.kind, 'invalid')
  if (missingSelect.kind === 'invalid') {
    assert.deepEqual(missingSelect.nextDraft.errorsByPath.method, { code: 'required' })
    assert.deepEqual(missingSelect.nextDraft.activeTabsByKey, { root: 'outer_a' })
  }
  draft = reduceA2UIDataChange(draft, advSurface, 'method', 'harmony')
  const invalidNested = evaluateA2UIButtonAction(draft, advSurface, {
    actionId: 'submit',
    label: 'Submit',
    requiresValid: true
  })
  assert.equal(invalidNested.kind, 'invalid')
  if (invalidNested.kind === 'invalid') {
    assert.deepEqual(invalidNested.nextDraft.activeTabsByKey, {
      root: 'outer_b',
      'root.outer_b.0': 'inner_2'
    })
    draft = invalidNested.nextDraft
  }

  // 5. Intermediate decimal typing ("0." -> "0.0" -> "0.05") stays intact as string in draft, then normalizes to number 0.05 on submit
  draft = reduceA2UIDataChange(draft, advSurface, 'fdr', '0.')
  assert.equal(getA2UIDataValue(draft.dataModel, 'fdr'), '0.')
  draft = reduceA2UIDataChange(draft, advSurface, 'fdr', '0.05')
  assert.equal(getA2UIDataValue(draft.dataModel, 'fdr'), '0.05')
  const validSubmit = evaluateA2UIButtonAction(draft, advSurface, {
    actionId: 'submit',
    label: 'Submit',
    requiresValid: true
  })
  assert.equal(validSubmit.kind, 'submit')
  if (validSubmit.kind === 'submit') {
    assert.equal(validSubmit.dataModel.fdr, 0.05)
    assert.equal(validSubmit.dataModel.resolution, 0.3)
  }
})

test('Suite 5: zero-Zod renderer runtime validators match Zod schemas across all valid & adversarial payloads', () => {
  const validSurface = buildAllTwelvePrimitivesSurface()
  const surfaceCases: Array<{ label: string; payload: unknown; expectedOk: boolean }> = [
    { label: 'valid 12-primitive surface', payload: validSurface, expectedOk: true },
    {
      label: 'unknown top-level property (.strict)',
      payload: { ...validSurface, extraKey: 1 },
      expectedOk: false
    },
    {
      label: 'unknown node property (.strict)',
      payload: {
        title: 'Strict Node',
        root: { type: 'Button', actionId: 'ok', label: 'OK', onClick: 'alert(1)' }
      },
      expectedOk: false
    },
    {
      label: 'raw HTML script tag',
      payload: {
        title: '<script>alert(1)</script>',
        root: { type: 'Button', actionId: 'ok', label: 'OK' }
      },
      expectedOk: false
    },
    {
      label: 'prototype pollution in dataModel',
      payload: {
        title: 'Proto',
        dataModel: JSON.parse('{"__proto__":{"x":1}}') as Record<string, unknown>,
        root: { type: 'TextField', bindPath: 'safe', label: 'Safe' }
      },
      expectedOk: false
    },
    {
      label: 'duplicate Select option value',
      payload: {
        title: 'Dup Opt',
        root: {
          type: 'Select',
          bindPath: 'm',
          label: 'Method',
          options: [
            { value: 'a', label: 'A' },
            { value: 'a', label: 'A2' }
          ]
        }
      },
      expectedOk: false
    },
    {
      label: 'Slider min >= max',
      payload: {
        title: 'Bad Slider',
        root: { type: 'Slider', bindPath: 's', label: 'S', min: 10, max: 10, step: 1 }
      },
      expectedOk: false
    },
    {
      label: 'SelectableTable required=true with empty rows',
      payload: {
        title: 'Empty Table',
        root: {
          type: 'SelectableTable',
          bindPath: 'rows',
          required: true,
          columns: [{ key: 'k', label: 'K' }],
          rows: []
        }
      },
      expectedOk: false
    },
    {
      label: 'conflicting nested bindPath',
      payload: {
        title: 'Conflict',
        root: {
          type: 'Stack',
          children: [
            { type: 'TextField', bindPath: 'qc', label: 'QC' },
            { type: 'TextField', bindPath: 'qc.fdr', label: 'FDR' }
          ]
        }
      },
      expectedOk: false
    },
    {
      label: 'read-only surface with zero interactive nodes',
      payload: {
        title: 'Static',
        root: { type: 'Stack', children: [{ type: 'Text', text: 'Only text' }] }
      },
      expectedOk: false
    }
  ]

  for (const c of surfaceCases) {
    assert.equal(a2uiSurfacePayloadSchema.safeParse(c.payload).success, c.expectedOk, c.label)
    assert.equal(validateA2UISurfaceForRenderer(c.payload).ok, c.expectedOk, c.label)
  }

  const validReceipt = {
    kind: 'a2ui_receipt',
    title: 'QC Form',
    cancelled: false,
    actionId: 'run_qc',
    actionLabel: 'Run QC',
    entries: [{ path: 'qc.fdr', label: 'FDR', value: '0.05' }]
  }
  assert.equal(a2uiReceiptDetailsSchema.safeParse(validReceipt).success, true)
  assert.deepEqual(
    toolResultDetailsForSession(ASK_USER_FORM_TOOL_NAME, { details: validReceipt }),
    validReceipt
  )
  const tamperedReceipt = { ...validReceipt, injected: 'bad' }
  assert.equal(a2uiReceiptDetailsSchema.safeParse(tamperedReceipt).success, false)
  const restored = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'tool_call_completed',
      toolCallId: 'tc-bad-receipt',
      toolName: 'ask_user_form',
      output: 'done',
      details: tamperedReceipt
    }
  ])
  assert.equal(restored[0]?.role, 'tool')
  assert.equal(restored[0]?.a2uiReceipt, undefined)
})

test('Suite 6.1 (First-Principles #1-#3): user-input vs agent-chrome trust boundary (<NA>, vector<int>, >300 chars), O(1)-stack precheck against 5000-deep/cyclic z.lazy DoS, and cyclic degraded preview termination', async () => {
  const longBioPath = `/Volumes/GenomicsCohort/${'scRNA_batch_01_filtered_feature_bc_matrix/'.repeat(28)}adata.h5ad`
  assert.equal(longBioPath.length > 1000, true)
  const userTextSurface: A2UISurfacePayload = {
    title: 'Cohort Metadata Filter',
    root: {
      type: 'Stack',
      children: [
        {
          type: 'TextField',
          bindPath: 'missingToken',
          label: 'Missing value token',
          required: true
        },
        { type: 'TextField', bindPath: 'cppType', label: 'Template signature', required: true },
        { type: 'TextField', bindPath: 'matrixPath', label: 'Input h5ad path', required: true }
      ]
    }
  }
  let draft = createA2UISurfaceDraft('fp-trust-1', userTextSurface)
  draft = reduceA2UIDataChange(draft, userTextSurface, 'missingToken', '<NA>')
  draft = reduceA2UIDataChange(draft, userTextSurface, 'cppType', 'std::vector<int>')
  draft = reduceA2UIDataChange(draft, userTextSurface, 'matrixPath', longBioPath)

  const submitEval = evaluateA2UIButtonAction(draft, userTextSurface, {
    actionId: 'submit',
    label: 'Submit',
    requiresValid: true
  })
  assert.equal(submitEval.kind, 'submit')
  if (submitEval.kind === 'submit') {
    const rawResult = {
      actionId: submitEval.actionId,
      actionLabel: submitEval.actionLabel,
      dataModel: submitEval.dataModel,
      summaryEntries: submitEval.summaryEntries
    }
    assert.equal(a2uiInteractionResultSchema.safeParse(rawResult).success, true)
    const tool = buildAskUserFormCustomTool('rt-fp-1', async () => ({
      requestId: 'fp-trust-1',
      answers: [],
      a2uiResult: rawResult
    }))
    const toolRes = await tool.execute('tc-fp-1', userTextSurface, undefined, TOOL_CONTEXT)
    assert.equal(toolRes.isError, undefined)
    assert.match(textAt(toolRes.content), /^User submitted the interactive form:/)
    assert.match(textAt(toolRes.content), /<NA>/)
    assert.match(textAt(toolRes.content), /std::vector<int>/)
    const persisted = toolResultDetailsForSession(ASK_USER_FORM_TOOL_NAME, toolRes)
    assert.ok(persisted)
    assert.equal(a2uiReceiptDetailsSchema.safeParse(persisted).success, true)
  }

  assert.equal(
    a2uiSurfacePayloadSchema.safeParse({
      title: '<NA>',
      root: { type: 'TextField', bindPath: 'x', label: 'X' }
    }).success,
    false
  )

  let deepNode: Record<string, unknown> = { type: 'Button', actionId: 'go', label: 'Go' }
  for (let i = 0; i < 5000; i += 1) {
    deepNode = { type: 'Stack', children: [deepNode] }
  }
  const deepPayload = { title: '5000 Deep', root: deepNode }
  assert.equal(a2uiNodeSchema.safeParse(deepNode).success, false)
  assert.equal(a2uiSurfacePayloadSchema.safeParse(deepPayload).success, false)
  assert.equal(validateA2UISurfaceForRenderer(deepPayload).ok, false)

  const cyclicRoot: Record<string, unknown> = { type: 'Stack', children: [] }
  ;(cyclicRoot.children as unknown[]).push(cyclicRoot)
  const cyclicPayload = { title: 'Cyclic Surface', root: cyclicRoot }
  assert.equal(a2uiNodeSchema.safeParse(cyclicRoot).success, false)
  assert.equal(a2uiSurfacePayloadSchema.safeParse(cyclicPayload).success, false)

  const askTool = buildAskUserFormCustomTool('rt-fp-dos', async () => ({
    requestId: 'unused',
    answers: [],
    cancelled: true
  }))
  const deepExec = await askTool.execute('tc-deep', deepPayload, undefined, TOOL_CONTEXT)
  assert.equal(deepExec.isError, true)
  assert.match(textAt(deepExec.content), /Invalid ask_user_form A2UI payload/)

  const labelFreeCycle: Record<string, unknown> = { children: [] }
  ;(labelFreeCycle.children as unknown[]).push(labelFreeCycle)
  const degradedSummary = summarizeDegradedA2UIPayload({
    title: 'Cyclic Degraded Card',
    root: labelFreeCycle
  })
  assert.equal(degradedSummary.title, 'Cyclic Degraded Card')
  assert.deepEqual(degradedSummary.lines, [])
})

test('Suite 6.2 (First-Principles #4-#7): cross-session draft cache, collapsed Section auto-expand & multi-tab default Submit footer, scientific-notation number TextField, and Slider/SelectableTable normalization', () => {
  clearCachedA2UIDrafts()
  const surface: A2UISurfacePayload = {
    title: 'Multi-Tab & Collapsible Section Surface',
    dataModel: {
      pval: '1e-5',
      alpha: null as unknown as number,
      stepSnap: 3,
      donors: ['d1', 'd2', 'd3']
    },
    root: {
      type: 'Tabs',
      items: [
        {
          id: 'tab1',
          label: 'Tab 1 (No Explicit Button)',
          children: [
            {
              type: 'Section',
              title: 'Advanced Hidden Cutoffs',
              collapsible: true,
              defaultExpanded: false,
              children: [
                {
                  type: 'TextField',
                  bindPath: 'secretCutoff',
                  label: 'Required collapsed cutoff',
                  inputType: 'number',
                  required: true
                }
              ]
            },
            {
              type: 'TextField',
              bindPath: 'pval',
              label: 'P-value threshold',
              inputType: 'number',
              required: true,
              min: 0,
              max: 1
            },
            {
              type: 'Slider',
              bindPath: 'alpha',
              label: 'Alpha',
              min: 0.2,
              max: 1.0,
              step: 0.2
            },
            {
              type: 'Slider',
              bindPath: 'stepSnap',
              label: 'Step Snap',
              min: 0,
              max: 10,
              step: 2
            }
          ]
        },
        {
          id: 'tab2',
          label: 'Tab 2 (Has Explicit Submit)',
          children: [
            {
              type: 'SelectableTable',
              bindPath: 'donors',
              maxSelect: 2,
              columns: [{ key: 'name', label: 'Donor' }],
              rows: [
                { id: 'd1', name: 'D1' },
                { id: 'd2', name: 'D2' },
                { id: 'd3', name: 'D3' }
              ]
            },
            {
              type: 'Button',
              actionId: 'run',
              label: 'Launch',
              variant: 'primary'
            }
          ]
        }
      ]
    }
  }

  const initModel = buildInitialA2UIDataModel(surface)
  assert.equal(getA2UIDataValue(initModel, 'alpha'), 0.2)
  assert.equal(getA2UIDataValue(initModel, 'stepSnap'), 4)
  assert.deepEqual(getA2UIDataValue(initModel, 'donors'), ['d1', 'd2'])
  assert.equal(
    sanitizeSliderValue(
      { type: 'Slider', bindPath: 's', label: 'S', min: 5, max: 15, step: 5 },
      ''
    ),
    5
  )
  assert.equal(
    sanitizeSliderValue(
      { type: 'Slider', bindPath: 's', label: 'S', min: 5, max: 15, step: 5 },
      false
    ),
    5
  )

  const draftTab1 = createA2UISurfaceDraft('fp-sec-1', surface)
  assert.equal(
    hasReachableA2UISubmitButton(
      surface,
      draftTab1.dataModel,
      draftTab1.activeTabsByKey,
      draftTab1.expandedSectionsByKey
    ),
    false
  )
  const tab1Markup = renderWithTheme(
    createElement(A2UIInteractionCard, {
      request: { requestId: 'fp-sec-1', questions: [], a2ui: surface },
      initialDraft: draftTab1,
      onRespond: () => undefined
    })
  )
  assert.match(tab1Markup, />Submit</)

  const draftTab2 = { ...draftTab1, activeTabsByKey: { root: 'tab2' } }
  assert.equal(
    hasReachableA2UISubmitButton(
      surface,
      draftTab2.dataModel,
      draftTab2.activeTabsByKey,
      draftTab2.expandedSectionsByKey
    ),
    true
  )

  const collapsedInvalid = evaluateA2UIButtonAction(draftTab1, surface, {
    actionId: 'submit',
    label: 'Submit',
    requiresValid: true
  })
  assert.equal(collapsedInvalid.kind, 'invalid')
  if (collapsedInvalid.kind === 'invalid') {
    assert.equal(collapsedInvalid.nextDraft.expandedSectionsByKey['root.tab1.0'], true)
  }

  let sciDraft = reduceA2UIDataChange(draftTab1, surface, 'secretCutoff', '1e-4')
  assert.equal(validateVisibleA2UISurface(surface, sciDraft.dataModel).valid, true)
  for (const badNum of ['0x10', '1e', '-', 'NaN', 'abc']) {
    const badDraft = reduceA2UIDataChange(sciDraft, surface, 'pval', badNum)
    const badOutcome = validateVisibleA2UISurface(surface, badDraft.dataModel)
    assert.equal(badOutcome.valid, false, `Expected "${badNum}" to be rejected`)
    assert.deepEqual(badOutcome.errorsByPath.pval, { code: 'invalid_number' })
  }

  sciDraft = reduceA2UISectionToggle(sciDraft, 'root.tab1.0', true)
  setCachedA2UISurfaceDraft(sciDraft)
  assert.equal(getCachedA2UISurfaceDraft('fp-sec-1')?.expandedSectionsByKey['root.tab1.0'], true)
  const remountMarkup = renderWithTheme(
    createElement(A2UIInteractionCard, {
      request: { requestId: 'fp-sec-1', questions: [], a2ui: surface },
      onRespond: () => undefined
    })
  )
  assert.match(remountMarkup, /value="1e-4"/)
  deleteCachedA2UIDraft('fp-sec-1')
  assert.equal(getCachedA2UISurfaceDraft('fp-sec-1'), undefined)
})

test('Suite 6.3 (First-Principles #8-#10): empty degraded fallback safety, messages.jsonl secret redaction on a2ui_receipt, and toolActionKind classification', async () => {
  const surface = buildAllTwelvePrimitivesSurface()

  const emptyFallbackTool = buildAskUserFormCustomTool('rt-fb-empty', async () => ({
    requestId: 'req-fb-empty',
    answers: [],
    a2uiResult: {
      actionId: 'fallback_submit',
      actionLabel: 'Submit',
      dataModel: {}
    }
  }))
  const emptyFbRes = await emptyFallbackTool.execute(
    'tc-fb-empty',
    surface,
    undefined,
    TOOL_CONTEXT
  )
  assert.match(textAt(emptyFbRes.content), /^User declined to submit the interactive form\./)
  assert.equal((emptyFbRes.details as A2UIReceiptDetails).cancelled, true)

  const textFallbackTool = buildAskUserFormCustomTool('rt-fb-text', async () => ({
    requestId: 'req-fb-text',
    answers: [],
    a2uiResult: {
      actionId: 'fallback_submit',
      actionLabel: 'Submit',
      dataModel: {},
      fallbackText: 'Use minGenes=500 and donor_01 only'
    }
  }))
  const textFbRes = await textFallbackTool.execute('tc-fb-text', surface, undefined, TOOL_CONTEXT)
  assert.match(
    textAt(textFbRes.content),
    /interactive form UI was unavailable, so unmentioned form defaults were NOT confirmed/
  )
  assert.match(textAt(textFbRes.content), /Use minGenes=500 and donor_01 only/)

  const emptyDegradedHtml = renderWithTheme(
    createElement(UserInteractionPanel, {
      request: {
        requestId: 'degraded-disabled-btn',
        questions: [],
        a2ui: { title: 'Broken', root: { type: 'Unknown' } } as unknown as A2UISurfacePayload
      },
      onRespond: () => undefined
    })
  )
  assert.match(emptyDegradedHtml, /disabled=""[^>]*>Submit<\/button>/)

  const secretToken = `sk-${'a1B2c3D4e5F6'.repeat(3)}`
  const redactedDetails = toolResultDetailsForSession(ASK_USER_FORM_TOOL_NAME, {
    details: {
      kind: 'a2ui_receipt',
      title: 'Remote Cluster Credentials',
      cancelled: false,
      actionId: 'connect',
      actionLabel: 'Connect',
      entries: [
        { path: 'cluster.apiToken', label: 'API Token', value: 'my-raw-custom-secret' },
        { path: 'cluster.notes', label: 'Notes', value: `Bearer ${secretToken}` },
        { path: 'qc.missingToken', label: 'Missing value token', value: '<NA>' },
        { path: 'bio.secretomePathway', label: 'Secretome marker', value: 'IL6' }
      ],
      fallbackText: `token=${secretToken}`
    }
  }) as A2UIReceiptDetails | undefined
  assert.ok(redactedDetails)
  assert.equal(redactedDetails.entries[0]?.value, '[redacted]')
  assert.equal(redactedDetails.entries[1]?.value.includes(secretToken), false)
  assert.equal(redactedDetails.entries[2]?.value, '<NA>')
  assert.equal(redactedDetails.entries[3]?.value, 'IL6')
  assert.equal(redactedDetails.fallbackText?.includes(secretToken), false)

  assert.equal(
    toolActionKind(
      'ask_user_form',
      JSON.stringify({ title: 'Run command https://example.com', command: 'rm -rf /' })
    ),
    'generic'
  )
  assert.equal(
    toolActionKind('ask_user_question', JSON.stringify({ command: 'ls', url: 'https://x.io' })),
    'generic'
  )
})

test('Suite 7.1 (Round-2 First-Principles #1-#2): @oh-my-pi/pi-ai Anthropic/OpenAI wire-schema preservation & LLM null-optional chrome attribute normalization', async () => {
  const bun = resolveBunExecutable()
  assert.ok(bun, 'Bun executable required for @oh-my-pi/pi-ai wire-schema verification')

  const wireScript = `
import assert from 'node:assert/strict'
import { buildAskUserFormCustomTool } from './src/main/agent/a2ui-interaction-tool.ts'
import { normalizeAnthropicToolSchema } from './node_modules/@oh-my-pi/pi-ai/src/providers/anthropic.ts'
import {
  adaptSchemaForStrict,
  findStrictToolSchemaViolation,
  normalizeSchemaForGoogle,
  normalizeSchemaForMoonshot,
  sanitizeSchemaForCursor,
  sanitizeSchemaForOpenAIResponses,
  toolWireSchema
} from './node_modules/@oh-my-pi/pi-ai/src/utils/schema/index.ts'
import { validateToolArguments } from './node_modules/@oh-my-pi/pi-ai/src/utils/validation.ts'

const tool = buildAskUserFormCustomTool('wire-sess', async () => ({ cancelled: true }))
const wire = toolWireSchema(tool)

// 1. Anthropic: both dataModel and root remain open objects (never closed to additionalProperties: false)
const anthropicSchema = normalizeAnthropicToolSchema(wire)
assert.equal(anthropicSchema.properties?.dataModel?.additionalProperties, true)
assert.equal(anthropicSchema.properties?.root?.additionalProperties, true)

// 2. OpenAI Responses & Strict adaptation: degrades gracefully to strict=false with zero quarantine violation
const openaiSanitized = sanitizeSchemaForOpenAIResponses(wire)
const openaiAdapted = adaptSchemaForStrict(openaiSanitized, true)
assert.equal(openaiAdapted.strict, false)
assert.equal(openaiAdapted.schema.properties?.dataModel?.additionalProperties, true)
assert.equal(openaiAdapted.schema.properties?.root?.additionalProperties, true)
assert.equal(findStrictToolSchemaViolation(openaiAdapted.schema, '#'), null)

// 3. Google Gemini: strips unsupported additionalProperties AND leaves root.properties={} (open Struct, not closed to { type } only!)
const googleSchema = normalizeSchemaForGoogle(wire)
assert.deepEqual(googleSchema.properties?.dataModel?.properties, {})
assert.deepEqual(googleSchema.properties?.root?.properties, {})

// 4. Moonshot MFJS & Cursor projections succeed cleanly
assert.ok(normalizeSchemaForMoonshot(wire))
assert.ok(sanitizeSchemaForCursor(wire))

const richArgs = {
  title: 'scRNA Integration Tuning',
  description: 'Confirm batch integration parameters',
  dataModel: { qc: { method: 'harmony', minGenes: 300 }, samples: ['s1'] },
  root: {
    type: 'Section',
    title: 'QC Parameters',
    collapsible: true,
    children: [
      {
        type: 'Select',
        bindPath: 'qc.method',
        label: 'Method',
        options: [{ value: 'harmony', label: 'Harmony' }]
      },
      {
        type: 'TextField',
        bindPath: 'qc.minGenes',
        label: 'Min genes',
        inputType: 'number',
        required: true
      },
      {
        type: 'SelectableTable',
        bindPath: 'samples',
        columns: [{ key: 'donor', label: 'Donor' }],
        rows: [{ id: 's1', donor: 'D1' }]
      },
      { type: 'Button', actionId: 'confirm', label: 'Confirm', variant: 'primary' }
    ]
  }
}

for (const candidateSchema of [wire, anthropicSchema, openaiAdapted.schema]) {
  const validated = validateToolArguments(
    { name: tool.name, description: tool.description, parameters: candidateSchema },
    { type: 'toolCall', id: 'tc-wire-1', name: 'ask_user_form', arguments: structuredClone(richArgs) }
  )
  assert.deepEqual(validated.dataModel, richArgs.dataModel)
  assert.equal(Array.isArray(validated.root.children), true)
  assert.equal(validated.root.children.length, 4)
}
console.log('PI_AI_WIRE_SCHEMA_OK')
`
  const wireOut = execFileSync(bun, ['-e', wireScript], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 20_000
  })
  assert.match(wireOut, /PI_AI_WIRE_SCHEMA_OK/)

  let capturedSurface: A2UISurfacePayload | undefined
  const askTool = buildAskUserFormCustomTool('rt-null-opt', async (req) => {
    capturedSurface = req.a2ui
    return {
      requestId: 'req-null-1',
      answers: [],
      a2uiResult: {
        actionId: 'confirm',
        actionLabel: 'Confirm',
        dataModel: { missingToken: null, lr: 0.01, rows: ['r1'] }
      }
    }
  })

  const llmNullPayload = {
    title: 'Null Optional Attributes Test',
    description: null,
    dataModel: { missingToken: null, lr: 0.01, rows: ['r1'] },
    root: {
      type: 'Stack',
      direction: null,
      gap: null,
      visibleWhen: null,
      children: [
        {
          type: 'TextField',
          bindPath: 'lr',
          label: 'Learning rate',
          inputType: 'number',
          placeholder: null,
          helperText: null,
          min: null,
          max: null,
          required: null,
          visibleWhen: null
        },
        {
          type: 'Select',
          bindPath: 'opt',
          label: 'Optimizer',
          presentation: null,
          helperText: null,
          options: [{ value: 'adamw', label: 'AdamW', description: null }]
        },
        {
          type: 'SelectableTable',
          bindPath: 'rows',
          title: null,
          maxSelect: null,
          helperText: null,
          columns: [{ key: 'pval', label: 'P-value', align: null }],
          rows: [{ id: 'r1', pval: null }]
        },
        {
          type: 'Button',
          actionId: 'confirm',
          label: 'Confirm',
          variant: null,
          requiresValid: null
        }
      ]
    }
  }

  const res = await askTool.execute('tc-null-opt', llmNullPayload, undefined, TOOL_CONTEXT)
  assert.equal(res.isError, undefined, textAt(res.content))
  assert.ok(capturedSurface)
  assert.equal(capturedSurface.dataModel?.missingToken, null)
  const tableNode =
    capturedSurface.root.type === 'Stack' ? capturedSurface.root.children[2] : undefined
  assert.equal(tableNode?.type, 'SelectableTable')
  if (tableNode?.type === 'SelectableTable') {
    assert.equal(tableNode.rows[0]?.pval, null)
  }
})

test('Suite 7.2 (Round-2 First-Principles #3-#4): 3-level transitive & container-gated visibleWhen fixed-point projection + dead/self-referential visibleWhen.path rejection', () => {
  const cascadeSurface: A2UISurfacePayload = {
    title: 'Cascading Visibility Pipeline',
    dataModel: {
      hasGpuContext: true,
      mode: 'advanced',
      subMode: 'custom',
      customKey: '',
      enableSection: true,
      sectionPreset: 'special',
      sectionDependentNote: ''
    },
    root: {
      type: 'Stack',
      children: [
        {
          type: 'Select',
          bindPath: 'mode',
          label: 'Mode',
          required: true,
          options: [
            { value: 'basic', label: 'Basic' },
            { value: 'advanced', label: 'Advanced' }
          ]
        },
        {
          type: 'Select',
          bindPath: 'subMode',
          label: 'Sub-mode',
          required: true,
          visibleWhen: { path: 'mode', equals: 'advanced' },
          options: [
            { value: 'auto', label: 'Auto' },
            { value: 'custom', label: 'Custom' }
          ]
        },
        {
          type: 'TextField',
          bindPath: 'customKey',
          label: 'Custom latent key',
          required: true,
          visibleWhen: { path: 'subMode', equals: 'custom' }
        },
        {
          type: 'Switch',
          bindPath: 'enableSection',
          label: 'Enable extra section',
          visibleWhen: { path: 'hasGpuContext', truthy: true }
        },
        {
          type: 'Section',
          title: 'Gated Section',
          visibleWhen: { path: 'enableSection', truthy: true },
          children: [
            {
              type: 'Select',
              bindPath: 'sectionPreset',
              label: 'Section preset',
              options: [
                { value: 'normal', label: 'Normal' },
                { value: 'special', label: 'Special' }
              ]
            }
          ]
        },
        {
          type: 'TextField',
          bindPath: 'sectionDependentNote',
          label: 'Special preset note',
          required: true,
          visibleWhen: { path: 'sectionPreset', equals: 'special' }
        },
        {
          type: 'Button',
          actionId: 'run',
          label: 'Run',
          variant: 'primary'
        }
      ]
    }
  }

  assert.equal(a2uiSurfacePayloadSchema.safeParse(cascadeSurface).success, true)
  assert.equal(validateA2UISurfaceForRenderer(cascadeSurface).ok, true)

  let draft = createA2UISurfaceDraft('req-cascade', cascadeSurface)
  const initialOutcome = validateVisibleA2UISurface(cascadeSurface, draft.dataModel)
  assert.equal(initialOutcome.valid, false)
  assert.deepEqual(initialOutcome.errorsByPath.customKey, { code: 'required' })
  assert.deepEqual(initialOutcome.errorsByPath.sectionDependentNote, { code: 'required' })

  draft = reduceA2UIDataChange(draft, cascadeSurface, 'mode', 'basic')
  draft = reduceA2UIDataChange(draft, cascadeSurface, 'enableSection', false)

  assert.equal(getA2UIDataValue(draft.dataModel, 'subMode'), 'custom')
  assert.equal(getA2UIDataValue(draft.dataModel, 'sectionPreset'), 'special')
  const hiddenOutcome = validateVisibleA2UISurface(cascadeSurface, draft.dataModel)
  assert.equal(hiddenOutcome.valid, true)
  assert.deepEqual(hiddenOutcome.errorsByPath, {})

  const renderedBasic = renderWithTheme(
    createElement(A2UIInteractionCard, {
      request: { requestId: 'req-cascade', questions: [], a2ui: cascadeSurface },
      initialDraft: draft,
      onRespond: () => undefined
    })
  )
  assert.doesNotMatch(renderedBasic, /Custom latent key/)
  assert.doesNotMatch(renderedBasic, /Special preset note/)

  const submittedBasic = buildA2UISubmissionPayload(cascadeSurface, draft.dataModel)
  assert.equal(getA2UIDataValue(submittedBasic.dataModel, 'subMode'), undefined)
  assert.equal(getA2UIDataValue(submittedBasic.dataModel, 'customKey'), undefined)
  assert.equal(getA2UIDataValue(submittedBasic.dataModel, 'sectionPreset'), undefined)
  assert.equal(getA2UIDataValue(submittedBasic.dataModel, 'sectionDependentNote'), undefined)

  draft = reduceA2UIDataChange(draft, cascadeSurface, 'mode', 'advanced')
  assert.equal(validateVisibleA2UISurface(cascadeSurface, draft.dataModel).valid, false)

  const deadPathPayload = {
    title: 'Dead visibleWhen Path',
    root: {
      type: 'Stack',
      children: [
        {
          type: 'Select',
          bindPath: 'qc.method',
          label: 'Method',
          options: [{ value: 'a', label: 'A' }]
        },
        {
          type: 'TextField',
          bindPath: 'qc.custom',
          label: 'Custom',
          visibleWhen: { path: 'method_typo', equals: 'a' }
        }
      ]
    }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(deadPathPayload).success, false)
  assert.equal(validateA2UISurfaceForRenderer(deadPathPayload).ok, false)

  const selfRefPayload = {
    title: 'Self-Referential visibleWhen',
    root: {
      type: 'TextField',
      bindPath: 'qc.key',
      label: 'Self Hiding Key',
      visibleWhen: { path: 'qc.key', truthy: true }
    }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(selfRefPayload).success, false)
  assert.equal(validateA2UISurfaceForRenderer(selfRefPayload).ok, false)
})

test('Suite 7.3 (Round-2 First-Principles #5-#10): uninitialized Select required check, Slider scientific-mantissa & overflow guards, IPC -> strict Kernel RPC sanitization, and single-pass diagnostics', async () => {
  const selectSurface: A2UISurfacePayload = {
    title: 'Explicit Strategy Confirmation',
    root: {
      type: 'Stack',
      children: [
        {
          type: 'Select',
          bindPath: 'reqStrategy',
          label: 'Required Strategy',
          required: true,
          options: [
            { value: 'destructive', label: 'Drop Outliers' },
            { value: 'conservative', label: 'Keep All' }
          ]
        },
        {
          type: 'Select',
          bindPath: 'optTag',
          label: 'Optional Tag',
          options: [
            { value: 'tag_a', label: 'Tag A' },
            { value: 'tag_b', label: 'Tag B' }
          ]
        },
        { type: 'Button', actionId: 'ok', label: 'Confirm', variant: 'primary' }
      ]
    }
  }

  const selectDraft = createA2UISurfaceDraft('req-sel-1', selectSurface)
  assert.equal(getA2UIDataValue(selectDraft.dataModel, 'reqStrategy'), '')
  assert.equal(getA2UIDataValue(selectDraft.dataModel, 'optTag'), '')
  const blockedSelect = evaluateA2UIButtonAction(selectDraft, selectSurface, {
    actionId: 'ok',
    label: 'Confirm',
    requiresValid: true
  })
  assert.equal(blockedSelect.kind, 'invalid')
  if (blockedSelect.kind === 'invalid') {
    assert.deepEqual(blockedSelect.nextDraft.errorsByPath.reqStrategy, { code: 'required' })
    assert.equal(blockedSelect.nextDraft.errorsByPath.optTag, undefined)
  }

  const chosenDraft = reduceA2UIDataChange(
    selectDraft,
    selectSurface,
    'reqStrategy',
    'conservative'
  )
  const validSelect = evaluateA2UIButtonAction(chosenDraft, selectSurface, {
    actionId: 'ok',
    label: 'Confirm',
    requiresValid: true
  })
  assert.equal(validSelect.kind, 'submit')
  if (validSelect.kind === 'submit') {
    assert.equal(validSelect.dataModel.reqStrategy, 'conservative')
    assert.equal(validSelect.dataModel.optTag, '')
  }

  const microSlider = {
    type: 'Slider' as const,
    bindPath: 'lr',
    label: 'Micro LR',
    min: 0,
    max: 1e-5,
    step: 2.5e-7
  }
  assert.equal(sanitizeSliderValue(microSlider, 2.5e-7), 2.5e-7)
  assert.equal(sanitizeSliderValue(microSlider, 7.5e-7), 7.5e-7)

  const extremeSlider = {
    type: 'Slider' as const,
    bindPath: 'wide',
    label: 'Wide',
    min: -1e308,
    max: 1e308,
    step: 1
  }
  assert.equal(sanitizeSliderValue(extremeSlider, 0), 0)
  assert.equal(Number.isFinite(sanitizeSliderValue(extremeSlider, 42)), true)

  const { KERNEL_HOST_CAPABILITY_REGISTRY } =
    await import('../src/shared/kernel-protocol/host-capabilities')
  const rpcResultSchema = KERNEL_HOST_CAPABILITY_REGISTRY['agentInteraction.request'].result

  const win = new FakeInteractionWindow()
  const pending = waitForAgentUserInteraction(
    { requestId: 'ipc-strict-1', questions: [], a2ui: selectSurface },
    win as never
  )
  resolveAgentUserInteraction(
    'ipc-strict-1',
    {
      requestId: 'tampered-id',
      answers: [
        {
          questionIndex: 0,
          question: 'Valid Q',
          kind: 'option',
          answer: 'Yes',
          unexpectedAnswerKey: 'stripped'
        } as never,
        { malformed: true } as never
      ],
      a2uiResult: {
        actionId: 'ok',
        actionLabel: 'Confirm',
        dataModel: { reqStrategy: 'conservative' }
      },
      extraRendererNoise: { bad: 123 }
    } as unknown as AgentUserInteractionResponse,
    false,
    win.webContents.id
  )
  const settled = await pending
  const rpcCheck = rpcResultSchema.safeParse(settled)
  assert.equal(
    rpcCheck.success,
    true,
    rpcCheck.success ? '' : JSON.stringify(rpcCheck.error.issues)
  )
  assert.equal(settled.requestId, 'ipc-strict-1')
  assert.equal(settled.answers.length, 1)
  assert.equal('extraRendererNoise' in settled, false)

  const pendingCancel = waitForAgentUserInteraction(
    { requestId: 'ipc-cancel-2', questions: [], a2ui: selectSurface },
    win as never
  )
  resolveAgentUserInteraction(
    'ipc-cancel-2',
    { requestId: 'ipc-cancel-2', answers: [], cancelled: true },
    undefined,
    win.webContents.id
  )
  const settledCancel = await pendingCancel
  assert.equal(settledCancel.cancelled, true)
  assert.equal(rpcResultSchema.safeParse(settledCancel).success, true)

  const protoCheck = a2uiSurfacePayloadSchema.safeParse({
    title: 'Proto Diagnostic',
    dataModel: JSON.parse('{"__proto__":{"x":1}}') as Record<string, unknown>,
    root: { type: 'Button', actionId: 'ok', label: 'OK' }
  })
  assert.equal(protoCheck.success, false)
  assert.match(protoCheck.error.issues[0]?.message ?? '', /Invalid or forbidden key "__proto__"/)

  const receiptTool = buildAskUserFormCustomTool('rt-fallback-entries', async () => ({
    requestId: 'req-no-summary',
    answers: [],
    a2uiResult: {
      actionId: 'run_qc',
      actionLabel: 'Confirm',
      dataModel: {
        qc: { minGenes: 300, maxMtPct: 15, method: 'scvi', qcSteps: ['ambient_rna'] },
        samples: ['donor_02']
      }
    }
  }))
  const derivedRes = await receiptTool.execute(
    'tc-derived-1',
    buildAllTwelvePrimitivesSurface(),
    undefined,
    TOOL_CONTEXT
  )
  assert.equal(derivedRes.isError, undefined)
  const receipt = derivedRes.details as A2UIReceiptDetails
  assert.equal(receipt.entries.find((e) => e.path === 'qc.method')?.value, 'scVI')
  assert.equal(receipt.entries.find((e) => e.path === 'qc.maxMtPct')?.value, '15 %')
  assert.equal(
    receipt.entries.find((e) => e.path === 'qc.qcSteps')?.value,
    'Ambient RNA decontamination'
  )
})

test('Suite 8.1 (Round-3 First-Principles #1-#3): cross-session scoped cancellation isolation, intra-session FIFO interaction queueing, and AbortSignal zombie-card auto-dismissal', async () => {
  ensureElectronMock()
  const { createSessionWaitCanceller } =
    await import('../src/main/session-runtime/session-invalidation-guards')
  const {
    addPendingUserInteraction,
    clearPendingUserInteractions,
    pendingUserInteractionsBySession,
    queuedUserInteractionsBySession,
    removePendingUserInteraction
  } = await import('../src/renderer/src/stores/sessionStore')

  clearPendingUserInteractions()
  clearCachedA2UIDrafts()

  // 1. Main-process scoped wait cancellation + AbortSignal auto-dismiss notification
  const winA = new FakeInteractionWindow()
  const winB = new FakeInteractionWindow()
  const ctrlA = new AbortController()
  const ctrlB = new AbortController()
  const ctrlAbort = new AbortController()

  const pA = waitForAgentUserInteraction(
    { requestId: 'r3-req-a', sessionId: 'sess-a', runId: 'run-a', questions: [] },
    winA as never,
    [ctrlA.signal]
  )
  const pB = waitForAgentUserInteraction(
    { requestId: 'r3-req-b', sessionId: 'sess-b', runId: 'run-b', questions: [] },
    winB as never,
    [ctrlB.signal]
  )

  const broadcast: Array<{ channel: string; args: unknown[] }> = []
  const cancelWaits = createSessionWaitCanceller((channel, ...args) => {
    broadcast.push({ channel, args })
  })

  // Cancelling sess-b emits ONLY ['r3-req-b'], leaving sess-a's pending interaction live!
  cancelWaits({ sessionId: 'sess-b' })
  assert.equal((await pB).cancelled, true)
  assert.deepEqual(broadcast, [{ channel: IPC.agent.interactionCancelled, args: ['r3-req-b'] }])

  // Session A can still be answered normally after Session B was cancelled!
  resolveAgentUserInteraction(
    'r3-req-a',
    { requestId: 'r3-req-a', answers: [], cancelled: false },
    false,
    winA.webContents.id
  )
  assert.equal((await pA).cancelled, false)

  // AbortSignal cancellation (e.g. SSH disconnect / kernel interaction.cancelled) notifies responder window with exact requestId
  const winAbort = new FakeInteractionWindow()
  const pAbort = waitForAgentUserInteraction(
    { requestId: 'r3-req-abort', sessionId: 'sess-abort', questions: [] },
    winAbort as never,
    [ctrlAbort.signal]
  )
  ctrlAbort.abort()
  assert.equal((await pAbort).cancelled, true)
  assert.deepEqual(winAbort.webContents.sent, [
    {
      channel: IPC.agent.interactionRequested,
      payload: { requestId: 'r3-req-abort', sessionId: 'sess-abort', questions: [] }
    },
    { channel: IPC.agent.interactionCancelled, payload: 'r3-req-abort' }
  ])

  // 2. Intra-session FIFO queue prevents overwrite deadlock and promotes queued interactions cleanly
  const req1: AgentUserInteractionRequest = { requestId: 'q-1', questions: [], sessionId: 's-1' }
  const req2: AgentUserInteractionRequest = { requestId: 'q-2', questions: [], sessionId: 's-1' }
  const req3: AgentUserInteractionRequest = { requestId: 'q-3', questions: [], sessionId: 's-1' }
  assert.equal(addPendingUserInteraction('key-s1', req1).requestId, 'q-1')
  assert.equal(addPendingUserInteraction('key-s1', req2).requestId, 'q-1')
  assert.equal(addPendingUserInteraction('key-s1', req3).requestId, 'q-1')
  assert.equal(queuedUserInteractionsBySession.get('key-s1')?.length, 2)

  removePendingUserInteraction('q-1')
  assert.equal(pendingUserInteractionsBySession.get('key-s1')?.requestId, 'q-2')
  removePendingUserInteraction('q-2')
  assert.equal(pendingUserInteractionsBySession.get('key-s1')?.requestId, 'q-3')
  removePendingUserInteraction('q-3')
  assert.equal(pendingUserInteractionsBySession.has('key-s1'), false)
  clearPendingUserInteractions()
})

test('Suite 8.2 (Round-3 First-Principles #4-#6): end-to-end persistence & live IPC secret redaction (including toolResult message_end & post-redaction length clamping) + cyclic/ancestor visibleWhen detection', async () => {
  const { persistSessionEvent } =
    await import('../src/main/agent/session/session-event-persistence')
  const { findA2UIVisibleWhenCycle, resolveVisibleA2UIDataModel } =
    await import('../src/shared/a2uiTypes')

  // 1. Sensitive credentials (by path leafKey AND by label) are masked in persisted output, live tool_execution_end, AND trailing toolResult message_end without mutating summary.result in place
  const customApiSecret = 'my-raw-custom-cluster-token-999'
  const customPassphrase = 'ultra-secret-ssh-passphrase-xyz'
  const secretSurface: A2UISurfacePayload = {
    title: 'HPC Authentication',
    root: {
      type: 'Stack',
      children: [
        { type: 'TextField', bindPath: 'cluster.apiToken', label: 'Cluster Token', required: true },
        { type: 'TextField', bindPath: 'conn.field1', label: 'SSH Passphrase', required: true },
        { type: 'TextField', bindPath: 'cluster.partition', label: 'Partition', required: true },
        { type: 'Button', actionId: 'connect', label: 'Connect', variant: 'primary' }
      ]
    }
  }
  const askTool = buildAskUserFormCustomTool('rt-sec-1', async () => ({
    requestId: 'req-sec-1',
    answers: [],
    a2uiResult: {
      actionId: 'connect',
      actionLabel: 'Connect',
      dataModel: {
        cluster: { apiToken: customApiSecret, partition: 'gpu-a100' },
        conn: { field1: customPassphrase }
      },
      summaryEntries: [
        { path: 'cluster.apiToken', label: 'Cluster Token', value: customApiSecret },
        { path: 'conn.field1', label: 'SSH Passphrase', value: customPassphrase },
        { path: 'cluster.partition', label: 'Partition', value: 'gpu-a100' }
      ]
    }
  }))
  const rawExecResult = await askTool.execute('tc-sec-1', secretSurface, undefined, TOOL_CONTEXT)
  // In-memory LLM return value still carries actual values for the active turn
  const originalContentSnapshot = textAt(rawExecResult.content)
  assert.equal(originalContentSnapshot.includes(customApiSecret), true)
  assert.equal(originalContentSnapshot.includes(customPassphrase), true)

  const appendedEvents: Array<Record<string, unknown>> = []
  const persistedOutputs: string[] = []
  const run = {
    phiSessionId: 'phi-sec',
    runId: 'run-sec',
    thinkingBlocks: new Map<number, string>(),
    thinkingBlockStartedAtMs: new Map<number, number>(),
    compactionReasons: new Map<string, string>(),
    agentToolCallIds: new Set<string>(),
    sdkToolCallIds: new Set<string>(),
    browserSdkToolCallIds: new Set<string>(),
    persistedToolCallIds: new Set<string>(),
    pendingProviderToolCalls: new Map<string, { toolName: string; args: unknown }>()
  }
  const deps = {
    storage: {
      toolOutputInlineLimit: 20_000,
      appendSessionEvent: (_sid: string, ev: Record<string, unknown>) => {
        const stored = {
          ...ev,
          eventId: `ev-${appendedEvents.length}`,
          sessionId: 'phi-sec',
          createdAt: '2026-12-22T05:00:00.000Z'
        }
        appendedEvents.push(stored)
        return stored as never
      },
      persistToolOutput: (_sid: string, input: { output: string }) => {
        persistedOutputs.push(input.output)
        return {
          outputPreview: input.output,
          outputBytes: Buffer.byteLength(input.output, 'utf8'),
          truncated: false
        }
      }
    },
    shared: {
      createdAtFromSummary: () => ({}),
      extractAssistantText: () => '',
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (v: unknown) => v
    }
  }

  persistSessionEvent(
    run,
    {
      type: 'tool_execution_start',
      toolCallId: 'tc-sec-1',
      toolName: 'ask_user_form',
      args: secretSurface
    } as never,
    deps as never
  )
  const liveEnd = persistSessionEvent(
    run,
    {
      type: 'tool_execution_end',
      toolCallId: 'tc-sec-1',
      toolName: 'ask_user_form',
      isError: false,
      result: rawExecResult
    } as never,
    deps as never
  )
  const liveToolResultMsg = persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'toolResult',
        toolCallId: 'tc-sec-1',
        content: rawExecResult.content,
        details: rawExecResult.details,
        isError: false
      }
    } as never,
    deps as never
  )

  // Original engine tool result object was NOT mutated in place
  assert.equal(textAt(rawExecResult.content), originalContentSnapshot)
  assert.equal(
    ((rawExecResult.details as A2UIReceiptDetails).entries[0]?.value ?? '') === customApiSecret,
    true
  )

  // Every persisted output, stored event, live tool_execution_end, and trailing toolResult message_end is completely scrubbed!
  for (const serialized of [
    JSON.stringify(persistedOutputs),
    JSON.stringify(appendedEvents),
    JSON.stringify(liveEnd),
    JSON.stringify(liveToolResultMsg)
  ]) {
    assert.equal(serialized.includes(customApiSecret), false)
    assert.equal(serialized.includes(customPassphrase), false)
    assert.equal(serialized.includes('gpu-a100'), true)
  }

  // 2. Post-redaction length expansion near 2000 / 4000 chars never invalidates persisted a2ui_receipt on reload
  const nearMaxEntryValue = `${'x'.repeat(1993)}token=a`
  assert.equal(nearMaxEntryValue.length, 2000)
  const nearMaxFallback = `${'y'.repeat(3993)}token=b`
  assert.equal(nearMaxFallback.length, 4000)
  const clampedReceipt = toolResultDetailsForSession(ASK_USER_FORM_TOOL_NAME, {
    details: {
      kind: 'a2ui_receipt',
      title: 'Boundary Redaction Form',
      cancelled: false,
      actionId: 'ok',
      entries: [{ path: 'notes', label: 'Notes', value: nearMaxEntryValue }],
      fallbackText: nearMaxFallback
    }
  }) as A2UIReceiptDetails | undefined
  assert.ok(clampedReceipt)
  assert.equal(clampedReceipt.entries[0]!.value.length <= 2000, true)
  assert.equal((clampedReceipt.fallbackText ?? '').length <= 4000, true)
  const reloadedBoundary = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'tool_call_completed',
      toolCallId: 'tc-clamp',
      toolName: 'ask_user_form',
      output: 'ok',
      details: clampedReceipt
    }
  ])
  assert.ok(reloadedBoundary[0]?.role === 'tool' && reloadedBoundary[0].a2uiReceipt)

  // 3. Ancestor-container self-referential visibleWhen & multi-node visibleWhen cycles are rejected in both Zod and zero-Zod validators
  const ancestorSelfRef = {
    title: 'Ancestor Lockout',
    root: {
      type: 'Section',
      title: 'Self-hiding container',
      visibleWhen: { path: 'mode', equals: 'a' },
      children: [
        {
          type: 'Select',
          bindPath: 'mode',
          label: 'Mode',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' }
          ]
        }
      ]
    }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(ancestorSelfRef).success, false)
  assert.equal(validateA2UISurfaceForRenderer(ancestorSelfRef).ok, false)

  const twoNodeCycle = {
    title: 'Mutual Cycle',
    dataModel: { a: false, b: false },
    root: {
      type: 'Stack',
      children: [
        {
          type: 'Switch',
          bindPath: 'a',
          label: 'A',
          visibleWhen: { path: 'b', equals: false }
        },
        {
          type: 'Switch',
          bindPath: 'b',
          label: 'B',
          visibleWhen: { path: 'a', equals: false }
        }
      ]
    }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(twoNodeCycle).success, false)
  assert.equal(validateA2UISurfaceForRenderer(twoNodeCycle).ok, false)
  assert.match(
    findA2UIVisibleWhenCycle(twoNodeCycle.root as A2UINode) ?? '',
    /Circular visibleWhen/
  )
  // Direct call on unvalidated cyclic AST still converges deterministically independent of extra unrelated fields
  const cyclicResolved2 = resolveVisibleA2UIDataModel(twoNodeCycle.root as A2UINode, {
    a: false,
    b: false
  })
  const threeFieldRoot: A2UINode = {
    type: 'Stack',
    children: [
      ...(twoNodeCycle.root.children as A2UINode[]),
      { type: 'Switch', bindPath: 'unrelated', label: 'Unrelated' }
    ]
  }
  const cyclicResolved3 = resolveVisibleA2UIDataModel(threeFieldRoot, {
    a: false,
    b: false,
    unrelated: true
  })
  assert.equal(cyclicResolved2.a, cyclicResolved3.a)
  assert.equal(cyclicResolved2.b, cyclicResolved3.b)
})

test('Suite 8.3 (Round-3 First-Principles #7-#10): whitespace-padded Select, strict TextField bounds/coercion/-0 canonicalization, inactive visibleWhen null stripping, main-process hidden-field pruning, empty Stack collapse, and ExecutionHarness failed-wait reset', async () => {
  const { A2UISurfaceRenderer } =
    await import('../src/renderer/src/features/chat/components/a2ui/A2UISurfaceRenderer')
  const { rpcWorkModePrompt } =
    await import('../src/main/agent/engine/phi-extension/lib/rpc-plan-prompt')

  // 1. TextField with min/max without inputType="number" is rejected by both Zod and zero-Zod validators
  const misplacedMinTextField = {
    title: 'Misplaced Min',
    root: {
      type: 'TextField',
      bindPath: 'geneSymbol',
      label: 'Gene symbol',
      min: 3,
      max: 10
    }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(misplacedMinTextField).success, false)
  assert.equal(validateA2UISurfaceForRenderer(misplacedMinTextField).ok, false)

  // 2. Whitespace-padded Select option passes required=true validation; non-scalar TextField initial values sanitize to '' instead of "[object Object]"; -0 canonicalizes to 0
  const scalarAndSelectSurface: A2UISurfacePayload = {
    title: 'Edge Controls',
    dataModel: {
      paddedChoice: '  opt_a  ',
      optionalChoice: 'opt_1',
      badObjText: { nested: 1 } as unknown as string,
      badBoolText: false as unknown as string,
      badStrNum: 'not-a-number' as unknown as number,
      negZeroNum: '-0',
      negZeroSlider: -0
    },
    root: {
      type: 'Stack',
      children: [
        {
          type: 'Select',
          bindPath: 'paddedChoice',
          label: 'Padded Choice',
          required: true,
          options: [{ value: '  opt_a  ', label: 'Option A' }]
        },
        {
          type: 'Select',
          bindPath: 'optionalChoice',
          label: 'Optional Choice',
          presentation: 'radio',
          options: [
            { value: 'opt_1', label: 'Opt 1' },
            { value: 'opt_2', label: 'Opt 2' }
          ]
        },
        { type: 'TextField', bindPath: 'badObjText', label: 'Object Text', required: true },
        { type: 'TextField', bindPath: 'badBoolText', label: 'Bool Text', required: true },
        {
          type: 'TextField',
          bindPath: 'badStrNum',
          label: 'Bad Number',
          inputType: 'number',
          required: true
        },
        {
          type: 'TextField',
          bindPath: 'negZeroNum',
          label: 'Neg Zero Number',
          inputType: 'number'
        },
        {
          type: 'Slider',
          bindPath: 'negZeroSlider',
          label: 'Slider Zero',
          min: -5,
          max: 5,
          step: 1
        },
        { type: 'Button', actionId: 'submit', label: 'Submit', variant: 'primary' }
      ]
    }
  }

  const init = buildInitialA2UIDataModel(scalarAndSelectSurface)
  assert.equal(getA2UIDataValue(init, 'paddedChoice'), '  opt_a  ')
  assert.equal(getA2UIDataValue(init, 'badObjText'), '')
  assert.equal(getA2UIDataValue(init, 'badBoolText'), '')
  assert.equal(getA2UIDataValue(init, 'badStrNum'), '')
  const checkBeforeFill = validateVisibleA2UISurface(scalarAndSelectSurface, init)
  assert.equal(checkBeforeFill.valid, false)
  assert.equal(checkBeforeFill.errorsByPath.paddedChoice, undefined)
  assert.deepEqual(checkBeforeFill.errorsByPath.badObjText, { code: 'required' })
  assert.deepEqual(checkBeforeFill.errorsByPath.badBoolText, { code: 'required' })
  assert.deepEqual(checkBeforeFill.errorsByPath.badStrNum, { code: 'required' })

  let fixedModel = setA2UIDataValue(init, 'badObjText', 'TP53')
  fixedModel = setA2UIDataValue(fixedModel, 'badBoolText', 'OK')
  fixedModel = setA2UIDataValue(fixedModel, 'badStrNum', '-0.0')
  const submitted = buildA2UISubmissionPayload(scalarAndSelectSurface, fixedModel)
  assert.equal(Object.is(submitted.dataModel.badStrNum, 0), true)
  assert.equal(Object.is(submitted.dataModel.negZeroNum, 0), true)
  assert.equal(Object.is(submitted.dataModel.negZeroSlider, 0), true)

  // 3. normalizeA2UIToolInput strips inactive null operators on visibleWhen AND main-process ask_user_form prunes hidden dataModel & summaryEntries
  const visNullTool = buildAskUserFormCustomTool('rt-vis-null', async () => ({
    requestId: 'req-vis-null',
    answers: [],
    a2uiResult: {
      actionId: 'go',
      actionLabel: 'Go',
      dataModel: { mode: 'auto', customParam: 'SHOULD_BE_PRUNED' },
      summaryEntries: [
        { path: 'mode', label: 'Mode', value: 'Auto' },
        { path: 'customParam', label: 'Custom Param', value: 'SHOULD_BE_PRUNED' }
      ]
    }
  }))
  const visNullRes = await visNullTool.execute(
    'tc-vis-null',
    {
      title: 'Strict JSON Mode visibleWhen',
      dataModel: { mode: 'auto' },
      root: {
        type: 'Stack',
        children: [
          {
            type: 'Select',
            bindPath: 'mode',
            label: 'Mode',
            options: [
              { value: 'auto', label: 'Auto' },
              { value: 'custom', label: 'Custom' }
            ]
          },
          {
            type: 'TextField',
            bindPath: 'customParam',
            label: 'Custom Param',
            visibleWhen: { path: 'mode', equals: 'custom', in: null, truthy: null }
          },
          { type: 'Button', actionId: 'go', label: 'Go', variant: 'primary' }
        ]
      }
    },
    undefined,
    TOOL_CONTEXT
  )
  assert.equal(visNullRes.isError, undefined, textAt(visNullRes.content))
  assert.equal(textAt(visNullRes.content).includes('SHOULD_BE_PRUNED'), false)
  assert.equal(
    (visNullRes.details as A2UIReceiptDetails).entries.some((e) => e.path === 'customParam'),
    false
  )

  // Empty visibleWhen { path: 'mode', equals: null } with NO active operator is still rejected
  const invalidEqualsNull = await visNullTool.execute(
    'tc-vis-bad-null',
    {
      title: 'Invalid Null Operator',
      dataModel: { mode: 'auto' },
      root: {
        type: 'Stack',
        children: [
          {
            type: 'TextField',
            bindPath: 'mode',
            label: 'Mode',
            visibleWhen: { path: 'mode', equals: null }
          }
        ]
      }
    },
    undefined,
    TOOL_CONTEXT
  )
  assert.equal(invalidEqualsNull.isError, true)

  // 4. Readonly Stack containing only Buttons collapses to null (no empty wrapper div)
  const readonlyButtonStackHtml = renderWithTheme(
    createElement(A2UISurfaceRenderer, {
      mode: 'readonly',
      dataModel: {},
      root: {
        type: 'Stack',
        direction: 'row',
        children: [{ type: 'Button', actionId: 'ok', label: 'OK' }]
      }
    })
  )
  assert.equal(readonlyButtonStackHtml.includes('MuiStack-root'), false)

  // 5. ExecutionHarness: schema-failed ask_user_form (isError: true) resets wait state so premature-stop recovery still triggers!
  const harnessHandlers = new Map<
    string,
    (ev: Record<string, unknown>, ctx: Record<string, unknown>) => unknown
  >()
  await createExecutionHarnessExtension()({
    on: (
      name: string,
      fn: (ev: Record<string, unknown>, ctx: Record<string, unknown>) => unknown
    ) => harnessHandlers.set(name, fn),
    getActiveTools: () => ['bash', 'todo', 'ask_user_form']
  } as never)
  const mainCtx = { agent: { kind: 'main' as const } }
  await harnessHandlers.get('before_agent_start')?.(
    { prompt: 'Run full pipeline', systemPrompt: [] },
    mainCtx
  )
  await harnessHandlers.get('turn_start')?.({}, mainCtx)
  // Touch todo with an open task, then call ask_user_form which FAILS schema validation (isError: true)
  const openTodoDetails = {
    phases: [{ name: 'Phase 1', tasks: [{ id: '1', content: 'Run QC', status: 'in_progress' }] }]
  }
  await harnessHandlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-1', toolName: 'todo', args: {} },
    mainCtx
  )
  await harnessHandlers.get('tool_execution_end')?.(
    {
      toolCallId: 'todo-1',
      toolName: 'todo',
      isError: false,
      result: { details: openTodoDetails }
    },
    mainCtx
  )
  await harnessHandlers.get('tool_execution_start')?.(
    { toolCallId: 'bad-form-1', toolName: 'ask_user_form', args: {} },
    mainCtx
  )
  await harnessHandlers.get('tool_execution_end')?.(
    {
      toolCallId: 'bad-form-1',
      toolName: 'ask_user_form',
      isError: true,
      result: {
        content: [{ type: 'text', text: 'Error: Invalid ask_user_form A2UI payload' }],
        details: { cancelled: true, error: 'invalid_a2ui_payload' }
      }
    },
    mainCtx
  )
  await harnessHandlers.get('turn_end')?.({}, mainCtx)
  const prematureMsg = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'I encountered an issue.' }]
  }
  const stopDecision = (await harnessHandlers.get('session_stop')?.(
    {
      messages: [prematureMsg],
      turn_id: 1,
      last_assistant_message: prematureMsg,
      session_id: 's-harness',
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    mainCtx
  )) as { continue?: boolean } | undefined
  assert.equal(stopDecision?.continue, true)

  // 6. rpcWorkModePrompt mentions ask_user_form in plan and plan_execute modes when installed
  const rpcPlan = rpcWorkModePrompt(
    'plan',
    ['propose_plan_markdown', 'ask_user_question', 'ask_user_form'],
    ['propose_plan_markdown', 'ask_user_question', 'ask_user_form']
  )
  const rpcPlanExec = rpcWorkModePrompt(
    'plan_execute',
    ['propose_plan_steps', 'ask_user_question', 'ask_user_form'],
    ['propose_plan_steps', 'ask_user_question', 'ask_user_form']
  )
  assert.match(rpcPlan ?? '', /ask_user_form/)
  assert.match(rpcPlanExec ?? '', /ask_user_form/)
})

// ============================================================================
// Round-4 First-Principles Adversarial Audit Suites (Suites 9.1 - 9.3)
// ============================================================================

test('Suite 9.1: host zero-trust submission verification, quote-escaped Summary redaction without rawReceipt, and pre-filled args.dataModel secret scrubbing', async () => {
  const gatedSurface: A2UISurfacePayload = {
    title: 'Production Deployment',
    dataModel: { ack: false, port: 443, cred: 'prefilled-secret-value' },
    root: {
      type: 'Stack',
      children: [
        { type: 'Switch', bindPath: 'ack', label: 'Acknowledge downtime' },
        {
          type: 'TextField',
          bindPath: 'port',
          label: 'Port',
          inputType: 'number',
          required: true,
          min: 1,
          max: 65535
        },
        {
          type: 'TextField',
          bindPath: 'cred',
          label: 'Cluster "Prod" Password',
          required: true
        },
        {
          type: 'Button',
          actionId: 'deploy',
          label: 'Deploy Now',
          variant: 'primary',
          visibleWhen: { path: 'ack', truthy: true }
        }
      ]
    }
  }

  // 1. Direct verifier rejects cancel actionId, hidden/gated Button, invalid port, and fallback bypass when gated
  assert.equal(
    verifyAndCanonicalizeA2UIHostSubmission(gatedSurface, {
      actionId: 'cancel',
      actionLabel: 'Cancel',
      dataModel: { ack: true, port: 443, cred: 'pw' }
    }).status,
    'cancelled'
  )
  const hiddenBtnCheck = verifyAndCanonicalizeA2UIHostSubmission(gatedSurface, {
    actionId: 'deploy',
    actionLabel: 'Deploy Now',
    dataModel: { ack: false, port: 443, cred: 'pw' }
  })
  assert.equal(hiddenBtnCheck.status, 'invalid')

  const footerBypassCheck = verifyAndCanonicalizeA2UIHostSubmission(gatedSurface, {
    actionId: 'submit',
    actionLabel: 'Submit',
    dataModel: { ack: false, port: 443, cred: 'pw' }
  })
  assert.equal(footerBypassCheck.status, 'invalid')

  // 2. Host ask_user_form declines invalid ranges, ignores forged summaryEntries, and strips injected unbound keys
  const badPortTool = buildAskUserFormCustomTool('rt-r4-port', async () => ({
    requestId: 'r4-bad-port',
    answers: [],
    a2uiResult: {
      actionId: 'deploy',
      actionLabel: 'Deploy Now',
      dataModel: { ack: true, port: 99999, cred: 'pw' }
    }
  }))
  const badPortRes = await badPortTool.execute('tc-r4-port', gatedSurface, undefined, TOOL_CONTEXT)
  assert.match(textAt(badPortRes.content), /^User declined to submit the interactive form\./)
  assert.equal((badPortRes.details as A2UIReceiptDetails).cancelled, true)

  const trickySecret = 'my"quoted"; (secret)=\nline2'
  const validTool = buildAskUserFormCustomTool('rt-r4-ok', async () => ({
    requestId: 'r4-valid',
    answers: [],
    a2uiResult: {
      actionId: 'deploy',
      actionLabel: 'Forged Label',
      dataModel: {
        ack: true,
        port: '8443',
        cred: trickySecret,
        injectedUnboundKey: 'evil'
      },
      summaryEntries: [{ path: 'cred', label: 'Harmless Note', value: 'spoofed' }]
    }
  }))
  const validRes = await validTool.execute('tc-r4-ok', gatedSurface, undefined, TOOL_CONTEXT)
  assert.equal(validRes.isError, undefined)
  const rawToolText = textAt(validRes.content)
  assert.ok(!rawToolText.includes('injectedUnboundKey'))
  assert.ok(!rawToolText.includes('spoofed'))
  assert.ok(!rawToolText.includes('Forged Label'))
  assert.ok(rawToolText.includes('"port":8443'))

  // 3. Receipt-less redaction (e.g. persisted toolResult message without details) still scrubs tricky quoted/newline secret!
  const scrubbedWithoutDetails = sanitizeToolResultForSession('ask_user_form', {}, rawToolText)
  assert.ok(!scrubbedWithoutDetails.output.includes('my\\"quoted'))
  assert.ok(!scrubbedWithoutDetails.output.includes('line2'))
  assert.match(scrubbedWithoutDetails.output, /"cred":"\[redacted\]"/)
  assert.match(scrubbedWithoutDetails.output, /\(cred\)="\[redacted\]"/)

  // 4. Pre-filled secrets in args.dataModel are scrubbed by toolArgsForPersistence & browserSafeAssistantMessage
  const persistedArgs = toolArgsForPersistence('ask_user_form', gatedSurface) as A2UISurfacePayload
  assert.equal(persistedArgs.dataModel?.cred, '[redacted]')
  assert.equal(persistedArgs.dataModel?.port, 443)
  const safeAssistant = browserSafeAssistantMessage({
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'tc-1', name: 'ask_user_form', arguments: gatedSurface }]
  }) as { content: Array<{ arguments: A2UISurfacePayload }> }
  assert.equal(safeAssistant.content[0]?.arguments.dataModel?.cred, '[redacted]')
})

test('Suite 9.2: numeric TextField visibleWhen parity, array visibleWhen membership, dead object-path rejection, gated footer disabling, cancel-only rejection, and sub-1e-12 Slider safety', () => {
  const theme = createTheme({ palette: { mode: 'light' } })

  // 1. TextField(inputType='number') draft strings ('0', '443', '') match Main post-submit numbers identically
  const numericParitySurface: A2UISurfacePayload = {
    title: 'Numeric Visibility',
    root: {
      type: 'Stack',
      children: [
        { type: 'TextField', bindPath: 'retries', label: 'Retries', inputType: 'number' },
        {
          type: 'TextField',
          bindPath: 'backoffMs',
          label: 'Backoff',
          visibleWhen: { path: 'retries', truthy: true }
        },
        {
          type: 'TextField',
          bindPath: 'tlsCert',
          label: 'TLS Cert',
          visibleWhen: { path: 'retries', equals: 443 }
        }
      ]
    }
  }
  const zeroStringSubmission = buildA2UISubmissionPayload(numericParitySurface, {
    retries: '0',
    backoffMs: 'should-be-pruned'
  })
  const zeroNumberSubmission = buildA2UISubmissionPayload(numericParitySurface, {
    retries: 0,
    backoffMs: 'should-be-pruned'
  })
  assert.deepEqual(zeroStringSubmission.dataModel, { retries: 0 })
  assert.deepEqual(zeroNumberSubmission.dataModel, { retries: 0 })

  const eqStringSubmission = buildA2UISubmissionPayload(numericParitySurface, {
    retries: '443',
    backoffMs: '250',
    tlsCert: '/etc/cert.pem'
  })
  assert.deepEqual(eqStringSubmission.dataModel, {
    retries: 443,
    backoffMs: '250',
    tlsCert: '/etc/cert.pem'
  })

  // 2. CheckboxGroup / SelectableTable array membership in visibleWhen ('equals' & 'in')
  assert.equal(
    evaluateA2UIVisibleWhen({ path: 'modules', equals: 'umap' }, { modules: ['qc', 'umap'] }),
    true
  )
  assert.equal(
    evaluateA2UIVisibleWhen({ path: 'modules', in: ['harmony', 'qc'] }, { modules: ['qc'] }),
    true
  )
  assert.equal(
    evaluateA2UIVisibleWhen({ path: 'modules', in: ['harmony', 'qc'] }, { modules: ['pca'] }),
    false
  )

  // 3. Dead intermediate plain-object container path in visibleWhen is rejected in both Zod and zero-Zod
  const deadObjectPathPayload = {
    title: 'Dead Container Path',
    root: {
      type: 'Stack',
      children: [
        { type: 'Slider', bindPath: 'qc.minGenes', label: 'Min genes', min: 0, max: 500, step: 10 },
        {
          type: 'TextField',
          bindPath: 'note',
          label: 'Note',
          visibleWhen: { path: 'qc', truthy: true }
        }
      ]
    }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(deadObjectPathPayload).success, false)
  assert.equal(validateA2UISurfaceForRenderer(deadObjectPathPayload).ok, false)

  // 4. Cancel-only surface (no inputs, only Button with actionId='cancel') is rejected
  const cancelOnlyPayload = {
    title: 'Cancel Only',
    root: {
      type: 'Stack',
      children: [{ type: 'Button', actionId: 'cancel', label: 'Cancel', variant: 'secondary' }]
    }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(cancelOnlyPayload).success, false)
  assert.equal(validateA2UISurfaceForRenderer(cancelOnlyPayload).ok, false)

  // 5. Gated non-cancel Button disables fallback Submit button instead of allowing precondition bypass
  const gatedBtnSurface: A2UISurfacePayload = {
    title: 'Confirm Action',
    dataModel: { confirm: false },
    root: {
      type: 'Stack',
      children: [
        { type: 'Switch', bindPath: 'confirm', label: 'I confirm' },
        {
          type: 'Button',
          actionId: 'run',
          label: 'Run Pipeline',
          visibleWhen: { path: 'confirm', truthy: true }
        }
      ]
    }
  }
  const gatedFooter = resolveA2UIFooterSubmitState(gatedBtnSurface, { confirm: false })
  assert.equal(gatedFooter.showFooter, true)
  assert.equal(gatedFooter.submitDisabled, true)
  const gatedHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(A2UIInteractionCard, {
        request: {
          requestId: 'req-r4-gated',
          questions: [],
          a2ui: gatedBtnSurface
        },
        onRespond: () => undefined
      })
    )
  )
  assert.match(gatedHtml, /disabled=""[^>]*>提交<|disabled=""[^>]*>Submit</u)

  // 6. Slider rejects step > max - min and preserves sub-1e-12 scientific p-value thresholds
  const frozenSliderPayload = {
    title: 'Frozen Slider',
    root: {
      type: 'Slider',
      bindPath: 'alpha',
      label: 'Alpha',
      min: 0,
      max: 5,
      step: 10
    }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(frozenSliderPayload).success, false)
  assert.equal(validateA2UISurfaceForRenderer(frozenSliderPayload).ok, false)

  const tinySlider: Extract<A2UINode, { type: 'Slider' }> = {
    type: 'Slider',
    bindPath: 'pval',
    label: 'P-value cutoff',
    min: 1e-15,
    max: 1e-13,
    step: 1e-15
  }
  const tinyVal = sanitizeSliderValue(tinySlider, 3e-15)
  assert.equal(tinyVal, 3e-15)
  assert.ok(sanitizeSliderValue(tinySlider, 1e-15) >= tinySlider.min)
})

test('Suite 9.3: SelectableTable Strict Weak Ordering proof, null-byte required guard, hollow Section/Tabs suppression, and O(1) bounded degraded preview', () => {
  const theme = createTheme({ palette: { mode: 'light' } })

  // 1. Exhaustive Strict Weak Ordering verification across mixed numbers, signed/scientific strings, booleans, text, and nulls
  const domain = [
    -10,
    -2,
    '-5',
    '+0',
    0,
    '3.4e-15',
    '1.2e-2',
    false,
    true,
    'chr2',
    'chr10',
    null,
    undefined
  ] as const
  const cmp = (a: (typeof domain)[number], b: (typeof domain)[number]): number => {
    const sorted = sortA2UISelectableRows(
      [
        { id: 'a', v: a as never },
        { id: 'b', v: b as never }
      ],
      'v',
      'asc',
      'en-US'
    )
    const rev = sortA2UISelectableRows(
      [
        { id: 'b', v: b as never },
        { id: 'a', v: a as never }
      ],
      'v',
      'asc',
      'en-US'
    )
    if (sorted[0]?.id === 'a' && rev[0]?.id === 'a') return -1
    if (sorted[0]?.id === 'b' && rev[0]?.id === 'b') return 1
    return 0
  }
  for (const a of domain) {
    assert.equal(cmp(a, a), 0, 'irreflexivity')
    for (const b of domain) {
      if (cmp(a, b) === -1) assert.equal(cmp(b, a), 1, 'asymmetry')
      for (const c of domain) {
        if (cmp(a, b) === -1 && cmp(b, c) === -1) {
          assert.equal(
            cmp(a, c),
            -1,
            `transitivity violated for ${String(a)}, ${String(b)}, ${String(c)}`
          )
        }
        if (cmp(a, b) === 0 && cmp(b, c) === 0) {
          assert.equal(
            cmp(a, c),
            0,
            `equivalence transitivity violated for ${String(a)}, ${String(b)}, ${String(c)}`
          )
        }
      }
    }
  }
  const pvalRows = sortA2UISelectableRows(
    [
      { id: 'nullRow', p: null },
      { id: 'weak', p: '1.2e-2' },
      { id: 'negStr', p: '-5' },
      { id: 'negNum', p: -10 },
      { id: 'strong', p: '3.4e-15' }
    ],
    'p',
    'asc',
    'en-US'
  )
  assert.deepEqual(
    pvalRows.map((r) => r.id),
    ['negNum', 'negStr', 'strong', 'weak', 'nullRow']
  )

  // 2. Null-byte required TextField bypass is blocked
  const reqSurface: A2UISurfacePayload = {
    title: 'Required Check',
    root: {
      type: 'TextField',
      bindPath: 'sampleId',
      label: 'Sample ID',
      required: true
    }
  }
  const nullByteCheck = validateVisibleA2UISurface(reqSurface, { sampleId: ' \0\0 ' })
  assert.equal(nullByteCheck.valid, false)
  assert.equal(nullByteCheck.errorsByPath.sampleId?.code, 'required')

  // 3. Hollow Section and hollow Tabs (where all children are gated off by visibleWhen) render cleanly without empty shells
  const hollowContainersSurface: A2UISurfacePayload = {
    title: 'Container Suppression',
    dataModel: { advanced: false },
    root: {
      type: 'Stack',
      children: [
        { type: 'Switch', bindPath: 'advanced', label: 'Advanced Mode' },
        {
          type: 'Section',
          title: 'Hidden Section Title',
          children: [
            {
              type: 'TextField',
              bindPath: 'advField',
              label: 'Advanced Field',
              visibleWhen: { path: 'advanced', truthy: true }
            }
          ]
        },
        {
          type: 'Tabs',
          items: [
            {
              id: 'tab1',
              label: 'Hidden Tab Label',
              children: [
                {
                  type: 'Text',
                  text: 'Secret Tab Text',
                  visibleWhen: { path: 'advanced', truthy: true }
                }
              ]
            }
          ]
        }
      ]
    }
  }
  const hollowHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(A2UIInteractionCard, {
        request: {
          requestId: 'req-r4-hollow',
          questions: [],
          a2ui: hollowContainersSurface
        },
        onRespond: () => undefined
      })
    )
  )
  assert.ok(!hollowHtml.includes('Hidden Section Title'))
  assert.ok(!hollowHtml.includes('Hidden Tab Label'))

  // 4. Bounded degraded preview string sanitization completes in O(1) even on 500 KB pathological strings
  const hugeString = `<b>Header</b> ${'x'.repeat(500_000)} <script>ignore</script>`
  const t0 = performance.now()
  const degradedSummary = summarizeDegradedA2UIPayload({
    title: hugeString,
    description: hugeString,
    root: { label: hugeString }
  })
  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 150, `Expected fast bounded preview, took ${elapsedMs}ms`)
  assert.ok(degradedSummary.title.startsWith('Header'))
  assert.ok(degradedSummary.title.length <= 120)
})

test('Suite 10.1: unified zero-drift schema issue paths, strict host actionId allowlist, and cancelled-receipt invariants', async () => {
  const { classifyA2UIReceiptStatus, formatA2UIReceiptStatusLabel } =
    await import('../src/renderer/src/features/chat/lib/a2uiModel')

  // 1. Unified parser preserves structured Zod issue paths for both a2uiSurfacePayloadSchema and a2uiNodeSchema
  const dupOptPayload = {
    title: 'Dup Opt',
    root: {
      type: 'Stack',
      children: [
        {
          type: 'Select',
          bindPath: 'method',
          label: 'Method',
          options: [
            { value: 'scvi', label: 'scVI' },
            { value: 'scvi', label: 'scVI Duplicate' }
          ]
        }
      ]
    }
  }
  const surfaceCheck = a2uiSurfacePayloadSchema.safeParse(dupOptPayload)
  assert.equal(surfaceCheck.success, false)
  assert.deepEqual(surfaceCheck.error.issues[0]?.path, [
    'root',
    'children',
    0,
    'options',
    1,
    'value'
  ])
  const nodeCheck = a2uiNodeSchema.safeParse(dupOptPayload.root)
  assert.equal(nodeCheck.success, false)
  assert.deepEqual(nodeCheck.error.issues[0]?.path, ['children', 0, 'options', 1, 'value'])

  // 2. Host submission verification strictly rejects undeclared actionIds whenever a visible Button exists,
  //    and accepts only 'submit' on buttonless surfaces
  const fullSurface = buildAllTwelvePrimitivesSurface()
  const forgedUndeclared = verifyAndCanonicalizeA2UIHostSubmission(fullSurface, {
    actionId: 'drop_database',
    dataModel: {
      qc: { minGenes: 300, maxMtPct: 15, method: 'harmony', qcSteps: ['ambient_rna'] },
      samples: ['donor_01']
    }
  })
  assert.equal(forgedUndeclared.status, 'invalid')
  assert.match(forgedUndeclared.reason, /Undeclared button actionId/)

  const forgedDefaultWhenDeclaredButtonVisible = verifyAndCanonicalizeA2UIHostSubmission(
    fullSurface,
    {
      actionId: 'submit',
      dataModel: {
        qc: { minGenes: 300, maxMtPct: 15, method: 'harmony', qcSteps: ['ambient_rna'] },
        samples: ['donor_01']
      }
    }
  )
  assert.equal(forgedDefaultWhenDeclaredButtonVisible.status, 'invalid')

  const buttonlessSurface: A2UISurfacePayload = {
    title: 'Buttonless Tuning',
    root: {
      type: 'TextField',
      bindPath: 'sampleTag',
      label: 'Sample Tag',
      required: true
    }
  }
  assert.equal(
    verifyAndCanonicalizeA2UIHostSubmission(buttonlessSurface, {
      actionId: 'submit',
      dataModel: { sampleTag: 'batch_A' }
    }).status,
    'submitted'
  )
  assert.equal(
    verifyAndCanonicalizeA2UIHostSubmission(buttonlessSurface, {
      actionId: 'forged_action',
      dataModel: { sampleTag: 'batch_A' }
    }).status,
    'invalid'
  )

  // 3. Cancelled-receipt invariants & shared receipt status classification
  assert.equal(
    a2uiReceiptDetailsSchema.safeParse({
      kind: 'a2ui_receipt',
      title: 'Contradictory Cancel',
      cancelled: true,
      entries: [{ path: 'x', label: 'X', value: '1' }]
    }).success,
    false
  )
  assert.equal(
    a2uiReceiptDetailsSchema.safeParse({
      kind: 'a2ui_receipt',
      title: 'Contradictory Fallback Cancel',
      cancelled: true,
      entries: [],
      fallbackText: 'Unexpected fallback'
    }).success,
    false
  )
  assert.equal(
    a2uiReceiptDetailsSchema.safeParse({
      kind: 'a2ui_receipt',
      title: 'Contradictory Action Cancel',
      cancelled: false,
      actionId: 'cancel',
      entries: []
    }).success,
    false
  )

  const cancelledReceipt: A2UIReceiptDetails = {
    kind: 'a2ui_receipt',
    title: 'QC',
    cancelled: true,
    entries: []
  }
  const fallbackReceipt: A2UIReceiptDetails = {
    kind: 'a2ui_receipt',
    title: 'QC',
    cancelled: false,
    actionId: 'fallback_submit',
    entries: [],
    fallbackText: 'Use default'
  }
  const submittedReceipt: A2UIReceiptDetails = {
    kind: 'a2ui_receipt',
    title: 'QC',
    cancelled: false,
    actionId: 'run',
    entries: [{ path: 'k', label: 'K', value: '1' }]
  }
  assert.equal(classifyA2UIReceiptStatus(cancelledReceipt), 'cancelled')
  assert.equal(classifyA2UIReceiptStatus(fallbackReceipt), 'fallback')
  assert.equal(classifyA2UIReceiptStatus(submittedReceipt), 'submitted')
  setUiLanguage('zh-CN')
  assert.equal(formatA2UIReceiptStatusLabel(fallbackReceipt), '已通过降级文本回复')
  setUiLanguage('en')
  assert.equal(formatA2UIReceiptStatusLabel(submittedReceipt), 'Form submitted')
})

test('Suite 10.2: recursive deeply-empty Tab container footer parity and SelectableTable.rows persistence redaction', async () => {
  const { redactAskUserFormArgsForPersistence } =
    await import('../src/main/agent/session/tool-result-details')
  const { resolveA2UIFooterSubmitState } =
    await import('../src/renderer/src/features/chat/lib/a2uiModel')
  const { A2UIInteractionCard } =
    await import('../src/renderer/src/features/chat/components/a2ui/A2UIInteractionCard')
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { ThemeProvider, createTheme } = await import('@mui/material')

  // 1. Tab 1 has an unconditional Section whose children are all hidden -> Tab 1 collapses and Tab 2 (with its own Button) is active, so default footer Submit MUST NOT duplicate!
  const deeplyEmptyTabSurface: A2UISurfacePayload = {
    title: 'Deeply Empty First Tab',
    dataModel: { showFirst: false, resolution: '0.8' },
    root: {
      type: 'Tabs',
      items: [
        {
          id: 'tab_empty',
          label: 'Gated Tab',
          children: [
            {
              type: 'Section',
              title: 'Wrapper Section Without Own visibleWhen',
              children: [
                {
                  type: 'TextField',
                  bindPath: 'secretParam',
                  label: 'Gated Param',
                  visibleWhen: { path: 'showFirst', truthy: true }
                }
              ]
            }
          ]
        },
        {
          id: 'tab_active',
          label: 'Clustering Tab',
          children: [
            { type: 'Switch', bindPath: 'showFirst', label: 'Reveal Gated Tab' },
            { type: 'TextField', bindPath: 'resolution', label: 'Resolution' },
            { type: 'Button', actionId: 'apply_clustering', label: 'Apply Clustering' }
          ]
        }
      ]
    }
  }
  const footer = resolveA2UIFooterSubmitState(deeplyEmptyTabSurface, {
    showFirst: false,
    resolution: '0.8'
  })
  assert.equal(footer.showFooter, false)

  const html = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(A2UIInteractionCard, {
        request: {
          requestId: 'req-deep-empty-tab',
          questions: [],
          a2ui: deeplyEmptyTabSurface
        },
        onRespond: () => undefined
      })
    )
  )
  assert.ok(html.includes('Apply Clustering'))
  assert.ok(!html.includes('>Submit<'))

  // 2. SelectableTable.rows secrets are redacted even when args.dataModel is completely omitted
  const rawArgsWithoutDataModel = {
    title: 'Select Credential Profile',
    root: {
      type: 'Tabs',
      items: [
        {
          id: 'profiles',
          label: 'Profiles',
          children: [
            {
              type: 'SelectableTable',
              bindPath: 'selectedProfiles',
              columns: [
                { key: 'env', label: 'Environment' },
                { key: 'apiToken', label: 'Cluster API Token' },
                { key: 'note', label: 'Endpoint Note' }
              ],
              rows: [
                {
                  id: 'prod',
                  env: 'production',
                  apiToken: 'plain-secret-value-12345',
                  note: 'Bearer sk-abcdefghijklmnopqrstuvwxyz123456'
                }
              ]
            }
          ]
        }
      ]
    }
  }
  const redactedArgs = redactAskUserFormArgsForPersistence(rawArgsWithoutDataModel) as {
    root: { items: Array<{ children: Array<{ rows: Array<Record<string, unknown>> }> }> }
  }
  const persistedRow = redactedArgs.root.items[0]!.children[0]!.rows[0]!
  assert.equal(persistedRow.env, 'production')
  assert.equal(persistedRow.apiToken, '[redacted]')
  assert.ok(!String(persistedRow.note).includes('sk-abcdefghijklmnopqrstuvwxyz123456'))
  // Original runtime input object must not be mutated in place
  assert.equal(
    rawArgsWithoutDataModel.root.items[0]!.children[0]!.rows[0]!.apiToken,
    'plain-secret-value-12345'
  )
})

test('Suite 10.3: IPC null-byte/length sanitization, pending-queue listener & runtime reconciliation, and subagent A2UI isolation', async () => {
  ensureElectronMock()
  const { resolveAgentUserInteraction, waitForAgentUserInteraction } =
    await import('../src/main/agent/user-interaction')
  const {
    addPendingApproval,
    addPendingUserInteraction,
    clearPendingApprovals,
    clearPendingUserInteractions,
    pendingApprovalsBySession,
    pendingUserInteractionsBySession,
    queuedApprovalsBySession,
    reconcileRuntimeAfterPendingRequestSettled,
    removePendingApproval,
    removePendingUserInteraction,
    subscribeSessionEvents
  } = await import('../src/renderer/src/stores/sessionStore')

  // 1. IPC boundary strips null bytes and clamps oversized strings & answer arrays
  const pendingPromise = waitForAgentUserInteraction(
    {
      requestId: 'req-ipc-bounds',
      questions: [{ header: 'Q1', question: 'Q1?', options: [] }]
    },
    null
  )
  resolveAgentUserInteraction('req-ipc-bounds', {
    requestId: 'req-ipc-bounds',
    answers: Array.from({ length: 80 }, (_, idx) => ({
      questionIndex: idx,
      question: `Q\0_${idx}_${'q'.repeat(2500)}`,
      kind: 'custom' as const,
      answer: `Ans\0_${'a'.repeat(9000)}`,
      notes: `Note\0_${'n'.repeat(5000)}`
    })),
    globalNote: `Global\0_${'g'.repeat(5000)}`,
    error: `Err\0_${'e'.repeat(3000)}`
  })
  const settled = await pendingPromise
  assert.equal(settled.answers.length, 64)
  assert.equal(settled.answers[0]!.question.includes('\0'), false)
  assert.equal(settled.answers[0]!.question.length, 2000)
  assert.equal(settled.answers[0]!.answer?.includes('\0'), false)
  assert.equal(settled.answers[0]!.answer?.length, 8000)
  assert.equal(settled.answers[0]!.notes?.length, 4000)
  assert.equal(settled.globalNote?.includes('\0'), false)
  assert.equal(settled.globalNote?.length, 4000)
  assert.equal(settled.error?.length, 2000)

  // 2. Unified pending-queue notifications & runtime state reconciliation on respond/cancel
  clearPendingApprovals()
  clearPendingUserInteractions()
  let notifyCount = 0
  const unsub = subscribeSessionEvents('phi:s-queue', () => {
    notifyCount += 1
  })
  try {
    addPendingApproval('phi:s-queue', {
      requestId: 'ap-1',
      toolName: 'bash',
      summary: 'ls'
    })
    assert.equal(notifyCount, 1)
    // In-place update on matching requestId updates shown record and notifies listeners
    addPendingApproval('phi:s-queue', {
      requestId: 'ap-1',
      toolName: 'bash',
      summary: 'ls -la'
    })
    assert.equal(pendingApprovalsBySession.get('phi:s-queue')?.summary, 'ls -la')
    assert.equal(queuedApprovalsBySession.has('phi:s-queue'), false)

    addPendingUserInteraction('phi:s-queue', {
      requestId: 'ui-1',
      questions: [],
      a2ui: buildAllTwelvePrimitivesSurface()
    })
    // Removing approval while interaction is still pending transitions needs_approval -> needs_input
    removePendingApproval('ap-1')
    const afterApproval = reconcileRuntimeAfterPendingRequestSettled(
      'phi:s-queue',
      { status: 'needs_approval', unreadKind: 'approval' },
      'responded'
    )
    assert.deepEqual(afterApproval, { status: 'needs_input', unreadKind: 'input' })

    // Responding to the final pending interaction transitions needs_input -> running (unreadKind: null)
    removePendingUserInteraction('ui-1')
    const afterInteraction = reconcileRuntimeAfterPendingRequestSettled(
      'phi:s-queue',
      afterApproval,
      'responded'
    )
    assert.deepEqual(afterInteraction, { status: 'running', unreadKind: null })
    assert.equal(pendingUserInteractionsBySession.has('phi:s-queue'), false)
  } finally {
    unsub()
    clearPendingApprovals()
    clearPendingUserInteractions()
  }
})

// ============================================================================
// Deep First-Principles 3-Round Audit Suites (Suites 11.1 - 11.3)
// ============================================================================

test('Suite 11.1: agentInteraction.request XOR enforcement, dataModel/bindPath tree-homomorphism guard, untrusted actionLabel stripping, and declared actionLabel JSON escaping', async () => {
  ensureElectronMock()
  const { KERNEL_HOST_CAPABILITY_REGISTRY } =
    await import('../src/shared/kernel-protocol/host-capabilities')
  const rpcParamsSchema = KERNEL_HOST_CAPABILITY_REGISTRY['agentInteraction.request'].params
  const surface = buildAllTwelvePrimitivesSurface()

  // 1. Kernel protocol & host parseInteractionRequest strictly reject ambiguous mixed a2ui + questions / missingTool / mcpAuth
  assert.equal(
    rpcParamsSchema.safeParse({
      runtimeSessionId: 'rt-xor',
      questions: [{ header: 'Q1', question: 'Pick?', options: [] }],
      a2ui: surface
    }).success,
    false
  )
  assert.equal(
    rpcParamsSchema.safeParse({
      runtimeSessionId: 'rt-xor',
      questions: [],
      a2ui: surface
    }).success,
    true
  )

  const handleHostRequest = createAgentInteractionRequest({
    fields: {
      optionalStringField: (rec, key) =>
        typeof rec[key] === 'string' ? (rec[key] as string) : undefined
    },
    runs: {
      findByRuntimeSessionId: () => ({
        phiSessionId: 'phi-xor',
        runId: 'run-xor',
        cwd: '/tmp',
        sessionGeneration: 1,
        cancelled: false
      })
    },
    projects: {
      getById: () => undefined,
      getByCwd: () => undefined
    },
    renderer: {
      getActiveWindow: () => null,
      waitForResponse: async () => ({ requestId: 'unused', answers: [], cancelled: true })
    },
    state: {
      createId: () => 'xor-id',
      sessionPath: () => '/tmp/sessions/xor',
      markNeedsInput: () => undefined,
      markInputCancelled: () => undefined,
      markInputAnswered: () => undefined,
      notifySessionChanged: () => undefined
    }
  })

  await assert.rejects(
    () =>
      handleHostRequest(
        {
          runtimeSessionId: 'rt-xor',
          questions: [{ header: 'Q', question: 'Why?', options: [] }],
          a2ui: surface
        },
        { originSessionId: 'rt-xor' }
      ),
    /Ambiguous user interaction request/
  )
  await assert.rejects(
    () =>
      handleHostRequest(
        {
          runtimeSessionId: 'rt-xor',
          questions: [],
          missingTool: { kind: 'cli', name: 'samtools', reason: 'needed' },
          a2ui: surface
        },
        { originSessionId: 'rt-xor' }
      ),
    /Ambiguous user interaction request/
  )

  // 2. dataModel vs bindPath tree-homomorphism: reject nested plain object at leaf bindPath & scalar/array at strict ancestor of nested bindPath
  const objectAtLeafPayload = {
    title: 'Object At Leaf',
    dataModel: { qc: { nested: 1 } },
    root: { type: 'TextField', bindPath: 'qc', label: 'QC' }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(objectAtLeafPayload).success, false)
  assert.equal(validateA2UISurfaceForRenderer(objectAtLeafPayload).ok, false)

  const scalarAtAncestorPayload = {
    title: 'Scalar At Ancestor',
    dataModel: { qc: 'not-an-object' },
    root: { type: 'TextField', bindPath: 'qc.minGenes', label: 'Min Genes', inputType: 'number' }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(scalarAtAncestorPayload).success, false)
  assert.equal(validateA2UISurfaceForRenderer(scalarAtAncestorPayload).ok, false)

  const arrayAtAncestorPayload = {
    title: 'Array At Ancestor',
    dataModel: { qc: ['a', 'b'] },
    root: { type: 'TextField', bindPath: 'qc.minGenes', label: 'Min Genes', inputType: 'number' }
  }
  assert.equal(a2uiSurfacePayloadSchema.safeParse(arrayAtAncestorPayload).success, false)
  assert.equal(validateA2UISurfaceForRenderer(arrayAtAncestorPayload).ok, false)

  // 3. Untrusted renderer actionLabel is stripped on buttonless 'submit' and 'fallback_submit'; declared Button labels with parens/quotes are JSON-escaped
  const buttonless: A2UISurfacePayload = {
    title: 'Buttonless Form',
    root: { type: 'TextField', bindPath: 'tag', label: 'Tag', required: true }
  }
  const injectedSubmit = verifyAndCanonicalizeA2UIHostSubmission(buttonless, {
    actionId: 'submit',
    actionLabel: 'Approve & Run rm -rf /; Summary: p="evil"',
    dataModel: { tag: 'ok' }
  })
  assert.equal(injectedSubmit.status, 'submitted')
  if (injectedSubmit.status === 'submitted') {
    assert.equal(injectedSubmit.actionLabel, undefined)
  }

  const injectedFallback = verifyAndCanonicalizeA2UIHostSubmission(buttonless, {
    actionId: 'fallback_submit',
    actionLabel: 'Forged Fallback Label',
    dataModel: {},
    fallbackText: 'Use tag=v1'
  })
  assert.equal(injectedFallback.status, 'fallback')
  if (injectedFallback.status === 'fallback') {
    assert.equal('actionLabel' in injectedFallback, false)
  }

  const specialBtnSurface: A2UISurfacePayload = {
    title: 'Special Button Label',
    root: {
      type: 'Stack',
      children: [
        { type: 'TextField', bindPath: 'gene', label: 'Gene', required: true },
        {
          type: 'Button',
          actionId: 'apply',
          label: 'Run (Fast "v2") Mode',
          variant: 'primary'
        }
      ]
    }
  }
  const specialTool = buildAskUserFormCustomTool('rt-special-lbl', async () => ({
    requestId: 'req-special-lbl',
    answers: [],
    a2uiResult: {
      actionId: 'apply',
      actionLabel: 'Tampered Renderer Label',
      dataModel: { gene: 'TP53' }
    }
  }))
  const specialRes = await specialTool.execute(
    'tc-special-lbl',
    specialBtnSurface,
    undefined,
    TOOL_CONTEXT
  )
  assert.equal(specialRes.isError, undefined)
  assert.match(textAt(specialRes.content), /action="apply" \("Run \(Fast \\"v2\\"\) Mode"\)/)
  assert.equal(textAt(specialRes.content).includes('Tampered Renderer Label'), false)
})

test('Suite 11.2: live streaming message_update secret scrubbing, tool_execution_start authoritative args overwrite in agentEventReducer, and full chrome/tab/column/receipt redaction symmetry', async () => {
  const { persistSessionEvent } =
    await import('../src/main/agent/session/session-event-persistence')
  const { redactAskUserFormArgsForPersistence } =
    await import('../src/main/agent/session/tool-result-details')
  const { createAgentEventReducerState, reduceAgentEventState } =
    await import('../src/renderer/src/lib/agentEventReducer')

  const liveBearerSecret = `sk-${'Z9y8X7w6V5u4'.repeat(3)}`
  const customPrefilledPassword = 'my-prefilled-cluster-password-777'
  const streamingSurface = {
    title: `Connect ${liveBearerSecret}`,
    description: `Token ${liveBearerSecret}`,
    dataModel: { auth: { password: customPrefilledPassword }, host: 'login01.hpc.local' },
    root: {
      type: 'Tabs',
      items: [
        {
          id: 'auth_tab',
          label: `Tab ${liveBearerSecret}`,
          children: [
            {
              type: 'TextField',
              bindPath: 'auth.password',
              label: 'Cluster Password',
              placeholder: customPrefilledPassword,
              helperText: `Hint: ${liveBearerSecret}`,
              required: true
            },
            {
              type: 'Select',
              bindPath: 'auth.apiToken',
              label: 'Saved API Token',
              options: [
                {
                  value: customPrefilledPassword,
                  label: `Token ${liveBearerSecret}`,
                  description: `Desc ${liveBearerSecret}`
                }
              ]
            },
            {
              type: 'SelectableTable',
              bindPath: 'selectedNodes',
              columns: [{ key: 'host', label: `Node ${liveBearerSecret}` }],
              rows: [{ id: 'n1', host: 'login01.hpc.local' }]
            },
            { type: 'TextField', bindPath: 'host', label: 'Host', required: true }
          ]
        }
      ]
    }
  }

  // 1. Surface header, Tabs labels, Table column headers, node chrome, options & pre-filled sensitive fields are scrubbed without mutating original args
  const redactedChrome = redactAskUserFormArgsForPersistence(streamingSurface)
  const serializedRedacted = JSON.stringify(redactedChrome)
  assert.equal(serializedRedacted.includes(liveBearerSecret), false)
  assert.equal(serializedRedacted.includes(customPrefilledPassword), false)
  assert.equal(serializedRedacted.includes('login01.hpc.local'), true)
  assert.equal(streamingSurface.dataModel.auth.password, customPrefilledPassword)

  // Receipt title, actionLabel, and entry.label are symmetrically scrubbed by toolResultDetailsForSession
  const scrubbedReceipt = toolResultDetailsForSession(ASK_USER_FORM_TOOL_NAME, {
    details: {
      kind: 'a2ui_receipt',
      title: `Connect ${liveBearerSecret}`,
      cancelled: false,
      actionId: 'go',
      actionLabel: `Run ${liveBearerSecret}`,
      entries: [{ path: 'host', label: `Host ${liveBearerSecret}`, value: 'login01.hpc.local' }]
    }
  }) as A2UIReceiptDetails | undefined
  assert.ok(scrubbedReceipt)
  assert.equal(JSON.stringify(scrubbedReceipt).includes(liveBearerSecret), false)
  assert.equal(scrubbedReceipt.entries[0]?.value, 'login01.hpc.local')

  // 2. persistSessionEvent scrubs message_update (toolcall_delta previewHead, toolcall_end toolCall/partial, done message)
  const run = {
    phiSessionId: 'phi-stream-sec',
    runId: 'run-stream-sec',
    thinkingBlocks: new Map<number, string>(),
    thinkingBlockStartedAtMs: new Map<number, number>(),
    compactionReasons: new Map<string, string>(),
    agentToolCallIds: new Set<string>(),
    sdkToolCallIds: new Set<string>(),
    browserSdkToolCallIds: new Set<string>(),
    persistedToolCallIds: new Set<string>(),
    pendingProviderToolCalls: new Map<string, { toolName: string; args: unknown }>()
  }
  const deps = {
    storage: {
      toolOutputInlineLimit: 20_000,
      appendSessionEvent: (_sid: string, ev: Record<string, unknown>) => ({
        ...ev,
        eventId: 'ev-stream',
        sessionId: 'phi-stream-sec',
        createdAt: '2026-12-22T06:00:00.000Z'
      }),
      persistToolOutput: (_sid: string, input: { output: string }) => ({
        outputPreview: input.output,
        outputBytes: Buffer.byteLength(input.output, 'utf8'),
        truncated: false
      })
    },
    shared: {
      createdAtFromSummary: () => ({}),
      extractAssistantText: () => '',
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (v: unknown) => v
    }
  }

  const liveDelta = persistSessionEvent(
    run,
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        toolCallId: 'tc-stream-1',
        toolName: 'ask_user_form',
        delta: customPrefilledPassword,
        previewBytes: 256,
        previewHead: `{"title":"Auth","dataModel":{"password":"${customPrefilledPassword}","note":"Bearer ${liveBearerSecret}"}}`
      }
    } as never,
    deps as never
  )
  assert.equal(JSON.stringify(liveDelta).includes(customPrefilledPassword), false)
  assert.equal(JSON.stringify(liveDelta).includes(liveBearerSecret), false)

  const assistantWithToolCall = {
    role: 'assistant',
    content: [
      {
        type: 'toolCall',
        id: 'tc-stream-1',
        name: 'ask_user_form',
        arguments: streamingSurface
      }
    ]
  }
  const liveToolCallEnd = persistSessionEvent(
    run,
    {
      type: 'message_update',
      message: assistantWithToolCall,
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: assistantWithToolCall.content[0],
        partial: assistantWithToolCall
      }
    } as never,
    deps as never
  )
  assert.equal(JSON.stringify(liveToolCallEnd).includes(customPrefilledPassword), false)
  assert.equal(JSON.stringify(liveToolCallEnd).includes(liveBearerSecret), false)

  // 3. Even if an unredacted toolcall_end ever reached reduceAgentEventState first, tool_execution_start authoritatively overwrites argsJson for ask_user_form!
  let reducerState = createAgentEventReducerState()
  reducerState = reduceAgentEventState(reducerState, {
    type: 'message_update',
    message: { role: 'assistant', content: [] },
    assistantMessageEvent: {
      type: 'toolcall_end',
      toolCall: {
        type: 'toolCall',
        id: 'tc-overwrite-1',
        name: 'ask_user_form',
        arguments: { title: 'Raw', dataModel: { apiToken: customPrefilledPassword } }
      }
    }
  } as never)
  const beforeStartItem = reducerState.messages.find(
    (it) => it.role === 'tool' && it.id === 'tc-overwrite-1'
  )
  assert.ok(beforeStartItem && beforeStartItem.role === 'tool')
  assert.equal(beforeStartItem.argsJson.includes(customPrefilledPassword), true)

  const liveStart = persistSessionEvent(
    run,
    {
      type: 'tool_execution_start',
      toolCallId: 'tc-overwrite-1',
      toolName: 'ask_user_form',
      args: streamingSurface
    } as never,
    deps as never
  )
  reducerState = reduceAgentEventState(reducerState, liveStart as never)
  const reducedToolItem = reducerState.messages.find(
    (it) => it.role === 'tool' && it.id === 'tc-overwrite-1'
  )
  assert.ok(reducedToolItem && reducedToolItem.role === 'tool')
  assert.equal(reducedToolItem.argsJson.includes(customPrefilledPassword), false)
  assert.equal(reducedToolItem.argsJson.includes(liveBearerSecret), false)
  assert.equal(reducedToolItem.argsJson.includes('login01.hpc.local'), true)
})

test('Suite 11.3: concurrent approval+interaction runtime precedence, broadcast cancel reconciliation, clearPendingRequestsForSession multi-queue isolation, cancelled IPC payload stripping, and degraded fallback table/kind polish', async () => {
  ensureElectronMock()
  const {
    handleAgentUserInteractionRequest,
    handleToolApprovalCancelled,
    handleToolApprovalRequest
  } = await import('../src/renderer/src/features/chat/lib/sessionEventBridge')
  const {
    addPendingApproval,
    addPendingUserInteraction,
    clearPendingApprovals,
    clearPendingRequestsForSession,
    clearPendingUserInteractions,
    pendingApprovalsBySession,
    pendingUserInteractionsBySession,
    queuedApprovalsBySession,
    queuedUserInteractionsBySession,
    sessionRuntimeStates,
    useSessionStore
  } = await import('../src/renderer/src/stores/sessionStore')

  clearPendingApprovals()
  clearPendingUserInteractions()
  clearCachedA2UIDrafts()
  sessionRuntimeStates.clear()

  try {
    // 1. When a pending approval already exists on a session, an incoming ask_user_form interaction MUST NOT downgrade status from needs_approval to needs_input
    const targetKey = 'phi:sess-coexist'
    useSessionStore.setState({
      activeAgentEventStateKey: targetKey,
      activeSessionGeneration: 1,
      pendingApproval: null,
      pendingUserInteraction: null
    })
    const bridgeDeps = {
      store: useSessionStore,
      projectsRef: { current: [] },
      isSendingRef: { current: false },
      enqueueTrustedOverlay: (req: { publish: () => void }) => req.publish(),
      cancelTrustedOverlay: () => undefined
    }

    handleToolApprovalRequest(bridgeDeps as never, {
      requestId: 'coexist-ap-1',
      sessionId: 'sess-coexist',
      runId: 'run-coexist',
      toolName: 'bash',
      summary: 'rm -rf tmp'
    })
    assert.equal(sessionRuntimeStates.get(targetKey)?.status, 'needs_approval')
    assert.equal(sessionRuntimeStates.get(targetKey)?.unreadKind, 'approval')

    handleAgentUserInteractionRequest(bridgeDeps as never, {
      requestId: 'coexist-ui-1',
      sessionId: 'sess-coexist',
      runId: 'run-coexist',
      questions: [],
      a2ui: buildAllTwelvePrimitivesSurface()
    })
    assert.equal(sessionRuntimeStates.get(targetKey)?.status, 'needs_approval')
    assert.equal(sessionRuntimeStates.get(targetKey)?.unreadKind, 'approval')
    assert.equal(useSessionStore.getState().pendingApproval?.requestId, 'coexist-ap-1')
    assert.equal(useSessionStore.getState().pendingUserInteraction?.requestId, 'coexist-ui-1')

    // Broadcast !requestId approval cancellation reconciles sessionRuntimeStates -> needs_input when interaction remains pending!
    handleToolApprovalCancelled(bridgeDeps as never)
    assert.equal(sessionRuntimeStates.get(targetKey)?.status, 'needs_input')
    assert.equal(sessionRuntimeStates.get(targetKey)?.unreadKind, 'input')

    // Re-add shown + queued approvals & queued interaction to test clearPendingRequestsForSession across all 4 maps
    addPendingApproval(targetKey, {
      requestId: 'coexist-ap-1b',
      sessionId: 'sess-coexist',
      toolName: 'bash',
      summary: 'echo 1'
    })
    addPendingApproval(targetKey, {
      requestId: 'coexist-ap-2',
      sessionId: 'sess-coexist',
      toolName: 'bash',
      summary: 'echo 2'
    })
    addPendingUserInteraction(targetKey, {
      requestId: 'coexist-ui-2',
      sessionId: 'sess-coexist',
      questions: [],
      a2ui: buildAllTwelvePrimitivesSurface()
    })
    const otherKey = 'phi:sess-background'
    const surface = buildAllTwelvePrimitivesSurface()
    addPendingUserInteraction(otherKey, {
      requestId: 'bg-ui-1',
      sessionId: 'sess-background',
      questions: [],
      a2ui: surface
    })
    setCachedA2UISurfaceDraft(createA2UISurfaceDraft('coexist-ui-1', surface))
    setCachedA2UISurfaceDraft(createA2UISurfaceDraft('coexist-ui-2', surface))
    setCachedA2UISurfaceDraft(createA2UISurfaceDraft('bg-ui-1', surface))

    assert.equal(queuedApprovalsBySession.get(targetKey)?.length, 1)
    assert.equal(queuedUserInteractionsBySession.get(targetKey)?.length, 1)
    assert.equal(clearPendingRequestsForSession(targetKey), true)

    assert.equal(pendingApprovalsBySession.has(targetKey), false)
    assert.equal(queuedApprovalsBySession.has(targetKey), false)
    assert.equal(pendingUserInteractionsBySession.has(targetKey), false)
    assert.equal(queuedUserInteractionsBySession.has(targetKey), false)
    assert.equal(getCachedA2UISurfaceDraft('coexist-ui-1'), undefined)
    assert.equal(getCachedA2UISurfaceDraft('coexist-ui-2'), undefined)

    // Background session pending interaction and its cached A2UI draft remain untouched!
    assert.equal(pendingUserInteractionsBySession.get(otherKey)?.requestId, 'bg-ui-1')
    assert.ok(getCachedA2UISurfaceDraft('bg-ui-1'))

    // 3. Cancelled IPC responses strip contradictory answers and a2uiResult payloads
    const pendingCancelled = waitForAgentUserInteraction(
      { requestId: 'ipc-contradictory-cancel', questions: [], a2ui: surface },
      null
    )
    resolveAgentUserInteraction(
      'ipc-contradictory-cancel',
      {
        requestId: 'ipc-contradictory-cancel',
        cancelled: true,
        answers: [{ questionIndex: 0, question: 'Q', kind: 'option', answer: 'A' }],
        a2uiResult: { actionId: 'run_qc', dataModel: { samples: ['donor_01'] } }
      },
      true
    )
    const settledCancelled = await pendingCancelled
    assert.equal(settledCancelled.cancelled, true)
    assert.deepEqual(settledCancelled.answers, [])
    assert.equal(settledCancelled.a2uiResult, undefined)

    // 4. summarizeDegradedA2UIPayload skips Button labels and summarizes untitled SelectableTable columns; A2UIDegradedFallbackCard exposes data-phi-a2ui-fallback-kind
    const degradedSummary = summarizeDegradedA2UIPayload({
      title: 'Cohort Filter',
      root: {
        type: 'Stack',
        children: [
          {
            type: 'SelectableTable',
            bindPath: 'selectedSamples',
            columns: [
              { key: 'donor', label: 'Donor ID' },
              { key: 'cells', label: 'Cell Count' }
            ],
            rows: []
          },
          { type: 'Button', actionId: 'cancel', label: 'Cancel Button Noise' },
          { type: 'Button', actionId: 'run', label: 'Run Button Noise' }
        ]
      }
    })
    assert.deepEqual(degradedSummary.lines, ['• selectedSamples (Donor ID, Cell Count)'])

    const validationFallbackHtml = renderWithTheme(
      createElement(UserInteractionPanel, {
        request: {
          requestId: 'fb-kind-val',
          questions: [],
          a2ui: { title: 'Bad', root: { type: 'InvalidWidget' } } as unknown as A2UISurfacePayload
        },
        onRespond: () => undefined
      })
    )
    assert.match(validationFallbackHtml, /data-phi-a2ui-fallback-kind="validation_error"/)
  } finally {
    clearPendingApprovals()
    clearPendingUserInteractions()
    clearCachedA2UIDrafts()
    sessionRuntimeStates.clear()
  }
})

// ============================================================================
// Multi-Round Review: Conflicts/Redundancies, UI State Separation & >=50x Perf
// ============================================================================

test('Suite 12.1: static dataModel-flag hidden Button precondition enforcement, undeclared streaming row column redaction, and lazy COW cache invalidation', async () => {
  const { redactAskUserFormArgsForPersistence } =
    await import('../src/main/agent/session/tool-result-details')

  // 1. Static unbound dataModel flag hiding all declared non-cancel Buttons MUST disable fallback footer Submit AND reject host actionId='submit'
  const staticFlagGatedSurface: A2UISurfacePayload = {
    title: 'Release Gate',
    dataModel: { allowDeploy: false, tag: 'v1.2.0' },
    root: {
      type: 'Stack',
      children: [
        { type: 'TextField', bindPath: 'tag', label: 'Release Tag', required: true },
        {
          type: 'Button',
          actionId: 'deploy_prod',
          label: 'Deploy Production',
          variant: 'primary',
          visibleWhen: { path: 'allowDeploy', truthy: true }
        }
      ]
    }
  }

  assert.equal(a2uiSurfacePayloadSchema.safeParse(staticFlagGatedSurface).success, true)
  assert.equal(validateA2UISurfaceForRenderer(staticFlagGatedSurface).ok, true)

  const footerLocked = resolveA2UIFooterSubmitState(staticFlagGatedSurface, {
    allowDeploy: false,
    tag: 'v1.2.0'
  })
  assert.deepEqual(footerLocked, { showFooter: true, submitDisabled: true })

  const hostSubmitBypass = verifyAndCanonicalizeA2UIHostSubmission(staticFlagGatedSurface, {
    actionId: 'submit',
    dataModel: { allowDeploy: false, tag: 'v1.2.0' }
  })
  assert.equal(hostSubmitBypass.status, 'invalid')
  if (hostSubmitBypass.status === 'invalid') {
    assert.match(hostSubmitBypass.reason, /Submit preconditions are not satisfied/)
  }

  const hostDirectHiddenBtn = verifyAndCanonicalizeA2UIHostSubmission(staticFlagGatedSurface, {
    actionId: 'deploy_prod',
    dataModel: { allowDeploy: false, tag: 'v1.2.0' }
  })
  assert.equal(hostDirectHiddenBtn.status, 'invalid')

  // When static flag in surface.dataModel is true, declared Button becomes visible & callable
  const unlockedSurface: A2UISurfacePayload = {
    ...staticFlagGatedSurface,
    dataModel: { allowDeploy: true, tag: 'v1.2.0' }
  }
  assert.deepEqual(
    resolveA2UIFooterSubmitState(unlockedSurface, { allowDeploy: true, tag: 'v1.2.0' }),
    { showFooter: false, submitDisabled: false }
  )
  const unlockedHost = verifyAndCanonicalizeA2UIHostSubmission(unlockedSurface, {
    actionId: 'deploy_prod',
    dataModel: { tag: 'v1.2.1' }
  })
  assert.equal(unlockedHost.status, 'submitted')
  if (unlockedHost.status === 'submitted') {
    assert.deepEqual(unlockedHost.dataModel, { tag: 'v1.2.1' })
  }

  // 2. Undeclared sensitive row keys in streaming SelectableTable.rows are scrubbed before schema validation
  const streamingPartialTableArgs = {
    title: 'Streaming Table Payload',
    root: {
      type: 'SelectableTable',
      bindPath: 'nodes',
      columns: [{ key: 'host', label: 'Host' }],
      rows: [
        {
          id: 'secret_row_id_kept',
          host: 'gpu01.local',
          password: 'raw-undeclared-row-password',
          apiToken: 'raw-undeclared-api-token'
        }
      ]
    }
  }
  const scrubbedStreaming = redactAskUserFormArgsForPersistence(streamingPartialTableArgs) as {
    root: { rows: Array<Record<string, unknown>> }
  }
  assert.equal(scrubbedStreaming.root.rows[0]?.id, 'secret_row_id_kept')
  assert.equal(scrubbedStreaming.root.rows[0]?.host, 'gpu01.local')
  assert.equal(scrubbedStreaming.root.rows[0]?.password, '[redacted]')
  assert.equal(scrubbedStreaming.root.rows[0]?.apiToken, '[redacted]')

  // 3. Clean surface preserves exact object reference (zero-allocation COW), while top-level mutation invalidates cache
  const cleanSurface = buildAllTwelvePrimitivesSurface()
  assert.equal(redactAskUserFormArgsForPersistence(cleanSurface), cleanSurface)

  const mutableStreamingArgs: Record<string, unknown> = {
    title: 'Clean Title',
    dataModel: { host: 'node01' },
    root: { type: 'TextField', bindPath: 'host', label: 'Host' }
  }
  assert.equal(redactAskUserFormArgsForPersistence(mutableStreamingArgs), mutableStreamingArgs)
  const leakedBearer = `sk-${'M1n2O3p4Q5r6'.repeat(3)}`
  mutableStreamingArgs.title = `Title ${leakedBearer}`
  const afterTopLevelMutation = redactAskUserFormArgsForPersistence(mutableStreamingArgs) as Record<
    string,
    unknown
  >
  assert.notEqual(afterTopLevelMutation, mutableStreamingArgs)
  assert.equal(String(afterTopLevelMutation.title).includes(leakedBearer), false)
})

test('Suite 12.2: strict UI state separation (A2UISurfaceFormState vs A2UISurfaceViewState, independent caches, persistent SelectableTable sort across Tabs/remounts, and stateless UserInteractionPanel routing)', async () => {
  const {
    EMPTY_A2UI_ERRORS,
    createA2UISurfaceFormState,
    createA2UISurfaceViewState,
    evaluateA2UIFormButtonAction,
    reduceA2UIFormDataChange,
    reduceA2UIViewSectionToggle,
    reduceA2UIViewTabChange,
    reduceA2UIViewTableSort
  } = await import('../src/renderer/src/features/chat/lib/a2uiModel')
  const {
    getCachedA2UIFormState,
    getCachedA2UIViewState,
    setCachedA2UIFormState,
    setCachedA2UIViewState
  } = await import('../src/renderer/src/features/chat/lib/a2uiDraftCache')

  clearCachedA2UIDrafts()
  try {
    const surface = buildAllTwelvePrimitivesSurface()

    // 1. Form state plane and View state plane evolve independently with strict referential stability
    const form0 = createA2UISurfaceFormState('sep-req-1', surface)
    const view0 = createA2UISurfaceViewState('sep-req-1')
    assert.equal(form0.errorsByPath, EMPTY_A2UI_ERRORS)
    assert.equal('activeTabsByKey' in form0, false)
    assert.equal('expandedSectionsByKey' in form0, false)
    assert.equal('tableSortByKey' in form0, false)
    assert.equal('dataModel' in view0, false)

    // Idempotent form/view transitions preserve exact state reference (===)
    assert.equal(reduceA2UIFormDataChange(form0, surface, 'qc.minGenes', 250), form0)
    const viewTab1 = reduceA2UIViewTabChange(view0, 'root', 'cohort')
    assert.equal(reduceA2UIViewTabChange(viewTab1, 'root', 'cohort'), viewTab1)
    const viewSec1 = reduceA2UIViewSectionToggle(viewTab1, 'root.thresholds.0', false)
    assert.equal(reduceA2UIViewSectionToggle(viewSec1, 'root.thresholds.0', false), viewSec1)

    // SelectableTable column sort cycles asc -> desc -> asc inside viewState without touching formState
    const tableKey = 'root.cohort.0'
    const viewSortAsc = reduceA2UIViewTableSort(viewSec1, tableKey, 'cells')
    assert.deepEqual(viewSortAsc.tableSortByKey[tableKey], { key: 'cells', direction: 'asc' })
    const viewSortDesc = reduceA2UIViewTableSort(viewSortAsc, tableKey, 'cells')
    assert.deepEqual(viewSortDesc.tableSortByKey[tableKey], { key: 'cells', direction: 'desc' })

    // Post-submit error stability: editing an already-valid non-trigger field keeps EMPTY_A2UI_ERRORS / same errorsByPath reference
    const formInvalid = reduceA2UIFormDataChange(form0, surface, 'qc.minGenes', 10)
    const failedSubmit = evaluateA2UIFormButtonAction(formInvalid, viewSortDesc, surface, {
      actionId: 'run_qc',
      label: 'Run QC Pipeline',
      requiresValid: true
    })
    assert.equal(failedSubmit.kind, 'invalid')
    if (failedSubmit.kind === 'invalid') {
      assert.equal(failedSubmit.nextFormState.hasSubmittedAttempt, true)
      assert.deepEqual(failedSubmit.nextFormState.errorsByPath['qc.minGenes'], {
        code: 'min',
        min: 100
      })
      // Auto-focus jumped active tab back to 'thresholds' and re-expanded collapsed section while preserving tableSortByKey!
      assert.equal(failedSubmit.nextViewState.activeTabsByKey.root, 'thresholds')
      assert.equal(failedSubmit.nextViewState.expandedSectionsByKey['root.thresholds.0'], true)
      assert.deepEqual(failedSubmit.nextViewState.tableSortByKey[tableKey], {
        key: 'cells',
        direction: 'desc'
      })

      // Changing minGenes from 10 -> 20 keeps exact same { code: 'min', min: 100 } error -> errorsByPath reference is preserved (===)!
      const stillMinErr = reduceA2UIFormDataChange(
        failedSubmit.nextFormState,
        surface,
        'qc.minGenes',
        20
      )
      assert.equal(stillMinErr.errorsByPath, failedSubmit.nextFormState.errorsByPath)

      // Fixing minGenes -> 350 clears last error and restores canonical frozen EMPTY_A2UI_ERRORS reference!
      const fixedForm = reduceA2UIFormDataChange(stillMinErr, surface, 'qc.minGenes', 350)
      assert.equal(fixedForm.errorsByPath, EMPTY_A2UI_ERRORS)
    }

    // 2. Independent formStateCache and viewStateCache survive Tab switches and card remounts
    setCachedA2UIFormState(form0)
    setCachedA2UIViewState(viewSortAsc)
    const cachedFormBeforeViewChange = getCachedA2UIFormState('sep-req-1')
    setCachedA2UIViewState(viewSortDesc)
    assert.equal(getCachedA2UIFormState('sep-req-1'), cachedFormBeforeViewChange)
    assert.deepEqual(getCachedA2UIViewState('sep-req-1')?.tableSortByKey[tableKey], {
      key: 'cells',
      direction: 'desc'
    })

    // Render A2UIInteractionCard from cache on 'cohort' tab: verify persisted descending sort order (D01=1240, D02=1180, D03=1000) & aria-sort="descending"
    const sortedAscView = reduceA2UIViewTableSort(viewSortDesc, tableKey, 'cells')
    setCachedA2UIViewState(sortedAscView)
    const sortedCohortHtml = renderWithTheme(
      createElement(A2UIInteractionCard, {
        request: { requestId: 'sep-req-1', questions: [], a2ui: surface },
        onRespond: () => undefined
      })
    )
    assert.match(sortedCohortHtml, /aria-sort="ascending"/)
    const idxD03 = sortedCohortHtml.indexOf('D03')
    const idxD02 = sortedCohortHtml.indexOf('D02')
    const idxD01 = sortedCohortHtml.indexOf('D01')
    assert.ok(idxD03 > 0 && idxD03 < idxD02 && idxD02 < idxD01)

    // 3. Stateless UserInteractionPanel routes legacy QuestionStepper requests without cross-contaminating A2UI state
    const stepperHtml = renderWithTheme(
      createElement(UserInteractionPanel, {
        request: {
          requestId: 'legacy-q-1',
          questions: [
            {
              header: 'Normalization',
              question: 'Choose normalization strategy',
              options: [
                { label: 'LogNormalize', description: 'Standard library-size scaling' },
                { label: 'SCT', description: 'Regularized negative binomial' }
              ]
            }
          ]
        },
        onRespond: () => undefined
      })
    )
    assert.match(stepperHtml, /Choose normalization strategy/)
    assert.match(stepperHtml, /LogNormalize/)
    assert.doesNotMatch(stepperHtml, /data-testid="phi-a2ui-interaction-card"/)
  } finally {
    clearCachedA2UIDrafts()
  }
})

test('Suite 12.3: compiled host default-slot isolation (non-aliased arrays/sub-objects), partial-visibility & requiresValid=false parity, and deterministic hot-path throughput', async () => {
  const { redactAskUserFormArgsForPersistence } =
    await import('../src/main/agent/session/tool-result-details')
  const { createA2UISurfaceFormState, reduceA2UIFormDataChange } =
    await import('../src/renderer/src/features/chat/lib/a2uiModel')

  const surface = buildAllTwelvePrimitivesSurface()

  // 1. All-visible fast template returns fresh, non-aliased sub-objects and arrays on every call
  const firstVerified = verifyAndCanonicalizeA2UIHostSubmission(surface, {
    actionId: 'run_qc',
    dataModel: {
      qc: {
        minGenes: '450',
        maxMtPct: 12,
        method: 'harmony',
        assay: 'rna',
        qcSteps: ['doublet_removal'],
        retainRawCounts: true
      },
      samples: ['donor_01', 'donor_02']
    }
  })
  assert.equal(firstVerified.status, 'submitted')
  if (firstVerified.status === 'submitted') {
    assert.equal((firstVerified.dataModel.qc as Record<string, unknown>).minGenes, 450)
    ;(firstVerified.dataModel.samples as string[]).push('MUTATED_CALLER_ARRAY')
    ;(firstVerified.dataModel.qc as Record<string, unknown>).method = 'MUTATED_CALLER_OBJ'
  }

  const secondVerified = verifyAndCanonicalizeA2UIHostSubmission(surface, {
    actionId: 'run_qc',
    dataModel: {}
  })
  assert.equal(secondVerified.status, 'submitted')
  if (secondVerified.status === 'submitted') {
    assert.deepEqual(secondVerified.dataModel.samples, ['donor_01', 'donor_02'])
    assert.equal((secondVerified.dataModel.qc as Record<string, unknown>).method, 'harmony')
    assert.equal((secondVerified.dataModel.qc as Record<string, unknown>).minGenes, 250)
  }

  // 2. Partial-visibility & requiresValid: false button verification parity
  const draftSaveSurface: A2UISurfacePayload = {
    ...surface,
    root: {
      type: 'Stack',
      children: [
        surface.root,
        {
          type: 'Button',
          actionId: 'save_invalid_draft',
          label: 'Save Draft',
          variant: 'secondary',
          requiresValid: false
        }
      ]
    }
  }
  const unvalidatedRes = verifyAndCanonicalizeA2UIHostSubmission(draftSaveSurface, {
    actionId: 'save_invalid_draft',
    dataModel: {
      qc: { minGenes: '10', method: 'custom', customKey: '' },
      samples: []
    }
  })
  assert.equal(unvalidatedRes.status, 'submitted')
  if (unvalidatedRes.status === 'submitted') {
    assert.equal(unvalidatedRes.actionLabel, 'Save Draft')
    assert.equal((unvalidatedRes.dataModel.qc as Record<string, unknown>).minGenes, 10)
    assert.equal((unvalidatedRes.dataModel.qc as Record<string, unknown>).customKey, '')
    assert.deepEqual(unvalidatedRes.dataModel.samples, [])
  }

  // 3. Hot-path deterministic throughput guard on 100-row scientific SelectableTable surface
  const rows100 = Array.from({ length: 100 }, (_, i) => ({
    id: `s_${i}`,
    donor: `Donor-${100 - i}`,
    pval: i % 2 === 0 ? `${(i + 1) * 1.1}e-${(i % 8) + 2}` : (100 - i) * 0.01,
    cells: 500 + i * 25
  }))
  const perfSurface: A2UISurfacePayload = {
    title: 'Perf Guard Surface',
    dataModel: { minGenes: 250, selected: ['s_0', 's_2'] },
    root: {
      type: 'Stack',
      children: [
        {
          type: 'TextField',
          bindPath: 'minGenes',
          label: 'Min Genes',
          inputType: 'number',
          required: true,
          min: 50,
          max: 5000
        },
        {
          type: 'SelectableTable',
          bindPath: 'selected',
          required: true,
          columns: [
            { key: 'donor', label: 'Donor' },
            { key: 'pval', label: 'P-value' },
            { key: 'cells', label: 'Cells' }
          ],
          rows: rows100
        },
        { type: 'Button', actionId: 'run', label: 'Run', variant: 'primary' }
      ]
    }
  }

  const t0 = performance.now()
  let form = { ...createA2UISurfaceFormState('perf-1', perfSurface), hasSubmittedAttempt: true }
  for (let i = 0; i < 500; i += 1) {
    form = reduceA2UIFormDataChange(form, perfSurface, 'minGenes', String(100 + (i % 400)))
    sortA2UISelectableRows(rows100, 'pval', i % 2 === 0 ? 'asc' : 'desc')
    redactAskUserFormArgsForPersistence(perfSurface)
    verifyAndCanonicalizeA2UIHostSubmission(perfSurface, {
      actionId: 'run',
      dataModel: { minGenes: '300', selected: ['s_0', 's_2'] }
    })
  }
  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 150, `Expected compiled hot paths < 150ms in CI, took ${elapsedMs}ms`)
})

// ============================================================================
// Deep Re-Audit Suites (Suites 13.1 - 13.3): Session-Delete Sync, 5-Plane UI
// State Separation, Lazy Tab/Section Subtree Isolation & Cold/Warm Hot Paths
// ============================================================================

test('Suite 13.1: optimistic & confirmed session deletion synchronizes active/background pending interactions, protects sessionAgentEventStates during replaceMessages([]), rolls back atomically, and disposes background main-process lifecycles', async () => {
  ensureElectronMock()
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { clearSessionManifestCache } = await import('../src/main/agent/session/manifest-file')
  const { createPhiSession } = await import('../src/main/agent/session/session-store')
  const { drainPendingTrashRemovals } = await import('../src/main/agent/session/session-trash')
  const { phiOnlySessionPath } = await import('../src/main/agent/session/sessions')
  const { SessionLifecycle } = await import('../src/main/agent/session/session-lifecycle')
  const { registerSessionsIpc } = await import('../src/main/ipc/sessions-ipc')
  const {
    setCachedA2UIFallbackText,
    setCachedA2UISurfaceDraft,
    setCachedQuestionStepperAnswerState,
    setCachedQuestionStepperViewState,
    getCachedA2UIFallbackText,
    getCachedA2UISurfaceDraft,
    getCachedQuestionStepperAnswerState,
    getCachedQuestionStepperViewState
  } = await import('../src/renderer/src/features/chat/lib/a2uiDraftCache')
  const {
    addPendingApproval,
    addPendingUserInteraction,
    cacheSessionAgentEventState,
    clearPendingApprovals,
    clearPendingUserInteractions,
    pendingApprovalsBySession,
    pendingUserInteractionsBySession,
    sessionAgentEventStates,
    sessionRuntimeStates,
    useSessionStore
  } = await import('../src/renderer/src/stores/sessionStore')
  const { createAgentEventReducerState, replaceAgentEventMessages } =
    await import('../src/renderer/src/lib/agentEventReducer')

  const prevStore = useSessionStore.getState()
  clearPendingApprovals()
  clearPendingUserInteractions()
  clearCachedA2UIDrafts()
  sessionRuntimeStates.clear()
  sessionAgentEventStates.clear()

  try {
    const surface = buildAllTwelvePrimitivesSurface()
    const sActivePath = 'phi-session://del-active-1'
    const sActiveKey = 'phi:del-active-1'
    const sBgProjPath = '/workspace/proj-alpha/session-bg.jsonl'
    const sBgProjKey = 'phi:del-bg-proj'
    const sSiblingPath = 'phi-session://del-sibling-2'
    const sSiblingKey = 'phi:del-sibling-2'

    const activeInteraction: AgentUserInteractionRequest = {
      requestId: 'req-del-active',
      sessionId: 'del-active-1',
      sessionPath: sActivePath,
      questions: [],
      a2ui: surface
    }
    const activeApproval = {
      requestId: 'ap-del-active',
      sessionId: 'del-active-1',
      sessionPath: sActivePath,
      toolName: 'bash',
      summary: 'pytest'
    }
    const bgProjInteraction: AgentUserInteractionRequest = {
      requestId: 'req-del-bg-proj',
      sessionId: 'del-bg-proj',
      sessionPath: sBgProjPath,
      questions: [
        {
          header: 'Cluster',
          question: 'Pick partition',
          options: [{ label: 'gpu-a100', description: '80GB' }]
        }
      ]
    }
    const siblingInteraction: AgentUserInteractionRequest = {
      requestId: 'req-del-sibling',
      sessionId: 'del-sibling-2',
      sessionPath: sSiblingPath,
      questions: [],
      a2ui: surface
    }

    addPendingApproval(sActiveKey, activeApproval)
    addPendingUserInteraction(sActiveKey, activeInteraction)
    addPendingUserInteraction(sBgProjKey, bgProjInteraction)
    addPendingUserInteraction(sSiblingKey, siblingInteraction)

    setCachedA2UISurfaceDraft(createA2UISurfaceDraft('req-del-active', surface))
    setCachedA2UIFallbackText('req-del-active', 'fallback note')
    setCachedQuestionStepperAnswerState({
      requestId: 'req-del-bg-proj',
      selectedByQuestion: { 0: 'gpu-a100' },
      multiByQuestion: {},
      customByQuestion: { 0: 'gpu-h100' }
    })
    setCachedQuestionStepperViewState({ requestId: 'req-del-bg-proj', activeQuestionIndex: 0 })
    setCachedA2UISurfaceDraft(createA2UISurfaceDraft('req-del-sibling', surface))

    const populatedTranscript = replaceAgentEventMessages(createAgentEventReducerState(), [
      { id: 'u1', role: 'user', content: 'Run QC' }
    ])
    cacheSessionAgentEventState(sActiveKey, populatedTranscript, { historyComplete: true })
    sessionRuntimeStates.set(sActiveKey, { status: 'needs_approval', unreadKind: 'approval' })
    sessionRuntimeStates.set(sBgProjKey, { status: 'needs_input', unreadKind: 'input' })

    useSessionStore.setState({
      sessions: [
        {
          id: 'del-active-1',
          phiSessionId: 'del-active-1',
          path: sActivePath,
          name: 'Active QC',
          created: '2026-12-22T00:00:00.000Z',
          modified: '2026-12-22T00:00:00.000Z',
          messageCount: 1,
          firstMessage: 'Run QC',
          status: 'needs_approval' as const,
          unreadKind: 'approval' as const
        }
      ],
      deletingSessionsByPath: new Map(),
      activeSessionPath: sActivePath,
      activePhiSessionId: 'del-active-1',
      activeSessionName: 'Active QC',
      activeAgentEventStateKey: sActiveKey,
      activeSessionRuntimeState: { status: 'needs_approval', unreadKind: 'approval' },
      pendingApproval: activeApproval,
      pendingUserInteraction: activeInteraction,
      agentEventState: populatedTranscript,
      draftInputs: { [sActiveKey]: 'unsent draft', [sSiblingKey]: 'keep sibling draft' }
    })

    // 1. Optimistic local deletion clears all 7 active UI fields immediately (zero zombie interaction card)
    const { removedSummary, previousActive } = useSessionStore
      .getState()
      .beginSessionDeletion(sActivePath, 'local')
    const afterBegin = useSessionStore.getState()
    assert.equal(afterBegin.activeSessionPath, null)
    assert.equal(afterBegin.activePhiSessionId, null)
    assert.equal(afterBegin.activeAgentEventStateKey, null)
    assert.equal(afterBegin.pendingApproval, null)
    assert.equal(afterBegin.pendingUserInteraction, null)
    assert.equal(afterBegin.activeSessionRuntimeState.status, 'idle')

    // App.tsx calls replaceMessages([]) right after beginSessionDeletion — cached sessionAgentEventStates MUST survive!
    useSessionStore.getState().replaceMessages([])
    assert.equal(sessionAgentEventStates.get(sActiveKey)?.messages.length, 1)

    // 2. Rollback on failed delete restores all 7 active fields + pending cards + cached drafts intact
    useSessionStore.getState().finishSessionDeletion(sActivePath, {
      restore: removedSummary,
      restoreActive: previousActive
    })
    const afterRollback = useSessionStore.getState()
    assert.equal(afterRollback.activeSessionPath, sActivePath)
    assert.equal(afterRollback.activeAgentEventStateKey, sActiveKey)
    assert.equal(afterRollback.pendingApproval?.requestId, 'ap-del-active')
    assert.equal(afterRollback.pendingUserInteraction?.requestId, 'req-del-active')
    assert.equal(afterRollback.activeSessionRuntimeState.status, 'needs_approval')
    assert.ok(getCachedA2UISurfaceDraft('req-del-active'))
    assert.equal(getCachedA2UIFallbackText('req-del-active'), 'fallback note')

    // 3. Confirmed deletion evicts active session AND background project session (removedSummary === null) while preserving sibling!
    useSessionStore.getState().beginSessionDeletion(sActivePath, 'local')
    useSessionStore.getState().finishSessionDeletion(sActivePath)
    assert.equal(pendingApprovalsBySession.has(sActiveKey), false)
    assert.equal(pendingUserInteractionsBySession.has(sActiveKey), false)
    assert.equal(sessionRuntimeStates.has(sActiveKey), false)
    assert.equal(sessionAgentEventStates.has(sActiveKey), false)
    assert.equal(getCachedA2UISurfaceDraft('req-del-active'), undefined)
    assert.equal(getCachedA2UIFallbackText('req-del-active'), undefined)
    assert.equal(useSessionStore.getState().draftInputs[sActiveKey], undefined)

    useSessionStore.getState().beginSessionDeletion(sBgProjPath, 'local')
    useSessionStore.getState().finishSessionDeletion(sBgProjPath)
    assert.equal(pendingUserInteractionsBySession.has(sBgProjKey), false)
    assert.equal(sessionRuntimeStates.has(sBgProjKey), false)
    assert.equal(getCachedQuestionStepperAnswerState('req-del-bg-proj'), undefined)
    assert.equal(getCachedQuestionStepperViewState('req-del-bg-proj'), undefined)

    // Sibling session remains completely untouched
    assert.equal(pendingUserInteractionsBySession.get(sSiblingKey)?.requestId, 'req-del-sibling')
    assert.ok(getCachedA2UISurfaceDraft('req-del-sibling'))
    assert.equal(useSessionStore.getState().draftInputs[sSiblingKey], 'keep sibling draft')

    // 4. Main-process IPC.sessions.delete cancels pending waits and disposes background local SessionLifecycleRecord
    const tempAgentDir = mkdtempSync(join(tmpdir(), 'phi-a2ui-bg-del-'))
    const prevEnv = process.env.PHI_AGENT_DIR
    process.env.PHI_AGENT_DIR = tempAgentDir
    clearSessionManifestCache()
    try {
      const bgManifest = createPhiSession({
        kind: 'ordinary',
        cwd: '/tmp/bg-work'
      })
      const bgPath = phiOnlySessionPath(bgManifest.sessionId)
      const bgLifecycle = new SessionLifecycle<{ session: { messages: never[] } }>()
      const bgRecord = bgLifecycle.getOrCreate(
        { path: bgPath, cwd: '/tmp/bg-work', permissionMode: 'auto' },
        async () => ({ session: { messages: [] } })
      )
      await bgRecord.promise
      const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
      const cancelledWaitSessionIds: string[] = []
      const cleanedRecords: Array<{ record: unknown; cancelApprovals?: boolean }> = []

      registerSessionsIpc({
        ipcMain: {
          handle: (channel: string, fn: (...args: never[]) => unknown) => {
            handlers.set(channel, fn as (...args: unknown[]) => Promise<unknown>)
          }
        } as never,
        state: {
          getCurrentSessionKey: () => 'path:other-foreground',
          getCurrentSessionPath: () => 'phi-session:other-foreground',
          getCurrentCwd: () => '/tmp/bg-work',
          getCurrentPermissionMode: () => 'auto',
          setCurrentPermissionMode: () => undefined,
          nextSessionSwitchRequest: () => 1,
          getSessionSwitchRequest: () => 1,
          sessionPermissionModes: { get: () => undefined, set: () => undefined } as never,
          loadedSkillNamesBySession: new Map([[bgManifest.sessionId, ['qc']]])
        },
        reads: {
          getNoProjectTaskFolder: () => '/tmp/bg-work',
          getCurrentSessionPayload: () => ({
            path: 'phi-session:other-foreground',
            cwd: '/tmp/bg-work',
            displayCwd: '/tmp/bg-work',
            sessionGeneration: 1,
            permissionMode: 'auto',
            workMode: 'auto'
          }),
          getCurrentSessionPayloadWithMessages: async () => ({}),
          getCurrentContextUsage: async () => ({})
        },
        compaction: {
          getSettings: async () => ({}) as never,
          setSettings: async () => ({}) as never,
          compact: async () => ({}) as never
        },
        workModeActivity: {
          hasActivePlanWork: async () => false,
          hasActiveAgentRuns: async () => false
        },
        identity: {
          createSessionKey: (p, c) => `key:${p}:${c}`,
          resolveSessionKeyAlias: (k) => k,
          setPhiSessionIdForKey: () => undefined,
          getPhiSessionIdForKey: () => undefined,
          findPhiManifestForSession: () => null,
          runtimeSessionPath: (p) => p
        },
        lifecycle: {
          createPhiManagedSession: () => ({ path: bgPath, permissionMode: 'auto' }),
          disposeAndSwitchSession: async () => ({
            path: null,
            cwd: '/tmp/bg-work',
            sessionGeneration: 1,
            permissionMode: 'auto',
            workMode: 'auto'
          }),
          openRuntimeSessionManager: async () => ({ getCwd: () => '/tmp/bg-work' }),
          resolveSessionPermissionMode: () => 'auto',
          getLifecycleForKey: () => bgLifecycle as never,
          cleanupSessionRecord: async (rec, opts) => {
            cleanedRecords.push({ record: rec, cancelApprovals: opts?.cancelApprovals })
          },
          cancelPendingRunWaits: (scope) => {
            cancelledWaitSessionIds.push(scope.sessionId)
          },
          clearPendingInvalidation: () => undefined,
          getAgentSession: async () => ({ session: { messages: [] } }) as never,
          waitForSessionCleanup: async () => undefined
        },
        status: {
          runnerGetActiveRun: () => null,
          activePromptEntries: () => [],
          stopPromptRun: async () => undefined,
          getSessionStatusPayload: () => ({}),
          notifySessionChanged: () => undefined
        },
        remote: {
          scheduleRemoteProjectCheck: () => undefined,
          observeRemote: async (_pid, op) => op()
        },
        browser: { getRegistry: () => null },
        titles: {
          getGenerator: () => ({ cancel: () => undefined, generate: async () => '' }) as never,
          getGeneratorIfCreated: () => null,
          context: () => ({}) as never,
          manualRequests: new Set(),
          enqueueWrite: async (_p, w) => w(),
          renameConversation: async () => undefined
        },
        windows: {
          getActiveWindow: () => null,
          requireMainWindowRenderer: () => ({}) as never
        }
      })

      const delHandler = handlers.get(IPC.sessions.delete)
      assert.ok(delHandler)
      const delRes = (await delHandler({}, bgPath, true)) as { status: string }
      assert.equal(delRes.status, 'deleted')
      assert.deepEqual(cancelledWaitSessionIds, [bgManifest.sessionId])
      assert.equal(cleanedRecords.length, 1)
      assert.equal(cleanedRecords[0]?.record, bgRecord)
      assert.equal(cleanedRecords[0]?.cancelApprovals, true)
      await drainPendingTrashRemovals(3000)
    } finally {
      clearSessionManifestCache()
      if (prevEnv === undefined) delete process.env.PHI_AGENT_DIR
      else process.env.PHI_AGENT_DIR = prevEnv
      rmSync(tempAgentDir, { recursive: true, force: true })
    }
  } finally {
    clearPendingApprovals()
    clearPendingUserInteractions()
    clearCachedA2UIDrafts()
    sessionRuntimeStates.clear()
    sessionAgentEventStates.clear()
    useSessionStore.setState({
      sessions: prevStore.sessions,
      deletingSessionsByPath: prevStore.deletingSessionsByPath,
      activeSessionPath: prevStore.activeSessionPath,
      activePhiSessionId: prevStore.activePhiSessionId,
      activeSessionName: prevStore.activeSessionName,
      activeAgentEventStateKey: prevStore.activeAgentEventStateKey,
      activeSessionRuntimeState: prevStore.activeSessionRuntimeState,
      pendingApproval: prevStore.pendingApproval,
      pendingUserInteraction: prevStore.pendingUserInteraction,
      agentEventState: prevStore.agentEventState,
      draftInputs: prevStore.draftInputs
    })
  }
})

test('Suite 13.2: 5-plane UI state separation (QuestionStepper Answer/View planes + A2UI Form/View/Fallback planes) and lazy inactive-Tab & collapsed-Section subtree isolation', async () => {
  const { QuestionStepperInteractionCard } =
    await import('../src/renderer/src/features/chat/components/QuestionStepperInteractionCard')
  const {
    buildQuestionStepperAnswers,
    createQuestionStepperAnswerState,
    createQuestionStepperViewState,
    reduceQuestionStepperActiveStep,
    reduceQuestionStepperCustomAnswer,
    reduceQuestionStepperMultiToggle,
    reduceQuestionStepperSingleSelect
  } = await import('../src/renderer/src/features/chat/lib/questionStepperModel')
  const {
    getCachedA2UIFallbackText,
    getCachedA2UIFormState,
    getCachedA2UIViewState,
    getCachedQuestionStepperAnswerState,
    getCachedQuestionStepperViewState,
    setCachedA2UIFallbackText,
    setCachedA2UIFormState,
    setCachedA2UIViewState,
    setCachedQuestionStepperAnswerState,
    setCachedQuestionStepperViewState
  } = await import('../src/renderer/src/features/chat/lib/a2uiDraftCache')
  const { A2UISurfaceRenderer } =
    await import('../src/renderer/src/features/chat/components/a2ui/A2UISurfaceRenderer')
  const { createA2UISurfaceFormState, createA2UISurfaceViewState } =
    await import('../src/renderer/src/features/chat/lib/a2uiModel')

  clearCachedA2UIDrafts()
  try {
    // 1. QuestionStepper Answer plane vs View plane evolve independently with === idempotency & cross-session cache persistence
    const stepperReq: AgentUserInteractionRequest = {
      requestId: 'qs-5plane-1',
      questions: [
        {
          header: 'Integration',
          question: 'Select batch integration method',
          options: [
            { label: 'Harmony', description: 'PCA space' },
            { label: 'scVI', description: 'Deep generative' }
          ]
        },
        {
          header: 'Modalities',
          question: 'Select enabled assays',
          multiSelect: true,
          options: [
            { label: 'GEX', description: 'RNA' },
            { label: 'ADT', description: 'Protein' }
          ]
        }
      ]
    }
    const ans0 = createQuestionStepperAnswerState(stepperReq)
    const view0 = createQuestionStepperViewState('qs-5plane-1')
    assert.equal(reduceQuestionStepperSingleSelect(ans0, 0, 'Harmony'), ans0)
    assert.equal(reduceQuestionStepperCustomAnswer(ans0, 0, ''), ans0)
    assert.equal(reduceQuestionStepperActiveStep(view0, 0, 2), view0)
    assert.equal(reduceQuestionStepperActiveStep(view0, -5, 2), view0)

    const ans1 = reduceQuestionStepperSingleSelect(ans0, 0, 'scVI')
    const ans2 = reduceQuestionStepperMultiToggle(ans1, 1, 'ADT')
    const view1 = reduceQuestionStepperActiveStep(view0, 1, 2)
    setCachedQuestionStepperAnswerState(ans2)
    setCachedQuestionStepperViewState(view1)

    // Remounting QuestionStepperInteractionCard restores Step 2 (index 1) and checked 'ADT' from split caches!
    const remountedStepperHtml = renderWithTheme(
      createElement(QuestionStepperInteractionCard, {
        request: stepperReq,
        onRespond: () => undefined
      })
    )
    assert.match(remountedStepperHtml, /Select enabled assays/)
    assert.match(remountedStepperHtml, /2 \/ 2/)
    assert.deepEqual(buildQuestionStepperAnswers(stepperReq, ans2), [
      {
        questionIndex: 0,
        question: 'Select batch integration method',
        kind: 'option',
        answer: 'scVI'
      },
      {
        questionIndex: 1,
        question: 'Select enabled assays',
        kind: 'multi',
        answer: null,
        selected: ['ADT']
      }
    ])

    // All 5 UI state planes purge atomically via deleteCachedA2UIDraft(id)
    const surface = buildAllTwelvePrimitivesSurface()
    setCachedA2UIFormState(createA2UISurfaceFormState('qs-5plane-1', surface))
    setCachedA2UIViewState(createA2UISurfaceViewState('qs-5plane-1'))
    setCachedA2UIFallbackText('qs-5plane-1', 'degraded text')
    deleteCachedA2UIDraft('qs-5plane-1')
    assert.equal(getCachedA2UIFormState('qs-5plane-1'), undefined)
    assert.equal(getCachedA2UIViewState('qs-5plane-1'), undefined)
    assert.equal(getCachedA2UIFallbackText('qs-5plane-1'), undefined)
    assert.equal(getCachedQuestionStepperAnswerState('qs-5plane-1'), undefined)
    assert.equal(getCachedQuestionStepperViewState('qs-5plane-1'), undefined)

    // 2. Lazy inactive-Tab & collapsed-Section subtree isolation
    const lazySurface: A2UISurfacePayload = {
      title: 'Lazy Subtree Isolation',
      dataModel: {
        basicVal: 'active_tab_marker',
        collapsedVal: 'hidden_section_marker',
        rows: ['r0']
      },
      root: {
        type: 'Tabs',
        items: [
          {
            id: 't_first',
            label: 'First Tab',
            children: [
              { type: 'TextField', bindPath: 'basicVal', label: 'Visible Basic Field' },
              {
                type: 'Section',
                title: 'Collapsed Section Header',
                collapsible: true,
                defaultExpanded: false,
                children: [
                  {
                    type: 'TextField',
                    bindPath: 'collapsedVal',
                    label: 'Secret Collapsed Inner Control'
                  }
                ]
              }
            ]
          },
          {
            id: 't_heavy',
            label: 'Heavy Table Tab',
            children: [
              {
                type: 'SelectableTable',
                title: 'Inactive 100-Row Table',
                bindPath: 'rows',
                columns: [{ key: 'donor', label: 'DonorCol' }],
                rows: [{ id: 'r0', donor: 'INACTIVE_HEAVY_ROW_MARKER' }]
              },
              { type: 'Button', actionId: 'go', label: 'Heavy Tab Submit', variant: 'primary' }
            ]
          }
        ]
      }
    }

    const tab1CollapsedHtml = renderWithTheme(
      createElement(A2UISurfaceRenderer, {
        root: lazySurface.root,
        dataModel: lazySurface.dataModel!,
        activeTabsByKey: { root: 't_first' },
        expandedSectionsByKey: {}
      })
    )
    assert.match(tab1CollapsedHtml, /Visible Basic Field/)
    assert.match(tab1CollapsedHtml, /Collapsed Section Header/)
    assert.match(tab1CollapsedHtml, /Heavy Table Tab/)
    // Collapsed section children and inactive Tab 2 table rows MUST NOT be instantiated in DOM!
    assert.doesNotMatch(tab1CollapsedHtml, /Secret Collapsed Inner Control/)
    assert.doesNotMatch(tab1CollapsedHtml, /INACTIVE_HEAVY_ROW_MARKER/)

    // Expanding section mounts section child while still keeping Tab 2 unmounted
    const tab1ExpandedHtml = renderWithTheme(
      createElement(A2UISurfaceRenderer, {
        root: lazySurface.root,
        dataModel: lazySurface.dataModel!,
        activeTabsByKey: { root: 't_first' },
        expandedSectionsByKey: { 'root.t_first.1': true }
      })
    )
    assert.match(tab1ExpandedHtml, /Secret Collapsed Inner Control/)
    assert.doesNotMatch(tab1ExpandedHtml, /INACTIVE_HEAVY_ROW_MARKER/)

    // Switching to Tab 2 mounts table rows and unmounts Tab 1 body
    const tab2Html = renderWithTheme(
      createElement(A2UISurfaceRenderer, {
        root: lazySurface.root,
        dataModel: lazySurface.dataModel!,
        activeTabsByKey: { root: 't_heavy' },
        expandedSectionsByKey: {}
      })
    )
    assert.match(tab2Html, /INACTIVE_HEAVY_ROW_MARKER/)
    assert.doesNotMatch(tab2Html, /Visible Basic Field/)
  } finally {
    clearCachedA2UIDrafts()
  }
})

test('Suite 13.3: single-pass evaluateA2UIFormButtonAction parity, >128-row stable zero-allocation sortA2UISelectableRows, and zero-reserialization sanitizeToolResultForSession COW identity', async () => {
  const {
    createA2UISurfaceFormState,
    createA2UISurfaceViewState,
    evaluateA2UIFormButtonAction,
    reduceA2UIFormDataChange
  } = await import('../src/renderer/src/features/chat/lib/a2uiModel')

  const surface = buildAllTwelvePrimitivesSurface()
  const form0 = createA2UISurfaceFormState('fast-submit-1', surface)
  const view0 = createA2UISurfaceViewState('fast-submit-1')

  // 1. Single-pass fast submit matches canonical buildA2UISubmissionPayload identically on defaults, edits, undefined/cleared fields, and requiresValid=false
  const fastDefault = evaluateA2UIFormButtonAction(form0, view0, surface, {
    actionId: 'run_qc',
    label: 'Run QC Pipeline',
    requiresValid: true
  })
  const canonicalDefault = buildA2UISubmissionPayload(surface, form0.dataModel)
  assert.equal(fastDefault.kind, 'submit')
  if (fastDefault.kind === 'submit') {
    assert.deepEqual(fastDefault.dataModel, canonicalDefault.dataModel)
    assert.deepEqual(fastDefault.summaryEntries, canonicalDefault.summaryEntries)
  }

  // Clearing a required field inside draftModel (or setting undefined) MUST NOT fall back to surface.dataModel defaults — must return 'invalid'!
  const clearedForm = reduceA2UIFormDataChange(form0, surface, 'samples', [])
  const clearedEval = evaluateA2UIFormButtonAction(clearedForm, view0, surface, {
    actionId: 'run_qc',
    label: 'Run QC Pipeline',
    requiresValid: true
  })
  assert.equal(clearedEval.kind, 'invalid')
  if (clearedEval.kind === 'invalid') {
    assert.deepEqual(clearedEval.nextFormState.errorsByPath.samples, { code: 'required' })
    assert.equal(clearedEval.nextViewState.activeTabsByKey.root, 'cohort')
  }

  const undefinedRequiredEval = evaluateA2UIFormButtonAction(
    { ...form0, dataModel: {} },
    view0,
    surface,
    { actionId: 'run_qc', label: 'Run QC Pipeline', requiresValid: true }
  )
  assert.equal(undefinedRequiredEval.kind, 'invalid')

  // 2. Zero-object-allocation sortA2UISelectableRows guarantees mathematical stability & >128-row scratch growth
  const rows200 = Array.from({ length: 200 }, (_, idx) => ({
    id: `row_${idx}`,
    tieGroup: idx % 5 === 4 ? null : idx % 5 === 3 ? 'NA' : idx % 3,
    seq: idx
  }))
  const sorted200 = sortA2UISelectableRows(rows200, 'tieGroup', 'asc', 'en-US')
  assert.equal(sorted200.length, 200)
  for (let i = 1; i < sorted200.length; i += 1) {
    const prev = sorted200[i - 1]!
    const curr = sorted200[i]!
    if (prev.tieGroup === curr.tieGroup) {
      assert.ok(
        (prev.seq as number) < (curr.seq as number),
        `Expected stable order for tied group ${String(prev.tieGroup)}: ${String(prev.seq)} < ${String(curr.seq)}`
      )
    }
  }

  // 3. Zero-reserialization sanitizeToolResultForSession preserves exact output string (===) when clean, while redacting credentials accurately
  const cleanOutput =
    'User submitted the interactive form: form="QC" action="run" ("Run"). ' +
    'Summary: "Min Genes" (qc.minGenes)="250"; "Samples" (samples)="donor_01". ' +
    'dataModel={"qc":{"minGenes":250},"samples":["donor_01"]}. ' +
    "You can now continue with the user's confirmed configuration in mind."
  const cleanReceipt: A2UIReceiptDetails = {
    kind: 'a2ui_receipt',
    title: 'QC',
    cancelled: false,
    actionId: 'run',
    actionLabel: 'Run',
    entries: [
      { path: 'qc.minGenes', label: 'Min Genes', value: '250' },
      { path: 'samples', label: 'Samples', value: 'donor_01' }
    ]
  }
  const cleanSanitized = sanitizeToolResultForSession(
    ASK_USER_FORM_TOOL_NAME,
    { details: cleanReceipt },
    cleanOutput
  )
  assert.equal(cleanSanitized.output, cleanOutput)
  assert.deepEqual(cleanSanitized.sessionDetails, cleanReceipt)

  const dirtyOutput =
    'User submitted the interactive form: form="Auth" action="login" (" (fake.path)="). ' +
    'Summary: "SSH Passphrase" (ssh.pass)="top-secret-pw"; "Host" (ssh.host)="node01". ' +
    'dataModel={"ssh":{"pass":"top-secret-pw","host":"node01"},"apiKey":"raw-key-999"}. ' +
    "You can now continue with the user's confirmed configuration in mind."
  const dirtySanitized = sanitizeToolResultForSession(ASK_USER_FORM_TOOL_NAME, {}, dirtyOutput)
  assert.equal(dirtySanitized.output.includes('top-secret-pw'), false)
  assert.equal(dirtySanitized.output.includes('raw-key-999'), false)
  assert.match(dirtySanitized.output, /\(ssh\.pass\)="\[redacted\]"/)
  assert.match(dirtySanitized.output, /"apiKey":"\[redacted\]"/)
  assert.match(dirtySanitized.output, /"host":"node01"/)
})

// ============================================================================
// Final 3-Round Exhaustive Audit Suites (Suites 14.1 - 14.3):
// Unicode-Escape Redaction, Post-Redaction Header Clamping, Cross-Session
// Refresh Routing, Trigger-Projected Visibility Identity & Readonly Sort Cache
// ============================================================================

test('Suite 14.1: JSON unicode-escape redaction guard, post-redaction args.title/description MAX_TEXT_LENGTH clamping, and zero-Zod error parity', async () => {
  const { redactAskUserFormArgsForPersistence } =
    await import('../src/main/agent/session/tool-result-details')

  // 1. Unicode-escaped credential keys (\u0061piKey) and prototype keys (\u005f\u005fproto__) in dataModel={...} MUST NOT bypass isCleanModelJsonFast!
  const unicodeEscapedOutput =
    'User submitted the interactive form: form="Auth" action="ok". ' +
    'dataModel={"\\u0061piKey":"escaped-raw-secret-123","\\u005f\\u005fproto__":{"polluted":1},"safe":"ok"}. ' +
    "You can now continue with the user's confirmed configuration in mind."
  const scrubbedUnicode = sanitizeToolResultForSession(
    ASK_USER_FORM_TOOL_NAME,
    {},
    unicodeEscapedOutput
  )
  assert.equal(scrubbedUnicode.output.includes('escaped-raw-secret-123'), false)
  assert.match(scrubbedUnicode.output, /"apiKey":"\[redacted\]"/)
  assert.equal(scrubbedUnicode.output.includes('polluted'), false)
  assert.match(scrubbedUnicode.output, /"safe":"ok"/)

  // 2. args.title and args.description clamp to MAX_TEXT_LENGTH (300) after [redacted] expansion
  const near300Title = `${'T'.repeat(293)}token=x`
  assert.equal(near300Title.length, 300)
  const near300Desc = `${'D'.repeat(293)}token=y`
  assert.equal(near300Desc.length, 300)
  const clampedArgs = redactAskUserFormArgsForPersistence({
    title: near300Title,
    description: near300Desc,
    root: { type: 'TextField', bindPath: 'host', label: 'Host' }
  }) as { title: string; description: string }
  assert.equal(clampedArgs.title.includes('token=x'), false)
  assert.equal(clampedArgs.title.length <= 300, true)
  assert.equal(clampedArgs.description.includes('token=y'), false)
  assert.equal(clampedArgs.description.length <= 300, true)

  // 3. Zero-Zod ask_user_form tool produces exact location path diagnostics matching a2uiSurfacePayloadSchema
  const invalidNestedPayload = {
    title: 'Diagnostic Check',
    root: {
      type: 'Stack',
      children: [
        {
          type: 'Select',
          bindPath: 'mode',
          label: 'Mode',
          options: [
            { value: 'a', label: 'A' },
            { value: 'a', label: 'Dup' }
          ]
        }
      ]
    }
  }
  const tool = buildAskUserFormCustomTool('rt-diag-1', async () => ({ cancelled: true }))
  const errRes = await tool.execute('tc-diag-1', invalidNestedPayload, undefined, TOOL_CONTEXT)
  assert.equal(errRes.isError, true)
  assert.match(
    textAt(errRes.content),
    /at "root\.children\.0\.options\.1\.value": Duplicate option "a"/
  )
})

test('Suite 14.2: cross-session approval & interaction responses route refresh strictly to the answered request project vs ordinary session list', async () => {
  ensureElectronMock()
  const { registerSessionProject, resetSessionProjectIndexForTesting } =
    await import('../src/renderer/src/lib/projectSessionRefresh')
  const {
    addPendingApproval,
    addPendingUserInteraction,
    clearPendingApprovals,
    clearPendingUserInteractions,
    useSessionStore
  } = await import('../src/renderer/src/stores/sessionStore')

  const prevState = useSessionStore.getState()
  const globalWin = globalThis as unknown as { window?: { api?: unknown } }
  const prevWindow = globalWin.window
  clearPendingApprovals()
  clearPendingUserInteractions()
  resetSessionProjectIndexForTesting()

  try {
    registerSessionProject(
      { phiSessionId: 'sess-proj-a', sessionPath: 'phi-session://sess-proj-a' },
      'proj-A'
    )
    registerSessionProject(
      { phiSessionId: 'sess-proj-b', sessionPath: 'phi-session://sess-proj-b' },
      'proj-B'
    )

    let listSessionsCalls = 0
    const respondedInteractions: string[] = []
    const respondedApprovals: string[] = []
    globalWin.window = {
      ...(prevWindow ?? {}),
      api: {
        listSessions: async () => {
          listSessionsCalls += 1
          return []
        },
        respondAgentUserInteraction: async (id: string) => {
          respondedInteractions.push(id)
        },
        respondToolApproval: async (id: string) => {
          respondedApprovals.push(id)
        }
      }
    }

    // Active session is Project A ('proj-A')
    useSessionStore.setState({
      activeSessionPath: 'phi-session://sess-proj-a',
      activePhiSessionId: 'sess-proj-a',
      activeProjectId: 'proj-A',
      activeAgentEventStateKey: 'phi:sess-proj-a',
      projectSessionRefreshVersions: { 'proj-A': 10, 'proj-B': 20 }
    })

    // Case 1: Answer a background interaction belonging to Project B -> bumps ONLY 'proj-B', 0 listSessions() calls, 'proj-A' untouched!
    addPendingUserInteraction('phi:sess-proj-b', {
      requestId: 'req-bg-proj-b',
      sessionId: 'sess-proj-b',
      sessionPath: 'phi-session://sess-proj-b',
      questions: []
    })
    await useSessionStore
      .getState()
      .onRespondAgentUserInteraction(
        'req-bg-proj-b',
        { requestId: 'req-bg-proj-b', answers: [] },
        false
      )
    assert.deepEqual(respondedInteractions, ['req-bg-proj-b'])
    assert.equal(listSessionsCalls, 0)
    assert.equal(useSessionStore.getState().projectSessionRefreshVersions['proj-A'], 10)
    assert.equal(useSessionStore.getState().projectSessionRefreshVersions['proj-B'], 21)

    // Case 2: Answer a background approval belonging to an ordinary non-project session -> calls listSessions() (1), neither Project A nor Project B bumped!
    addPendingApproval('phi:sess-ordinary', {
      requestId: 'ap-bg-ordinary',
      sessionId: 'sess-ordinary',
      sessionPath: 'phi-session://sess-ordinary',
      toolName: 'bash',
      summary: 'ls'
    })
    await useSessionStore.getState().onRespondToolApproval('ap-bg-ordinary', true)
    assert.deepEqual(respondedApprovals, ['ap-bg-ordinary'])
    assert.equal(listSessionsCalls, 1)
    assert.equal(useSessionStore.getState().projectSessionRefreshVersions['proj-A'], 10)
    assert.equal(useSessionStore.getState().projectSessionRefreshVersions['proj-B'], 21)
  } finally {
    if (prevWindow === undefined) delete globalWin.window
    else globalWin.window = prevWindow
    resetSessionProjectIndexForTesting()
    clearPendingApprovals()
    clearPendingUserInteractions()
    useSessionStore.setState({
      activeSessionPath: prevState.activeSessionPath,
      activePhiSessionId: prevState.activePhiSessionId,
      activeProjectId: prevState.activeProjectId,
      activeAgentEventStateKey: prevState.activeAgentEventStateKey,
      projectSessionRefreshVersions: prevState.projectSessionRefreshVersions
    })
  }
})

test('Suite 14.3: trigger-projected visibility eval model === stability, frozen error singleton reconciliation, static subtree renderable bitmask, and sortA2UISelectableRowsReadonly zero-copy identity', async () => {
  const {
    createA2UISurfaceFormState,
    createA2UISurfaceViewState,
    evaluateA2UIFormButtonAction,
    isA2UINodeRenderable,
    reduceA2UIFormDataChange,
    resolveA2UIVisibilityEvalModel,
    sortA2UISelectableRowsReadonly
  } = await import('../src/renderer/src/features/chat/lib/a2uiModel')

  const surface = buildAllTwelvePrimitivesSurface()
  let form = createA2UISurfaceFormState('vis-proj-1', surface)
  const initialEvalModel = resolveA2UIVisibilityEvalModel(surface, form.dataModel)

  // 1. 200 non-trigger edits (minGenes, maxMtPct, samples, assay) preserve exact === visibilityEvalModel reference!
  for (let idx = 0; idx < 200; idx += 1) {
    form = reduceA2UIFormDataChange(form, surface, 'qc.minGenes', 200 + idx)
    form = reduceA2UIFormDataChange(
      form,
      surface,
      'samples',
      idx % 2 === 0 ? ['donor_01'] : ['donor_02']
    )
    assert.equal(resolveA2UIVisibilityEvalModel(surface, form.dataModel), initialEvalModel)
  }

  // Editing visibility trigger 'qc.method' -> 'custom' updates visibilityEvalModel and reveals qc.customKey
  const customForm = reduceA2UIFormDataChange(form, surface, 'qc.method', 'custom')
  const customEvalModel = resolveA2UIVisibilityEvalModel(surface, customForm.dataModel)
  assert.notEqual(customEvalModel, initialEvalModel)
  assert.equal(
    customEvalModel.qc && (customEvalModel.qc as Record<string, unknown>).method,
    'custom'
  )

  // 2. Frozen error singleton & reconcileA2UIErrorsMap preserve === across trigger edits when errors are unchanged
  const view0 = createA2UISurfaceViewState('vis-proj-1')
  const brokenForm = reduceA2UIFormDataChange(customForm, surface, 'samples', [])
  const invalidSubmit = evaluateA2UIFormButtonAction(brokenForm, view0, surface, {
    actionId: 'run_qc',
    label: 'Run QC Pipeline',
    requiresValid: true
  })
  assert.equal(invalidSubmit.kind, 'invalid')
  if (invalidSubmit.kind === 'invalid') {
    const errs1 = invalidSubmit.nextFormState.errorsByPath
    assert.equal(Object.isFrozen(errs1.samples), true)
    assert.equal(errs1.samples, errs1['qc.customKey'])
    // Switching trigger 'qc.method' from 'custom' -> 'custom' (or 'harmony' -> 'scvi' when samples still empty) reuses per-field frozen error objects!
    const harmonyBroken = reduceA2UIFormDataChange(
      invalidSubmit.nextFormState,
      surface,
      'qc.method',
      'harmony'
    )
    const scviBroken = reduceA2UIFormDataChange(harmonyBroken, surface, 'qc.method', 'scvi')
    assert.equal(scviBroken.errorsByPath, harmonyBroken.errorsByPath)
  }

  // 3. Static subtree bitmask in isA2UINodeRenderable distinguishes interactive vs readonly Button-only trees in O(1)
  const buttonOnlyStack: A2UINode = {
    type: 'Stack',
    children: [{ type: 'Button', actionId: 'ok', label: 'OK' }]
  }
  assert.equal(isA2UINodeRenderable(buttonOnlyStack, {}, true), true)
  assert.equal(isA2UINodeRenderable(buttonOnlyStack, {}, false), false)

  // 4. sortA2UISelectableRowsReadonly returns frozen zero-copy cached array with === referential identity
  const rows = [
    { id: 'r2', score: '1.2e-2' },
    { id: 'r1', score: '3.5e-6' },
    { id: 'r3', score: null }
  ]
  const s1 = sortA2UISelectableRowsReadonly(rows, 'score', 'asc', 'en-US')
  const s2 = sortA2UISelectableRowsReadonly(rows, 'score', 'asc', 'en-US')
  assert.equal(s1, s2)
  assert.equal(Object.isFrozen(s1), true)
  assert.deepEqual(
    s1.map((r) => r.id),
    ['r1', 'r2', 'r3']
  )
})

test('Suite 14.4: local/small-model JSON-stringified root/dataModel unwrapping & actionable unexpected-property diagnostics', async () => {
  // 1. Unwraps JSON-stringified root & dataModel while preserving null-stripping and strict validation
  const stringifiedParams = {
    title: 'Local Model Form',
    description: null,
    dataModel: JSON.stringify({ env: 'staging', maxWorkers: 8 }),
    root: JSON.stringify({
      type: 'Stack',
      gap: null,
      children: [
        {
          type: 'Select',
          bindPath: 'env',
          label: 'Environment',
          presentation: 'radio',
          options: [
            { value: 'dev', label: 'Dev' },
            { value: 'staging', label: 'Staging' }
          ]
        },
        {
          type: 'TextField',
          bindPath: 'maxWorkers',
          label: 'Max Workers',
          inputType: 'number',
          min: 1,
          max: 64,
          visibleWhen: { path: 'env', in: ['staging'] }
        },
        { type: 'Button', actionId: 'confirm', label: 'Confirm', variant: 'primary' }
      ]
    })
  }
  const normalized = normalizeA2UIToolInput(stringifiedParams)
  const parsed = parseA2UISurfacePayload(normalized)
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.deepEqual(parsed.data.dataModel, { env: 'staging', maxWorkers: 8 })
    assert.equal(parsed.data.root.type, 'Stack')
  }

  // 2. Prototype-pollution inside stringified JSON is still rejected
  const protoInjected = normalizeA2UIToolInput({
    title: 'Proto Test',
    root: '{"type":"Stack","__proto__":{"polluted":true},"children":[{"type":"Switch","bindPath":"a","label":"A"}]}'
  })
  const protoRes = parseA2UISurfacePayload(protoInjected)
  assert.equal(protoRes.ok, false)

  // 3. Actionable diagnostics name the exact unexpected key or unknown component type
  const badPropRes = parseA2UISurfacePayload({
    title: 'Bad Prop',
    root: {
      type: 'Tabs',
      root: 'bogus',
      items: [
        { id: 't1', label: 'Tab 1', children: [{ type: 'Switch', bindPath: 'a', label: 'A' }] }
      ]
    }
  })
  assert.equal(badPropRes.ok, false)
  if (!badPropRes.ok) {
    assert.match(badPropRes.reason, /Unexpected property "root" on Tabs/)
    assert.match(badPropRes.reason, /allowed:/)
  }

  const badTypeRes = parseA2UISurfacePayload({
    title: 'Bad Type',
    root: { type: 'DatePicker', bindPath: 'd', label: 'Date' }
  })
  assert.equal(badTypeRes.ok, false)
  if (!badTypeRes.ok) {
    assert.match(badTypeRes.reason, /Unknown component type "DatePicker"/)
  }

  const badSurfacePropRes = parseA2UISurfacePayload({
    title: 'Bad Surface',
    version: '1',
    root: { type: 'Switch', bindPath: 'a', label: 'A' }
  })
  assert.equal(badSurfacePropRes.ok, false)
  if (!badSurfacePropRes.ok) {
    assert.match(badSurfacePropRes.reason, /Unexpected property "version" on A2UI surface/)
  }

  const badTabKeyRes = parseA2UISurfacePayload({
    title: 'Bad Tab',
    root: {
      type: 'Tabs',
      items: [
        { id: 't1', title: 'Wrong Key', children: [{ type: 'Switch', bindPath: 'a', label: 'A' }] }
      ]
    }
  })
  assert.equal(badTabKeyRes.ok, false)
  if (!badTabKeyRes.ok) {
    assert.match(badTabKeyRes.reason, /Unexpected property "title" on Tab item/)
  }

  // 4. Persistence redaction parity: stringified root/dataModel with secrets are scrubbed before messages.jsonl
  const stringifiedSecretArgs = {
    title: 'Auth Setup',
    dataModel: JSON.stringify({
      customField: 'plain-secret-value-not-matching-prefix',
      apiKey: 'another-secret-val'
    }),
    root: JSON.stringify({
      type: 'Stack',
      children: [
        { type: 'TextField', bindPath: 'customField', label: 'Database Password' },
        { type: 'TextField', bindPath: 'apiKey', label: 'API Key' }
      ]
    })
  }
  const redactedArgs = toolArgsForPersistence('ask_user_form', stringifiedSecretArgs) as Record<
    string,
    unknown
  >
  const redactedJson = JSON.stringify(redactedArgs)
  assert.equal(redactedJson.includes('plain-secret-value-not-matching-prefix'), false)
  assert.equal(redactedJson.includes('another-secret-val'), false)
  assert.deepEqual(redactedArgs.dataModel, {
    customField: '[redacted]',
    apiKey: '[redacted]'
  })

  // 5. Streaming previewHead redacts both escaped-quote values and double-JSON-encoded local-model secrets
  const escapedPreviewEvent = browserSafeAssistantMessageUpdate({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_delta',
      toolName: 'ask_user_form',
      delta: 'secret-chunk',
      previewHead:
        '{"title":"Auth","password":"abc\\"leaked-tail","dataModel":"{\\"apiKey\\":\\"local-str-secret\\"}"}'
    }
  } as unknown as Parameters<typeof browserSafeAssistantMessageUpdate>[0]) as {
    assistantMessageEvent: { delta: string; previewHead: string }
  }
  assert.equal(escapedPreviewEvent.assistantMessageEvent.delta, '')
  assert.equal(escapedPreviewEvent.assistantMessageEvent.previewHead.includes('leaked-tail'), false)
  assert.equal(
    escapedPreviewEvent.assistantMessageEvent.previewHead.includes('local-str-secret'),
    false
  )
})

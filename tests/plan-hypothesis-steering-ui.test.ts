import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import type { PlanRunTimelineSnapshot } from '../src/shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../src/shared/projectMemoryTypes'
import { PlanRunPanel, PlanRunRecord } from '../src/renderer/src/features/plan/PlanRunPanel'
import { PlanHypothesisSteeringCard } from '../src/renderer/src/features/plan/components/PlanHypothesisSteeringCard'
import type { PlanRunsController } from '../src/renderer/src/features/plan/hooks/usePlanRuns'
import { planCopy } from '../src/renderer/src/features/plan/lib/planCopy'
import { planEnglish } from '../src/renderer/src/features/plan/lib/planCopy.en'
import { planChinese } from '../src/renderer/src/features/plan/lib/planCopy.zh-CN'
import {
  buildEmpiricalArchiveInputs,
  buildInitialSteeringDrafts,
  buildNextRoundSteeringChatPrompt,
  canShowHypothesisSteering,
  MAX_PLAN_STEERING_PROMPT_CHARS,
  resolveDraftDisplayOrigin,
  type PlanSteeringHypothesisDraft
} from '../src/renderer/src/features/plan/lib/planSteeringPrompt'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

function makeResearchRun(
  overrides: Partial<PlanRunTimelineSnapshot> = {}
): PlanRunTimelineSnapshot {
  return {
    id: 'prun_round_2',
    status: 'completed',
    replans: 0,
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:10:00.000Z',
    goal: 'Evaluate JAK1-dependent ISG induction across donor cohorts',
    campaignId: 'camp_ifn_001',
    roundIndex: 2,
    parentRunId: 'prun_round_1',
    researchQuestion: 'Does JAK1 blockade abolish donor-paired ISG15 upregulation?',
    hypotheses: [
      {
        id: 'h1',
        statement: 'JAK1 inhibition eliminates ISG15 induction across paired donors',
        selected: true,
        origin: 'agent_proposed',
        parentHypothesisId: 'h0',
        falsificationCriteria: 'ISG15 remains > 2-fold upregulated under JAK1 blockade',
        verdict: 'supported',
        evidencePaths: ['results/de_paired.tsv', 'results/summary.json']
      },
      {
        id: 'h2',
        statement: 'Monocyte composition accounts for bulk ISG15 elevation',
        selected: true,
        origin: 'initial',
        verdict: 'refuted',
        evidencePaths: ['results/deconvolution.tsv']
      },
      {
        id: 'h3',
        statement: 'IFNAR2 expression stratifies partial responders',
        selected: true,
        origin: 'user_edited',
        parentHypothesisId: 'h0-alt',
        verdict: 'inconclusive'
      },
      {
        id: 'h4',
        statement: 'Unexplored secondary chromatin accessibility locus',
        selected: false,
        origin: 'user_custom',
        verdict: 'untested'
      }
    ],
    steps: [
      {
        id: 'step-1',
        title: 'Run donor-paired DE analysis',
        access: 'write',
        dependsOn: [],
        status: 'done',
        attempts: 1,
        missingInputs: []
      },
      {
        id: 'step-2',
        title: 'Run deconvolution sensitivity check',
        access: 'read',
        dependsOn: ['step-1'],
        status: 'done',
        attempts: 1,
        missingInputs: []
      }
    ],
    ...overrides
  }
}

function makeController(run: PlanRunTimelineSnapshot): PlanRunsController {
  return {
    run,
    details: null,
    loading: false,
    pendingAction: null,
    error: null,
    loadDetails: async () => null,
    pause: async () => undefined,
    resume: async () => undefined,
    stop: async () => undefined,
    retryStep: async () => undefined,
    skipStep: async () => undefined
  }
}

function renderCard(
  run: PlanRunTimelineSnapshot,
  options: {
    onSteerNextRound?: (prompt: string) => void
    steerDisabled?: boolean
    onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
    defaultExpanded?: boolean
  } = {}
): string {
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanHypothesisSteeringCard, {
        run,
        onSteerNextRound: options.onSteerNextRound,
        steerDisabled: options.steerDisabled,
        onArchiveFindings: options.onArchiveFindings,
        defaultExpanded: options.defaultExpanded
      })
    )
  )
}

test('canShowHypothesisSteering gates on completed research runs only', () => {
  assert.equal(canShowHypothesisSteering(makeResearchRun()), true)
  assert.equal(
    canShowHypothesisSteering(makeResearchRun({ hypotheses: undefined, roundIndex: 1 })),
    true
  )
  assert.equal(canShowHypothesisSteering(makeResearchRun({ roundIndex: undefined })), true)
  assert.equal(canShowHypothesisSteering(makeResearchRun({ status: 'running' })), false)
  assert.equal(canShowHypothesisSteering(makeResearchRun({ status: 'paused' })), false)
  assert.equal(
    canShowHypothesisSteering(
      makeResearchRun({ hypotheses: undefined, roundIndex: undefined, campaignId: undefined })
    ),
    false
  )
})

test('buildInitialSteeringDrafts pre-selects non-refuted hypotheses and leaves refuted unchecked', () => {
  const run = makeResearchRun({
    hypotheses: [
      ...makeResearchRun().hypotheses!,
      {
        id: 'h5',
        statement: 'QC-blocked batch hypothesis',
        selected: true,
        verdict: 'blocked_by_qc'
      }
    ]
  })
  const drafts = buildInitialSteeringDrafts(run)
  assert.equal(drafts.length, 5)
  assert.equal(drafts[0]?.sourceId, 'h1')
  assert.equal(drafts[0]?.origin, 'user_edited')
  assert.equal(drafts[0]?.selected, true)
  assert.equal(drafts[0]?.verdict, 'supported')
  assert.equal(
    drafts[0]?.falsificationCriteria,
    'ISG15 remains > 2-fold upregulated under JAK1 blockade'
  )

  assert.equal(drafts[1]?.sourceId, 'h2')
  assert.equal(drafts[1]?.verdict, 'refuted')
  assert.equal(drafts[1]?.selected, false)

  assert.equal(drafts[2]?.verdict, 'inconclusive')
  assert.equal(drafts[2]?.selected, true)

  assert.equal(drafts[3]?.verdict, 'untested')
  assert.equal(drafts[3]?.selected, true)

  assert.equal(drafts[4]?.verdict, 'blocked_by_qc')
  assert.equal(drafts[4]?.selected, true)

  assert.equal(resolveDraftDisplayOrigin(drafts[0]!, run.hypotheses), 'agent_proposed')
  assert.equal(
    resolveDraftDisplayOrigin({ ...drafts[0]!, statement: 'Edited wording' }, run.hypotheses),
    'user_edited'
  )
  assert.deepEqual(buildInitialSteeringDrafts(makeResearchRun({ hypotheses: undefined })), [])
})

test('buildNextRoundSteeringChatPrompt builds bounded EN and zh-CN prompts for both modes', () => {
  const run = makeResearchRun()

  const enPropose = buildNextRoundSteeringChatPrompt({
    run,
    mode: 'propose_branches',
    language: 'en'
  })
  assert.ok(enPropose.length <= MAX_PLAN_STEERING_PROMPT_CHARS)
  assert.match(enPropose, /campaignId=`camp_ifn_001`/)
  assert.match(enPropose, /parentRunId=`prun_round_2`/)
  assert.match(enPropose, /roundIndex=3/)
  assert.match(enPropose, /Does JAK1 blockade abolish donor-paired ISG15 upregulation\?/)
  assert.match(enPropose, /\[h1\] \(supported\)/)
  assert.match(enPropose, /\[h2\] \(refuted\)/)
  assert.match(enPropose, /2–4 competing, testable/)
  assert.match(enPropose, /falsification criteria/i)
  assert.match(enPropose, /agent_proposed/)

  const zhPropose = buildNextRoundSteeringChatPrompt({
    run: makeResearchRun({ campaignId: undefined, roundIndex: undefined }),
    mode: 'propose_branches',
    language: 'zh-CN'
  })
  assert.ok(zhPropose.length <= MAX_PLAN_STEERING_PROMPT_CHARS)
  assert.match(zhPropose, /campaignId=`prun_round_2`/)
  assert.match(zhPropose, /parentRunId=`prun_round_2`/)
  assert.match(zhPropose, /roundIndex=2/)
  assert.match(zhPropose, /2–4/)
  assert.match(zhPropose, /证伪标准/)

  const drafts: PlanSteeringHypothesisDraft[] = [
    ...buildInitialSteeringDrafts(run),
    {
      key: 'custom-1',
      statement: 'STAT1 phosphorylation kinetics predict donor response magnitude',
      falsificationCriteria: 'pSTAT1 slope shows r < 0.2 across paired donors',
      origin: 'user_custom',
      selected: true
    },
    {
      key: 'custom-blank',
      statement: '   ',
      origin: 'user_custom',
      selected: true
    }
  ]

  const enLaunch = buildNextRoundSteeringChatPrompt({
    run,
    mode: 'launch_steered',
    drafts,
    language: 'en'
  })
  assert.ok(enLaunch.length <= MAX_PLAN_STEERING_PROMPT_CHARS)
  assert.match(enLaunch, /origin=user_edited, parentHypothesisId=h1/)
  assert.match(enLaunch, /origin=user_custom/)
  assert.match(enLaunch, /STAT1 phosphorylation kinetics predict donor response magnitude/)
  assert.match(enLaunch, /pSTAT1 slope shows r < 0\.2 across paired donors/)
  assert.doesNotMatch(enLaunch, /origin=user_edited, parentHypothesisId=h2/)
  assert.match(enLaunch, /PlanSpec/)
  assert.match(enLaunch, /parentHypothesisId/)

  const zhLaunch = buildNextRoundSteeringChatPrompt({
    run,
    mode: 'launch_steered',
    drafts,
    language: 'zh-CN'
  })
  assert.ok(zhLaunch.length <= MAX_PLAN_STEERING_PROMPT_CHARS)
  assert.match(zhLaunch, /origin=user_edited, parentHypothesisId=h1/)
  assert.match(zhLaunch, /origin=user_custom/)
  assert.match(zhLaunch, /证伪标准：pSTAT1 slope shows r < 0\.2 across paired donors/)
  assert.match(zhLaunch, /PlanSpec/)
})

test('buildNextRoundSteeringChatPrompt enforces 4000 char bound with oversized inputs', () => {
  const hugeRun = makeResearchRun({
    goal: `Goal ${'G'.repeat(2_000)}`,
    researchQuestion: `Question ${'Q'.repeat(2_000)}`,
    hypotheses: Array.from({ length: 12 }, (_, idx) => ({
      id: `h-${idx}`,
      statement: `Statement ${idx} ${'S'.repeat(500)}`,
      selected: true,
      falsificationCriteria: `Falsify ${'F'.repeat(400)}`,
      verdict: idx % 2 === 0 ? ('supported' as const) : ('inconclusive' as const),
      evidencePaths: ['results/a.tsv']
    }))
  })
  const hugeDrafts = buildInitialSteeringDrafts(hugeRun)

  for (const language of ['en', 'zh-CN'] as const) {
    for (const mode of ['propose_branches', 'launch_steered'] as const) {
      const prompt = buildNextRoundSteeringChatPrompt({
        run: hugeRun,
        mode,
        drafts: hugeDrafts,
        language
      })
      assert.ok(
        prompt.length <= MAX_PLAN_STEERING_PROMPT_CHARS,
        `${language}/${mode} prompt exceeded bound: ${prompt.length}`
      )
      assert.match(prompt, /camp_ifn_001/)
      assert.match(prompt, /prun_round_2/)
      assert.match(prompt, /roundIndex=3/)
    }
  }
})

test('buildEmpiricalArchiveInputs extracts deduplicated supported/refuted verdicts with evidencePaths only', () => {
  const run = makeResearchRun({
    hypotheses: [
      {
        id: 'h1',
        statement: '  JAK1 inhibition eliminates ISG15 induction  ',
        selected: true,
        verdict: 'supported',
        evidencePaths: ['results/de.tsv', ' results/de.tsv ', 'results/summary.json']
      },
      {
        id: 'h1-dup',
        statement: 'JAK1 inhibition eliminates ISG15 induction',
        selected: true,
        verdict: 'supported',
        evidencePaths: ['results/extra.tsv']
      },
      {
        id: 'h2',
        statement: 'Monocyte composition confounds bulk DE',
        selected: true,
        verdict: 'refuted',
        evidencePaths: ['results/deconv.tsv']
      },
      {
        id: 'h3',
        statement: 'Supported without evidence paths',
        selected: true,
        verdict: 'supported',
        evidencePaths: ['   ']
      },
      {
        id: 'h4',
        statement: 'Inconclusive with evidence',
        selected: true,
        verdict: 'inconclusive',
        evidencePaths: ['results/inc.tsv']
      },
      {
        id: 'h5',
        statement: 'Blocked by QC with evidence',
        selected: true,
        verdict: 'blocked_by_qc',
        evidencePaths: ['results/qc.tsv']
      }
    ]
  })

  const inputs = buildEmpiricalArchiveInputs(run)
  assert.deepEqual(inputs, [
    {
      kind: 'hypothesis_verdict',
      statement: 'JAK1 inhibition eliminates ISG15 induction',
      evidencePaths: ['results/de.tsv', 'results/summary.json', 'results/extra.tsv'],
      planRunId: 'prun_round_2',
      status: 'verified'
    },
    {
      kind: 'hypothesis_verdict',
      statement: 'Monocyte composition confounds bulk DE',
      evidencePaths: ['results/deconv.tsv'],
      planRunId: 'prun_round_2',
      status: 'refuted'
    }
  ])
})

test('planCopy.en.ts and planCopy.zh-CN.ts maintain strict key parity and localized steering labels', () => {
  assert.deepEqual(Object.keys(planEnglish).sort(), Object.keys(planChinese).sort())

  setUiLanguage('en')
  assert.equal(planCopy.roundBadge(2), 'Round 2')
  assert.equal(planCopy.hypothesisSteeringTitle, 'Next-round hypothesis steering')
  assert.equal(planCopy.hypothesisVerdict('supported'), 'Supported')
  assert.equal(planCopy.hypothesisVerdict('refuted'), 'Refuted')
  assert.equal(planCopy.hypothesisVerdict('inconclusive'), 'Inconclusive')
  assert.equal(planCopy.hypothesisVerdict('blocked_by_qc'), 'Blocked by QC')
  assert.equal(planCopy.hypothesisVerdict('untested'), 'Untested')
  assert.equal(planCopy.hypothesisOrigin('initial'), 'Initial')
  assert.equal(planCopy.hypothesisOrigin('agent_proposed'), 'Proposed')
  assert.equal(planCopy.hypothesisOrigin('user_edited'), 'Edited')
  assert.equal(planCopy.hypothesisOrigin('user_custom'), 'Custom')
  assert.equal(planCopy.proposeNextRoundBranches, 'Propose next-round branches')
  assert.equal(planCopy.startNextRound(3), 'Start Round 3')
  assert.equal(planCopy.addCustomHypothesis, 'Add custom hypothesis')
  assert.equal(planCopy.addHypothesisAction, 'Add')
  assert.equal(planCopy.archiveToEmpiricalMemory, 'Archive verified findings')
  assert.equal(planCopy.archivedToEmpiricalMemory(1), 'Archived 1 finding to project memory')
  assert.equal(planCopy.archivedToEmpiricalMemory(2), 'Archived 2 findings to project memory')
  assert.equal(planCopy.archiveMemoryFailed, 'Could not archive findings to project memory.')

  setUiLanguage('zh-CN')
  assert.equal(planCopy.roundBadge(2), '第 2 轮')
  assert.equal(planCopy.hypothesisSteeringTitle, '下一轮假设转向')
  assert.equal(planCopy.hypothesisVerdict('supported'), '已支持')
  assert.equal(planCopy.hypothesisVerdict('refuted'), '已证伪')
  assert.equal(planCopy.hypothesisVerdict('inconclusive'), '未定论')
  assert.equal(planCopy.hypothesisVerdict('blocked_by_qc'), 'QC 阻断')
  assert.equal(planCopy.hypothesisVerdict('untested'), '未检验')
  assert.equal(planCopy.hypothesisOrigin('initial'), '初始')
  assert.equal(planCopy.hypothesisOrigin('agent_proposed'), 'AI 提议')
  assert.equal(planCopy.hypothesisOrigin('user_edited'), '人工改写')
  assert.equal(planCopy.hypothesisOrigin('user_custom'), '自定义')
  assert.equal(planCopy.proposeNextRoundBranches, '生成候选下轮分支')
  assert.equal(planCopy.startNextRound(3), '开启第 3 轮')
  assert.equal(planCopy.addCustomHypothesis, '添加自定义假设')
  assert.equal(planCopy.addHypothesisAction, '添加')
  assert.equal(planCopy.archiveToEmpiricalMemory, '归档已验证结论')
  assert.equal(planCopy.archivedToEmpiricalMemory(2), '已归档 2 条结论到项目记忆')
  assert.equal(planCopy.archiveMemoryFailed, '归档到项目记忆失败。')
})

test('PlanHypothesisSteeringCard renders collapsed summary, expanded controls, verdict chips, and conditional archive button', () => {
  const run = makeResearchRun()
  const onSteerNextRound = (): void => undefined
  const onArchiveFindings = async (): Promise<number> => 2

  setUiLanguage('en')
  const collapsedMarkup = renderCard(run, { onSteerNextRound, onArchiveFindings })
  assert.match(collapsedMarkup, /data-phi-plan-steering-card="true"/)
  assert.match(collapsedMarkup, /data-phi-plan-steering-round="2"/)
  assert.match(collapsedMarkup, /Round 2/)
  assert.match(collapsedMarkup, /Next-round hypothesis steering/)
  assert.match(collapsedMarkup, /1 Supported/)
  assert.match(collapsedMarkup, /1 Refuted/)
  assert.match(collapsedMarkup, /1 Inconclusive/)
  assert.doesNotMatch(collapsedMarkup, /data-phi-steering-propose="true"/)

  const expandedMarkup = renderCard(run, {
    onSteerNextRound,
    onArchiveFindings,
    defaultExpanded: true
  })
  assert.match(expandedMarkup, /data-phi-hypothesis-verdict="supported"/)
  assert.match(expandedMarkup, /data-phi-hypothesis-verdict="refuted"/)
  assert.match(expandedMarkup, /data-phi-hypothesis-verdict="inconclusive"/)
  assert.match(expandedMarkup, /data-phi-hypothesis-origin="agent_proposed"/)
  assert.match(expandedMarkup, /Propose next-round branches/)
  assert.match(expandedMarkup, /Start Round 3/)
  assert.match(expandedMarkup, /Archive verified findings/)
  assert.match(expandedMarkup, /data-phi-steering-archive="true"/)

  const noArchiveHandlerMarkup = renderCard(run, {
    onSteerNextRound,
    defaultExpanded: true
  })
  assert.doesNotMatch(noArchiveHandlerMarkup, /data-phi-steering-archive="true"/)

  const noArchivableEvidenceMarkup = renderCard(
    makeResearchRun({
      hypotheses: [
        { id: 'h1', statement: 'Only inconclusive', selected: true, verdict: 'inconclusive' }
      ]
    }),
    { onSteerNextRound, onArchiveFindings, defaultExpanded: true }
  )
  assert.doesNotMatch(noArchivableEvidenceMarkup, /data-phi-steering-archive="true"/)

  setUiLanguage('zh-CN')
  const zhExpanded = renderCard(run, {
    onSteerNextRound,
    onArchiveFindings,
    defaultExpanded: true
  })
  assert.match(zhExpanded, /第 2 轮/)
  assert.match(zhExpanded, /下一轮假设转向/)
  assert.match(zhExpanded, /生成候选下轮分支/)
  assert.match(zhExpanded, /开启第 3 轮/)
  assert.match(zhExpanded, /归档已验证结论/)
})

test('PlanRunPanel and PlanRunRecord show Round badge in header and steering card only for completed research runs', () => {
  const researchRun = makeResearchRun()
  const nonResearchRun = makeResearchRun({
    id: 'prun_plain',
    campaignId: undefined,
    roundIndex: undefined,
    parentRunId: undefined,
    researchQuestion: undefined,
    hypotheses: undefined
  })

  setUiLanguage('en')
  const researchMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunRecord, {
        run: researchRun,
        onSteerNextRound: () => undefined,
        onArchiveFindings: async () => 2
      })
    )
  )
  assert.match(researchMarkup, /Round 2 · 2\/2 completed · Completed/)
  assert.match(researchMarkup, /data-phi-plan-steering-card="true"/)

  const plainMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        archived: true,
        controller: makeController(nonResearchRun),
        onSteerNextRound: () => undefined
      })
    )
  )
  assert.doesNotMatch(plainMarkup, /Round \d+/)
  assert.doesNotMatch(plainMarkup, /data-phi-plan-steering-card="true"/)

  setUiLanguage('zh-CN')
  const zhResearchMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunRecord, {
        run: researchRun,
        onSteerNextRound: () => undefined
      })
    )
  )
  assert.match(zhResearchMarkup, /第 2 轮 · 2\/2 完成 · 已完成/)
  assert.match(zhResearchMarkup, /data-phi-plan-steering-card="true"/)
})

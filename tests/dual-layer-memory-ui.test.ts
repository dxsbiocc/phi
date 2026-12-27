import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { afterEach, beforeEach } from 'node:test'
import { runInNewContext } from 'node:vm'
import * as jsxRuntime from 'react/jsx-runtime'
import ts from 'typescript'
import { errorMessage } from '../src/shared/errorCodes'
import * as userFacingError from '../src/renderer/src/lib/userFacingError'
import {
  EMPIRICAL_MEMORY_KINDS,
  EMPIRICAL_MEMORY_STATUSES,
  type EmpiricalMemoryEntry,
  type ProjectMemorySnapshot
} from '../src/shared/projectMemoryTypes'
import { getUiLanguage, getUiLocale, setUiLanguage } from '../src/renderer/src/lib/i18n'
import type { Project } from '../src/renderer/src/lib/projectTypes'
import { memoryUi } from '../src/renderer/src/features/memory/lib/memoryUi'
import { nextProjectMemorySettings } from '../src/renderer/src/features/memory/lib/projectMemorySettings'
import * as projectMemoryViewState from '../src/renderer/src/features/memory/lib/projectMemoryViewState'

beforeEach(() => setUiLanguage('en'))
afterEach(() => setUiLanguage('en'))

type Element = { type: unknown; props: Record<string, unknown> }
type Slot =
  | { kind: 'state'; value: unknown; set: (value: unknown) => void }
  | { kind: 'ref'; value: { current: unknown } }

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function nodes(value: unknown, type?: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap((item) => nodes(item, type))
  if (!value || typeof value !== 'object' || !('props' in value)) return []
  const node = value as Element
  const matches = type === undefined || node.type === type
  return [
    ...(matches ? [node] : []),
    ...Object.values(node.props).flatMap((item) => nodes(item, type))
  ]
}

function transpile(filePath: string): string {
  return ts.transpileModule(readFileSync(filePath, 'utf8'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX
    }
  }).outputText
}

function loadEmpiricalMemoryList(): (props: {
  entries: readonly EmpiricalMemoryEntry[]
  loading: boolean
  onDelete: (entry: EmpiricalMemoryEntry) => void
}) => Element {
  const module = { exports: {} as Record<string, unknown> }
  const code = transpile('src/renderer/src/features/memory/components/EmpiricalMemoryList.tsx')
  runInNewContext(code, {
    module,
    exports: module.exports,
    require(specifier: string): unknown {
      if (specifier === 'react')
        return {
          memo: <T>(component: T): T => component,
          useMemo: <T>(factory: () => T): T => factory(),
          useCallback: <T>(callback: T): T => callback
        }
      if (specifier === 'react/jsx-runtime') return jsxRuntime
      if (specifier === '@mui/material') return new Proxy({}, { get: (_, key) => key })
      if (specifier.endsWith('/lib/i18n')) return { useUiLanguage: getUiLanguage, getUiLocale }
      if (specifier.endsWith('/memoryUi')) return { memoryUi }
      if (specifier.endsWith('/projectMemoryViewState')) return projectMemoryViewState
      if (specifier.endsWith('/icons'))
        return {
          PhiIcons: {
            action: { delete: 'DeleteIcon' },
            state: { warning: 'WarningIcon' }
          }
        }
      throw new Error(`Unexpected runtime import ${specifier}`)
    },
    Set,
    Date
  })
  return module.exports.EmpiricalMemoryList as (props: {
    entries: readonly EmpiricalMemoryEntry[]
    loading: boolean
    onDelete: (entry: EmpiricalMemoryEntry) => void
  }) => Element
}

const sampleMemorySettings = { enabled: true, learn: true }

const sampleProject: Project = {
  id: 'project-dual',
  name: 'Dual Memory Project',
  workingDirectory: '/workspace/dual',
  location: { kind: 'local', path: '/workspace/dual', realPath: '/workspace/dual' },
  createdAt: '2026-10-15T00:00:00Z',
  permissionMode: 'ask',
  memory: sampleMemorySettings
}

const verifiedEntry: EmpiricalMemoryEntry = {
  id: 'emp-1',
  kind: 'finding',
  statement: 'Differential expression identified 42 upregulated genes (FDR < 0.01).',
  evidencePaths: ['results/deseq2.tsv', 'plots/volcano.png'],
  status: 'verified',
  updatedAt: '2026-11-20T12:30:00.000Z'
}

const staleEntry: EmpiricalMemoryEntry = {
  id: 'emp-2',
  kind: 'dataset_fact',
  statement: 'Input matrix contains 18,420 genes across 24 samples.',
  evidencePaths: ['data/counts.tsv', 'data/metadata.csv'],
  status: 'exploratory',
  updatedAt: '2026-11-21T09:15:00.000Z',
  stalePaths: ['data/counts.tsv']
}

const refutedEntry: EmpiricalMemoryEntry = {
  id: 'emp-3',
  kind: 'hypothesis_verdict',
  statement: 'Batch effect does not explain cluster separation after ComBat correction.',
  evidencePaths: ['results/pca_after_combat.tsv'],
  status: 'refuted',
  updatedAt: '2026-11-22T08:00:00.000Z'
}

type CardApi = Pick<
  Window['api'],
  | 'getProjectMemory'
  | 'deleteProjectMemoryLesson'
  | 'deleteProjectMemoryEmpirical'
  | 'clearProjectMemory'
  | 'updateProjectMemory'
>

function cardHarness(
  initialSnapshot: ProjectMemorySnapshot,
  overrides: Partial<CardApi> = {}
): {
  read: () => Element
  button: (label: string) => Element
  click: (label: string) => void
  selectTab: (tab: projectMemoryViewState.MemoryLayerTab) => void
  calls: { empiricalDeletes: Array<[string, string]>; clears: string[] }
} {
  let cursor = 0
  const slots: Slot[] = []
  const calls = {
    empiricalDeletes: [] as Array<[string, string]>,
    clears: [] as string[]
  }
  const emptySnapshot: ProjectMemorySnapshot = {
    ...initialSnapshot,
    summary: '',
    lessons: [],
    empirical: []
  }
  const react = {
    useState<T>(initial: T): [T, (value: T | ((previous: T) => T)) => void] {
      const index = cursor++
      if (!slots[index]) {
        const slot: Extract<Slot, { kind: 'state' }> = {
          kind: 'state',
          value: initial,
          set(value): void {
            slot.value = typeof value === 'function' ? value(slot.value) : value
          }
        }
        slots[index] = slot
      }
      const slot = slots[index]
      if (slot.kind !== 'state') throw new Error('Unexpected hook order')
      return [slot.value as T, slot.set]
    },
    useRef<T>(initial: T): { current: T } {
      const index = cursor++
      slots[index] ??= { kind: 'ref', value: { current: initial } }
      const slot = slots[index]
      if (slot.kind !== 'ref') throw new Error('Unexpected hook order')
      return slot.value as { current: T }
    },
    useCallback: <T>(callback: T): T => callback,
    memo: <T>(component: T): T => component
  }
  const api: CardApi = {
    getProjectMemory: async (id) =>
      overrides.getProjectMemory ? overrides.getProjectMemory(id) : initialSnapshot,
    deleteProjectMemoryLesson: async (id, index, text) =>
      overrides.deleteProjectMemoryLesson
        ? overrides.deleteProjectMemoryLesson(id, index, text)
        : emptySnapshot,
    deleteProjectMemoryEmpirical: async (id, entryId) => {
      calls.empiricalDeletes.push([id, entryId])
      return overrides.deleteProjectMemoryEmpirical
        ? overrides.deleteProjectMemoryEmpirical(id, entryId)
        : {
            ...initialSnapshot,
            empirical: initialSnapshot.empirical.filter((item) => item.id !== entryId)
          }
    },
    clearProjectMemory: async (id) => {
      calls.clears.push(id)
      return overrides.clearProjectMemory ? overrides.clearProjectMemory(id) : emptySnapshot
    },
    updateProjectMemory: async (id, settings) =>
      overrides.updateProjectMemory
        ? overrides.updateProjectMemory(id, settings)
        : { ...sampleProject, memory: settings }
  }
  const EmpiricalMemoryList = loadEmpiricalMemoryList()
  const module = { exports: {} as Record<string, unknown> }
  const code = transpile('src/renderer/src/features/memory/components/ProjectMemoryCard.tsx')
  runInNewContext(code, {
    module,
    exports: module.exports,
    require(specifier: string): unknown {
      if (specifier.endsWith('/shared/errorCodes')) return { errorMessage }
      if (specifier.endsWith('/userFacingError')) return userFacingError
      if (specifier.endsWith('/appSnackbar')) return { showAppSnackbar: () => {} }
      if (specifier.endsWith('/memoryUi')) return { memoryUi }
      if (specifier.endsWith('/lib/i18n')) return { useUiLanguage: getUiLanguage, getUiLocale }
      if (specifier === 'react') return react
      if (specifier === 'react/jsx-runtime') return jsxRuntime
      if (specifier === '@mui/material') return new Proxy({}, { get: (_, key) => key })
      if (specifier.endsWith('/icons'))
        return {
          PhiIcons: {
            action: { delete: 'DeleteIcon', expand: 'ExpandIcon', collapse: 'CollapseIcon' },
            state: { warning: 'WarningIcon' }
          }
        }
      if (specifier.endsWith('/projectMemorySettings')) return { nextProjectMemorySettings }
      if (specifier.endsWith('/projectMemoryViewState')) return projectMemoryViewState
      if (specifier.endsWith('/EmpiricalMemoryList')) return { EmpiricalMemoryList }
      throw new Error(`Unexpected runtime import ${specifier}`)
    },
    window: { api },
    Promise,
    Error,
    Date
  })

  const Card = module.exports.ProjectMemoryCard as (props: unknown) => Element
  const read = (): Element => {
    cursor = 0
    return Card({
      project: sampleProject,
      settings: sampleMemorySettings,
      onSettingsSaved: () => undefined
    })
  }
  const button = (label: string): Element => {
    const found = nodes(read(), 'Button').find((node) => node.props.children === label)
    assert.ok(found, `Missing button ${label}`)
    return found
  }
  const selectTab = (tab: projectMemoryViewState.MemoryLayerTab): void => {
    const tabs = nodes(read(), 'Tabs')[0]
    assert.ok(tabs, 'Missing Tabs component')
    ;(
      tabs.props.onChange as (_event: unknown, value: projectMemoryViewState.MemoryLayerTab) => void
    )(null, tab)
  }

  return {
    read,
    button,
    click: (label) => (button(label).props.onClick as () => void)(),
    selectTab,
    calls
  }
}

test('memoryUi provides EN and ZH-CN parity for dual-layer copy and formatters', () => {
  setUiLanguage('en')
  assert.equal(memoryUi.empiricalTab, 'Empirical findings')
  assert.equal(memoryUi.proceduralTab, 'Procedural lessons')
  assert.equal(memoryUi.empiricalTabCount(3), 'Empirical findings (3)')
  assert.equal(memoryUi.proceduralTabCount(2), 'Procedural lessons (2)')
  assert.equal(memoryUi.noEmpiricalFindings, 'No verified findings or dataset facts recorded yet.')
  assert.equal(memoryUi.noProceduralLessons, 'No workflow or environment lessons recorded yet.')
  assert.equal(memoryUi.staleSourceLabel, 'Source modified')
  assert.equal(memoryUi.evidenceLabel, 'Evidence')
  assert.equal(memoryUi.deleteEmpiricalFinding, 'Delete finding')
  assert.equal(memoryUi.empiricalKind('finding'), 'Finding')
  assert.equal(memoryUi.empiricalKind('dataset_fact'), 'Dataset fact')
  assert.equal(memoryUi.empiricalKind('hypothesis_verdict'), 'Hypothesis verdict')
  assert.equal(memoryUi.empiricalStatus('verified'), 'Verified')
  assert.equal(memoryUi.empiricalStatus('exploratory'), 'Exploratory')
  assert.equal(memoryUi.empiricalStatus('refuted'), 'Refuted')
  const enTooltip = memoryUi.staleSourceTooltip(['data/a.tsv', 'data/b.csv'])
  assert.match(enTooltip, /data\/a\.tsv, data\/b\.csv/)
  assert.match(enTooltip, /re-verify/i)

  setUiLanguage('zh-CN')
  assert.equal(memoryUi.empiricalTab, '实证发现')
  assert.equal(memoryUi.proceduralTab, '操作经验')
  assert.equal(memoryUi.empiricalTabCount(3), '实证发现（3）')
  assert.equal(memoryUi.proceduralTabCount(2), '操作经验（2）')
  assert.equal(memoryUi.noEmpiricalFindings, '尚未记录实证发现或数据集事实。')
  assert.equal(memoryUi.noProceduralLessons, '尚未记录流程或环境经验。')
  assert.equal(memoryUi.staleSourceLabel, '源文件已变更')
  assert.equal(memoryUi.evidenceLabel, '证据文件')
  assert.equal(memoryUi.deleteEmpiricalFinding, '删除发现')
  for (const kind of EMPIRICAL_MEMORY_KINDS) {
    assert.ok(memoryUi.empiricalKind(kind).length > 0)
  }
  for (const status of EMPIRICAL_MEMORY_STATUSES) {
    assert.ok(memoryUi.empiricalStatus(status).length > 0)
  }
  assert.equal(memoryUi.empiricalKind('finding'), '研究发现')
  assert.equal(memoryUi.empiricalKind('dataset_fact'), '数据集事实')
  assert.equal(memoryUi.empiricalKind('hypothesis_verdict'), '假设结论')
  assert.equal(memoryUi.empiricalStatus('verified'), '已验证')
  assert.equal(memoryUi.empiricalStatus('exploratory'), '探索性')
  assert.equal(memoryUi.empiricalStatus('refuted'), '已证伪')
  const zhTooltip = memoryUi.staleSourceTooltip(['data/a.tsv', 'data/b.csv'])
  assert.match(zhTooltip, /data\/a\.tsv、data\/b\.csv/)
  assert.match(zhTooltip, /重新验证/)
})

test('EmpiricalMemoryList renders empty state in active language', () => {
  const EmpiricalMemoryList = loadEmpiricalMemoryList()
  const enTree = EmpiricalMemoryList({ entries: [], loading: false, onDelete: () => undefined })
  assert.equal(nodes(enTree, 'Typography')[0].props.children, memoryUi.noEmpiricalFindings)
  assert.equal(nodes(enTree, 'IconButton').length, 0)

  setUiLanguage('zh-CN')
  const zhTree = EmpiricalMemoryList({ entries: [], loading: false, onDelete: () => undefined })
  assert.equal(nodes(zhTree, 'Typography')[0].props.children, '尚未记录实证发现或数据集事实。')
})

test('EmpiricalMemoryList renders status, kind, stale tooltips, evidence chips, and delete wiring', () => {
  const EmpiricalMemoryList = loadEmpiricalMemoryList()
  const deleted: EmpiricalMemoryEntry[] = []

  const tree = EmpiricalMemoryList({
    entries: [verifiedEntry, staleEntry, refutedEntry],
    loading: false,
    onDelete: (entry) => deleted.push(entry)
  })

  const typographies = nodes(tree, 'Typography').map((node) => node.props.children)
  assert.ok(typographies.includes(verifiedEntry.statement))
  assert.ok(typographies.includes(staleEntry.statement))
  assert.ok(typographies.includes(refutedEntry.statement))

  const chips = nodes(tree, 'Chip')
  const verifiedChip = chips.find((chip) => chip.props.label === 'Verified')
  assert.equal(verifiedChip?.props.color, 'success')
  const exploratoryChip = chips.find((chip) => chip.props.label === 'Exploratory')
  assert.equal(exploratoryChip?.props.color, 'info')
  const refutedChip = chips.find((chip) => chip.props.label === 'Refuted')
  assert.equal(refutedChip?.props.color, 'warning')

  const staleChip = chips.find((chip) => chip.props.label === 'Source modified')
  assert.ok(staleChip)
  assert.equal(staleChip.props.color, 'warning')

  const staleTooltip = nodes(tree, 'Tooltip').find(
    (tip) => tip.props.title === memoryUi.staleSourceTooltip(['data/counts.tsv'])
  )
  assert.ok(staleTooltip)

  const staleEvidenceChip = chips.find((chip) => chip.props.label === 'data/counts.tsv')
  assert.equal(staleEvidenceChip?.props.color, 'warning')
  const cleanEvidenceChip = chips.find((chip) => chip.props.label === 'data/metadata.csv')
  assert.equal(cleanEvidenceChip?.props.color, 'default')

  const deleteButtons = nodes(tree, 'IconButton')
  assert.equal(deleteButtons.length, 3)
  assert.equal(deleteButtons[0].props.disabled, false)
  ;(deleteButtons[1].props.onClick as () => void)()
  assert.deepEqual(deleted, [staleEntry])

  const loadingTree = EmpiricalMemoryList({
    entries: [verifiedEntry],
    loading: true,
    onDelete: () => undefined
  })
  assert.equal(nodes(loadingTree, 'IconButton')[0].props.disabled, true)
})

test('ProjectMemoryCard empty-state and tab-selection helpers handle all layer combinations', () => {
  const base: ProjectMemorySnapshot = {
    projectId: 'p1',
    settings: { enabled: true, learn: true },
    summary: '',
    summaryUpdatedAt: null,
    lessons: [],
    empirical: []
  }

  assert.equal(projectMemoryViewState.isProjectMemorySnapshotEmpty(null), false)
  assert.equal(projectMemoryViewState.isProjectMemorySnapshotEmpty(base), true)
  assert.equal(
    projectMemoryViewState.isProjectMemorySnapshotEmpty({ ...base, summary: 'Summary' }),
    false
  )
  assert.equal(
    projectMemoryViewState.isProjectMemorySnapshotEmpty({
      ...base,
      lessons: [{ index: 0, text: 'Use uv' }]
    }),
    false
  )
  assert.equal(
    projectMemoryViewState.isProjectMemorySnapshotEmpty({ ...base, empirical: [verifiedEntry] }),
    false
  )

  // Empirical-only -> empirical
  assert.equal(
    projectMemoryViewState.defaultMemoryLayerTab({ empirical: [verifiedEntry], lessons: [] }),
    'empirical'
  )
  // Lessons-only -> procedural
  assert.equal(
    projectMemoryViewState.defaultMemoryLayerTab({
      empirical: [],
      lessons: [{ index: 0, text: 'Pin R version' }]
    }),
    'procedural'
  )
  // Both populated -> deterministic default ('empirical')
  assert.equal(
    projectMemoryViewState.defaultMemoryLayerTab({
      empirical: [verifiedEntry],
      lessons: [{ index: 0, text: 'Pin R version' }]
    }),
    'empirical'
  )
  // Explicit user selection always wins over default
  assert.equal(
    projectMemoryViewState.resolveMemoryLayerTab('procedural', {
      empirical: [verifiedEntry],
      lessons: [{ index: 0, text: 'Pin R version' }]
    }),
    'procedural'
  )
})

test('ProjectMemoryCard renders dual tabs, wires empirical deletion, and preserves tab across language switches', async () => {
  const bothSnapshot: ProjectMemorySnapshot = {
    projectId: sampleProject.id,
    settings: sampleMemorySettings,
    summary: 'Project overview summary',
    summaryUpdatedAt: '2026-11-22T10:00:00.000Z',
    lessons: [{ index: 0, text: 'Always check sample sheet headers' }],
    empirical: [verifiedEntry, staleEntry]
  }
  const f = cardHarness(bothSnapshot)

  f.click('View memory')
  await flush()

  const initialTree = f.read()
  assert.ok(nodes(initialTree, 'Typography').some((n) => n.props.children === bothSnapshot.summary))
  assert.equal(nodes(initialTree, 'Tabs')[0].props.value, 'empirical')
  const tabLabels = nodes(initialTree, 'Tab').map((n) => n.props.label)
  assert.deepEqual(tabLabels, ['Empirical findings (2)', 'Procedural lessons (1)'])

  // Trigger empirical deletion via rendered EmpiricalMemoryList props
  const listNode = nodes(initialTree).find(
    (node) => typeof node.type === 'function' && node.props.entries === bothSnapshot.empirical
  )
  assert.ok(listNode, 'Expected EmpiricalMemoryList element')
  ;(listNode.props.onDelete as (entry: EmpiricalMemoryEntry) => void)(staleEntry)
  await flush()
  assert.deepEqual(f.calls.empiricalDeletes, [[sampleProject.id, staleEntry.id]])

  // Switch to procedural tab and verify language switching keeps selected tab intact
  f.selectTab('procedural')
  const proceduralTree = f.read()
  assert.equal(nodes(proceduralTree, 'Tabs')[0].props.value, 'procedural')
  assert.ok(
    nodes(proceduralTree, 'Typography').some(
      (n) => n.props.children === 'Always check sample sheet headers'
    )
  )

  setUiLanguage('zh-CN')
  const zhTree = f.read()
  assert.equal(nodes(zhTree, 'Tabs')[0].props.value, 'procedural')
  assert.deepEqual(
    nodes(zhTree, 'Tab').map((n) => n.props.label),
    ['实证发现（1）', '操作经验（1）']
  )
})

test('ProjectMemoryCard treats empirical-only snapshot as non-empty and supports clear memory', async () => {
  const empiricalOnlySnapshot: ProjectMemorySnapshot = {
    projectId: sampleProject.id,
    settings: sampleMemorySettings,
    summary: '',
    summaryUpdatedAt: null,
    lessons: [],
    empirical: [verifiedEntry]
  }
  const f = cardHarness(empiricalOnlySnapshot)

  f.click('View memory')
  await flush()

  const tree = f.read()
  assert.equal(nodes(tree, 'Tabs')[0].props.value, 'empirical')
  assert.ok(f.button('Clear memory'))

  f.click('Clear memory')
  f.click('Confirm clear')
  await flush()

  assert.deepEqual(f.calls.clears, [sampleProject.id])
  assert.equal(nodes(f.read(), 'Tabs').length, 0)
  assert.ok(
    nodes(f.read(), 'Typography').some(
      (n) => n.props.children === memoryUi.noMemoryYetWhenEnabledPhiGeneratesA
    )
  )
})

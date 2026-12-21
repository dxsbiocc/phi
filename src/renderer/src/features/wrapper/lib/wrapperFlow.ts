import type { Edge, Node } from '@xyflow/react'

import type { WrapperManifestStep } from '../../../../../shared/wrapperManifestTypes'
import type { WrapperStepState } from '../../../../../shared/wrapperTypes'
import { wrapperCopy } from './wrapperCopy'

/**
 * Turns a manifest (or a plan's manifest snapshot — see `WrapperRunPlan.steps`)
 * into `@xyflow/react` nodes/edges — the structure diagram shown on the chat
 * plan card and the Wrappers sidebar detail view (see technical design's
 * "Workflow Structure And Live Run State"). Pure and framework-agnostic
 * beyond the `@xyflow/react` node type, so it's testable without rendering
 * anything.
 *
 * Deliberately takes the narrow `WrapperFlowSource` shape rather than a full
 * manifest: a plan snapshot only carries `name`/`steps`, not the whole
 * manifest, and this function shouldn't care which one it got.
 */
export interface WrapperFlowSource {
  name: string
  steps?: WrapperManifestStep[]
}

export type WrapperFlowNodeKind = 'io' | 'step'

export interface WrapperFlowNodeData extends Record<string, unknown> {
  label: string
  kind: WrapperFlowNodeKind
  /** Only meaningful for `kind: "step"` nodes; `io` nodes are always `undefined`. */
  state?: WrapperStepState
  /** Semantic DAG position for definition mode: entry (in-degree 0) or terminal (out-degree 0). */
  dagRole?: 'entry' | 'terminal'
  /** Optional schema type badge for I/O nodes (e.g., `csv`, `fasta`). */
  paramType?: string
  /** Optional required flag for input I/O nodes. */
  required?: boolean
  /** Optional primary flag for output I/O nodes. */
  primary?: boolean
  /** Original param/output key for hover linkage with contract rows. */
  paramKey?: string
}

export type WrapperFlowNode = Node<WrapperFlowNodeData>

export interface WrapperFlowGraph {
  nodes: WrapperFlowNode[]
  edges: Edge[]
}

const COLUMN_WIDTH = 200
const ROW_HEIGHT = 90

function computeStepDepths(steps: WrapperManifestStep[]): Map<string, number> {
  const byId = new Map(steps.map((step) => [step.id, step]))
  const depths = new Map<string, number>()

  function depthOf(id: string, guard: Set<string>): number {
    const cached = depths.get(id)
    if (cached !== undefined) return cached
    if (guard.has(id)) return 0 // manifest.ts rejects unresolved dependsOn ids; this only guards a stray cycle
    guard.add(id)

    const step = byId.get(id)
    const dependsOn = step?.dependsOn ?? []
    const depth =
      dependsOn.length === 0 ? 0 : 1 + Math.max(...dependsOn.map((dep) => depthOf(dep, guard)))
    depths.set(id, depth)
    return depth
  }

  for (const step of steps) depthOf(step.id, new Set())
  return depths
}

function buildDeclaredStepsGraph(
  steps: WrapperManifestStep[],
  stepStates: Record<string, WrapperStepState>
): WrapperFlowGraph {
  const depths = computeStepDepths(steps)
  const countByDepth = new Map<number, number>()

  const nodes: WrapperFlowNode[] = steps.map((step) => {
    const depth = depths.get(step.id) ?? 0
    const rowIndex = countByDepth.get(depth) ?? 0
    countByDepth.set(depth, rowIndex + 1)

    return {
      id: step.id,
      position: { x: depth * COLUMN_WIDTH, y: rowIndex * ROW_HEIGHT },
      data: { label: step.label, kind: 'step', state: stepStates[step.id] ?? 'pending' },
      type: 'default'
    }
  })

  const edges: Edge[] = steps.flatMap((step) =>
    step.dependsOn.map((dependencyId) => ({
      id: `${dependencyId}->${step.id}`,
      source: dependencyId,
      target: step.id
    }))
  )

  return { nodes, edges }
}

/** No `steps` declared — never show a blank panel, fall back to a trivial 3-node graph. */
function buildFallbackGraph(source: WrapperFlowSource): WrapperFlowGraph {
  const nodes: WrapperFlowNode[] = [
    {
      id: 'inputs',
      position: { x: 0, y: 0 },
      data: { label: wrapperCopy.inputs, kind: 'io' },
      type: 'input'
    },
    {
      id: 'wrapper',
      position: { x: COLUMN_WIDTH, y: 0 },
      data: { label: source.name, kind: 'step', state: 'pending' },
      type: 'default'
    },
    {
      id: 'outputs',
      position: { x: COLUMN_WIDTH * 2, y: 0 },
      data: { label: wrapperCopy.outputs, kind: 'io' },
      type: 'output'
    }
  ]
  const edges: Edge[] = [
    { id: 'inputs->wrapper', source: 'inputs', target: 'wrapper' },
    { id: 'wrapper->outputs', source: 'wrapper', target: 'outputs' }
  ]
  return { nodes, edges }
}

export function buildWrapperFlowGraph(
  source: WrapperFlowSource,
  stepStates: Record<string, WrapperStepState> = {}
): WrapperFlowGraph {
  if (source.steps && source.steps.length > 0) {
    return buildDeclaredStepsGraph(source.steps, stepStates)
  }
  return buildFallbackGraph(source)
}

export interface WrapperFlowIoItem {
  label: string
  paramKey?: string
  paramType?: string
  required?: boolean
  primary?: boolean
}

export interface WrapperParamsFlowSource {
  name: string
  inputLabels: string[]
  outputLabels: string[]
  inputItems?: WrapperFlowIoItem[]
  outputItems?: WrapperFlowIoItem[]
}

const IO_COLUMN_GAP = 72
const IO_ROW_HEIGHT = 74

function estimateIoNodeWidth(item: WrapperFlowIoItem): number {
  const labelWidth = item.label.length * 8.4
  const typeWidth = item.paramType ? item.paramType.length * 7.2 + 22 : 0
  const dotWidth = item.required ? 14 : 0
  return Math.max(128, Math.ceil(labelWidth + typeWidth + dotWidth + 36))
}

function estimateCenterNodeWidth(label: string): number {
  return Math.max(140, Math.ceil(label.length * 8.4 + 40))
}

/**
 * One node per named input/output, wired through a single wrapper node —
 * for a composition manifest's own declared `params`/`outputs` (already the
 * wrapper's real, user-facing contract), not Nextflow's internal process
 * signature. Deliberately not the same source as the real Nextflow DAG
 * (`parseWrapperNextflowDag`): a module's actual Nextflow process can take
 * extra channels the wrapper hardcodes off (e.g. fastp's `discard_trimmed_pass`/
 * `save_trimmed_fail`/`save_merged` toggles) — drawing those as if they were
 * real inputs is *accurate to the process signature* but wrong for showing
 * someone what THIS WRAPPER actually takes.
 */
export function buildWrapperParamsFlowGraph(source: WrapperParamsFlowSource): WrapperFlowGraph {
  const inputs: WrapperFlowIoItem[] =
    source.inputItems && source.inputItems.length > 0
      ? source.inputItems
      : source.inputLabels.length > 0
        ? source.inputLabels.map((label) => ({ label, paramKey: `input:${label}` }))
        : [{ label: wrapperCopy.inputs }]
  const outputs: WrapperFlowIoItem[] =
    source.outputItems && source.outputItems.length > 0
      ? source.outputItems
      : source.outputLabels.length > 0
        ? source.outputLabels.map((label) => ({ label, paramKey: `output:${label}` }))
        : [{ label: wrapperCopy.outputs }]

  const nodes: WrapperFlowNode[] = []
  const edges: Edge[] = []

  const maxInputWidth = Math.max(...inputs.map(estimateIoNodeWidth))
  const wrapperWidth = estimateCenterNodeWidth(source.name)
  const wrapperX = maxInputWidth + IO_COLUMN_GAP
  const outputX = wrapperX + wrapperWidth + IO_COLUMN_GAP

  const maxCount = Math.max(inputs.length, outputs.length)
  const wrapperY = ((maxCount - 1) * IO_ROW_HEIGHT) / 2
  const inputOffsetY = ((maxCount - inputs.length) * IO_ROW_HEIGHT) / 2
  const outputOffsetY = ((maxCount - outputs.length) * IO_ROW_HEIGHT) / 2

  inputs.forEach((item, index) => {
    const id = `in-${index}`
    nodes.push({
      id,
      position: { x: 0, y: inputOffsetY + index * IO_ROW_HEIGHT },
      data: {
        label: item.label,
        kind: 'io',
        ...(item.paramKey ? { paramKey: item.paramKey } : {}),
        ...(item.paramType ? { paramType: item.paramType } : {}),
        ...(item.required ? { required: true } : {})
      },
      type: 'input'
    })
    edges.push({ id: `${id}->wrapper`, source: id, target: 'wrapper' })
  })

  nodes.push({
    id: 'wrapper',
    position: { x: wrapperX, y: wrapperY },
    data: { label: source.name, kind: 'step', state: 'pending' },
    type: 'default'
  })

  outputs.forEach((item, index) => {
    const id = `out-${index}`
    nodes.push({
      id,
      position: { x: outputX, y: outputOffsetY + index * IO_ROW_HEIGHT },
      data: {
        label: item.label,
        kind: 'io',
        ...(item.paramKey ? { paramKey: item.paramKey } : {}),
        ...(item.paramType ? { paramType: item.paramType } : {}),
        ...(item.primary ? { primary: true } : {})
      },
      type: 'output'
    })
    edges.push({ id: `wrapper->${id}`, source: 'wrapper', target: id })
  })

  return { nodes, edges }
}

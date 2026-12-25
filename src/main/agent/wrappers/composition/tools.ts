import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { PhiTool, PhiToolResult } from '../../engine/types'

import {
  findWrapperCompositionEntry,
  listWrapperCompositionCatalog,
  wrapperRunDefaults,
  type WrapperCompositionDiscoveryOptions
} from './discovery'
import { WRAPPER_EXECUTION_PROFILES } from './executor'
import { formatJobList, formatJobStatus } from './job-format'
import type { WrapperJobStartInput } from './job-host-client'
import {
  TERMINAL_RUN_STATES,
  type StartJobResult,
  type WrapperCatalogClient,
  type WrapperJobClient
} from './job-types'
import { rankWrapperEntries } from './search'
import { parseWrapperWorkflow } from './workflow-identity'
import {
  isContainerOrEnvironmentFailureLog,
  wrapperRequiresContainerRuntime
} from '../remote-runtime-guidance'

import { errorMessage } from '../../../../shared/errorCodes'
import { isRecord } from '../../../../shared/guards'
export const WRAPPER_COMPOSITION_TOOL_NAMES = [
  'wrapper_search',
  'wrapper_inspect',
  'wrapper_run',
  'wrapper_status',
  'wrapper_wait',
  'wrapper_cancel'
] as const

const ENVIRONMENT_ERROR_PATTERN =
  /\b(docker|singularity|apptainer|conda|mamba|micromamba|nextflow|java|runtime|drifted|not found|unavailable)\b|未找到|不可用|运行环境/i

const USER_DECLINED_PATTERN = /\b(declined|cancelled|canceled|aborted)\b|取消/i

export function withAgentEnvironmentRecoveryGuidance(
  error: string,
  context: { profile?: string; target?: string; requiresContainer?: boolean } = {}
): string {
  if (
    !ENVIRONMENT_ERROR_PATTERN.test(error) ||
    USER_DECLINED_PATTERN.test(error) ||
    error.includes('[Agent action required]') ||
    error.includes('[Agent recovery guidance]') ||
    /cannot run with profile "conda"/i.test(error)
  ) {
    return error
  }
  const requiresContainer =
    Boolean(context.requiresContainer) ||
    /requires a container runtime|requires Docker\/Singularity/i.test(error)
  const guidance =
    context.profile !== 'conda' && /\b(singularity|apptainer|docker)\b/i.test(error)
      ? requiresContainer
        ? 'This Wrapper requires a container runtime and cannot run under `conda`. Inspect available container modules/binaries on the host (e.g. `module avail`, `which apptainer singularity docker`), try the alternate container profile (`docker` or `singularity`), or ask the user to configure a container runtime.'
        : 'Try inspecting available container modules/binaries on the host (e.g. `module avail`, `which apptainer singularity docker`), or retry `wrapper_run` with `profile: "conda"` so Phi can use or automatically install managed `micromamba`.'
      : 'Do not stop and pass this raw environment error straight to the user if you can resolve it: inspect available modules/installations on the host (`module avail`, existing conda/mamba/micromamba/nextflow paths) or use Phi built-in environment tools to repair/install the missing runtime before asking the user.'
  return `${error}\n\n[Agent recovery guidance] ${guidance}`
}

/**
 * The generic, progressively-loaded `wrapper_*` tools described in
 * resources/skills/create-wrapper/references/guide.md section 4 — search,
 * inspect, then run. Supersedes the older one-tool-per-bundled-wrapper
 * model in `../tools.ts` (`buildDefaultWrapperCustomTools`), which this
 * in-process worker no longer wires in, to avoid two `wrapper_*`
 * tool sets registering the same names.
 *
 * `wrapper_run` executes directly (no separate plan/submit step) — the
 * plan-card chat UI from Milestone P1.5 was built for the older package
 * manifest and hasn't been ported to this layout yet.
 */

export function buildWrapperCompositionSearchTool(
  discovery: WrapperCompositionDiscoveryOptions = {},
  catalog?: WrapperCatalogClient
): PhiTool {
  return {
    name: WRAPPER_COMPOSITION_TOOL_NAMES[0],
    loadMode: 'essential',
    label: 'Search Wrappers',
    description:
      'Search available Nextflow module/subworkflow wrappers by keyword. Returns id, name, and summary. Use before wrapper_inspect.',
    site: 'host',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Keywords to match against id, name, or summary, e.g. "rna seq alignment". Every word must match; if none does, the best partial matches are returned. Omit to list everything installed.'
        }
      }
    },
    approval: 'read',
    async execute(_toolCallId, params) {
      const query = isRecord(params) && typeof params.query === 'string' ? params.query : ''
      return catalog ? catalog.search(query) : searchWrapperCompositionCatalog(query, discovery)
    }
  }
}

export function searchWrapperCompositionCatalog(
  query: string,
  discovery: WrapperCompositionDiscoveryOptions = {}
): PhiToolResult {
  const outcome = rankWrapperEntries(listWrapperCompositionCatalog(discovery), query)
  const results = outcome.entries.map((entry) => ({
    id: entry.manifest.id,
    name: entry.manifest.name,
    summary: entry.manifest.summary
  }))
  if (results.length === 0) {
    return {
      content: [{ type: 'text', text: 'No matching wrappers found.' }],
      details: { kind: 'wrapper_search_results', results }
    }
  }

  const content: Array<{ type: 'text'; text: string }> = [
    { type: 'text', text: JSON.stringify(results) }
  ]
  if (!outcome.matchedAll) {
    content.push({
      type: 'text',
      text: `Partial matches only: no wrapper matched every word. Nothing matched: ${outcome.unmatchedWords.join(', ') || '(each word matched some wrapper, none matched all)'}.`
    })
  }
  return { content, details: { kind: 'wrapper_search_results', results } }
}

export function buildWrapperCompositionInspectTool(
  discovery: WrapperCompositionDiscoveryOptions = {},
  catalog?: WrapperCatalogClient
): PhiTool {
  return {
    name: WRAPPER_COMPOSITION_TOOL_NAMES[1],
    loadMode: 'essential',
    label: 'Inspect Wrapper',
    description:
      'Get the params/outputs contract, default run parameters, and optional structured USAGE.md guide (modes, built-in flags, common pitfalls) for one wrapper by id (from wrapper_search), so you know what to override before calling wrapper_run.',
    site: 'host',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Wrapper id, e.g. "nf-core/modules/fastqc".' }
      }
    },
    approval: 'read',
    async execute(_toolCallId, params) {
      const id = isRecord(params) && typeof params.id === 'string' ? params.id : undefined
      if (!id) {
        return {
          content: [{ type: 'text', text: 'Missing required parameter: id' }],
          isError: true
        }
      }
      return catalog ? catalog.inspect(id) : inspectWrapperCompositionCatalog(id, discovery)
    }
  }
}

export function inspectWrapperCompositionCatalog(
  id: string,
  discovery: WrapperCompositionDiscoveryOptions = {}
): PhiToolResult {
  const entry = findWrapperCompositionEntry(id, discovery)
  if (!entry) {
    return { content: [{ type: 'text', text: `Wrapper not found: ${id}` }], isError: true }
  }
  const defaultParams = wrapperRunDefaults(entry)
  const usagePath = join(entry.wrapperDir, 'USAGE.md')
  let usage: string | undefined
  if (existsSync(usagePath)) {
    try {
      usage = readFileSync(usagePath, 'utf8').trim() || undefined
    } catch {
      usage = undefined
    }
  }
  const payload = usage
    ? { ...entry.manifest, defaultParams, usage }
    : { ...entry.manifest, defaultParams }

  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: {
      kind: 'wrapper_manifest',
      manifest: entry.manifest,
      defaultParams,
      ...(usage ? { usage } : {})
    }
  }
}

const DEFAULT_WAIT_SECONDS = 120
const MAX_WAIT_SECONDS = 600
const MAX_WRAPPER_REQUEST_ID_LENGTH = 512

function deriveWrapperStartRequestId(toolCallId: string): string {
  const trimmed = typeof toolCallId === 'string' ? toolCallId.trim() : ''
  return trimmed ? trimmed.slice(0, MAX_WRAPPER_REQUEST_ID_LENGTH) : randomUUID()
}

function textResult(text: string): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text }] }
}

function errorResult(text: string): {
  content: Array<{ type: 'text'; text: string }>
  isError: true
} {
  return { ...textResult(text), isError: true }
}

function runIdParam(params: unknown): string | undefined {
  return isRecord(params) && typeof params.run_id === 'string' && params.run_id.trim()
    ? params.run_id.trim()
    : undefined
}

const MAX_NON_ENV_PARAM_RETRIES = 2

interface ObservedWrapperFailure {
  runId: string
  profile?: string
  paramsFingerprint?: string
  environmentFailure: boolean
  hasFullStatus: boolean
}

interface WrapperDelegationGuardState {
  runIdToWrapperId: Map<string, string>
  runIdToProfile: Map<string, string>
  runIdToParamsFingerprint: Map<string, string>
  runIdsByWrapperId: Map<string, string[]>
  terminalFullStatusRunIds: Set<string>
  failuresByWrapperId: Map<string, ObservedWrapperFailure[]>
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
}

function wrapperParamsFingerprint(input: {
  target?: 'local' | 'remote'
  params: Record<string, unknown>
  resources?: unknown
}): string {
  return canonicalJson({
    target: input.target ?? null,
    params: input.params,
    resources: input.resources ?? null
  })
}

function createWrapperDelegationGuardState(): WrapperDelegationGuardState {
  return {
    runIdToWrapperId: new Map(),
    runIdToProfile: new Map(),
    runIdToParamsFingerprint: new Map(),
    runIdsByWrapperId: new Map(),
    terminalFullStatusRunIds: new Set(),
    failuresByWrapperId: new Map()
  }
}

function upsertObservedFailure(
  list: ObservedWrapperFailure[],
  entry: ObservedWrapperFailure
): void {
  const existingIndex = list.findIndex((item) => item.runId === entry.runId)
  if (existingIndex < 0) {
    list.push(entry)
    return
  }
  if (entry.hasFullStatus || !list[existingIndex].hasFullStatus) {
    list[existingIndex] = entry
  }
}

function recordObservedWrapperFailure(
  guardState: WrapperDelegationGuardState | undefined,
  runId: string,
  status: { state: string; wrapperId?: string; profile?: string; logTail?: string }
): void {
  if (!guardState || !guardState.runIdToWrapperId.has(runId)) return
  const hasFullStatus = typeof status.logTail === 'string'
  if (hasFullStatus && TERMINAL_RUN_STATES.includes(status.state as never)) {
    guardState.terminalFullStatusRunIds.add(runId)
  }
  if (status.state !== 'failed') return
  const wrapperId = status.wrapperId?.trim() || guardState.runIdToWrapperId.get(runId)
  if (!wrapperId) return
  const profile = status.profile?.trim() || guardState.runIdToProfile.get(runId)
  const paramsFingerprint = guardState.runIdToParamsFingerprint.get(runId)
  const environmentFailure = hasFullStatus && isContainerOrEnvironmentFailureLog(status.logTail!)
  const list = guardState.failuresByWrapperId.get(wrapperId) ?? []
  upsertObservedFailure(list, {
    runId,
    ...(profile ? { profile } : {}),
    ...(paramsFingerprint ? { paramsFingerprint } : {}),
    environmentFailure,
    hasFullStatus
  })
  guardState.failuresByWrapperId.set(wrapperId, list)
}

async function refreshTrackedWrapperRuns(
  guardState: WrapperDelegationGuardState | undefined,
  jobs: WrapperJobClient,
  wrapperId: string
): Promise<void> {
  if (!guardState || typeof jobs.status !== 'function') return
  const trackedRunIds = guardState.runIdsByWrapperId.get(wrapperId)
  if (!trackedRunIds || trackedRunIds.length === 0) return
  for (const runId of trackedRunIds) {
    if (guardState.terminalFullStatusRunIds.has(runId)) continue
    const status = await jobs.status(runId)
    if (status) recordObservedWrapperFailure(guardState, runId, status)
  }
}

type WrapperRetryBlockReason = 'same_profile' | 'same_params' | 'retry_limit'

function findBlockingWrapperFailure(
  guardState: WrapperDelegationGuardState | undefined,
  wrapperId: string,
  requestedProfile: string | undefined,
  currentParamsFingerprint: string
):
  | { failure: ObservedWrapperFailure; reason: WrapperRetryBlockReason; attempts: number }
  | undefined {
  const failures = guardState?.failuresByWrapperId.get(wrapperId)
  if (!failures || failures.length === 0) return undefined

  const envFailures = failures.filter((failure) => failure.environmentFailure)
  const nonEnvFailures = failures.filter((failure) => !failure.environmentFailure)

  if (envFailures.length > 0) {
    if (!requestedProfile) {
      return {
        failure: envFailures[envFailures.length - 1],
        reason: 'same_profile',
        attempts: envFailures.length
      }
    }
    const sameProfileFailure = envFailures.find((failure) => failure.profile === requestedProfile)
    if (sameProfileFailure) {
      return {
        failure: sameProfileFailure,
        reason: 'same_profile',
        attempts: envFailures.length
      }
    }
  }

  if (nonEnvFailures.length > 0) {
    if (nonEnvFailures.length > MAX_NON_ENV_PARAM_RETRIES) {
      return {
        failure: nonEnvFailures[nonEnvFailures.length - 1],
        reason: 'retry_limit',
        attempts: nonEnvFailures.length
      }
    }
    const sameParamsFailure = nonEnvFailures.find(
      (failure) =>
        (!requestedProfile || !failure.profile || failure.profile === requestedProfile) &&
        (!failure.paramsFingerprint || failure.paramsFingerprint === currentParamsFingerprint)
    )
    if (sameParamsFailure) {
      return {
        failure: sameParamsFailure,
        reason: 'same_params',
        attempts: nonEnvFailures.length
      }
    }
  }

  return undefined
}

function formatWrapperRetryBlockMessage(
  id: string,
  block: { failure: ObservedWrapperFailure; reason: WrapperRetryBlockReason; attempts: number }
): string {
  if (block.reason === 'same_profile') {
    return `Wrapper ${id} already failed in this delegation (${block.failure.runId}) on profile "${block.failure.profile ?? 'default'}". Switch to a different available profile (e.g. "conda" or "docker") or stop and report the observed cause to the main agent as failed/blocked instead of retrying automatically.`
  }
  if (block.reason === 'same_params') {
    return `Wrapper ${id} already failed in this delegation (${block.failure.runId}) with the same parameters. Modify the failing params/args/resources based on the observed error, or stop and report the observed cause to the main agent as failed/blocked instead of retrying automatically.`
  }
  return `Wrapper ${id} already failed in this delegation (${block.failure.runId}) after ${block.attempts} attempts. Stop and report the observed cause to the main agent as failed/blocked instead of retrying automatically.`
}

export interface WrapperTargetEgressCheckInput {
  readonly wrapperId: string
  readonly target?: 'local' | 'remote'
  readonly params: Readonly<Record<string, unknown>>
  readonly signal?: AbortSignal
}

/** Starts a run in the background and returns at once with its run id. */
export function buildWrapperCompositionRunTool(
  jobs: WrapperJobClient,
  guardState?: WrapperDelegationGuardState,
  options?: {
    discovery?: WrapperCompositionDiscoveryOptions
    verifyTargetEgress?: (
      input: WrapperTargetEgressCheckInput
    ) => { allowed: boolean; reason?: string } | Promise<{ allowed: boolean; reason?: string }>
  }
): PhiTool {
  return {
    name: WRAPPER_COMPOSITION_TOOL_NAMES[2],
    loadMode: 'essential',
    label: 'Run Wrapper',
    description:
      'Start one wrapper by id in the BACKGROUND, merging the given parameter overrides into its default params.json, and return immediately with a run id. It launches a real Nextflow run that keeps going by itself; follow it with wrapper_status, block on it with wrapper_wait, stop it with wrapper_cancel. When several wrappers form one user workflow, pass the same workflow.id and workflow.name on each call, with a distinct workflow.step; reuse the id across follow-up turns for this execution and choose a new id for another execution. In an SSH project the target defaults to that project server and explicit "local" is rejected; in a local project the target defaults to local, and "remote" uses its saved server. For a remote run every kind:input path MUST be a path on the server (Phi checks it exists there; local paths do not work), outputs stay on the server, and it survives Phi being closed. Choose `profile` based on what the user has available or prefers: docker (default locally) or singularity (default on the server) for container runtimes, or conda (using conda, mamba, or micromamba) to build/reuse an environment from the module\'s environment.yml instead. Local Nextflow runs are unavailable on Windows without a configured host Nextflow; use a remote server there.',
    site: 'host',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Wrapper id, e.g. "nf-core/modules/fastqc".' },
        params: {
          type: 'object',
          description:
            'Parameter overrides merged into defaults. An input may be a server path string or {"source":"remote","path":"/server/file"}; use {"source":"local","path":"/local/file"} only when this local project has a saved local-root→server-root mapping. Phi maps paths but does not upload data. Output and option values keep their ordinary types.'
        },
        target: {
          type: 'string',
          enum: ['local', 'remote'],
          description:
            'Omit to use the project location: SSH projects run on their bound server; local projects run locally. "local" is rejected in an SSH project. "remote" uses the project server or saved remote connection.'
        },
        profile: {
          type: 'string',
          enum: [...WRAPPER_EXECUTION_PROFILES],
          description:
            'Execution profile. Omit it to use the default: docker for local runs, or on a remote server the configured runtime else the highest-priority auto-probed available runtime (singularity -> docker -> conda). Docker and Singularity use containers. Conda builds or reuses an environment (supporting conda, mamba, or micromamba).'
        },
        continue_when_done: {
          type: 'boolean',
          description:
            'Default true: when the run ends, Phi wakes the main agent with the outcome so it can continue with the results. Set false only when the task says nothing should happen afterwards.'
        },
        workflow: {
          type: 'object',
          description:
            'Optional shared identity for several Wrapper runs in one pipeline, e.g. RNA-seq. Use the same short id and name for every step in this execution; do not reuse the id for a later rerun.',
          required: ['id', 'name'],
          properties: {
            id: {
              type: 'string',
              description: 'App-wide unique execution id, e.g. rnaseq_20261023_a8f2.'
            },
            name: { type: 'string', description: 'Pipeline title, e.g. RNA-seq.' },
            step: { type: 'string', description: 'This run’s step, e.g. alignment.' },
            totalSteps: {
              type: 'integer',
              minimum: 1,
              maximum: 100,
              description:
                'Planned Wrapper run count; enables one completion notice for the workflow.'
            }
          }
        },
        resources: {
          type: 'object',
          description:
            'Compute resources for every process of this run, replacing the wrapper defaults, which are sized for tiny test data (often 2-4 CPUs, 4-6 GB, 1 h). Set them for real data, e.g. a mammalian genome: STAR index build or alignment needs about {"cpus": 8, "memory": "40 GB", "time": "8h"}; BWA/HISAT2 alignment {"cpus": 8, "memory": "16 GB", "time": "6h"}. Keep within what the target machine or cluster node has.',
          properties: {
            cpus: { type: 'integer', minimum: 1, description: 'CPUs per process.' },
            memory: {
              type: 'string',
              description: 'Memory per process with a unit, e.g. "40 GB".'
            },
            time: { type: 'string', description: 'Time limit per process, e.g. "4h" or "1d 6h".' }
          }
        }
      }
    },
    approval: 'write',
    async execute(toolCallId, params, _onUpdate, _ctx, signal) {
      const rawId = isRecord(params) && typeof params.id === 'string' ? params.id.trim() : undefined
      const id = rawId || undefined
      if (!id) return errorResult('Missing required parameter: id')
      const profile =
        isRecord(params) && typeof params.profile === 'string'
          ? params.profile.trim() || undefined
          : undefined
      const overrides = isRecord(params) && isRecord(params.params) ? params.params : {}
      const rawTarget = isRecord(params) ? params.target : undefined
      if (rawTarget !== undefined && rawTarget !== 'remote' && rawTarget !== 'local') {
        return errorResult(
          `Invalid wrapper target: ${JSON.stringify(rawTarget)}. Expected "local" or "remote".`
        )
      }
      const target: 'local' | 'remote' | undefined = rawTarget
      const resources = isRecord(params) ? params.resources : undefined
      const paramsFingerprint = wrapperParamsFingerprint({ target, params: overrides, resources })
      await refreshTrackedWrapperRuns(guardState, jobs, id)
      const blockingFailure = findBlockingWrapperFailure(guardState, id, profile, paramsFingerprint)
      if (blockingFailure) {
        return errorResult(formatWrapperRetryBlockMessage(id, blockingFailure))
      }

      if (options?.verifyTargetEgress) {
        try {
          const egressVerdict = await options.verifyTargetEgress({
            wrapperId: id,
            target,
            params: overrides,
            signal
          })
          if (!egressVerdict.allowed) {
            return errorResult(
              egressVerdict.reason ??
                `Wrapper ${id} blocked: target host identity, data egress, or credential scope changed and requires re-authorization (§2.3).`
            )
          }
        } catch (error) {
          return errorResult(
            `Target/egress verification failed for wrapper ${id}: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }

      const continueWhenDone =
        isRecord(params) && params.continue_when_done === false ? false : undefined
      const workflow = isRecord(params) ? params.workflow : undefined
      const parsedWorkflow = workflow === undefined ? undefined : parseWrapperWorkflow(workflow)
      if (workflow !== undefined && !parsedWorkflow)
        return errorResult('Invalid workflow identity: provide a short id and name')
      const startInput: WrapperJobStartInput = {
        id,
        overrides,
        requestId: deriveWrapperStartRequestId(toolCallId),
        ...(profile ? { profile } : {}),
        ...(target ? { target } : {}),
        ...(continueWhenDone === false ? { continueWhenDone } : {}),
        ...(resources !== undefined ? { resources } : {}),
        ...(parsedWorkflow ? { workflow: parsedWorkflow } : {})
      }
      let started: StartJobResult
      try {
        started = await jobs.start(startInput, signal ? { signal } : undefined)
      } catch (error) {
        return errorResult(`Failed to start wrapper run (${id}): ${errorMessage(error)}`)
      }
      if (!started.ok) {
        const entry = options?.discovery
          ? findWrapperCompositionEntry(id, options.discovery)
          : undefined
        const requiresContainer = wrapperRequiresContainerRuntime(entry?.manifest.summary)
        return errorResult(
          withAgentEnvironmentRecoveryGuidance(started.error, {
            profile,
            target,
            ...(requiresContainer ? { requiresContainer: true } : {})
          })
        )
      }
      const { runId, outDir, remote } = started.status
      guardState?.runIdToWrapperId.set(runId, id)
      const resolvedProfile = started.status.profile?.trim() || profile
      if (resolvedProfile) guardState?.runIdToProfile.set(runId, resolvedProfile)
      guardState?.runIdToParamsFingerprint.set(runId, paramsFingerprint)
      if (guardState) {
        const tracked = guardState.runIdsByWrapperId.get(id) ?? []
        if (!tracked.includes(runId)) tracked.push(runId)
        guardState.runIdsByWrapperId.set(id, tracked)
      }
      if (TERMINAL_RUN_STATES.includes(started.status.state)) {
        recordObservedWrapperFailure(guardState, runId, started.status)
        const entry = options?.discovery
          ? findWrapperCompositionEntry(id, options.discovery)
          : undefined
        return {
          ...textResult(
            formatJobStatus(started.status, {
              requiresContainer: wrapperRequiresContainerRuntime(entry?.manifest.summary)
            })
          ),
          details: { kind: 'wrapper_run_started', id, runId, outDir, state: started.status.state }
        }
      }
      const where = remote ? ` on ${remote.host}` : ''
      return {
        content: [
          {
            type: 'text',
            text: `Started wrapper run ${runId} (${id}, profile ${started.status.profile}${where}) in the background. ${started.status.targetReason ? `${started.status.targetReason} ` : ''}Output directory${remote ? ` (on ${remote.host})` : ''}: ${outDir}. ${
              continueWhenDone === false
                ? 'The conversation will NOT be woken when it ends.'
                : 'When it ends Phi wakes the main agent with the outcome, so you do not need to wait for it.'
            } You can check it with wrapper_status, wait for it with wrapper_wait (only if the task needs the result now), or stop it with wrapper_cancel.`
          }
        ],
        details: { kind: 'wrapper_run_started', id, runId, outDir }
      }
    }
  }
}

/** One run in detail, or the list of recent runs when no run id is given. */
export function buildWrapperCompositionStatusTool(
  jobs: WrapperJobClient,
  guardState?: WrapperDelegationGuardState,
  discovery?: WrapperCompositionDiscoveryOptions
): PhiTool {
  return {
    name: WRAPPER_COMPOSITION_TOOL_NAMES[3],
    loadMode: 'essential',
    label: 'Wrapper Run Status',
    description:
      'Report on a wrapper run started with wrapper_run: its state (running, completed, failed, cancelled, lost), progress, output locations, and the tail of its Nextflow log. Without run_id, lists the most recent runs so you can find one.',
    site: 'host',
    parameters: {
      type: 'object',
      properties: {
        run_id: {
          type: 'string',
          description: 'Run id returned by wrapper_run, e.g. "wrun_…". Omit to list recent runs.'
        }
      }
    },
    approval: 'read',
    async execute(_toolCallId, params) {
      const runId = runIdParam(params)
      if (!runId) {
        const recent = await jobs.list(10)
        if (guardState) {
          for (const item of recent) {
            if (guardState.runIdToWrapperId.has(item.runId)) {
              recordObservedWrapperFailure(guardState, item.runId, item)
            }
          }
        }
        return textResult(formatJobList(recent))
      }
      const status = await jobs.status(runId)
      if (!status) return errorResult(`Run not found: ${runId}`)
      recordObservedWrapperFailure(guardState, runId, status)
      const entry =
        discovery && status.wrapperId
          ? findWrapperCompositionEntry(status.wrapperId, discovery)
          : undefined
      return {
        ...textResult(
          formatJobStatus(status, {
            requiresContainer: wrapperRequiresContainerRuntime(entry?.manifest.summary)
          })
        ),
        details: { kind: 'wrapper_run_status', runId, state: status.state }
      }
    }
  }
}

/** Blocks (up to a limit) until a run ends. Aborting the call stops the wait, never the run. */
export function buildWrapperCompositionWaitTool(
  jobs: WrapperJobClient,
  guardState?: WrapperDelegationGuardState,
  discovery?: WrapperCompositionDiscoveryOptions
): PhiTool {
  return {
    name: WRAPPER_COMPOSITION_TOOL_NAMES[4],
    loadMode: 'essential',
    label: 'Wait For Wrapper Run',
    description: `Block until a wrapper run ends or up to timeout_seconds (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}), then report its status. If the run is still going when the time is up you get its current status and can call this again. Use it only when the task needs the run's results before the next step; otherwise start the run and finish.`,
    site: 'host',
    parameters: {
      type: 'object',
      required: ['run_id'],
      properties: {
        run_id: { type: 'string', description: 'Run id returned by wrapper_run.' },
        timeout_seconds: {
          type: 'number',
          description: `How long to wait, in seconds (1–${MAX_WAIT_SECONDS}). Default ${DEFAULT_WAIT_SECONDS}.`
        }
      }
    },
    approval: 'read',
    async execute(_toolCallId, params, _onUpdate, _ctx, signal) {
      const runId = runIdParam(params)
      if (!runId) return errorResult('Missing required parameter: run_id')
      const requested =
        isRecord(params) && typeof params.timeout_seconds === 'number'
          ? params.timeout_seconds
          : DEFAULT_WAIT_SECONDS
      const seconds = Math.min(Math.max(1, Math.round(requested)), MAX_WAIT_SECONDS)

      const aborted = new Promise<'aborted'>((resolve) => {
        if (signal?.aborted) resolve('aborted')
        else signal?.addEventListener('abort', () => resolve('aborted'), { once: true })
      })
      const outcome = await Promise.race([jobs.wait(runId, seconds * 1000), aborted])
      const status = outcome === 'aborted' ? await jobs.status(runId) : outcome
      if (!status) return errorResult(`Run not found: ${runId}`)
      recordObservedWrapperFailure(guardState, runId, status)

      const stillRunning = status.state === 'running' || status.state === 'cancelling'
      const prefix = stillRunning
        ? `Still running${outcome === 'aborted' ? ' (stopped waiting)' : ` after ${seconds}s`}.\n`
        : ''
      const entry =
        discovery && status.wrapperId
          ? findWrapperCompositionEntry(status.wrapperId, discovery)
          : undefined
      return {
        ...textResult(
          `${prefix}${formatJobStatus(status, {
            requiresContainer: wrapperRequiresContainerRuntime(entry?.manifest.summary)
          })}`
        ),
        details: { kind: 'wrapper_run_status', runId, state: status.state }
      }
    }
  }
}

export function buildWrapperCompositionCancelTool(jobs: WrapperJobClient): PhiTool {
  return {
    name: WRAPPER_COMPOSITION_TOOL_NAMES[5],
    loadMode: 'essential',
    label: 'Cancel Wrapper Run',
    description:
      'Stop a running wrapper run: Nextflow and everything it spawned are terminated and the run is recorded as cancelled. Only cancel when the user asked for it or the run is clearly wrong.',
    site: 'host',
    parameters: {
      type: 'object',
      required: ['run_id'],
      properties: { run_id: { type: 'string', description: 'Run id returned by wrapper_run.' } }
    },
    approval: 'write',
    async execute(_toolCallId, params) {
      const runId = runIdParam(params)
      if (!runId) return errorResult('Missing required parameter: run_id')
      const result = await jobs.cancel(runId)
      if (!result.ok) return errorResult(result.error)
      return {
        ...textResult(
          `Cancelling run ${runId}: Nextflow is being stopped. Use wrapper_wait to confirm it has ended.`
        ),
        details: { kind: 'wrapper_run_cancelled', runId }
      }
    }
  }
}

export function buildWrapperCompositionTools(
  jobs: WrapperJobClient,
  discovery: WrapperCompositionDiscoveryOptions = {},
  options?: {
    verifyTargetEgress?: (
      input: WrapperTargetEgressCheckInput
    ) => { allowed: boolean; reason?: string } | Promise<{ allowed: boolean; reason?: string }>
  }
): PhiTool[] {
  const catalog = isWrapperCatalogClient(jobs) ? jobs : undefined
  const guardState = createWrapperDelegationGuardState()
  return [
    buildWrapperCompositionSearchTool(discovery, catalog),
    buildWrapperCompositionInspectTool(discovery, catalog),
    buildWrapperCompositionRunTool(jobs, guardState, { ...options, discovery }),
    buildWrapperCompositionStatusTool(jobs, guardState, discovery),
    buildWrapperCompositionWaitTool(jobs, guardState, discovery),
    buildWrapperCompositionCancelTool(jobs)
  ]
}

function isWrapperCatalogClient(
  jobs: WrapperJobClient
): jobs is WrapperJobClient & WrapperCatalogClient {
  const candidate = jobs as Partial<WrapperCatalogClient>
  return typeof candidate.search === 'function' && typeof candidate.inspect === 'function'
}

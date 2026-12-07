import { errorMessage } from '../../../shared/errorCodes'
import { isRecord } from '../../../shared/guards'
import {
  RESOURCE_SHARING_MODES,
  type ResourceSharingMode
} from '../../../shared/sharedReferenceTypes'
import type { PhiHostRequestContext, PhiTool, PhiToolResult } from '../engine/types'

export const RESOURCE_HOST_METHODS = {
  search: 'resources.search',
  configure: 'resources.configure'
} as const

export const RESOURCE_SEARCH_TOOL_NAME = 'resource_search'
export const RESOURCE_STORE_CONFIGURE_TOOL_NAME = 'resource_store_configure'

type HostRequest = (
  method: string,
  params: unknown,
  context?: PhiHostRequestContext
) => Promise<unknown>

export interface ResourceToolOptions {
  runtimeSessionId: string
  agentRunId?: string
}

const SHARING_MODE_SET = new Set<string>(RESOURCE_SHARING_MODES)
const failure = (text: string): PhiToolResult => ({
  content: [{ type: 'text', text }],
  isError: true
})
const hostContext = (options: ResourceToolOptions, toolCallId: string): PhiHostRequestContext => ({
  originSessionId: options.runtimeSessionId,
  toolCallId,
  ...(options.agentRunId ? { agentRunId: options.agentRunId } : {})
})

function optionalTrimmedString(
  value: unknown,
  field: string
): { ok: true; value?: string } | { ok: false; error: string } {
  if (value === undefined) return { ok: true }
  if (typeof value !== 'string') return { ok: false, error: `${field} must be a string` }
  const trimmed = value.trim()
  return { ok: true, ...(trimmed ? { value: trimmed } : {}) }
}

async function runHostCall(
  request: HostRequest,
  method: string,
  payload: Record<string, unknown>,
  options: ResourceToolOptions,
  toolCallId: string
): Promise<PhiToolResult> {
  try {
    const result = await request(method, payload, hostContext(options, toolCallId))
    return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result }
  } catch (error) {
    return failure(errorMessage(error))
  }
}

export function buildResourceSearchTool(
  request: HostRequest,
  options: ResourceToolOptions
): PhiTool {
  return {
    name: RESOURCE_SEARCH_TOOL_NAME,
    label: 'Search Shared References',
    description:
      'Search existing shared reference genomes, annotations, and aligner/quantifier indexes (STAR, HISAT2, BWA, Salmon, etc.) on the current host (local or remote cluster) before downloading or rebuilding them, returning ready-to-use read-only paths.',
    site: 'host',
    loadMode: 'discoverable',
    approval: 'read',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: {
          type: 'string',
          description: 'Optional exact asset kind filter (e.g. "reference_genome", "star_index").'
        },
        query: {
          type: 'string',
          description: 'Optional keywords matched across assetId, kind, wrapper, labels, and path.'
        },
        refresh: {
          type: 'boolean',
          description: 'When true on a remote host, bypasses the 5-minute metadata cache.'
        }
      }
    },
    async execute(toolCallId, params, _update, _ctx, signal) {
      if (signal?.aborted) return failure('aborted')
      const input = isRecord(params) ? params : {}
      const kind = optionalTrimmedString(input.kind, 'kind')
      if (!kind.ok) return failure(kind.error)
      const query = optionalTrimmedString(input.query, 'query')
      if (!query.ok) return failure(query.error)
      if (input.refresh !== undefined && typeof input.refresh !== 'boolean') {
        return failure('refresh must be a boolean')
      }
      return runHostCall(
        request,
        RESOURCE_HOST_METHODS.search,
        {
          runtimeSessionId: options.runtimeSessionId,
          ...(kind.value ? { kind: kind.value } : {}),
          ...(query.value ? { query: query.value } : {}),
          ...(input.refresh !== undefined ? { refresh: input.refresh } : {})
        },
        options,
        toolCallId
      )
    }
  }
}

export function buildResourceStoreConfigureTool(
  request: HostRequest,
  options: ResourceToolOptions
): PhiTool {
  return {
    name: RESOURCE_STORE_CONFIGURE_TOOL_NAME,
    label: 'Configure Shared Reference Store',
    description:
      'Save the user-confirmed host shared reference store location and sharing mode ("user", "group", or "disabled") plus optional read-only reference roots. Only call AFTER asking the user to confirm via ask_user_question.',
    site: 'host',
    loadMode: 'discoverable',
    approval: 'write',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sharingMode'],
      properties: {
        sharingMode: {
          type: 'string',
          enum: [...RESOURCE_SHARING_MODES],
          description: 'Sharing policy: "user", "group", or "disabled".'
        },
        writableRoot: {
          type: 'string',
          description: 'Absolute path on the host for shared assets (required unless disabled).'
        },
        readOnlyRoots: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional pre-existing read-only reference roots (e.g. "/shared/igenomes").'
        }
      }
    },
    async execute(toolCallId, params, _update, _ctx, signal) {
      if (signal?.aborted) return failure('aborted')
      const input = isRecord(params) ? params : {}
      const sharingMode =
        typeof input.sharingMode === 'string' && SHARING_MODE_SET.has(input.sharingMode)
          ? (input.sharingMode as ResourceSharingMode)
          : undefined
      if (!sharingMode) {
        return failure(`sharingMode must be one of: ${RESOURCE_SHARING_MODES.join(', ')}`)
      }
      const writableRoot = optionalTrimmedString(input.writableRoot, 'writableRoot')
      if (!writableRoot.ok) return failure(writableRoot.error)
      if (sharingMode !== 'disabled' && !writableRoot.value) {
        return failure('writableRoot is required unless sharingMode is "disabled"')
      }
      if (
        input.readOnlyRoots !== undefined &&
        (!Array.isArray(input.readOnlyRoots) ||
          input.readOnlyRoots.some((item) => typeof item !== 'string' || !item.trim()))
      ) {
        return failure('readOnlyRoots must be an array of non-empty path strings')
      }
      return runHostCall(
        request,
        RESOURCE_HOST_METHODS.configure,
        {
          runtimeSessionId: options.runtimeSessionId,
          sharingMode,
          ...(writableRoot.value ? { writableRoot: writableRoot.value } : {}),
          ...(input.readOnlyRoots !== undefined
            ? { readOnlyRoots: (input.readOnlyRoots as string[]).map((item) => item.trim()) }
            : {})
        },
        options,
        toolCallId
      )
    }
  }
}

export function buildResourceTools(request: HostRequest, options: ResourceToolOptions): PhiTool[] {
  return [
    buildResourceSearchTool(request, options),
    buildResourceStoreConfigureTool(request, options)
  ]
}

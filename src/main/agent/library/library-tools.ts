import type { PhiTool, PhiToolContext } from '../engine/types'

import {
  auditLibrary,
  findPapers,
  listPapers,
  removePaper,
  savePaper,
  updatePaper
} from './library-store'
import type { LibraryListFilters, SavePaperInput, UpdatePaperInput } from './library-types'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'
export type LibraryToolAction = 'save' | 'update' | 'remove' | 'list' | 'find' | 'audit'
export const LIBRARY_TOOL_NAMES = Object.freeze([
  'lib_save',
  'lib_update',
  'lib_remove',
  'lib_list',
  'lib_find',
  'lib_audit'
] as const)

export interface LibraryToolStore {
  save(input: SavePaperInput): ReturnType<typeof savePaper> | Promise<ReturnType<typeof savePaper>>
  update(
    id: string,
    patch: UpdatePaperInput
  ): ReturnType<typeof updatePaper> | Promise<ReturnType<typeof updatePaper>>
  remove(id: string): ReturnType<typeof removePaper> | Promise<ReturnType<typeof removePaper>>
  list(
    filters: LibraryListFilters
  ): ReturnType<typeof listPapers> | Promise<ReturnType<typeof listPapers>>
  find(
    query: string,
    filters: LibraryListFilters
  ): ReturnType<typeof findPapers> | Promise<ReturnType<typeof findPapers>>
  audit(): ReturnType<typeof auditLibrary> | Promise<ReturnType<typeof auditLibrary>>
}
export type LibraryToolStoreFactory = (
  context: PhiToolContext,
  signal?: AbortSignal
) => LibraryToolStore
export type LibraryToolExecutionResult = { summary: string; details: Record<string, unknown> }
export type LibraryToolExecutor = (
  action: LibraryToolAction,
  params: Record<string, unknown>,
  context: PhiToolContext,
  signal?: AbortSignal
) => Promise<LibraryToolExecutionResult>

function recordValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function stringValue(value: unknown, name: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim()
  throw new Error(`Missing required parameter: ${name}`)
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function filtersFrom(params: Record<string, unknown>): LibraryListFilters {
  return {
    ...(typeof params.collectionId === 'string' ? { collectionId: params.collectionId } : {}),
    ...(typeof params.processingStage === 'string'
      ? { processingStage: params.processingStage as LibraryListFilters['processingStage'] }
      : {}),
    ...(typeof params.priorityTier === 'string'
      ? { priorityTier: params.priorityTier as LibraryListFilters['priorityTier'] }
      : {}),
    ...(stringArray(params.tags) ? { tags: stringArray(params.tags) } : {})
  }
}

function summarizePaperList(count: number): string {
  return count === 1 ? '找到 1 篇文献。' : `找到 ${count} 篇文献。`
}

function toolResult(
  text: string,
  details: Record<string, unknown>,
  isError = false
): {
  content: Array<{ type: 'text'; text: string }>
  details?: Record<string, unknown>
  isError?: true
} {
  return {
    content: [{ type: 'text', text }],
    details,
    ...(isError ? { isError: true as const } : {})
  }
}

export async function executeLibraryAction(
  action: LibraryToolAction,
  store: LibraryToolStore,
  params: Record<string, unknown>,
  signal?: AbortSignal
): Promise<LibraryToolExecutionResult> {
  signal?.throwIfAborted()
  let output: LibraryToolExecutionResult
  switch (action) {
    case 'save': {
      const result = await store.save(params as SavePaperInput)
      output = {
        summary:
          result.action === 'created'
            ? `已保存文献：${result.paper.title}`
            : `已更新已有文献：${result.paper.title}`,
        details: { kind: 'library_save_result', ...result }
      }
      break
    }
    case 'update': {
      const id = stringValue(params.id, 'id')
      const paper = await store.update(id, params as UpdatePaperInput)
      output = {
        summary: `已更新文献：${paper.title}`,
        details: { kind: 'library_paper', paper }
      }
      break
    }
    case 'remove': {
      const id = stringValue(params.id, 'id')
      const result = await store.remove(id)
      output = {
        summary: result.removed ? `已移除文献：${result.paper?.title}` : `未找到文献：${id}`,
        details: { kind: 'library_remove_result', ...result }
      }
      break
    }
    case 'list': {
      const papers = await store.list(filtersFrom(params))
      output = {
        summary: summarizePaperList(papers.length),
        details: { kind: 'library_paper_list', papers }
      }
      break
    }
    case 'find': {
      const query = typeof params.query === 'string' ? params.query : ''
      const papers = await store.find(query, filtersFrom(params))
      output = {
        summary: summarizePaperList(papers.length),
        details: { kind: 'library_paper_list', query, papers }
      }
      break
    }
    case 'audit': {
      const report = await store.audit()
      output = {
        summary:
          report.issueCount === 0
            ? `文献库审计通过，检查 ${report.paperCount} 篇文献。`
            : `文献库审计发现 ${report.issueCount} 个问题。`,
        details: { kind: 'library_audit_report', report }
      }
      break
    }
    default:
      return assertNever(action)
  }
  signal?.throwIfAborted()
  return output
}

function buildLibraryTool(
  action: LibraryToolAction,
  definition: Omit<PhiTool, 'execute' | 'site'>,
  executeAction: LibraryToolExecutor
): PhiTool {
  return {
    ...definition,
    site: 'host',
    loadMode: definition.loadMode ?? 'essential',
    async execute(_toolCallId, params, _onUpdate, ctx: PhiToolContext, signal) {
      try {
        const result = await executeAction(action, recordValue(params), ctx, signal)
        return toolResult(result.summary, result.details)
      } catch (error) {
        return toolResult(errorMessage(error), {}, true)
      }
    }
  }
}

export function buildLibraryCustomTools(
  storeFactory: LibraryToolStoreFactory = localLibraryStore
): PhiTool[] {
  return buildLibraryTools((action, params, context, signal) =>
    executeLibraryAction(action, storeFactory(context, signal), params, signal)
  )
}

export function buildHostLibraryCustomTools(
  runtimeSessionId: string,
  request: (method: string, params: unknown) => Promise<unknown>
): PhiTool[] {
  return buildLibraryTools(async (action, params, context, signal) => {
    signal?.throwIfAborted()
    const result = await request('libraryTool.execute', {
      runtimeSessionId,
      cwd: context.cwd,
      action,
      params
    })
    signal?.throwIfAborted()
    if (!isRecord(result) || typeof result.summary !== 'string' || !isRecord(result.details)) {
      throw new Error('Library host returned an invalid result')
    }
    return { summary: result.summary, details: result.details }
  })
}

function buildLibraryTools(executeAction: LibraryToolExecutor): PhiTool[] {
  const tool = (
    action: LibraryToolAction,
    definition: Omit<PhiTool, 'execute' | 'site'>
  ): PhiTool => buildLibraryTool(action, definition, executeAction)
  const paperProperties = {
    source: { type: 'string', description: 'Literature source, e.g. pubmed, europepmc, arxiv.' },
    sourceId: { type: 'string', description: 'Source-specific paper id.' },
    id: {
      type: 'string',
      description: 'Alias for sourceId when saving or target id when updating.'
    },
    title: { type: 'string', description: 'Paper title.' },
    authors: { type: 'array', items: { type: 'string' }, description: 'Author names.' },
    abstract: { type: 'string', description: 'Abstract text, if available.' },
    doi: { type: 'string', description: 'DOI, if available.' },
    priorityTier: { type: 'string', enum: ['must', 'weekly', 'radar', 'drop'] },
    processingStage: {
      type: 'string',
      enum: ['discovered', 'skimmed', 'deep_read', 'synthesized']
    },
    tags: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
    collectionId: { type: 'string' },
    fullTextStatus: { type: 'string', enum: ['available', 'unavailable', 'not_attempted'] },
    identifiers: {
      type: 'array',
      description: 'Additional structured identifiers (e.g., PMID, PMCID, arXiv).',
      items: {
        type: 'object',
        required: ['kind', 'value'],
        properties: {
          kind: { type: 'string' },
          value: { type: 'string' }
        }
      }
    },
    links: {
      type: 'array',
      description: 'External or local reference URLs (e.g., pdf, publisher, dataset).',
      items: {
        type: 'object',
        required: ['kind', 'url'],
        properties: {
          kind: { type: 'string' },
          url: { type: 'string' },
          label: { type: 'string' }
        }
      }
    },
    xrefs: {
      type: 'array',
      description: 'Cross-references to other saved papers or project entities.',
      items: {
        type: 'object',
        required: ['targetId', 'relation'],
        properties: {
          targetId: { type: 'string' },
          relation: { type: 'string' },
          note: { type: 'string' }
        }
      }
    }
  }

  const filterProperties = {
    collectionId: { type: 'string' },
    processingStage: {
      type: 'string',
      enum: ['discovered', 'skimmed', 'deep_read', 'synthesized']
    },
    priorityTier: { type: 'string', enum: ['must', 'weekly', 'radar', 'drop'] },
    tags: { type: 'array', items: { type: 'string' } }
  }

  return [
    tool('save', {
      name: LIBRARY_TOOL_NAMES[0],
      label: 'Save Paper',
      description:
        'Save or exact-deduplicate one paper into the current project literature library. This writes only the local project library, not external sources.',
      parameters: {
        type: 'object',
        required: ['title'],
        properties: paperProperties
      },
      approval: 'write'
    }),
    tool('update', {
      name: LIBRARY_TOOL_NAMES[1],
      label: 'Update Paper',
      description:
        'Update local notes, tags, collection, priority, processing stage, xrefs, or full-text status for a saved paper.',
      parameters: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string', description: 'canonicalId, alias, DOI, or source id.' },
          priorityTier: paperProperties.priorityTier,
          processingStage: paperProperties.processingStage,
          tags: paperProperties.tags,
          notes: paperProperties.notes,
          collectionId: paperProperties.collectionId,
          fullTextStatus: paperProperties.fullTextStatus,
          xrefs: paperProperties.xrefs
        }
      },
      approval: 'write'
    }),
    tool('remove', {
      name: LIBRARY_TOOL_NAMES[2],
      label: 'Remove Paper',
      description: 'Remove one paper from the current project literature library.',
      parameters: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string', description: 'canonicalId, alias, DOI, or source id.' }
        }
      },
      approval: 'write'
    }),
    tool('list', {
      name: LIBRARY_TOOL_NAMES[3],
      label: 'List Library Papers',
      description:
        'List saved papers from the current project literature library. Does not query external sources.',
      parameters: {
        type: 'object',
        properties: filterProperties
      },
      approval: 'read'
    }),
    tool('find', {
      name: LIBRARY_TOOL_NAMES[4],
      label: 'Find Library Papers',
      description:
        'Search saved papers in the current project literature library by title, author, DOI, tag, note, abstract, or identifier. Does not query external sources.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Local library search text.' },
          ...filterProperties
        }
      },
      approval: 'read'
    }),
    tool('audit', {
      name: LIBRARY_TOOL_NAMES[5],
      label: 'Audit Literature Library',
      description:
        'Check the current project literature library for duplicate ids, missing required fields, and orphan xrefs.',
      parameters: {
        type: 'object',
        properties: {}
      },
      approval: 'read'
    })
  ]
}

function assertNever(value: never): never {
  throw new Error(`Unexpected library tool action: ${value}`)
}

export function localLibraryStore(
  context: Pick<PhiToolContext, 'cwd'>,
  signal?: AbortSignal
): LibraryToolStore {
  const cwd = context.cwd
  const guard = (): void => {
    signal?.throwIfAborted()
  }
  return {
    save: (input) => (guard(), savePaper(cwd, input)),
    update: (id, patch) => (guard(), updatePaper(cwd, id, patch)),
    remove: (id) => (guard(), removePaper(cwd, id)),
    list: (filters) => (guard(), listPapers(cwd, filters)),
    find: (query, filters) => (guard(), findPapers(cwd, query, filters)),
    audit: () => (guard(), auditLibrary(cwd))
  }
}
